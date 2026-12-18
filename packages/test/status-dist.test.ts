import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { routeIndex } from "../runtime/src/turn/ids";
import { createHookIo } from "../adapters/claude/src/io";
import { runHook } from "../adapters/claude/src/hook";
import { TEST_TRIAL_SELECTION } from "./fixtures/trial-fixture";

const root = resolve(import.meta.dirname, "../..");
const replay = (name: string) => JSON.parse(readFileSync(join(root, "tests/replay", name), "utf8"));
const scenario = replay("scenarios/isac-status-direct.json");
const golden = replay("golden/isac-status-direct.direct.json");
const key = "synthetic-F9";

for (const [mode, keyed] of [["index", false], ["summary", false], ["index", true]] as const) {
  test(`配布入口から status の実出力と HTTP を照合 ${mode} key=${keyed}`, async t => {
    const home = mkdtempSync(join(tmpdir(), "status-dist-"));
    const cwd = process.cwd();
    t.after(() => {
      process.chdir(cwd);
      rmSync(home, { recursive: true, force: true });
    });
    const global = join(home, "global"), src = join(home, "source");
    for (const dir of [global, src]) mkdirSync(join(dir, "bin"), { recursive: true });
    copyFileSync(join(root, "bin/isac-dispatch"), join(global, "bin/isac"));
    copyFileSync(join(root, "bin/isac"), join(src, "bin/isac"));
    writeFileSync(join(global, ".source_dir"), src + "\n");
    writeFileSync(join(home, ".isac.yaml"), "project_id: replay\n");
    const dist = join(root, "packages/dist/runtime");
    const hash = createHash("sha256").update(readFileSync(join(dist, "manifest.json"))).digest("hex");
    const versionDir = join(global, "runtime", hash);
    cpSync(dist, versionDir, { recursive: true });
    const date = "2026-01-01T00:00:00Z";
    for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "replay"]]) {
      execFileSync("git", args, { cwd: src, env: {
        PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "replay", GIT_AUTHOR_EMAIL: "replay@example.invalid", GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: "replay", GIT_COMMITTER_EMAIL: "replay@example.invalid", GIT_COMMITTER_DATE: date,
      } });
    }

    const calls: { method?: string; path: string; query: [string, string][]; key: boolean }[] = [];
    const server = createServer((req, res) => {
      const u = new URL(req.url!, "http://127.0.0.1");
      const header = req.headers["x-api-key"];
      calls.push({ method: req.method, path: u.pathname, query: [...u.searchParams].sort(), key: header === key });
      const stub = scenario.stub.find((s: { method: string; path_prefix: string }) =>
        s.method === req.method && u.pathname.startsWith(s.path_prefix));
      const me = { user_id: "test", team_id: null, role: "member", is_admin: false, is_shared_admin_key: false, projects: [] };
      res.writeHead(header !== (keyed ? key : undefined) ? 403 : u.pathname === "/me" ? 200 : stub?.status ?? 404,
        { "content-type": "application/json" });
      res.end(JSON.stringify(u.pathname === "/me" ? me : stub?.body));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = "http://127.0.0.1:" + address.port;
    const env = {
      PATH: process.env.PATH, HOME: home, ISAC_GLOBAL_DIR: global, CLAUDE_PROJECT_DIR: home,
      ISAC_CONTEXT_MODE: mode, ISAC_V1_TURN_CLI: "1", MEMORY_SERVICE_URL: url,
      ISAC_MEMORY_API_KEY: keyed ? key : undefined,
    };
    const stdin = Buffer.from(JSON.stringify({ ...scenario.steps[0].input, permission_mode: "acceptEdits" }));
    const state = join(global, "state/runtime");
    const origin = createHash("sha256").update(realpathSync(home)).digest("hex");
    mkdirSync(join(state, "routes"), { recursive: true });
    writeFileSync(join(state, "v1-control"), "on initial\n");
    writeFileSync(join(state, "routes", routeIndex("claude-code", "s1")),
      `format=1\nroute=v1\norigin=${origin}\nversion=${hash}\ngeneration=initial\n`);
    const io = createHookIo({ env, stdin, versionDir, argv: [] });
    process.chdir(home);
    // 試行資格だけ固定。本物の transport と runStatusChild を通す。
    const result = await runHook("UserPromptSubmit", {
      ...io, trial: () => TEST_TRIAL_SELECTION, entryPresent: () => true, stopRegistered: () => true,
      entry: { kind: "path" }, spawnBackground: () => {},
    });
    const expected = golden[mode === "index" ? 0 : 1];
    // 最初の 1 件は Adapter による本人確認。匿名は health、鍵ありは me。
    assert.deepEqual(calls.shift(), { method: "GET", path: keyed ? "/me" : "/health", query: [], key: keyed });
    assert.deepEqual(calls.splice(0, 3), expected.http.slice(0, 3).map(
      (r: { method: string; path: string; query: Record<string, string> }) =>
        ({ method: r.method, path: r.path, query: Object.entries(r.query).sort(), key: keyed })));
    assert.deepEqual(calls, mode === "summary" ? [{ method: "POST", path: "/context/replay", query: [], key: false }] : []);
    // summary では後続の注入を除き、状態表示のコード囲みまでを旧基準と比べる。
    const status = (text: string) => text.trim().split("\n## ", 1)[0].trimEnd();
    const want = keyed ? expected.stdout.replace("API key: not set", "API key: Hook") : expected.stdout;
    const actual = result.stdout.replaceAll(url, "$STUB_URL");
    if (mode === "index") assert.equal(actual.trim(), want.trim());
    else assert.equal(status(actual), status(want));
    assert.ok(result.stdout.includes("設定の優先順位") && !result.stdout.includes(key));
  });
}
