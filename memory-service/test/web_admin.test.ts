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
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com", team_id: "t1" } })).body.api_key;
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "admin" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "viewer" } });
  assert.deepEqual((await call("GET", "/me", { key: alice })).body, {
    user_id: "alice@example.com", team_id: "t1", role: "member", is_admin: false, is_shared_admin_key: false,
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
  const boss = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "boss@example.com", role: "admin" } })).body.api_key;
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com", team_id: "t1" } })).body.api_key;
  return { boss, alice };
}

test("PATCH /admin/users: team_id と role を変え、監査ログに前後を残す。無い利用者は 404、項目なしは 422", async () => {
  const db = newDb(); const call = client(db);
  await setupBossAndAlice(call);
  const r = await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { role: "viewer", team_id: "t2" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.message, "User updated");
  assert.equal(r.body.user.id, "alice@example.com"); assert.equal(r.body.user.role, "viewer"); assert.equal(r.body.user.team_id, "t2");
  assert.ok(r.body.user.created_at);
  assert.ok("last_accessed_at" in r.body.user);
  assert.ok(!("api_key_hash" in r.body.user));
  const list = (await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.find((u: any) => u.id === "alice@example.com");
  assert.deepEqual([list.role, list.team_id], ["viewer", "t2"]);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY, }) ).body.logs.filter((l: any) => l.action === "update_user");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].resource_type, "user"); assert.equal(logs[0].resource_id, "alice@example.com");
  assert.deepEqual(logs[0].details, { role: ["member", "viewer"], team_id: ["t1", "t2"] });
  // team_id を null にして外せる。変わらない項目は details に入らない
  const r2 = await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { team_id: null } });
  assert.equal(r2.status, 200); assert.equal(r2.body.user.team_id, null); assert.equal(r2.body.user.role, "viewer");
  const logs2 = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "update_user");
  assert.ok(logs2.some((l: any) => JSON.stringify(l.details) === JSON.stringify({ team_id: ["t2", null] })));
  // 異常系
  const before = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.count;
  assert.equal((await call("PATCH", "/admin/users/nobody", { key: ADMIN_KEY, json: { role: "member" } })).status, 404);
  assert.equal((await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: {} })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { role: "owner" } })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { team_id: "x".repeat(129) } })).status, 422);
  assert.equal((await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { team_id: "x".repeat(128) } })).status, 200);
  assert.equal((await call("PATCH", "/admin/users/alice@example.com", { key: ADMIN_KEY, json: { role: null } })).status, 422);
  // 404 や 422 では監査ログが増えない（成功した 1 件だけ増える）
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.count, before + 1);
});

test("PATCH /admin/users: 自分の role を admin 以外にするのは 400。共有の管理者キーは users に行が無いので対象外", async () => {
  const db = newDb(); const call = client(db);
  const { boss } = await setupBossAndAlice(call);
  const r = await call("PATCH", "/admin/users/boss@example.com", { key: boss, json: { role: "member" } });
  assert.equal(r.status, 400);
  assert.match(r.body.detail, /自分の管理者の権限は外せない/);
  const row = (await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.find((u: any) => u.id === "boss@example.com");
  assert.equal(row.role, "admin");
  // 自分の team_id を変える・admin のままにするのは通る
  assert.equal((await call("PATCH", "/admin/users/boss@example.com", { key: boss, json: { team_id: "t9", role: "admin" } })).status, 200);
  // 共有の管理者キーなら boss を member にできる
  const ok = await call("PATCH", "/admin/users/boss@example.com", { key: ADMIN_KEY, json: { role: "member" } });
  assert.equal(ok.status, 200); assert.equal(ok.body.user.role, "member");
});

test("DELETE /admin/users: 利用者とプロジェクトのメンバー情報を消し、書いた記憶は残す。キーは使えなくなる", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "admin" } });
  const saved = await call("POST", "/store", { key: alice, json: { content: "aliceの記憶", scope: "project", scope_id: "p1", category: "other", tags: ["t"], headline: "テストの見出し" } });
  assert.equal(saved.status, 200);
  assert.equal((await call("GET", "/me", { key: alice })).status, 200);
  const r = await call("DELETE", "/admin/users/alice@example.com", { key: ADMIN_KEY });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message: "User deleted", user_id: "alice@example.com", removed_memberships: 1 });
  assert.equal((await call("GET", "/me", { key: alice })).status, 401);
  assert.equal((await call("GET", "/admin/users", { key: ADMIN_KEY })).body.users.some((u: any) => u.id === "alice@example.com"), false);
  assert.equal((await db.all("SELECT 1 FROM memories WHERE created_by = 'alice@example.com'")).length, 1);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice@example.com'")).length, 0);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "delete_user");
  assert.equal(logs.length, 1); assert.equal(logs[0].resource_id, "alice@example.com"); assert.equal(logs[0].user_id, "admin");
  // 2 回目は 404 で、監査ログは増えない
  assert.equal((await call("DELETE", "/admin/users/alice@example.com", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "delete_user").length, 1);
});

