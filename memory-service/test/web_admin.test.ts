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

/** 管理者の利用者 boss と、member の alice を作って、それぞれのキーを返す */
async function setupBossAndAlice(call: ReturnType<typeof client>) {
  const boss = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "boss", role: "admin" } })).body.api_key;
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice", team_id: "t1" } })).body.api_key;
  return { boss, alice };
}

test("PATCH /admin/users: team_id と role を変え、監査ログに前後を残す。無い利用者は 404、項目なしは 422", async () => {
  const db = newDb(); const call = client(db);
  await setupBossAndAlice(call);
  const r = await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { role: "viewer", team_id: "t2" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.message, "User updated");
  assert.equal(r.body.user.id, "alice"); assert.equal(r.body.user.role, "viewer"); assert.equal(r.body.user.team_id, "t2");
  assert.ok(r.body.user.created_at);
  assert.ok("last_accessed_at" in r.body.user);
  assert.ok(!("api_key_hash" in r.body.user));
  const list = (await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.find((u: any) => u.id === "alice");
  assert.deepEqual([list.role, list.team_id], ["viewer", "t2"]);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY, }) ).body.logs.filter((l: any) => l.action === "update_user");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].resource_type, "user"); assert.equal(logs[0].resource_id, "alice");
  assert.deepEqual(logs[0].details, { role: ["member", "viewer"], team_id: ["t1", "t2"] });
  // team_id を null にして外せる。変わらない項目は details に入らない
  const r2 = await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { team_id: null } });
  assert.equal(r2.status, 200); assert.equal(r2.body.user.team_id, null); assert.equal(r2.body.user.role, "viewer");
  const logs2 = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "update_user");
  assert.ok(logs2.some((l: any) => JSON.stringify(l.details) === JSON.stringify({ team_id: ["t2", null] })));
  // 異常系
  const before = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.count;
  assert.equal((await call("PATCH", "/admin/users/nobody", { key: ADMIN_KEY, json: { role: "member" } })).status, 404);
  assert.equal((await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: {} })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { role: "owner" } })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { team_id: "x".repeat(129) } })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { team_id: "x".repeat(128) } })).status, 200);
  assert.equal((await call("PATCH", "/admin/users/alice", { key: ADMIN_KEY, json: { role: null } })).status, 422);
  // 404 や 422 では監査ログが増えない（成功した 1 件だけ増える）
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.count, before + 1);
});

test("PATCH /admin/users: 自分の role を admin 以外にするのは 400。共有の管理者キーは users に行が無いので対象外", async () => {
  const db = newDb(); const call = client(db);
  const { boss } = await setupBossAndAlice(call);
  const r = await call("PATCH", "/admin/users/boss", { key: boss, json: { role: "member" } });
  assert.equal(r.status, 400);
  assert.match(r.body.detail, /自分の管理者の権限は外せない/);
  const row = (await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.find((u: any) => u.id === "boss");
  assert.equal(row.role, "admin");
  // 自分の team_id を変える・admin のままにするのは通る
  assert.equal((await call("PATCH", "/admin/users/boss", { key: boss, json: { team_id: "t9", role: "admin" } })).status, 200);
  // 共有の管理者キーなら boss を member にできる
  const ok = await call("PATCH", "/admin/users/boss", { key: ADMIN_KEY, json: { role: "member" } });
  assert.equal(ok.status, 200); assert.equal(ok.body.user.role, "member");
});

test("DELETE /admin/users: 利用者とプロジェクトのメンバー情報を消し、書いた記憶は残す。キーは使えなくなる", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "admin" } });
  const saved = await call("POST", "/store", { key: alice, json: { content: "aliceの記憶", scope: "project", scope_id: "p1", category: "other", tags: ["t"] } });
  assert.equal(saved.status, 200);
  assert.equal((await call("GET", "/me", { key: alice })).status, 200);
  const r = await call("DELETE", "/admin/users/alice", { key: ADMIN_KEY });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message: "User deleted", user_id: "alice", removed_memberships: 1 });
  assert.equal((await call("GET", "/me", { key: alice })).status, 401);
  assert.equal((await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.some((u: any) => u.id === "alice"), false);
  assert.equal((await db.all("SELECT 1 FROM memories WHERE created_by = 'alice'")).length, 1);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice'")).length, 0);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "delete_user");
  assert.equal(logs.length, 1); assert.equal(logs[0].resource_id, "alice"); assert.equal(logs[0].user_id, "admin");
  // 2 回目は 404 で、監査ログは増えない
  assert.equal((await call("DELETE", "/admin/users/alice", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "delete_user").length, 1);
});

