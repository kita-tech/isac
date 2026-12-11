// アプリ本体を、メモリ上の SQLite で動かして確かめる（HTTP サーバーも Docker も要らない）。
// 認証・権限、同時の書き込みのやり直し、マイグレーション、DB の差し込み口の決まりを見る。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { sameSecret } from "../src/core/auth";
import { hashApiKey } from "../src/core/auth-hash";
import { countTokens } from "../src/core/tokens";
import { applyMigrations, backfillDerivedColumns } from "../src/db/migrate";
import { flagAgedMemories, resetAgedCheckForTest } from "../src/routes/context";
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
  return async (method: string, path: string, opts: { key?: string; bearer?: string; json?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.key) headers["X-API-Key"] = opts.key;
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    // 文字列のまま渡すと Request が Content-Type: text/plain を付けるので、バイト列で渡す
    const payload = opts.raw !== undefined ? new TextEncoder().encode(opts.raw) : opts.json === undefined ? undefined : JSON.stringify(opts.json);
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: payload }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    if (opts.headers?.["x-want-headers"]) return { status: response.status, body, location: response.headers.get("Location"), allow: response.headers.get("Allow") };
    return { status: response.status, body };
  };
}

const entry = (project: string, content: string, extra: Record<string, unknown> = {}) => ({ content, scope: "project", scope_id: project, headline: "テストの見出し", scenes: ["build"], ...extra });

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
  assert.deepEqual(await call("POST", "/store", { key: viewer, json: { headline: "テストの見出し", content: "x", scope: "global" } }),
    { status: 403, body: { detail: "Viewers cannot write shared memories" } });
  assert.equal((await call("POST", "/store", { key: writer, json: { headline: "テストの見出し", content: "全体共有", scope: "global" } })).status, 200);
});

test("権限: チームの記憶は自分のチームにだけ書け、ほかのチームの人には読めない。注入の team_knowledge に入る", async () => {
  const db = newDb();
  const a = await addUser(db, "a", { team: "team-a", projects: { p1: "member" } });
  const b = await addUser(db, "b", { team: "team-b", projects: { p1: "member" } });
  const loner = await addUser(db, "loner");
  const call = client(db);
  const stored = await call("POST", "/store", { key: a, json: { headline: "テストの見出し", content: "チーム A の決まり。デプロイは金曜にしない", scope: "team", type: "knowledge" } });
  assert.equal(stored.status, 200);
  assert.equal(stored.body.scope_id, "team-a", "scope_id を省くと自分のチームになる");
  assert.deepEqual(await call("POST", "/store", { key: a, json: { headline: "テストの見出し", content: "x", scope: "team", scope_id: "team-b" } }),
    { status: 403, body: { detail: "No write access to this team" } });
  assert.deepEqual(await call("POST", "/store", { key: loner, json: { headline: "テストの見出し", content: "x", scope: "team" } }), { status: 400, body: { detail: "team scope requires scope_id" } });
  assert.equal((await call("POST", "/store", { key: loner, json: { headline: "テストの見出し", content: "x", scope: "team", scope_id: "team-a" } })).status, 403);
  assert.equal((await call("GET", `/memory/${stored.body.id}`, { key: b })).status, 404);
  const context = (key: string) => call("GET", `/context/p1?query=${encodeURIComponent("デプロイ")}`, { key });
  assert.equal((await context(a)).body.team_knowledge.length, 1);
  assert.equal((await context(b)).body.team_knowledge.length, 0);
  // 検索でも同じ（チームに属する利用者は、読める範囲の条件に bind が 2 つ入る）
  const found = async (key: string) => (await call("GET", `/search?query=${encodeURIComponent("デプロイ")}&fallback=false`, { key })).body.memories.map((m: any) => m.id);
  assert.deepEqual([await found(a), await found(b), await found(loner)], [[stored.body.id], [], []]);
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
  const classified = { category: "process", tags: ["todo-test"] };
  const mine = await call("POST", "/store", { key: alice, json: entry("p1", "やること", { type: "todo", ...classified }) });
  assert.deepEqual(mine.body.warnings, []);
  const saved = (await call("GET", `/memory/${mine.body.id}`, { key: alice })).body;
  assert.deepEqual([saved.metadata, saved.expires_at], [{ owner: "alice", status: "pending" }, null]);
  const byAdmin = await call("POST", "/store", { key: ADMIN_KEY, json: entry("p1", "やること", { type: "todo", ...classified }) });
  assert.equal(byAdmin.body.warnings.length, 1);
  assert.match(byAdmin.body.warnings[0], /metadata\.owner が未指定/);
});

