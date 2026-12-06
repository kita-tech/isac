// 管理・取り込み・自動整理の監査を、メモリ上の SQLite で確かめる。
// Python 版との応答の一致は、書き直しの間に突き合わせのテストで確かめた（docs/DESIGN_memory_service_ts.md §17・§18）。ここでは、突き合わせでは見られなかったもの
// （API キーの保存のしかた、形の合わない取り込み、無作為の抜き取り、外部キーを確かめないこと）を見る。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { hashApiKey } from "../src/core/auth-hash";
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
  return async (method: string, path: string, opts: { key?: string; json?: unknown; actor?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.key) headers["X-API-Key"] = opts.key;
    if (opts.actor) headers["X-ISAC-Actor"] = opts.actor;
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

const entry = (project: string, content: string, extra: Record<string, unknown> = {}) => ({ content, type: "knowledge", scope: "project", scope_id: project, headline: "テストの見出し", ...extra });
const count = (db: SqliteDb, sql: string) => (db.raw.prepare(sql).get() as { n: number }).n;

test("利用者の作成: API キーは応答でだけ返し、DB にはハッシュだけを置く。再発行すると古いキーは使えない", async () => {
  const db = newDb();
  const call = client(db);
  const created = await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com" } });
  assert.equal(created.status, 200);
  const key: string = created.body.api_key;
  assert.match(key, /^isac_[A-Za-z0-9_-]{43}$/, "32 バイトの乱数の URL 用 Base64（Python 版と同じ形）");
  const row = db.raw.prepare("SELECT api_key_hash, role, team_id FROM users WHERE id = 'alice@example.com'").get() as { api_key_hash: string; role: string; team_id: string | null };
  assert.deepEqual([row.api_key_hash, row.role, row.team_id], [await hashApiKey(key), "member", null]);
  assert.ok(!JSON.stringify(db.raw.prepare("SELECT * FROM users").all()).includes(key), "キーそのものは DB に無い");
  assert.ok(!JSON.stringify(db.raw.prepare("SELECT * FROM audit_logs").all()).includes(key), "監査ログにも無い");
  assert.ok(!JSON.stringify((await call("GET", "/admin/users", { key: ADMIN_KEY })).body).includes("api_key"), "一覧にハッシュを出さない");
  assert.equal((await call("GET", "/projects", { key })).status, 200);

  const again = await call("POST", "/admin/users/alice@example.com/regenerate-key", { key: ADMIN_KEY });
  assert.notEqual(again.body.api_key, key);
  assert.equal((await call("GET", "/projects", { key })).status, 401);
  assert.equal((await call("GET", "/projects", { key: again.body.api_key })).status, 200);
  assert.deepEqual((db.raw.prepare("SELECT action, resource_id, user_id FROM audit_logs ORDER BY created_at").all() as any[]).map((r) => [r.action, r.resource_id, r.user_id]),
    [["create_user", "alice@example.com", "admin"], ["regenerate_api_key", "alice@example.com", "admin"]]);
  // 重複は 409 で、監査ログも増えない
  assert.equal((await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "alice@example.com" } })).status, 409);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs"), 2);
  assert.equal((await call("POST", "/admin/users/nobody/regenerate-key", { key: ADMIN_KEY })).status, 404);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs"), 2);

  // 監査ログの id が既存と重なっても、「既にある」とは答えない（id を作り直して入れる）
  const realUuid = crypto.randomUUID.bind(crypto);
  const taken = (db.raw.prepare("SELECT id FROM audit_logs LIMIT 1").get() as { id: string }).id;
  let calls = 0;
  crypto.randomUUID = () => (calls++ === 0 ? `${taken}-0000-4000-8000-000000000000` : realUuid()) as ReturnType<typeof realUuid>;
  const team = await call("POST", "/admin/teams", { key: ADMIN_KEY, json: { id: "t1", name: "チーム" } });
  crypto.randomUUID = realUuid;
  assert.deepEqual([team.status, calls >= 2, count(db, "SELECT COUNT(*) AS n FROM teams"), count(db, "SELECT COUNT(*) AS n FROM audit_logs")], [200, true, 1, 3]);
  assert.equal((await call("POST", "/admin/teams", { key: ADMIN_KEY, json: { id: "t1", name: "x" } })).status, 409);
});

