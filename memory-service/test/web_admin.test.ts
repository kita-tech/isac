// 管理画面（web/）のための API を、メモリ上の SQLite で確かめる。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";
const ADMIN_KEY = "admin-key-for-test";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

function client(db: SqliteDb, env: Partial<Bindings> = {}) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "true", ADMIN_API_KEY: ADMIN_KEY, RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, opts: { key?: string; json?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.key) headers["X-API-Key"] = opts.key;
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

test("GET /me: キーの持ち主・管理者か・共有の管理者キーか・メンバーのプロジェクトを返す", async () => {
  const db = newDb(); const call = client(db);
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice", team_id: "t1" } })).body.api_key;
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "admin" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "viewer" } });
  assert.deepEqual((await call("GET", "/me", { key: alice })).body, {
    user_id: "alice", team_id: "t1", role: "member", is_admin: false, is_shared_admin_key: false,
    projects: [{ project_id: "p1", role: "viewer" }, { project_id: "p2", role: "admin" }] });
  const shared = (await call("GET", "/me", { key: ADMIN_KEY })).body;
  assert.equal(shared.user_id, "admin"); assert.equal(shared.is_admin, true); assert.equal(shared.is_shared_admin_key, true);
  assert.equal((await call("GET", "/me", {})).status, 401);
  assert.equal((await call("GET", "/me", { key: "isac_wrong" })).status, 401);
});

test("GET /me: 認証なしの Docker 版（anonymous）は管理者として返す", async () => {
  const call = client(newDb(), { REQUIRE_AUTH: "false" });
  const me = (await call("GET", "/me", {})).body;
  assert.deepEqual([me.user_id, me.is_admin, me.is_shared_admin_key], ["anonymous", true, false]);
});