test("category・tags を指定しない保存は、本文からの推定で決めたことを警告で知らせる（保存はする）", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const call = client(db);
  const store = async (content: string, extra: Record<string, unknown> = {}) =>
    (await call("POST", "/store", { key: alice, json: entry("p1", content, extra) })).body;

  // 両方を指定すれば警告は無く、指定のまま保存する（本文に別の分類の語があっても足さない）
  const both = await store("設計書の API を docker で確かめるテスト", { category: "test", tags: ["coverage"] });
  assert.deepEqual([both.warnings, both.category, both.tags], [[], "test", ["coverage"]]);

  // 両方を省くと、推定した値を入れた警告が 1 件ずつ出る（本文に出てくるだけの語で決まる）
  const neither = await store("設計書の API を docker で確かめるテスト");
  assert.deepEqual([neither.category, neither.tags], ["api", ["api", "docker"]]);
  assert.equal(neither.warnings.length, 2);
  assert.match(neither.warnings[0], /^category が未指定のため、本文の語やファイルパスから推定しました（api）。/);
  assert.match(neither.warnings[1], /^tags が未指定のため、本文の語やファイル名から拾いました（api, docker）。/);

  // 推定でも決まらなければ、空のままであることを知らせる
  const nothing = await store("買い物に行く");
  assert.deepEqual([nothing.category, nothing.tags], [null, []]);
  assert.equal(nothing.warnings.length, 2);
  assert.match(nothing.warnings[0], /^category が未指定で、本文からも決まりませんでした/);
  assert.match(nothing.warnings[1], /^tags が未指定で、本文からも拾えませんでした/);

  // 片方だけ省けば、省いた方だけ
  const noTags = await store("買い物に行く", { category: "other" });
  assert.equal(noTags.warnings.length, 1);
  assert.match(noTags.warnings[0], /^tags が未指定/);
  const noCategory = await store("買い物に行く", { tags: ["shopping"] });
  assert.equal(noCategory.warnings.length, 1);
  assert.match(noCategory.warnings[0], /^category が未指定/);

  // 空・空白だけのタグは、指定していないのと同じ（本文から拾うので警告する）。category の null も同じ
  for (const extra of [{ tags: [] }, { tags: ["", "  "] }]) {
    const blank = await store("docker の設定", { category: "infra", ...extra });
    assert.deepEqual(blank.tags, ["docker"]);
    assert.equal(blank.warnings.length, 1);
    assert.match(blank.warnings[0], /^tags が未指定のため.*（docker）/);
  }
  const nullCategory = await store("買い物に行く", { category: null, tags: ["shopping"] });
  assert.equal(nullCategory.warnings.length, 1);
  assert.match(nullCategory.warnings[0], /^category が未指定/);

  // metadata に入れた分類は使われないことを知らせる（トップレベルを指定していても）。保存した metadata はそのまま
  const misplaced = await store("ドキュメントを全文読む", { metadata: { category: "development-flow" } });
  assert.equal(misplaced.category, null);
  assert.equal(misplaced.warnings.length, 3);
  assert.match(misplaced.warnings[2], /^metadata\.category は分類として使われません/);
  const misplacedBoth = await store("ドキュメントを全文読む", { category: "process", tags: ["docs"], metadata: { category: "x", tags: ["y"] } });
  assert.equal(misplacedBoth.warnings.length, 1);
  assert.match(misplacedBoth.warnings[0], /^metadata\.category, metadata\.tags は分類として使われません/);
  assert.deepEqual((await call("GET", `/memory/${misplacedBoth.id}`, { key: alice })).body.metadata, { category: "x", tags: ["y"] });
  // 空の値の metadata.category・ほかの metadata では出ない
  const emptyMeta = await store("ドキュメントを全文読む", { category: "process", tags: ["docs"], metadata: { category: "", tags: [], file: "a.md" } });
  assert.deepEqual(emptyMeta.warnings, []);

  // ファイルパスからの推定も、推定として知らせる
  const byPath = await store("編集した", { metadata: { file: "tests/test_cli.sh" } });
  assert.deepEqual([byPath.category, byPath.tags], ["test", ["cli"]]);
  assert.match(byPath.warnings[0], /（test）/);
  assert.match(byPath.warnings[1], /（cli）/);
});