test("DELETE /admin/users: 自分自身は 400", async () => {
  const db = newDb(); const call = client(db);
  const { boss } = await setupBossAndAlice(call);
  const r = await call("DELETE", "/admin/users/boss@example.com", { key: boss });
  assert.equal(r.status, 400);
  assert.match(r.body.detail, /自分自身は削除できない/);
  assert.equal((await call("GET", "/me", { key: boss })).status, 200);
  assert.equal((await db.all("SELECT 1 FROM users WHERE id = 'boss@example.com'")).length, 1);
});

test("PATCH・DELETE /admin/users: 管理者でなければ 403", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  assert.equal((await call("PATCH", "/admin/users/boss@example.com", { key: alice, json: { role: "member" } })).status, 403);
  assert.equal((await call("DELETE", "/admin/users/boss@example.com", { key: alice })).status, 403);
  assert.equal((await call("PATCH", "/admin/users/boss@example.com", { json: { role: "member" } })).status, 401);
  assert.equal((await call("DELETE", "/admin/users/boss@example.com", {})).status, 401);
  assert.equal((await db.all<any>("SELECT role FROM users WHERE id = 'boss@example.com'"))[0].role, "admin");
});

test("DELETE /projects/{p}/members/{u}: 外すと、その人はプロジェクトの記憶を読めなくなる", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
  const saved = await call("POST", "/store", { key: ADMIN_KEY, json: { content: "p1の記憶", scope: "project", scope_id: "p1", category: "other", tags: ["t"], headline: "テストの見出し" } });
  assert.equal(saved.status, 200);
  const id = saved.body.id;
  assert.equal((await call("GET", `/memory/${id}`, { key: alice })).status, 200);
  assert.equal((await call("GET", "/me", { key: alice })).body.projects.length, 1);
  const r = await call("DELETE", "/projects/p1/members/alice@example.com", { key: ADMIN_KEY });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message: "Member removed", project_id: "p1", user_id: "alice@example.com" });
  assert.equal((await call("GET", `/memory/${id}`, { key: alice })).status, 404);
  assert.deepEqual((await call("GET", "/me", { key: alice })).body.projects, []);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice@example.com'")).length, 0);
  const logs = (await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "remove_project_member");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].resource_type, "project"); assert.equal(logs[0].resource_id, "p1");
  assert.equal(logs[0].user_id, "admin");
  assert.deepEqual(logs[0].details, { user_id: "alice@example.com" });
  // 2 回目は 404 で、監査ログは増えない
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("DELETE", "/projects/p1/members/nobody", { key: ADMIN_KEY })).status, 404);
  assert.equal((await call("GET", "/admin/audit-logs", { key: ADMIN_KEY })).body.logs.filter((l: any) => l.action === "remove_project_member").length, 1);
});

test("DELETE /projects/{p}/members/{u}: p1 の admin は外せる、member・ほかのプロジェクトの admin・キーなしは拒否", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  const mk = async (id: string) => (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id } })).body.api_key;
  const padmin = await mk("padmin@example.com"); const other = await mk("other@example.com"); const mem = await mk("mem@example.com");
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "padmin@example.com", role: "admin" } });
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "other@example.com", role: "admin" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "mem@example.com", role: "member" } });
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", { key: mem })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", { key: other })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", { key: alice })).status, 403);
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", {})).status, 401);
  assert.equal((await db.all("SELECT 1 FROM project_members WHERE user_id = 'alice@example.com'")).length, 1);
  assert.equal((await call("DELETE", "/projects/p1/members/alice@example.com", { key: padmin })).status, 200);
  // 全体の管理者（role=admin の利用者）は、どのプロジェクトのメンバーも外せる
  const boss = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "boss2@example.com", role: "admin" } })).body.api_key;
  assert.equal((await call("DELETE", "/projects/p1/members/mem@example.com", { key: boss })).status, 200);
  // project_id の長さと NUL の検査
  assert.equal((await call("DELETE", `/projects/${"x".repeat(129)}/members/alice@example.com`, { key: ADMIN_KEY })).status, 422);
  assert.equal((await call("DELETE", "/projects/p%001/members/alice@example.com", { key: ADMIN_KEY })).status, 422);
  assert.equal((await call("DELETE", "/projects/p1/members/a%00b", { key: ADMIN_KEY })).status, 422);
});

