// アプリ本体を、メモリ上の SQLite で動かして確かめる（HTTP サーバーも Docker も要らない）。
// 認証・権限、同時の書き込みのやり直し、マイグレーション、DB の差し込み口の決まりを見る。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { hashApiKey } from "../src/core/auth-hash";
import { applyMigrations, backfillDerivedColumns } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";
import { DbError, guard } from "../src/db/types";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";
const ADMIN_KEY = "admin-key-for-test";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

async function addUser(db: SqliteDb, id: string, opts: { role?: string; team?: string; projects?: Record<string, string> } = {}): Promise<string> {
  const key = `key-${id}`;
  if (opts.team) db.raw.prepare("INSERT OR IGNORE INTO teams (id, name, created_at) VALUES (?, ?, ?)").run(opts.team, opts.team, "2026-01-01T00:00:00");
  db.raw.prepare("INSERT INTO users (id, team_id, api_key_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, opts.team ?? null, await hashApiKey(key), opts.role ?? "member", "2026-01-01T00:00:00");
  for (const [project, role] of Object.entries(opts.projects ?? {})) {
    db.raw.prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)").run(project, id, role, "2026-01-01T00:00:00");
  }
  return key;
}

function client(db: SqliteDb, env: Partial<Bindings> = {}) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "true", ADMIN_API_KEY: ADMIN_KEY, RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, opts: { key?: string; bearer?: string; json?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.key) headers["X-API-Key"] = opts.key;
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

const entry = (project: string, content: string, extra: Record<string, unknown> = {}) => ({ content, scope: "project", scope_id: project, ...extra });

test("認証: キーなしは 401、誤ったキーは 401、管理者キーと利用者のキーは通る（X-API-Key と Bearer）", async () => {
  const db = newDb();
  const key = await addUser(db, "alice", { projects: { p1: "member" } });
  const call = client(db);
  assert.deepEqual(await call("GET", "/search?query=x"), { status: 401, body: { detail: "API key required" } });
  assert.deepEqual(await call("GET", "/search?query=x", { key: "wrong" }), { status: 401, body: { detail: "Invalid API key" } });
  assert.equal((await call("GET", "/search?query=x", { key: ADMIN_KEY })).status, 200);
  assert.equal((await call("GET", "/search?query=x", { key })).status, 200);
  assert.equal((await call("GET", "/search?query=x", { bearer: key })).status, 200);
  assert.equal((await call("GET", "/health")).status, 200, "/health は認証なしで応答する");
});

test("認証なしの設定では、キーなしの呼び出しは管理者（anonymous）として扱う", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const stored = await call("POST", "/store", { json: entry("any-project", "誰でも書ける") });
  assert.equal(stored.status, 200);
  assert.equal((await call("GET", `/memory/${stored.body.id}`)).body.created_by, "anonymous");
  // キーを送ったら、認証なしの設定でもそのキーで確かめる
  assert.equal((await call("GET", "/search?query=x", { key: "wrong" })).status, 401);
});

test("権限: メンバーでないプロジェクトには書けない・読めない・検索に出ない・注入を取れない", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const bob = await addUser(db, "bob", { projects: { p2: "member" } });
  const call = client(db);
  const mine = await call("POST", "/store", { key: alice, json: entry("p1", "アリスの秘密の設計") });
  assert.equal(mine.status, 200);
  assert.deepEqual(await call("POST", "/store", { key: bob, json: entry("p1", "x") }), { status: 403, body: { detail: "No write access to this project" } });
  assert.deepEqual(await call("GET", `/memory/${mine.body.id}`, { key: bob }), { status: 404, body: { detail: "Memory not found" } });
  assert.equal((await call("GET", `/memory/${mine.body.id}`, { key: alice })).status, 200);
  const search = (key: string, extra = "") => call("GET", `/search?query=${encodeURIComponent("秘密の設計")}&fallback=false${extra}`, { key });
  assert.equal((await search(alice)).body.count, 1);
  assert.equal((await search(bob)).body.count, 0);
  assert.equal((await search(bob, "&scope_id=p1")).body.count, 0, "scope_id を指定しても読めない");
  assert.equal((await search(ADMIN_KEY)).body.count, 1);
  assert.deepEqual(await call("GET", "/context/p1?query=x", { key: bob }), { status: 403, body: { detail: "No access to this project" } });
  assert.equal((await call("GET", "/context/p1?query=x", { key: alice })).status, 200);
});

