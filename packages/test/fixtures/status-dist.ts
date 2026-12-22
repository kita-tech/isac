import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const root = resolve(import.meta.dirname, "../..");
export const key = "synthetic-F9";

/** 一時 HOME に配布入口・固定版・履歴を置き、台本に従ってループバックで応答する。 */
export async function statusDist(home: string, global: string, rules: Record<string, unknown>[], keyed = false) {
  const src = join(home, "source");
  for (const dir of [global, src]) mkdirSync(join(dir, "bin"), { recursive: true });
  copyFileSync(join(root, "bin/isac-dispatch"), join(global, "bin/isac"));
  copyFileSync(join(root, "bin/isac"), join(src, "bin/isac"));
  writeFileSync(join(global, ".source_dir"), src + "\n");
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
  const state = join(global, "state/runtime");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "v1-control"), "on initial\n");
  const calls: { method: string; status: number; body: null | string; path: string; query: [string, string][]; key: boolean }[] = [];
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    const header = req.headers["x-api-key"];
    let body = "";
    for await (const chunk of req) body += chunk;
    const stub = rules.find(s =>
      s.method === req.method && u.pathname.startsWith(String(s.path_prefix)));
    const me = { user_id: "test", team_id: null, role: "member", is_admin: false, is_shared_admin_key: false, projects: [] };
    const status = header !== (keyed ? key : undefined) ? 403 : u.pathname === "/me" ? 200 : Number(stub?.status ?? 404);
    calls.push({ method: req.method!, path: u.pathname, query: [...u.searchParams].sort(), key: header === key, status, body: body || null });
    res.writeHead(status,
      { "content-type": "application/json" });
    res.end(JSON.stringify(u.pathname === "/me" ? me : stub?.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  return { hash, versionDir, calls, url, close: () => { server.close(); } };
}