test("外部キーは確かめない（Python 版と同じ）: 無いチームの利用者も、無い利用者のメンバーも作れる。Python 版が作った DB（REFERENCES つき）でも同じ", async () => {
  for (const legacy of [false, true]) {
    const db = new SqliteDb(":memory:");
    if (legacy) {
      db.raw.exec(`CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE users (id TEXT PRIMARY KEY, team_id TEXT REFERENCES teams(id), api_key_hash TEXT UNIQUE, role TEXT DEFAULT 'member', created_at TEXT NOT NULL, last_accessed_at TEXT);
        CREATE TABLE project_members (project_id TEXT NOT NULL, user_id TEXT REFERENCES users(id), role TEXT DEFAULT 'member', created_at TEXT NOT NULL, PRIMARY KEY (project_id, user_id));`);
    }
    applyMigrations(db, MIGRATIONS);
    const call = client(db);
    assert.equal((await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "u@example.com", team_id: "no-such-team" } })).status, 200, `legacy=${legacy}`);
    assert.equal((await call("POST", "/projects/p/members", { key: ADMIN_KEY, json: { user_id: "ghost" } })).status, 200, `legacy=${legacy}`);
    // 利用者の表に無いメンバーは、一覧（利用者と結合する）には出ない
    assert.deepEqual((await call("GET", "/projects/p/members", { key: ADMIN_KEY })).body, { project_id: "p", members: [] });
  }
});

test("取り込み: 形の合わない項目は飛ばし、残りを入れる。入れた記憶は検索に当たる（検索用の列を作る）。管理者だけ", async () => {
  const db = newDb();
  const call = client(db);
  const member = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id: "m@example.com" } })).body.api_key;
  assert.equal((await call("POST", "/import", { key: member, json: { memories: [] } })).status, 403);

  const good = { id: "keep0001", scope: "project", scope_id: "p", type: "decision", content: "インポートした決定", importance: 0.9, tags: ["imported"], metadata: { a: 1 }, created_by: "someone", created_at: "2025-01-02T03:04:05" };
  const bad = [
    "文字列", null, 42, ["配列"],
    { ...good, id: "bad00001", content: 5 },
    { ...good, id: "bad00002", type: "unknown" },
    { ...good, id: "bad00003", scope: "everyone" },
    { ...good, id: "bad00004", tags: "[壊れた JSON" },
    { ...good, id: "bad00005", tags: [1, 2] },
    { ...good, id: "bad00006", metadata: [] },
    { ...good, id: "bad00007", importance: "高い" },
    { ...good, id: "bad00008", category: "no-such-category" },
    { ...good, id: 12345 },
    { ...good, id: "bad00010", created_at: null },
  ];
  const result = await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [...bad.slice(0, 6), good, ...bad.slice(6), { content: "最小", scope_id: "p" }] } });
  assert.deepEqual(result, { status: 200, body: { imported: 2 } });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memories"), 2);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memories WHERE content_norm IS NULL OR tokens IS NULL"), 0);
  const kept = (await call("GET", "/memory/keep0001", { key: ADMIN_KEY })).body;
  assert.deepEqual([kept.type, kept.importance, kept.tags, kept.metadata, kept.created_by, kept.created_at, kept.expires_at, kept.revision],
    ["decision", 0.9, ["imported"], { a: 1 }, "someone", "2025-01-02T03:04:05", null, 1]);
  const found = async (query: string) => (await call("GET", `/search?query=${encodeURIComponent(query)}&scope_id=p&fallback=false`, { key: ADMIN_KEY })).body.memories.map((m: any) => m.content);
  assert.deepEqual([await found("インポート"), await found("imported"), await found("最小")], [["インポートした決定"], ["インポートした決定"], ["最小"]]);
  const minimal = db.raw.prepare("SELECT type, scope, importance, tags, metadata, created_by, expires_at FROM memories WHERE content = '最小'").get() as any;
  assert.deepEqual([minimal.type, minimal.scope, minimal.importance, minimal.tags, minimal.metadata, minimal.created_by, minimal.expires_at !== null], ["work", "project", 0.5, "[]", "{}", "admin", true]);

  // 同じ id は置き換える。本文を変えたら、検索用の列も変わる
  assert.deepEqual((await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [{ ...good, content: "リプレースした決定" }] } })).body, { imported: 1 });
  assert.deepEqual([await found("インポート"), await found("リプレース")], [[], ["リプレースした決定"]]);
  assert.equal((await call("POST", "/import", { key: ADMIN_KEY, json: { memories: "配列でない" } })).status, 422);
  assert.deepEqual((db.raw.prepare("SELECT details FROM audit_logs WHERE action = 'import_memories' ORDER BY created_at").all() as any[]).map((r) => JSON.parse(r.details)),
    [{ imported_count: 2 }, { imported_count: 1 }]);
});