test("DELETE /admin/users: 自分自身は 400", async () => {
  const db = newDb(); const call = client(db);
  const { boss } = await setupBossAndAlice(call);
  const r = await call("DELETE", "/admin/users/boss", { key: boss });
  assert.equal(r.status, 400);
  assert.match(r.body.detail, /自分自身は削除できない/);
  assert.equal((await call("GET", "/me", { key: boss })).status, 200);
  assert.equal((await db.all("SELECT 1 FROM users WHERE id = 'boss'")).length, 1);
});

test("PATCH・DELETE /admin/users: 管理者でなければ 403", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  assert.equal((await call("PATCH", "/admin/users/boss", { key: alice, json: { role: "member" } })).status, 403);
  assert.equal((await call("DELETE", "/admin/users/boss", { key: alice })).status, 403);
  assert.equal((await call("PATCH", "/admin/users/boss", { json: { role: "member" } })).status, 401);
  assert.equal((await call("DELETE", "/admin/users/boss", {})).status, 401);
  assert.equal((await db.all<any>("SELECT role FROM users WHERE id = 'boss'"))[0].role, "admin");
});

test("DELETE /projects/{p}/members/{u}: 外すと、その人はプロジェクトの記憶を読めなくなる", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "member" } });
  const saved = await call("POST", "/store", { key: ADMIN_KEY, json: { content: "p1の記憶", scope: "project", scope_id: "p1", category: "other", tags: ["t"] } });
  assert.equal(saved.status, 200);
  const id = saved.body.id;
  assert.equal((await call("GET", `/memory/${id}`, { key: alice })).status, 200);
  assert.equal((await call("GET", "/me", { key: alice })).body.projects.length, 1);
  const r = await call("DELETE", "/projects/p1/members/alice", { key: ADMIN_KEY });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message: "Member removed", project_id: "p1", user_id: "alice" });
  assert.equal((await call("GET", `/memory/${id}`, { key: alice })).status, 404);
  assert.deepEqual((await call("GET", "/me", { key: alice })).body.projects, []);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice'")).length, 0);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "remove_project_member");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].resource_type, "project"); assert.equal(logs[0].resource_id, "p1");
  assert.equal(logs[0].user_id, "admin");
  assert.deepEqual(logs[0].details, { user_id: "alice" });
  // 2 回目は 404 で、監査ログは増えない
  assert.equal((await call("DELETE", "/projects/p1/members/alice", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("DELETE", "/projects/p1/members/nobody", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "remove_project_member").length, 1);
});

test("DELETE /projects/{p}/members/{u}: p1 の admin は外せる、member・ほかのプロジェクトの admin・キーなしは拒否", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  const mk = async (id: string) => (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id } })).body.api_key;
  const padmin = await mk("padmin"); const other = await mk("other"); const mem = await mk("mem");
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "padmin", role: "admin" } });
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "other", role: "admin" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "mem", role: "member" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "member" } });
  assert.equal((await call("DELETE", "/projects/p1/members/alice", { key: mem })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice", { key: other })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice", { key: alice })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice", {})).status, 401);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice'")).length, 1);
  assert.equal((await call("DELETE", "/projects/p1/members/alice", { key: padmin })).status, 200);
  // 全体の管理者（role=admin の利用者）は、どのプロジェクトのメンバーも外せる
  const boss = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "boss2", role: "admin" } })).body.api_key;
  assert.equal((await call("DELETE", "/projects/p1/members/mem", { key: boss })).status, 200);
  // project_id の長さと NUL の検査
  assert.equal((await call("DELETE", `/projects/${"x".repeat(129)}/members/alice`, { key: ADMIN_KEY })).status, 422);
  assert.equal((await call("DELETE", "/projects/p%001/members/alice", { key: ADMIN_KEY })).status, 422);
  assert.equal((await call("DELETE", "/projects/p1/members/a%00b", { key: ADMIN_KEY })).status, 422);
});