/** 記憶を 1 件保存して id を返す（順に呼べば created_at が増える。同じ時刻になっても rowid の降順で並ぶ） */
async function store(call: ReturnType<typeof client>, key: string, json: Record<string, unknown>): Promise<string> {
  const r = await call("POST", "/store", { key, json: { type: "knowledge", scope: "project", scope_id: "p1", headline: "テストの見出し", ...json } });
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
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com", team_id: "t1" } })).body.api_key;
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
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

test("GET /memories?scene=: 場面で絞る。none は付け忘れ（場面が無く、暫定でも todo でもない）だけ", async () => {
  const db = newDb(); const call = client(db);
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com" } })).body.api_key;
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
  await store(call, ADMIN_KEY, { content: "設計だけ", scenes: ["design"] });
  await store(call, ADMIN_KEY, { content: "設計と実装", scenes: ["design", "build"], type: "decision" });
  await store(call, ADMIN_KEY, { content: "場面なし" });
  const cleared = await store(call, ADMIN_KEY, { content: "場面を外した", scenes: ["test"] });
  await call("PATCH", `/memory/${cleared}`, { key: ADMIN_KEY, json: { scenes: [] } });
  await store(call, ADMIN_KEY, { content: "空の配列" });
  await db.run("UPDATE memories SET scenes = '[]' WHERE content = '空の配列'");
  await store(call, ADMIN_KEY, { content: "暫定", provisional: true, session_id: "s1" });
  await store(call, ADMIN_KEY, { content: "暫定の設計", provisional: true, session_id: "s1", scenes: ["design"] });
  await store(call, ADMIN_KEY, { content: "やること", type: "todo" });
  const old = await store(call, ADMIN_KEY, { content: "廃止した設計", scenes: ["design"] });
  await call("PATCH", `/memory/${old}/deprecate`, { key: ADMIN_KEY, json: { deprecated: true } });
  await store(call, ADMIN_KEY, { content: "p2 の設計", scope_id: "p2", scenes: ["design"] });
  await store(call, ADMIN_KEY, { content: "p2 の場面なし", scope_id: "p2" });
  const list = async (qs: string, key = alice) => {
    const r = await call("GET", `/memories?${qs}`, { key });
    assert.equal(r.status, 200, qs);
    assert.equal(r.body.total, r.body.memories.length, qs);
    return r.body.memories.map((m: any) => m.content);
  };
  assert.deepEqual(await list("scene=design"), ["暫定の設計", "設計と実装", "設計だけ"]);
  assert.deepEqual(await list("scene=build"), ["設計と実装"]);
  assert.deepEqual(await list("scene=review"), []);
  assert.deepEqual(await list("scene=none"), ["空の配列", "場面を外した", "場面なし"]);
  assert.deepEqual(await list("scene=design&include_deprecated=true"), ["廃止した設計", "暫定の設計", "設計と実装", "設計だけ"]);
  assert.deepEqual(await list("scene=design&type=decision"), ["設計と実装"]);
  assert.deepEqual(await list("scene=design&scope_id=p2", ADMIN_KEY), ["p2 の設計"]);
  for (const bad of ["scene=", "scene=extra", "scene=Design", "scene=design,build", `scene=${encodeURIComponent("設計' OR 1=1 --")}`]) {
    assert.equal((await call("GET", `/memories?${bad}`, { key: ADMIN_KEY })).status, 422, bad);
  }
  for (const ok of ["design", "build", "test", "review", "release", "investigate", "operate", "none"]) {
    assert.equal((await call("GET", `/memories?scene=${ok}`, { key: ADMIN_KEY })).status, 200, ok);
  }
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

/** p1 に project の記憶を n 件入れる（/store）。入れた記憶の id を返す */
async function seedMemories(call: ReturnType<typeof client>, project: string, contents: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const content of contents) {
    const r = await call("POST", "/store", { key: ADMIN_KEY, json: { content, type: "decision", scope: "project", scope_id: project, category: "other", tags: ["t"], headline: "テストの見出し" } });
    ids.push(r.body.id);
  }
  return ids;
}
const exportOf = async (call: ReturnType<typeof client>, project: string) => (await call("GET", `/export/${project}`, { key: ADMIN_KEY })).body.memories as any[];
const importTo = (call: ReturnType<typeof client>, project: string, memories: unknown, key = ADMIN_KEY) =>
  call("POST", `/projects/${project}/import`, { key, json: { memories } });

test("取り込み: 別のプロジェクトに新しい id で追加し、元の記憶は変えない", async () => {
  const db = newDb(); const call = client(db);
  const ids = await seedMemories(call, "p1", ["一つ目の決定", "二つ目の決定"]);
  const before = db.raw.prepare("SELECT * FROM memories WHERE scope_id = 'p1' ORDER BY id").all();
  const exported = await exportOf(call, "p1");
  const r = await importTo(call, "p2", exported);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { imported: 2, skipped_duplicate: 0, skipped_scope: 0, skipped_invalid: 0, skipped_too_long: [] });
  const rows = db.raw.prepare("SELECT * FROM memories WHERE scope_id = 'p2' ORDER BY content").all() as any[];
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const src = exported.find((m) => m.content === row.content);
    assert.ok(!ids.includes(row.id));
    assert.deepEqual([row.scope, row.source, row.source_ref, row.created_by, row.created_at], ["project", "import", src.id, src.created_by, src.created_at]);
    assert.equal(row.expires_at, null); // decision は期限なし
    assert.ok(row.content_norm && row.tokens > 0);
  }
  assert.deepEqual(db.raw.prepare("SELECT * FROM memories WHERE scope_id = 'p1' ORDER BY id").all(), before);
  const audit = JSON.parse((db.raw.prepare("SELECT details, resource_id FROM audit_logs WHERE action = 'import_memories_as_new'").get() as any).details);
  assert.equal(audit.imported, 2); assert.equal(audit.project_id, "p2");
});