test("取り込み: 件数が多くても、分けて書いて全部入る", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const memories = Array.from({ length: 173 }, (_, i) => ({ id: `big${String(i).padStart(5, "0")}`, content: `記憶 ${i}`, scope_id: "p", type: "knowledge" }));
  assert.deepEqual((await call("POST", "/import", { json: { memories } })).body, { imported: 173 });
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memories"), 173);
  const exported = (await call("GET", "/export/p")).body;
  assert.deepEqual([exported.count, exported.memories.length], [173, 173]);
});

test("自動の変更の抜き取り: 無作為に n 件。監査した変更は次から出ない。読めないプロジェクトの変更は出ない", async () => {
  const db = newDb();
  const call = client(db);
  const key = async (id: string, project: string) => {
    const k = (await call("POST", "/admin/users", { key: ADMIN_KEY, json: { id } })).body.api_key;
    await call("POST", `/projects/${project}/members`, { key: ADMIN_KEY, json: { user_id: id } });
    return k;
  };
  const alice = await key("alice@example.com", "p1");
  const bob = await key("bob@example.com", "p2");
  for (let i = 0; i < 12; i++) assert.equal((await call("POST", "/store", { key: alice, actor: "auto", json: entry("p1", `記憶 ${i}`) })).status, 200);
  const q = "since=2020-01-01T00:00:00&actor=auto&kind=stored";
  assert.equal((await call("GET", `/auto-changes/sample?${q}&n=50`, { key: bob })).body.count, 0);
  const seen = new Set<string>();
  for (let round = 0; round < 30; round++) {
    const picked = (await call("GET", `/auto-changes/sample?${q}&n=3`, { key: alice })).body;
    assert.deepEqual([picked.count, picked.remaining_unaudited], [3, 9]);
    assert.equal(new Set(picked.changes.map((ch: any) => ch.change_id)).size, 3, "同じ変更を 2 回選ばない");
    for (const ch of picked.changes) {
      seen.add(ch.change_id);
      assert.match(ch.memory.content, /^記憶 \d+$/);
      assert.ok(!("related" in ch), "関係する記憶が無ければ related の項目は無い");
    }
  }
  assert.ok(seen.size > 6, `30 回の抜き取りで出た変更の種類: ${seen.size}（毎回同じ 3 件ではない）`);
  const first = [...seen][0];
  assert.equal((await call("POST", "/auto-changes/audit?actor=auto", { key: bob, json: { change_id: first, verdict: "correct" } })).status, 404, "読めない変更は監査できない");
  assert.equal((await call("POST", "/auto-changes/audit?actor=auto", { key: alice, json: { change_id: first, verdict: "wrong", note: "誤り" } })).status, 200);
  const rest = (await call("GET", `/auto-changes/sample?${q}&n=50`, { key: alice })).body;
  assert.deepEqual([rest.count, rest.remaining_unaudited, rest.changes.some((ch: any) => ch.change_id === first)], [11, 0, false]);
  assert.deepEqual((await call("GET", "/auto-changes/audit-stats", { key: alice })).body,
    { audited: 1, correct: 0, wrong: 1, error_rate: 1, by_kind: { stored: { correct: 0, wrong: 1, error_rate: 1 } } });
  assert.deepEqual(db.raw.prepare("SELECT kind, verdict, note, audited_by FROM auto_change_audits").all().map((r) => ({ ...r })), [{ kind: "stored", verdict: "wrong", note: "誤り", audited_by: "alice@example.com" }]);
});