test("権限: 閲覧だけのメンバー（viewer）はプロジェクトに書けないが読める。全体共有にも書けない", async () => {
  const db = newDb();
  const writer = await addUser(db, "writer", { projects: { p1: "member" } });
  const viewer = await addUser(db, "viewer", { role: "viewer", projects: { p1: "viewer" } });
  const call = client(db);
  const stored = await call("POST", "/store", { key: writer, json: entry("p1", "読める記憶") });
  assert.equal((await call("POST", "/store", { key: viewer, json: entry("p1", "x") })).status, 403);
  assert.equal((await call("GET", `/memory/${stored.body.id}`, { key: viewer })).status, 200);
  assert.deepEqual(await call("POST", "/store", { key: viewer, json: { content: "x", scope: "global" } }),
    { status: 403, body: { detail: "Viewers cannot write shared memories" } });
  assert.equal((await call("POST", "/store", { key: writer, json: { content: "全体共有", scope: "global" } })).status, 200);
});

test("権限: チームの記憶は自分のチームにだけ書け、ほかのチームの人には読めない。注入の team_knowledge に入る", async () => {
  const db = newDb();
  const a = await addUser(db, "a", { team: "team-a", projects: { p1: "member" } });
  const b = await addUser(db, "b", { team: "team-b", projects: { p1: "member" } });
  const loner = await addUser(db, "loner");
  const call = client(db);
  const stored = await call("POST", "/store", { key: a, json: { content: "チーム A の決まり。デプロイは金曜にしない", scope: "team", type: "knowledge" } });
  assert.equal(stored.status, 200);
  assert.equal(stored.body.scope_id, "team-a", "scope_id を省くと自分のチームになる");
  assert.deepEqual(await call("POST", "/store", { key: a, json: { content: "x", scope: "team", scope_id: "team-b" } }),
    { status: 403, body: { detail: "No write access to this team" } });
  assert.deepEqual(await call("POST", "/store", { key: loner, json: { content: "x", scope: "team" } }), { status: 400, body: { detail: "team scope requires scope_id" } });
  assert.equal((await call("POST", "/store", { key: loner, json: { content: "x", scope: "team", scope_id: "team-a" } })).status, 403);
  assert.equal((await call("GET", `/memory/${stored.body.id}`, { key: b })).status, 404);
  const context = (key: string) => call("GET", `/context/p1?query=${encodeURIComponent("デプロイ")}`, { key });
  assert.equal((await context(a)).body.team_knowledge.length, 1);
  assert.equal((await context(b)).body.team_knowledge.length, 0);
});

test("権限: 同じ key の記憶は、作成者（と管理者）だけが上書きできる。他人の記憶は supersedes で廃止できない", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const bob = await addUser(db, "bob", { projects: { p1: "member" } });
  const call = client(db);
  const first = await call("POST", "/store", { key: alice, json: entry("p1", "アリスの記憶", { key: "k" }) });
  assert.deepEqual(await call("POST", "/store", { key: bob, json: entry("p1", "上書きしたい", { key: "k" }) }), { status: 403, body: { detail: "Cannot edit others' memories" } });
  const replace = await call("POST", "/store", { key: bob, json: entry("p1", "置き換えたい", { supersedes: [first.body.id, "no-such", first.body.id] }) });
  assert.equal(replace.status, 200);
  assert.deepEqual(replace.body.superseded_ids, []);
  assert.deepEqual(replace.body.skipped_supersedes, [{ id: first.body.id, reason: "permission_denied" }, { id: "no-such", reason: "not_found" }]);
  const byAdmin = await call("POST", "/store", { key: ADMIN_KEY, json: entry("p1", "管理者が上書き", { key: "k" }) });
  assert.deepEqual([byAdmin.body.created, byAdmin.body.revision, byAdmin.body.id], [false, 2, first.body.id]);
});