test("/batch の保存と key での上書きでも、分類の警告を操作ごとに返す", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const call = client(db);
  const batch = await call("POST", "/batch", { key: alice, json: { operations: [
    { op: "store", entry: entry("p1", "買い物に行く", { type: "todo" }) },
    { op: "store", entry: entry("p1", "買い物に行く", { category: "other", tags: ["shopping"] }) },
  ] } });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.results.map((r: { warnings: string[] }) => r.warnings.length), [2, 0]);

  // key での上書きは、上書きのたびに分類を決め直すので、省けばそのたびに警告する
  const first = await call("POST", "/store", { key: alice, json: entry("p1", "買い物に行く", { key: "k", category: "other", tags: ["shopping"] }) });
  assert.deepEqual(first.body.warnings, []);
  const again = await call("POST", "/store", { key: alice, json: entry("p1", "docker の設定", { key: "k" }) });
  assert.deepEqual([again.body.created, again.body.category, again.body.tags], [false, null, ["docker"]]);
  assert.equal(again.body.warnings.length, 2);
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
  assert.deepEqual(applyMigrations(db, MIGRATIONS), ["0001_initial.sql", "0002_derived_columns.sql", "0003_headline.sql", "0004_usage.sql", "0005_scenes.sql", "0006_usage_scenes.sql"]);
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
  assert.deepEqual(failed, { status: 500, body: { detail: "Internal Server Error" } }, "JSON を期待するクライアントが壊れないよう、JSON で返す");
  assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 0, "監査ログが書けなければ、記憶も書かれない");
});

test("回数制限（Docker 版）: 上限を超えた保存は 429", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "2", RATE_LIMIT_WINDOW: "60", CLIENT_IP_HEADER: "x-test-ip" });
  const post = () => call("POST", "/store", { json: entry("rate", "x"), headers: { "x-test-ip": "10.0.0.1" } });
  assert.deepEqual([(await post()).status, (await post()).status, (await post()).status], [200, 200, 429]);
});

test("入口の形: 違うメソッドは 405（Allow つき）、末尾の / は 307、無い経路は末尾に / があっても 404", async () => {
  const call = client(newDb(), { REQUIRE_AUTH: "false" });
  const h = { "x-want-headers": "1" };
  assert.deepEqual(await call("POST", "/search?query=x", { headers: h }), { status: 405, body: { detail: "Method Not Allowed" }, location: null, allow: "GET" });
  assert.deepEqual(await call("DELETE", "/context/p", { headers: h }), { status: 405, body: { detail: "Method Not Allowed" }, location: null, allow: "GET, POST" });
  assert.deepEqual(await call("GET", "/search/?query=x", { headers: h }), { status: 307, body: "", location: "http://test/search?query=x", allow: null });
  assert.equal((await call("POST", "/store/", { json: { headline: "テストの見出し", content: "x" }, headers: h })).location, "http://test/store");
  assert.equal((await call("GET", "/context/p/?query=x", { headers: h })).location, "http://test/context/p?query=x");
  assert.equal((await call("GET", "/nope/")).status, 404);
  assert.equal((await call("GET", "/")).status, 404);
});