test("期限切れの掃除: 期限の切れた記憶だけを消し、件数を監査ログに残す。認証なしの一覧（/categories）は鍵なしで読める", async () => {
  const db = newDb();
  const call = client(db);
  for (const [content, expires] of [["切れた 1", "2020-01-01T00:00:00"], ["切れた 2", "2021-01-01T00:00:00"], ["先の期限", "2999-01-01T00:00:00"]]) {
    await call("POST", "/store", { key: ADMIN_KEY, json: entry("p", content, { type: "work", expires_at: expires }) });
  }
  await call("POST", "/store", { key: ADMIN_KEY, json: entry("p", "期限なし") });
  assert.deepEqual((await call("POST", "/cleanup", { key: ADMIN_KEY })).body, { deleted: 2 });
  assert.deepEqual((db.raw.prepare("SELECT content FROM memories ORDER BY content").all() as any[]).map((r) => r.content), ["先の期限", "期限なし"]);
  assert.deepEqual(JSON.parse((db.raw.prepare("SELECT details FROM audit_logs WHERE action = 'cleanup_expired'").get() as any).details), { deleted_count: 2 });
  assert.deepEqual((await call("POST", "/cleanup", { key: ADMIN_KEY })).body, { deleted: 0 });
  assert.equal((await call("POST", "/cleanup")).status, 401);
  const categories = await call("GET", "/categories");
  assert.equal(categories.status, 200);
  assert.ok(categories.body.categories.includes("operations"));
});

test("利用者の作成: ID はメールアドレスの形だけ。前後の空白を除き小文字にそろえる", async () => {
  const call = client(newDb());
  const post = (id: unknown) => call("POST", "/admin/users", { key: ADMIN_KEY, json: { id } });
  const ok = await post(" Alice@Example.COM ");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user_id, "alice@example.com");
  assert.equal((await post("alice@example.com")).status, 409, "大文字違いは同じ利用者");
  assert.equal((await post("a.b+tag@sub.example.co.jp")).body.user_id, "a.b+tag@sub.example.co.jp");
  for (const bad of ["alice", "alice@", "@example.com", "alice@example", "alice@.com", "alice@example.", "alice@ex..com",
                     "a@b@example.com", "bob @example.com", "", "   ", "admin", "anonymous",
                     "a/b@example.com", "a\\b@example.com", "alice@exa/mple.com", "alice\u200b@example.com", "a\u0001b@example.com"]) {
    const r = await post(bad);
    assert.equal(r.status, 422, bad);
    assert.equal(r.body.detail[0].msg, "ID はメールアドレスの形（例: alice@example.com）で指定する", bad);
    assert.deepEqual(r.body.detail[0].loc, ["body", "id"], bad);
  }
  const local = (n: number) => "a".repeat(n - "@example.com".length) + "@example.com";
  assert.equal((await post(local(128))).status, 200);
  assert.equal((await post(local(129))).status, 422);
  assert.equal((await post("İ" + local(127))).status, 422, "小文字にして 129 文字になる");
});

test("非メールの ID の既存ユーザーは、メンバーへの追加・編集・キーの再発行・削除ができる", async () => {
  const db = newDb();
  const call = client(db);
  db.raw.prepare("INSERT INTO users (id, team_id, api_key_hash, role, created_at) VALUES (?, NULL, ?, 'member', ?)")
    .run("legacy", await hashApiKey("key-legacy"), "2026-01-01T00:00:00");
  assert.equal((await call("GET", "/projects", { key: "key-legacy" })).status, 200);
  assert.equal((await call("POST", "/projects/p/members", { key: ADMIN_KEY, json: { user_id: "legacy" } })).status, 200);
  assert.equal((await call("PATCH", "/admin/users/legacy", { key: ADMIN_KEY, json: { role: "viewer" } })).status, 200);
  const regen = await call("POST", "/admin/users/legacy/regenerate-key", { key: ADMIN_KEY });
  assert.equal(regen.status, 200);
  assert.equal((await call("GET", "/projects", { key: regen.body.api_key })).status, 200);
  assert.equal((await call("DELETE", "/admin/users/legacy", { key: ADMIN_KEY })).status, 200);
});