test("todo の owner は、利用者の ID で補う（管理者・認証なしでは補えず、警告を返す）", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const call = client(db);
  const mine = await call("POST", "/store", { key: alice, json: entry("p1", "やること", { type: "todo" }) });
  assert.deepEqual(mine.body.warnings, []);
  const saved = (await call("GET", `/memory/${mine.body.id}`, { key: alice })).body;
  assert.deepEqual([saved.metadata, saved.expires_at], [{ owner: "alice", status: "pending" }, null]);
  const byAdmin = await call("POST", "/store", { key: ADMIN_KEY, json: entry("p1", "やること", { type: "todo" }) });
  assert.equal(byAdmin.body.warnings.length, 1);
  assert.match(byAdmin.body.warnings[0], /metadata\.owner が未指定/);
});

test("同じ key への同時の保存は、1 件の記憶になり、版と履歴が欠けない", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const results = await Promise.all(Array.from({ length: 3 }, (_, i) => call("POST", "/store", { json: entry("race", `同時の保存 ${i}`, { key: "same" }) })));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1, "同じ記憶になる");
  assert.deepEqual(results.map((r) => r.body.revision).sort(), [1, 2, 3]);
  assert.equal(results.filter((r) => r.body.created).length, 1);
  const count = (sql: string) => (db.raw.prepare(sql).get() as { n: number }).n;
  assert.equal(count("SELECT COUNT(*) AS n FROM memories WHERE scope_id = 'race'"), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM memory_revisions"), 2, "前の版が 2 つ残る");
  assert.equal(count("SELECT COUNT(*) AS n FROM audit_logs"), 3, "監査ログは成功した書き込みの数だけ残る");
  assert.equal(count("SELECT COUNT(*) AS n FROM _guard"), 0);
});

test("やり直しても重なり続ける書き込みは 409 になり、何も書かれない", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  // 記憶を読んだ直後に、毎回ほかの書き込みが版を進める状況を作る
  const first = await call("POST", "/store", { json: entry("stuck", "最初", { key: "k" }) });
  const realBatch = db.batch.bind(db);
  let attempts = 0;
  db.batch = async (statements) => {
    attempts++;
    db.raw.prepare("UPDATE memories SET revision = revision + 1 WHERE id = ?").run(first.body.id);
    return realBatch(statements);
  };
  const result = await call("POST", "/store", { json: entry("stuck", "上書き", { key: "k" }) });
  db.batch = realBatch;
  assert.deepEqual([result.status, attempts], [409, 3]);
  assert.equal((db.raw.prepare("SELECT content FROM memories WHERE id = ?").get(first.body.id) as { content: string }).content, "最初");
  assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n, 0);
});

test("DB の差し込み口: 条件の確認の失敗・一意の索引の違反を種類で見分け、batch は全部取り消す", async () => {
  const db = newDb();
  const insert = (id: string) => ({ sql: "INSERT INTO memories (id, scope, type, content, created_at) VALUES (?, 'global', 'work', 'x', '2026-01-01')", params: [id] });
  await db.batch([insert("a")]);
  await assert.rejects(db.batch([insert("b"), guard("id = ? AND revision = ?", ["a", 99])]), (e: unknown) => e instanceof DbError && e.kind === "guard");
  await assert.rejects(db.batch([insert("c"), insert("a")]), (e: unknown) => e instanceof DbError && e.kind === "unique");
  await assert.rejects(db.all("SELECT * FROM no_such_table"), (e: unknown) => e instanceof DbError && e.kind === "other");
  assert.deepEqual((await db.all<{ id: string }>("SELECT id FROM memories ORDER BY id")).map((r) => r.id), ["a"], "失敗した batch の書き込みは残らない");
  await db.batch([insert("d"), guard("id = ? AND revision = ?", ["a", 1])]);
  assert.equal((await db.all("SELECT id FROM memories")).length, 2);
  await assert.rejects(db.all("SELECT ?", [undefined]), /undefined/);
  assert.deepEqual((await db.all("SELECT ? AS t, ? AS f", [true, false])).map((r) => ({ ...r })), [{ t: 1, f: 0 }]);
});