test("取り込み: 同じファイルを 2 回取り込むと、2 回目は全件が重複で飛ぶ。途中まで入った状態からは残りだけ入る", async () => {
  const db = newDb(); const call = client(db);
  await seedMemories(call, "p1", ["a1", "a2", "a3"]);
  const file = await exportOf(call, "p1");
  assert.equal((await importTo(call, "p2", file)).body.imported, 3);
  const second = (await importTo(call, "p2", file)).body;
  assert.deepEqual([second.imported, second.skipped_duplicate], [0, 3]);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p2'").get() as any).n, 3);
  await seedMemories(call, "p3", ["b1", "b2", "b3"]);
  const file2 = await exportOf(call, "p3");
  assert.equal((await importTo(call, "p2", [file2[0]])).body.imported, 1);
  const rest = (await importTo(call, "p2", file2)).body;
  assert.deepEqual([rest.imported, rest.skipped_duplicate], [2, 1]);
});

test("取り込み: 同じ本文の中に同じ元の id が 2 回あれば 1 件だけ入る", async () => {
  const db = newDb(); const call = client(db);
  await seedMemories(call, "p1", ["重複"]);
  const [m] = await exportOf(call, "p1");
  const r = (await importTo(call, "p2", [m, m])).body;
  assert.deepEqual([r.imported, r.skipped_duplicate], [1, 1]);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p2'").get() as any).n, 1);
});

