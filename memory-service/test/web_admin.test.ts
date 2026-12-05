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

/** 記憶を 1 件保存して id を返す（順に呼べば created_at が増える。同じ時刻になっても rowid の降順で並ぶ） */
async function store(call: ReturnType<typeof client>, key: string, json: Record<string, unknown>): Promise<string> {
  const r = await call("POST", "/store", { key, json: { type: "knowledge", scope: "project", scope_id: "p1", ...json } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
}

test("GET /memories: 新しい順にページ送りし、total と next_offset を返す", async () => {
  const db = newDb(); const call = client(db);
  for (const n of [1, 2, 3, 4, 5]) await store(call, ADMIN_KEY, { content: `c${n}` });
  const first = (await call("GET", "/memories?scope_id=p1&limit=2", { key: ADMIN_KEY })).body;
  assert.deepEqual(first.memories.map((m: any) => m.content), ["c5", "c4"]);
  assert.deepEqual([first.count, first.total, first.next_offset], [2, 5, 2]);
  const mid = (await call("GET", "/memories?scope_id=p1&limit=2&offset=2", { key: ADMIN_KEY })).body;
  assert.deepEqual(mid.memories.map((m: any) => m.content), ["c3", "c2"]);
  assert.equal(mid.next_offset, 4);
  const last = (await call("GET", "/memories?scope_id=p1&limit=2&offset=4", { key: ADMIN_KEY })).body;
  assert.deepEqual(last.memories.map((m: any) => m.content), ["c1"]);
  assert.deepEqual([last.count, last.total, last.next_offset], [1, 5, null]);
  // 既定の limit は 50。ちょうど最後まで返すときも next_offset は null
  const all = (await call("GET", "/memories?scope_id=p1&limit=5", { key: ADMIN_KEY })).body;
  assert.equal(all.next_offset, null);
  assert.equal(all.memories[0].id !== undefined, true);
});

test("GET /memories: 読めない記憶は出ない（メンバーでないプロジェクト・ほかのチーム）。廃止済みは include_deprecated のときだけ", async () => {
  const db = newDb(); const call = client(db);
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice", team_id: "t1" } })).body.api_key;
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice", role: "member" } });
  await store(call, ADMIN_KEY, { content: "mine", scope_id: "p1" });
  await store(call, ADMIN_KEY, { content: "other-project", scope_id: "p2" });
  await store(call, ADMIN_KEY, { content: "other-team", scope: "team", scope_id: "t2" });
  await store(call, ADMIN_KEY, { content: "my-team", scope: "team", scope_id: "t1" });
  await store(call, ADMIN_KEY, { content: "everyone", scope: "global", scope_id: null });
  const old = await store(call, ADMIN_KEY, { content: "old", scope_id: "p1" });
  await call("PATCH", `/memory/${old}/deprecate`, { key: ADMIN_KEY, json: { deprecated: true } });
  const names = async (qs: string) => (await call("GET", `/memories${qs}`, { key: alice })).body.memories.map((m: any) => m.content).sort();
  assert.deepEqual(await names(""), ["everyone", "mine", "my-team"]);
  assert.deepEqual(await names("?scope_id=p2"), []);
  assert.deepEqual(await names("?include_deprecated=true"), ["everyone", "mine", "my-team", "old"]);
  assert.equal((await call("GET", "/memories")).status, 401);
});

test("GET /memories: type・category・tag・query で絞る。query の語は本文かタグのどちらかに含めば合う", async () => {
  const db = newDb(); const call = client(db);
  await store(call, ADMIN_KEY, { content: "デプロイ 手順 の まとめ", category: "process", tags: ["ops"] });
  await store(call, ADMIN_KEY, { content: "デプロイ だけ", type: "decision", category: "architecture", tags: ["API", "x"] });
  await store(call, ADMIN_KEY, { content: "手順 だけ", tags: ["deploy-tag"] });
  await store(call, ADMIN_KEY, { content: "無関係", tags: ["other"] });
  const list = async (qs: string) => (await call("GET", `/memories?scope_id=p1&${qs}`, { key: ADMIN_KEY })).body;
  assert.deepEqual((await list("type=decision")).memories.map((m: any) => m.content), ["デプロイ だけ"]);
  assert.deepEqual((await list("category=process")).memories.map((m: any) => m.content), ["デプロイ 手順 の まとめ"]);
  // tag は完全一致（大文字小文字は区別しない）。部分一致はしない
  assert.deepEqual((await list("tag=api")).memories.map((m: any) => m.content), ["デプロイ だけ"]);
  assert.deepEqual((await list("tag=API")).memories.map((m: any) => m.content), ["デプロイ だけ"]);
  assert.equal((await list("tag=ap")).total, 0);
  // query は語のどれか 1 つでも本文かタグに含めば合う（新しい順のまま）
  const q = await list(`query=${encodeURIComponent("デプロイ 手順")}`);
  assert.deepEqual(q.memories.map((m: any) => m.content), ["手順 だけ", "デプロイ だけ", "デプロイ 手順 の まとめ"]);
  assert.equal(q.total, 3);
  // タグだけに含む語にも合う
  assert.deepEqual((await list("query=ops")).memories.map((m: any) => m.content), ["デプロイ 手順 の まとめ"]);
  // 語が取れない query は絞らない
  assert.equal((await list(`query=${encodeURIComponent("!!!")}`)).total, 4);
  // 条件の組み合わせ
  assert.equal((await list(`type=knowledge&tag=ops&query=${encodeURIComponent("デプロイ")}`)).total, 1);
});

test("GET /memories: limit は 1〜100、offset は 0 以上。外れたら 422", async () => {
  const call = client(newDb());
  for (const qs of ["limit=0", "limit=101", "limit=-1", "offset=-1", "type=nope", "scope=nope"]) {
    assert.equal((await call("GET", `/memories?${qs}`, { key: ADMIN_KEY })).status, 422, qs);
  }
  for (const qs of ["limit=1", "limit=100", "offset=0"]) {
    assert.equal((await call("GET", `/memories?${qs}`, { key: ADMIN_KEY })).status, 200, qs);
  }
});