test("マイグレーション: 2 回当てても同じ。Python 版が作った DB（検索用の列なし）に当てると、列を足して埋める", async () => {
  const db = new SqliteDb(":memory:");
  // Python 版の init_db が作る memories 表（検索用の列が無い）と、そこに入っている記憶
  db.execScript(`CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, type TEXT NOT NULL, content TEXT NOT NULL, summary TEXT,
      importance REAL DEFAULT 0.5, metadata TEXT, category TEXT, tags TEXT, created_by TEXT, created_at TEXT NOT NULL, expires_at TEXT,
      access_count INTEGER DEFAULT 0, last_accessed_at TEXT, deprecated BOOLEAN DEFAULT FALSE, superseded_by TEXT, source TEXT, session_id TEXT,
      source_ref TEXT, provisional INTEGER DEFAULT 0, revision INTEGER DEFAULT 1, memory_key TEXT, summary_source TEXT, review_flag TEXT,
      review_reason TEXT, review_flagged_at TEXT, review_checked_at TEXT);
    INSERT INTO memories (id, scope, scope_id, type, content, tags, created_at, metadata) VALUES
      ('old1', 'project', 'legacy', 'decision', 'ＪＷＴ で認証する', '["Auth", "jwt"]', '2026-01-01T00:00:00', '{"a": "\\u65e5\\u672c"}'),
      ('old2', 'project', 'legacy', 'work', 'タグが壊れた行', 'not json', '2026-01-02T00:00:00', NULL);`);
  assert.deepEqual(applyMigrations(db, MIGRATIONS), ["0001_initial.sql", "0002_derived_columns.sql"]);
  assert.deepEqual(applyMigrations(db, MIGRATIONS), []);
  const call = client(db, { REQUIRE_AUTH: "false" });
  assert.equal((await call("GET", "/health")).body.underived_memories, 2);
  assert.equal(backfillDerivedColumns(db), 2);
  assert.equal(backfillDerivedColumns(db), 0);
  assert.equal((await call("GET", "/health")).body.underived_memories, 0);
  const row = db.raw.prepare("SELECT tokens, content_norm, tags_norm FROM memories WHERE id = 'old1'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { tokens: row.tokens, content_norm: "jwt で認証する", tags_norm: "auth jwt" });
  assert.ok((row.tokens as number) > 0);
  // 埋めた後は、既存の記憶が検索に当たる（全角の英字・大文字のタグも正規化して当たる）
  const found = await call("GET", `/search?query=jwt&scope_id=legacy&fallback=false`);
  assert.deepEqual(found.body.memories.map((m: any) => [m.id, m.metadata]), [["old1", { a: "日本" }]]);
});

test("入口の形: 無い経路は 404、想定外の失敗は 500（中身を漏らさない）", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  assert.deepEqual(await call("GET", "/no-such"), { status: 404, body: { detail: "Not Found" } });
  db.execScript("DROP TABLE audit_logs");
  const failed = await call("POST", "/store", { json: entry("p", "監査ログが書けない") });
  assert.deepEqual(failed, { status: 500, body: "Internal Server Error" });
  assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 0, "監査ログが書けなければ、記憶も書かれない");
});

test("回数制限（Docker 版）: 上限を超えた保存は 429", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "2", RATE_LIMIT_WINDOW: "60", CLIENT_IP_HEADER: "x-test-ip" });
  const post = () => call("POST", "/store", { json: entry("rate", "x"), headers: { "x-test-ip": "10.0.0.1" } });
  assert.deepEqual([(await post()).status, (await post()).status, (await post()).status], [200, 200, 429]);
});