test("取り込み: global・team の記憶は skipped_scope、形の合わない項目は skipped_invalid、長すぎる項目は skipped_too_long", async () => {
  const db = newDb(); const call = client(db);
  const base = { scope: "project", scope_id: "p1", type: "work", content: "本文", created_by: "x", created_at: "2025-01-01T00:00:00" };
  const r = await importTo(call, "p2", [
    { ...base, id: "g1", scope: "global", scope_id: null },
    { ...base, id: "t1", scope: "team", scope_id: "team1" },
    { ...base, id: "bad", content: 1 },
    "文字列",
    { ...base, id: "long", content: "あ".repeat(10001) },
    { ...base, id: "ok" },
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { imported: 1, skipped_duplicate: 0, skipped_scope: 2, skipped_invalid: 2, skipped_too_long: ["long"] });
  assert.equal((db.raw.prepare("SELECT source_ref FROM memories WHERE scope_id = 'p2'").get() as any).source_ref, "ok");
});

test("取り込み: 廃止済みの同じ元の id の記憶しか無ければ、重複とみなさず入れる", async () => {
  const db = newDb(); const call = client(db);
  await seedMemories(call, "p1", ["廃止される"]);
  const file = await exportOf(call, "p1");
  await importTo(call, "p2", file);
  db.raw.prepare("UPDATE memories SET deprecated = 1 WHERE scope_id = 'p2'").run();
  const r = (await importTo(call, "p2", file)).body;
  assert.deepEqual([r.imported, r.skipped_duplicate], [1, 0]);
});

test("取り込み: 全体の管理者だけ。プロジェクトの admin・member は 403。memories が配列でなければ 422。project_id の検査", async () => {
  const db = newDb(); const call = client(db);
  const { alice } = await setupBossAndAlice(call);
  const pa = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "padmin@example.com" } })).body.api_key;
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "padmin@example.com", role: "admin" } });
  await call("POST", "/projects/p2/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
  assert.equal((await importTo(call, "p2", [], alice)).status, 403);
  assert.equal((await importTo(call, "p2", [], pa)).status, 403);
  assert.equal((await call("POST", "/projects/p2/import", { json: { memories: [] } })).status, 401);
  assert.equal((await importTo(call, "p2", "配列でない")).status, 422);
  assert.equal((await call("POST", "/projects/p2/import", { key: ADMIN_KEY, json: {} })).status, 422);
  assert.equal((await importTo(call, "p".repeat(129), [])).status, 422);
  assert.equal((await importTo(call, "p%00x", [])).status, 422);
  assert.equal((await importTo(call, "p2", [])).status, 200);
});

test("取り込み: 51 件以上でも全部入る（50 件ずつ書く）", async () => {
  const db = newDb(); const call = client(db);
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `src${i}`, scope: "project", scope_id: "p1", type: "work", content: `記憶 ${i}` }));
  assert.equal((await importTo(call, "p2", items)).body.imported, 120);
});

test("今の POST /import は、同じ id の記憶を上書きし、新しい id を作らない", async () => {
  const db = newDb(); const call = client(db);
  const item = { id: "same0001", scope: "project", scope_id: "p1", type: "work", content: "最初" };
  await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [item] } });
  assert.deepEqual((await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [{ ...item, content: "上書き" }] } })).body, { imported: 1 });
  assert.deepEqual(db.raw.prepare("SELECT id, content, source FROM memories").all().map((r: any) => ({ ...r })), [{ id: "same0001", content: "上書き", source: null }]);
});

test("GET /export: 廃止済みの記憶を含めない", async () => {
  const db = newDb(); const call = client(db);
  const [keep, old] = await seedMemories(call, "p1", ["残す記憶", "廃止する記憶"]);
  await call("PATCH", `/memory/${old}/deprecate`, { key: ADMIN_KEY, json: { deprecated: true } });
  const r = (await call("GET", "/export/p1", { key: ADMIN_KEY })).body;
  assert.equal(r.count, 1);
  assert.deepEqual(r.memories.map((m: any) => m.id), [keep]);
});

/** batch の前に hook を 1 回だけ呼ぶ DB（ほかの取り込みが割り込んだ・途中で失敗した、を作る） */
function hookedDb(db: SqliteDb, hook: (statements: { sql: string }[], call: number) => void): SqliteDb {
  let call = 0;
  const wrapped = Object.create(db) as SqliteDb;
  wrapped.batch = async (statements) => {
    call++;
    hook(statements, call);
    return db.batch(statements);
  };
  return wrapped;
}

test("取り込み: 書く直前に、ほかの取り込みが同じ元の id を入れていたら、重複として飛ばす（二重に入らない）", async () => {
  const db = newDb();
  await seedMemories(client(db), "p1", ["割り込まれる"]);
  const file = await exportOf(client(db), "p1");
  let raced = false;
  const racy = hookedDb(db, (statements) => {
    if (raced || !statements.some((s) => s.sql.includes("INSERT INTO memories"))) return;
    raced = true;
    // ほかの取り込みが先に書き終えた状態を作る（同じ取り込み先・同じ元の id・有効）
    db.raw.prepare(`INSERT INTO memories (id, scope, scope_id, type, content, source, source_ref, created_at)
      VALUES ('other0001', 'project', 'p2', 'decision', '割り込まれる', 'import', ?, '2026-01-01T00:00:00')`).run(file[0].id);
  });
  const r = (await importTo(client(racy), "p2", file)).body;
  assert.deepEqual([r.imported, r.skipped_duplicate], [0, 1]);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p2'").get() as any).n, 1);
});

