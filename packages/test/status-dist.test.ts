import { test } from "node:test";
import assert from "node:assert/strict";
import { key, statusDist } from "./fixtures/status-dist";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

for (const [mode, keyed] of [["index", false], ["summary", false], ["index", true]] as const) {
  test(`配布入口から status の実出力と HTTP を照合 ${mode} key=${keyed}`, async t => {
    const home = mkdtempSync(join(tmpdir(), "status-dist-"));
    const cwd = process.cwd();
    t.after(() => {
      process.chdir(cwd);
      rmSync(home, { recursive: true, force: true });
    });
    const global = join(home, "global");
    writeFileSync(join(home, ".isac.yaml"), "project_id: replay\n");
    const { hash, versionDir, calls, url, close } = await statusDist(home, global, scenario.stub, keyed);
    t.after(close);
    const env = {
      PATH: process.env.PATH, HOME: home, ISAC_GLOBAL_DIR: global, CLAUDE_PROJECT_DIR: home,
      ISAC_CONTEXT_MODE: mode, ISAC_V1_TURN_CLI: "1", MEMORY_SERVICE_URL: url,
      ISAC_MEMORY_API_KEY: keyed ? key : undefined,
    };
    const stdin = Buffer.from(JSON.stringify({ ...scenario.steps[0].input, permission_mode: "acceptEdits" }));
    const state = join(global, "state/runtime");
    const origin = createHash("sha256").update(realpathSync(home)).digest("hex");
    mkdirSync(join(state, "routes"), { recursive: true });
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
    const requests = calls.map(({ method, path, query, key }) => ({ method, path, query, key }));
    assert.deepEqual(requests.shift(), { method: "GET", path: keyed ? "/me" : "/health", query: [], key: keyed });
    assert.deepEqual(requests.splice(0, 3), expected.http.slice(0, 3).map(
      (r: { method: string; path: string; query: Record<string, string> }) =>
        ({ method: r.method, path: r.path, query: Object.entries(r.query).sort(), key: keyed })));
    assert.deepEqual(requests, mode === "summary" ? [{ method: "POST", path: "/context/replay", query: [], key: false }] : []);
    // summary では後続の注入を除き、状態表示のコード囲みまでを旧基準と比べる。
    const status = (text: string) => text.trim().split("\n## ", 1)[0].trimEnd();
    const want = keyed ? expected.stdout.replace("API key: not set", "API key: Hook") : expected.stdout;
    const actual = result.stdout.replaceAll(url, "$STUB_URL");
    if (mode === "index") assert.equal(actual, want);
    else assert.equal(status(actual), status(want));
    assert.ok(result.stdout.includes("設定の優先順位") && !result.stdout.includes(key));
  });
}