test("本文の読み方: JSON でない Content-Type は断る。JSON の誤りは認証より先に 422、項目の誤りは認証（401）の後", async () => {
  const db = newDb();
  const open = client(db, { REQUIRE_AUTH: "false" });
  const form = await open("POST", "/store", { raw: '{"content":"x"}', headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.deepEqual([form.status, form.body.detail[0].type, form.body.detail[0].input], [422, "model_attributes_type", '{"content":"x"}']);
  assert.equal((await open("POST", "/store", { raw: '{"content":"x","headline":"h"}', headers: { "Content-Type": "application/vnd.x+json; charset=utf-8" } })).status, 200);
  assert.equal((await open("POST", "/store", { raw: '{"content":"x","headline":"h"}' })).status, 200, "Content-Type が無ければ JSON として読む");
  const closed = client(db);
  const json = { "Content-Type": "application/json" };
  assert.equal((await closed("POST", "/store", { raw: "{bad", headers: json })).body.detail[0].type, "json_invalid");
  assert.equal((await closed("POST", "/context/p", { raw: "{bad", headers: json })).status, 422);
  assert.deepEqual(await closed("POST", "/store", { raw: "{}", headers: json }), { status: 401, body: { detail: "API key required" } });
  assert.equal((await closed("POST", "/store", { raw: "", headers: json })).status, 401);
});

test("特殊トークンの文字列を含む本文も保存でき、ふつうの文字として数える", async () => {
  const call = client(newDb(), { REQUIRE_AUTH: "false" });
  const stored = await call("POST", "/store", { json: entry("p", "GPT の終端は <|endoftext|> と書く") });
  assert.equal(stored.status, 200);
  assert.ok(stored.body.tokens > countTokens("GPT の終端は  と書く"));
});

test("todo の metadata: 空の配列・空のオブジェクトも「未指定」として補う（Python の not と同じ）", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const call = client(db);
  const stored = await call("POST", "/store", { key: alice, json: entry("p1", "やること", { type: "todo", metadata: { status: [], owner: {} } }) });
  assert.equal(stored.status, 200);
  assert.deepEqual((await call("GET", `/memory/${stored.body.id}`, { key: alice })).body.metadata, { status: "pending", owner: "alice" });
});

test("他人の key つきの記憶を supersedes で置き換えようとしたら、やり直さずに 409 で理由を返す", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { projects: { p1: "member" } });
  const bob = await addUser(db, "bob", { projects: { p1: "member" } });
  const call = client(db);
  const first = await call("POST", "/store", { key: alice, json: entry("p1", "アリスの記憶", { key: "k" }) });
  let batches = 0;
  const realBatch = db.batch.bind(db);
  db.batch = async (statements) => { batches++; return realBatch(statements); };
  const result = await call("POST", "/store", { key: bob, json: entry("p1", "置き換えたい", { key: "k", supersedes: [first.body.id] }) });
  db.batch = realBatch;
  assert.equal(result.status, 409);
  assert.match(result.body.detail, /他の利用者/);
  assert.equal(batches, 0, "書き込みを試みない");
  // 本人は置き換えられる
  const own = await call("POST", "/store", { key: alice, json: entry("p1", "置き換えた", { key: "k", supersedes: [first.body.id] }) });
  assert.deepEqual([own.status, own.body.created, own.body.superseded_ids], [200, true, [first.body.id]]);
});

test("マイグレーション: 古い版の Python で止まっていた DB（後から足した列が無い）も開ける。v1 の形式は理由を示して断る", async () => {
  const db = new SqliteDb(":memory:");
  db.execScript(`CREATE TABLE memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, type TEXT NOT NULL, content TEXT NOT NULL, summary TEXT,
      importance REAL DEFAULT 0.5, metadata TEXT, created_by TEXT, created_at TEXT NOT NULL, expires_at TEXT, access_count INTEGER DEFAULT 0, last_accessed_at TEXT);
    INSERT INTO memories (id, scope, scope_id, type, content, created_at, expires_at, metadata) VALUES
      ('t1', 'project', 'old', 'todo', '未完了の todo', '2025-01-01T00:00:00', '2025-02-01T00:00:00', '{"owner": "a"}'),
      ('t2', 'project', 'old', 'todo', '完了した todo', '2025-01-01T00:00:00', '2025-02-01T00:00:00', '{"status": "done"}'),
      ('d1', 'project', 'old', 'decision', '古い決定', '2025-01-01T00:00:00', '2026-01-01T00:00:00', NULL),
      ('w1', 'project', 'old', 'work', '古い作業', '2025-01-01T00:00:00', '2025-02-01T00:00:00', NULL);`);
  assert.deepEqual(applyMigrations(db, MIGRATIONS), ["0001_initial.sql", "0002_derived_columns.sql", "0003_headline.sql", "0004_usage.sql", "0005_scenes.sql", "0006_usage_scenes.sql"]);
  assert.equal(backfillDerivedColumns(db), 4);
  const expires = Object.fromEntries((db.raw.prepare("SELECT id, expires_at FROM memories").all() as { id: string; expires_at: string | null }[]).map((r) => [r.id, r.expires_at]));
  assert.deepEqual(expires, { t1: null, t2: "2025-02-01T00:00:00", d1: null, w1: "2025-02-01T00:00:00" });
  const call = client(db, { REQUIRE_AUTH: "false" });
  const found = await call("GET", `/search?query=${encodeURIComponent("古い決定")}&scope_id=old&fallback=false`);
  assert.deepEqual(found.body.memories.map((m: any) => [m.id, m.revision, m.deprecated, m.provisional]), [["d1", 1, false, false]]);
  assert.equal((await call("POST", "/store", { json: entry("old", "新しい記憶", { key: "k" }) })).status, 200);

  const v1 = new SqliteDb(":memory:");
  v1.execScript("CREATE TABLE memories (id TEXT PRIMARY KEY, project_id TEXT, content TEXT)");
  assert.throws(() => applyMigrations(v1, MIGRATIONS), /古い形式/);
});