test("取り込み: id が無い・空・文字列でない項目は skipped_invalid（重複を確かめられず、取り込むたびに増えるため）", async () => {
  const db = newDb(); const call = client(db);
  const base = { scope: "project", scope_id: "p1", type: "work", content: "本文" };
  const items = [{ ...base }, { ...base, id: "" }, { ...base, id: 123 }, { ...base, id: null }, { ...base, id: "ok1" }];
  for (let i = 0; i < 2; i++) {
    const r = (await importTo(call, "p2", items)).body;
    assert.equal(r.skipped_invalid, 4);
    assert.equal(r.imported, i === 0 ? 1 : 0);
  }
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p2'").get() as any).n, 1);
  // CLI 用の POST /import は今までどおり、id が無ければ作って入れる
  assert.deepEqual((await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [{ ...base }] } })).body, { imported: 1 });
});

test("取り込み: 監査ログは塊ごとに、その塊で入れた件数を書く。途中の塊で失敗しても、入った塊の記録は残る", async () => {
  const db = newDb();
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `src${i}`, scope: "project", scope_id: "p1", type: "work", content: `記憶 ${i}` }));
  const r = (await importTo(client(db), "p2", [...items, items[0], { id: "g", scope: "global", type: "work", content: "x" }])).body;
  assert.deepEqual([r.imported, r.skipped_duplicate, r.skipped_scope], [120, 1, 1]);
  const logs = () => (db.raw.prepare("SELECT details FROM audit_logs WHERE action = 'import_memories_as_new' ORDER BY rowid").all() as any[])
    .map((l) => JSON.parse(l.details));
  const all = logs();
  assert.deepEqual(all.map((d) => d.imported), [50, 50, 20]);
  assert.deepEqual(all.map((d) => d.skipped_duplicate), [0, 0, 1]);
  assert.equal(all.reduce((n, d) => n + (d.skipped_scope ?? 0), 0), 1);
  assert.ok(all.every((d) => d.project_id === "p2"));

  const db2 = newDb();
  const failing = hookedDb(db2, (_s, call) => { if (call === 2) throw new Error("途中で失敗"); });
  assert.equal((await importTo(client(failing), "p2", items)).status, 500);
  assert.equal((db2.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p2'").get() as any).n, 50);
  const logs2 = (db2.raw.prepare("SELECT details FROM audit_logs WHERE action = 'import_memories_as_new'").all() as any[]).map((l) => JSON.parse(l.details));
  assert.deepEqual(logs2.map((d) => d.imported), [50]);
});

test("取り込み: 何も入れる項目が無くても、監査ログを 1 件書く", async () => {
  const db = newDb();
  const r = (await importTo(client(db), "p2", [{ id: "g", scope: "global", type: "work", content: "x" }])).body;
  assert.equal(r.skipped_scope, 1);
  const logs = (db.raw.prepare("SELECT details FROM audit_logs WHERE action = 'import_memories_as_new'").all() as any[]).map((l) => JSON.parse(l.details));
  assert.deepEqual(logs, [{ project_id: "p2", imported: 0, skipped_duplicate: 0, skipped_scope: 1, skipped_invalid: 0, skipped_too_long: 0 }]);
});

test("GET /export: 期限切れの記憶と暫定（provisional）の記憶を含めない（取り込むと生き返る・確定の記憶になるため）", async () => {
  const db = newDb(); const call = client(db);
  const [keep, expired, provisional, future] = await seedMemories(call, "p1", ["残す", "期限切れ", "暫定", "期限はまだ先"]);
  db.raw.prepare("UPDATE memories SET expires_at = '2000-01-01T00:00:00' WHERE id = ?").run(expired);
  db.raw.prepare("UPDATE memories SET provisional = 1 WHERE id = ?").run(provisional);
  db.raw.prepare("UPDATE memories SET expires_at = '2999-01-01T00:00:00' WHERE id = ?").run(future);
  const r = (await call("GET", "/export/p1", { key: ADMIN_KEY })).body;
  assert.deepEqual(r.memories.map((m: any) => m.id).sort(), [keep, future].sort());
  assert.equal(r.count, 2);
});