test("保存から 1 年たった決定・知見に「要確認」の印を付ける（1 時間に 1 回。廃止済み・確認済み・作業は対象外）", async () => {
  const db = newDb();
  const old = "2025-01-01T00:00:00";
  const insert = (id: string, type: string, extra = "") =>
    db.execScript(`INSERT INTO memories (id, scope, scope_id, type, content, created_at ${extra ? ", " + extra.split("=")[0] : ""})
                   VALUES ('${id}', 'project', 'aged', '${type}', '${id} の本文', '${old}' ${extra ? ", " + extra.split("=")[1] : ""})`);
  insert("dec", "decision"); insert("know", "knowledge"); insert("work", "work"); insert("dep", "decision", "deprecated=1");
  insert("checked", "decision", `review_checked_at='${new Date().toISOString().slice(0, 19)}'`);
  db.execScript(`INSERT INTO memories (id, scope, scope_id, type, content, created_at) VALUES ('new', 'project', 'aged', 'decision', '新しい決定', '${new Date().toISOString().slice(0, 19)}')`);
  backfillDerivedColumns(db); // 直接入れた行には検索用の列が無い。一致する記憶だけが入るので、埋めておく
  resetAgedCheckForTest();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const context = await call("GET", "/context/aged?query=dec");
  assert.equal(context.status, 200);
  const flags = () => Object.fromEntries((db.raw.prepare("SELECT id, review_flag FROM memories").all() as { id: string; review_flag: string | null }[]).map((r) => [r.id, r.review_flag]));
  assert.deepEqual(flags(), { dec: "needs_review", know: "needs_review", work: null, dep: null, checked: null, new: null });
  assert.equal(context.body.project_decisions.find((m: any) => m.id === "dec").review_flag, "needs_review", "印を付けた同じ応答に出る");
  assert.equal((db.raw.prepare("SELECT review_reason FROM memories WHERE id = 'dec'").get() as { review_reason: string }).review_reason, "保存から1年が経過した（まだ有効か確認する）");
  // 1 時間たつまでは、メモリ上の時刻でも service_state の時刻でも、もう実行しない
  db.execScript("UPDATE memories SET review_flag = NULL WHERE id = 'dec'");
  await flagAgedMemories(db);
  resetAgedCheckForTest();
  await flagAgedMemories(db);
  assert.equal(flags().dec, null);
  resetAgedCheckForTest();
  await flagAgedMemories(db, Date.now() + 3601 * 1000);
  assert.equal(flags().dec, "needs_review");
});

test("/context の max_tokens は 1〜100,000（境界の内側は通り、外側は 422。GET と POST の両方）", async () => {
  const call = client(newDb(), { REQUIRE_AUTH: "false" });
  for (const [value, status] of [[1, 200], [100000, 200], [0, 422], [-1, 422], [100001, 422]] as const) {
    const got = await call("GET", `/context/p?query=test&max_tokens=${value}`);
    assert.equal(got.status, status, `GET max_tokens=${value}`);
    const posted = await call("POST", "/context/p", { json: { query: "test", max_tokens: value } });
    assert.equal(posted.status, status, `POST max_tokens=${value}`);
    if (status === 422) assert.deepEqual(got.body.detail[0].loc, ["query", "max_tokens"]);
  }
  assert.equal((await call("GET", "/context/p?query=test&max_tokens=abc")).status, 422);
});

test("秘密の値の比較: 同じなら真。1 文字違い・前方一致・長さ違い・空は偽", async () => {
  assert.equal(await sameSecret("isac_abc", "isac_abc"), true);
  for (const given of ["isac_abd", "isac_ab", "isac_abcd", "", "ISAC_ABC", "isac_abc "]) assert.equal(await sameSecret(given, "isac_abc"), false, JSON.stringify(given));
  assert.equal(await sameSecret("日本語のキー", "日本語のキー"), true);
});