test("取り込み: 同じファイルを別々のプロジェクトに取り込むと、どちらにも全件が入る（重複はプロジェクトごとに見る）", async () => {
  const db = newDb(); const call = client(db);
  await seedMemories(call, "p1", ["x1", "x2", "x3"]);
  const file = await exportOf(call, "p1");
  const toP2 = (await importTo(call, "p2", file)).body;
  assert.deepEqual([toP2.imported, toP2.skipped_duplicate], [3, 0]);
  const toP3 = (await importTo(call, "p3", file)).body;
  assert.deepEqual([toP3.imported, toP3.skipped_duplicate], [3, 0]);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM memories WHERE scope_id = 'p3' AND source = 'import'").get() as any).n, 3);
});

test("GET /memories: 期限切れの記憶は出ない（期限が先の記憶は出る）", async () => {
  const db = newDb(); const call = client(db);
  const [, expired, future] = await seedMemories(call, "p1", ["残す", "期限切れ", "期限はまだ先"]);
  db.raw.prepare("UPDATE memories SET expires_at = '2000-01-01T00:00:00' WHERE id = ?").run(expired);
  db.raw.prepare("UPDATE memories SET expires_at = '2999-01-01T00:00:00' WHERE id = ?").run(future);
  const r = (await call("GET", "/memories?scope_id=p1", { key: ADMIN_KEY })).body;
  assert.deepEqual(r.memories.map((m: any) => m.content).sort(), ["期限はまだ先", "残す"].sort());
  assert.equal(r.total, 2);
});

test("GET /memories?scope=team: team・project・global を読める人でも、team の記憶だけを返す", async () => {
  const db = newDb(); const call = client(db);
  const alice = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com", team_id: "t1" } })).body.api_key;
  await call("POST", "/projects/p1/members", { key: ADMIN_KEY, json: { user_id: "alice@example.com", role: "member" } });
  await store(call, ADMIN_KEY, { content: "mine", scope_id: "p1" });
  await store(call, ADMIN_KEY, { content: "my-team", scope: "team", scope_id: "t1" });
  await store(call, ADMIN_KEY, { content: "everyone", scope: "global", scope_id: null });
  const list = async (qs: string) => (await call("GET", `/memories${qs}`, { key: alice })).body;
  // 絞らなければ 3 つとも読める（前提）
  assert.deepEqual((await list("")).memories.map((m: any) => m.content).sort(), ["everyone", "mine", "my-team"]);
  const team = await list("?scope=team");
  assert.deepEqual(team.memories.map((m: any) => m.content), ["my-team"]);
  assert.equal(team.total, 1);
  assert.ok(team.memories.every((m: any) => m.scope === "team"));
});

test("取り込み: work と完了した todo には既定の有効期限（30 日後）を付け、未完了の todo と decision は期限なし", async () => {
  const db = newDb(); const call = client(db);
  const add = (content: string, type: string, metadata: Record<string, unknown> = {}) =>
    call("POST", "/store", { key: ADMIN_KEY, json: { content, type, scope: "project", scope_id: "p1", category: "other", tags: ["t"], metadata, headline: "テストの見出し" } });
  await add("作業の記録", "work");
  await add("終わった todo", "todo", { owner: "bob@example.com", status: "done" });
  await add("未完了の todo", "todo", { owner: "bob@example.com", status: "pending" });
  await add("決めたこと", "decision");
  const file = await exportOf(call, "p1");
  assert.equal(file.length, 4);
  const lo = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19);
  const r = (await importTo(call, "p2", file)).body;
  const hi = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19);
  assert.equal(r.imported, 4);
  const expiry = (content: string) => (db.raw.prepare("SELECT expires_at FROM memories WHERE scope_id = 'p2' AND content = ?").get(content) as any).expires_at;
  for (const content of ["作業の記録", "終わった todo"]) {
    const e = expiry(content);
    assert.notEqual(e, null, content);
    assert.ok(e.slice(0, 19) >= lo && e.slice(0, 19) <= hi, `${content}: ${e}`);
  }
  assert.equal(expiry("未完了の todo"), null);
  assert.equal(expiry("決めたこと"), null);
});
