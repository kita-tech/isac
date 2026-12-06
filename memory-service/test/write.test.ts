// 書き込みの操作（PATCH・削除・廃止と復元・/batch・フィードバック）を、メモリ上の SQLite で確かめる。
// Python 版との応答の一致は、書き直しの間に突き合わせのテストで確かめた（docs/DESIGN_memory_service_ts.md §17・§18）。ここでは、突き合わせでは見られなかったもの
// （同時の書き込み、権限、取り消し、検索用の列の書き直し）を見る。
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

async function addUser(db: SqliteDb, id: string, projects: Record<string, string> = {}, role = "member"): Promise<string> {
  const key = `key-${id}`;
  db.raw.prepare("INSERT INTO users (id, team_id, api_key_hash, role, created_at) VALUES (?, NULL, ?, ?, ?)").run(id, await hashApiKey(key), role, "2026-01-01T00:00:00");
  for (const [project, r] of Object.entries(projects)) {
    db.raw.prepare("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)").run(project, id, r, "2026-01-01T00:00:00");
  }
  return key;
}

function client(db: SqliteDb, env: Partial<Bindings> = {}) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "true", ADMIN_API_KEY: ADMIN_KEY, RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, opts: { key?: string; json?: unknown; raw?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.key) headers["X-API-Key"] = opts.key;
    const sent = opts.raw ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json));
    if (sent !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: sent }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

const entry = (project: string, content: string, extra: Record<string, unknown> = {}) => ({ content, type: "knowledge", scope: "project", scope_id: project, headline: "テストの見出し", ...extra });
const count = (db: SqliteDb, sql: string) => (db.raw.prepare(sql).get() as { n: number }).n;
const search = async (call: ReturnType<typeof client>, project: string, query: string) =>
  (await call("GET", `/search?query=${encodeURIComponent(query)}&scope_id=${project}&fallback=false&include_deprecated=true`)).body.memories.map((m: any) => m.id);

test("同じ記憶への同時の PATCH は、どれも反映され、版と履歴が欠けない", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const id = (await call("POST", "/store", { json: entry("p", "最初") })).body.id;
  const results = await Promise.all([
    call("PATCH", `/memory/${id}`, { json: { importance: 0.9 } }),
    call("PATCH", `/memory/${id}`, { json: { add_tags: ["a"] } }),
    call("PATCH", `/memory/${id}`, { json: { summary: "要約" } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.deepEqual(results.map((r) => r.body.revision).sort(), [2, 3, 4]);
  const memory = (await call("GET", `/memory/${id}`)).body;
  assert.deepEqual([memory.importance, memory.tags, memory.summary, memory.revision], [0.9, ["a"], "要約", 4], "3 つの変更がどれも残る");
  const history = (await call("GET", `/memory/${id}/revisions`)).body;
  assert.deepEqual([history.current_revision, history.revisions.map((r: any) => r.revision)], [4, [1, 2, 3]]);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'update_memory'"), 3);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM _guard"), 0);
});

test("やり直しても重なり続ける PATCH は 409 になり、何も書かれない", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const id = (await call("POST", "/store", { json: entry("p", "最初") })).body.id;
  const realBatch = db.batch.bind(db);
  let attempts = 0;
  db.batch = async (statements) => {
    attempts++;
    db.raw.prepare("UPDATE memories SET revision = revision + 1 WHERE id = ?").run(id);
    return realBatch(statements);
  };
  const result = await call("PATCH", `/memory/${id}`, { json: { content: "書き換え", headline: "書き換えの見出し" } });
  db.batch = realBatch;
  assert.deepEqual([result.status, attempts], [409, 3]);
  assert.equal((await call("GET", `/memory/${id}`)).body.content, "最初");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memory_revisions"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'update_memory'"), 0);
});

test("PATCH・/batch で本文やタグを変えると、検索用の列も書き直される（古い語では当たらず、新しい語で当たる）", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const id = (await call("POST", "/store", { json: entry("p", "リンゴの話", { key: "k", tags: ["fruit"] }) })).body.id;
  await call("PATCH", `/memory/${id}`, { json: { content: "ミカンの話", tags: ["citrus"], headline: "テストの見出し" } });
  assert.deepEqual([await search(call, "p", "リンゴ"), await search(call, "p", "ミカン"), await search(call, "p", "citrus"), await search(call, "p", "fruit")], [[], [id], [id], []]);
  assert.equal((await call("GET", `/memory/${id}`)).body.tokens, (db.raw.prepare("SELECT tokens FROM memories WHERE id = ?").get(id) as { tokens: number }).tokens);
  await call("PATCH", `/memory/${id}`, { json: { add_tags: ["orange"] } });
  assert.deepEqual([await search(call, "p", "orange"), await search(call, "p", "ミカン")], [[id], [id]], "タグだけ変えても本文の列は保たれる");
  const batch = await call("POST", "/batch", { json: { operations: [{ op: "store", entry: entry("p", "ブドウの話", { key: "k" }) }] } });
  assert.deepEqual([batch.status, batch.body.results[0].created], [200, false]);
  assert.deepEqual([await search(call, "p", "ミカン"), await search(call, "p", "ブドウ")], [[], [id]]);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memories WHERE content_norm IS NULL"), 0);
});

test("/batch は失敗したら何も書かない（保存・上書き・廃止・履歴・監査ログのどれも）", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const kept = (await call("POST", "/store", { json: entry("p", "そのまま", { key: "k" }) })).body.id;
  const other = (await call("POST", "/store", { json: entry("p", "廃止されないはず") })).body.id;
  const before = db.raw.prepare("SELECT * FROM memories ORDER BY id").all();
  const audits = count(db, "SELECT COUNT(*) AS n FROM audit_logs");
  const result = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("p", "上書き", { key: "k" }) },
    { op: "deprecate", id: other },
    { op: "store", entry: entry("p", "新規") },
    { op: "store", entry: entry("p", "タイプ違い", { key: "k", type: "work" }) },
  ] } });
  assert.equal(result.status, 409);
  assert.deepEqual([result.body.detail.failed_index, result.body.detail.op], [3, "store"]);
  assert.deepEqual(db.raw.prepare("SELECT * FROM memories ORDER BY id").all(), before);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memory_revisions"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs"), audits);
  assert.equal((await call("GET", `/memory/${kept}`)).body.revision, 1);
});

test("/batch と /store が同じ key に同時に書いても、1 件の記憶になり、版と履歴が欠けない", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const results = await Promise.all([
    call("POST", "/batch", { json: { operations: [{ op: "store", entry: entry("race", "batch 1", { key: "same" }) }, { op: "store", entry: entry("race", "batch 2", { key: "same" }) }] } }),
    call("POST", "/store", { json: entry("race", "store", { key: "same" }) }),
    call("POST", "/batch", { json: { operations: [{ op: "store", entry: entry("race", "batch 3", { key: "same" }) }] } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memories WHERE scope_id = 'race'"), 1);
  const row = db.raw.prepare("SELECT id, revision FROM memories WHERE scope_id = 'race'").get() as { id: string; revision: number };
  assert.equal(row.revision, 4, "4 回の保存で版は 4");
  assert.deepEqual((db.raw.prepare("SELECT revision FROM memory_revisions WHERE memory_id = ? ORDER BY revision").all(row.id) as { revision: number }[]).map((r) => r.revision), [1, 2, 3]);
  const revisions = [...results[0].body.results.map((r: any) => r.revision), results[1].body.revision, results[2].body.results[0].revision].sort();
  assert.deepEqual(revisions, [1, 2, 3, 4]);
});

test("/batch の中で作った記憶は、同じ batch の後の操作で廃止・置き換えできない id でも、key では見える", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const old = (await call("POST", "/store", { json: entry("p", "古い", { key: "k" }) })).body.id;
  const result = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("p", "置き換え", { key: "k", supersedes: [old] }) },
    { op: "store", entry: entry("p", "置き換えた方を上書き", { key: "k" }) },
    { op: "deprecate", id: old },
  ] } });
  assert.equal(result.status, 200);
  const [first, second] = result.body.results;
  assert.deepEqual([first.created, first.superseded_ids, second.created, second.id === first.id, second.revision], [true, [old], false, true, 2]);
  const fresh = (await call("GET", `/memory/${first.id}`)).body;
  assert.deepEqual([fresh.content, fresh.revision, fresh.deprecated], ["置き換えた方を上書き", 2, false]);
  const history = (await call("GET", `/memory/${first.id}/revisions`)).body.revisions;
  assert.deepEqual(history.map((r: any) => [r.revision, r.content]), [[1, "置き換え"]], "同じ batch の中の 1 回目の内容が履歴に残る");
  // 後の deprecate（superseded_by なし）が、置き換えで付いた後継の id を消す（Python 版と同じ: 後の操作が勝つ）
  assert.deepEqual([(await call("GET", `/memory/${old}`)).body.deprecated, (await call("GET", `/memory/${old}`)).body.superseded_by], [true, null]);
});

test("権限: 他人の記憶は PATCH・削除・廃止・/batch の廃止ができない（403）。メンバーでないプロジェクトの記憶は 404", async () => {
  const db = newDb();
  const alice = await addUser(db, "alice", { p1: "member" });
  const bob = await addUser(db, "bob", { p1: "member" });
  const outsider = await addUser(db, "outsider", { p2: "member" });
  const call = client(db);
  const id = (await call("POST", "/store", { key: alice, json: entry("p1", "アリスの記憶") })).body.id;
  const before = db.raw.prepare("SELECT * FROM memories").all();
  assert.deepEqual(await call("PATCH", `/memory/${id}`, { key: bob, json: { content: "x", headline: "テストの見出し" } }), { status: 403, body: { detail: "Cannot edit others' memories" } });
  assert.deepEqual(await call("DELETE", `/memory/${id}`, { key: bob }), { status: 403, body: { detail: "Cannot delete others' memories" } });
  assert.deepEqual(await call("PATCH", `/memory/${id}/deprecate`, { key: bob, json: { deprecated: true } }), { status: 403, body: { detail: "Cannot modify others' memories" } });
  assert.deepEqual(await call("POST", "/batch", { key: bob, json: { operations: [{ op: "store", entry: entry("p1", "ボブの記憶") }, { op: "deprecate", id }] } }),
    { status: 403, body: { detail: { failed_index: 1, op: "deprecate", error: "Cannot deprecate others' memories" } } });
  for (const [method, path, json] of [["PATCH", `/memory/${id}`, { content: "x", headline: "テストの見出し" }], ["DELETE", `/memory/${id}`, undefined], ["PATCH", `/memory/${id}/deprecate`, { deprecated: true }],
    ["GET", `/memory/${id}/revisions`, undefined], ["POST", `/memory/${id}/feedback`, { verdict: "useful" }]] as const) {
    assert.deepEqual(await call(method, path, { key: outsider, json }), { status: 404, body: { detail: "Memory not found" } }, `${method} ${path}`);
  }
  assert.equal((await call("POST", "/batch", { key: outsider, json: { operations: [{ op: "store", entry: entry("p1", "x") }] } })).status, 403);
  assert.deepEqual(db.raw.prepare("SELECT * FROM memories").all(), before, "どれも何も変えていない");
  // 読める人のフィードバックと、作成者・管理者の操作は通る
  assert.equal((await call("POST", `/memory/${id}/feedback`, { key: bob, json: { verdict: "stale", reason: "古い" } })).status, 200);
  assert.equal((await call("PATCH", `/memory/${id}`, { key: alice, json: { importance: 0.7 } })).status, 200);
  assert.equal((await call("PATCH", `/memory/${id}/deprecate`, { key: ADMIN_KEY, json: { deprecated: true } })).status, 200);
  assert.equal((await call("DELETE", `/memory/${id}`, { key: ADMIN_KEY })).status, 200);
});

test("本文の誤りと認証の順序: /batch・PATCH も、JSON として読めない本文は認証より先に 422、キーなしは 401、項目の誤りは認証の後に 422", async () => {
  const db = newDb();
  const call = client(db);
  const alice = await addUser(db, "alice", { p1: "member" });
  for (const [method, path] of [["POST", "/batch"], ["PATCH", "/memory/x"], ["PATCH", "/memory/x/deprecate"], ["POST", "/memory/x/feedback"]] as const) {
    const broken = await call(method, path, { raw: "{broken" });
    assert.deepEqual([broken.status, broken.body.detail[0].type], [422, "json_invalid"], `${method} ${path}: 壊れた JSON はキーなしでも 422`);
    assert.equal((await call(method, path, { json: { operations: "x", importance: "x", deprecated: "x", verdict: 1 } })).status, 401, `${method} ${path}: 項目の誤りはキーなしなら 401`);
    assert.equal((await call(method, path, { key: alice, json: { operations: "x", importance: "x", deprecated: "x", verdict: 1 } })).status, 422, `${method} ${path}: キーありなら 422`);
  }
  assert.equal((await call("POST", "/batch", { json: { operations: [] } })).status, 401);
  assert.equal((await call("PATCH", "/memory/x", { json: { content: "x" } })).status, 401);
  assert.equal((await call("DELETE", "/memory/x")).status, 401);
  assert.equal((await call("GET", "/memory/x/revisions")).status, 401);
});

test("supersedes は 50 件まで。/batch では失敗した操作の番号つきで断る", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const ids = Array.from({ length: 51 }, (_, i) => `id-${i}`);
  assert.equal((await call("POST", "/store", { json: entry("p", "x", { supersedes: ids.slice(0, 50) }) })).status, 200);
  const tooMany = await call("POST", "/store", { json: entry("p", "x", { supersedes: ids }) });
  assert.equal(tooMany.status, 422);
  assert.match(tooMany.body.detail, /50 件まで/);
  const batch = await call("POST", "/batch", { json: { operations: [{ op: "store", entry: entry("p", "ok") }, { op: "store", entry: entry("p", "x", { supersedes: ids }) }] } });
  assert.deepEqual([batch.status, batch.body.detail.failed_index], [422, 1]);
  // 上限を大きく超える supersedes を、断る前に DB から読まない（読むのは上限の件数まで）
  const realAll = db.all.bind(db);
  let bound = 0;
  db.all = async (sql: string, params?: unknown[]) => {
    bound += params?.length ?? 0;
    return realAll(sql, params) as never;
  };
  const huge = await call("POST", "/batch", { json: { operations: [{ op: "store", entry: entry("p", "x", { supersedes: Array.from({ length: 5000 }, (_, i) => `h-${i}`) }) }] } });
  db.all = realAll;
  assert.equal(huge.status, 422);
  assert.ok(bound <= 60, `読んだ id の数: ${bound}`);
});

test("削除は履歴も消す。廃止済みの記憶の key は、復元のときに重なれば 409", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const a = (await call("POST", "/store", { json: entry("p", "a", { key: "k" }) })).body.id;
  await call("PATCH", `/memory/${a}`, { json: { content: "a2", headline: "テストの見出し" } });
  await call("PATCH", `/memory/${a}/deprecate`, { json: { deprecated: true } });
  const b = (await call("POST", "/store", { json: entry("p", "b", { key: "k" }) })).body.id;
  assert.notEqual(a, b);
  const restore = await call("PATCH", `/memory/${a}/deprecate`, { json: { deprecated: false } });
  assert.equal(restore.status, 409);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'restore_memory'"), 0, "失敗した復元は監査ログに残らない");
  assert.equal((await call("DELETE", `/memory/${a}`)).status, 200);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM memory_revisions"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'delete_memory'"), 1);
});

test("NUL 文字は書き込みで除く。以前に入った NUL を含む本文は、そのまま読める（Node 22 の node:sqlite は NUL の所で切って読む）", async () => {
  const db = newDb();
  const call = client(db, { REQUIRE_AUTH: "false" });
  const id = (await call("POST", "/store", { json: entry("p", "x") })).body.id;
  // 書き込みの入口（readBody）で除く。列に入ると、D1 の書き出しを戻せなくなるため
  await call("PATCH", `/memory/${id}`, { json: { content: "前\u0000後", summary: "\u0000要約", headline: "テストの見出し" } });
  const patched = (await call("GET", `/memory/${id}`)).body;
  assert.deepEqual([patched.content, patched.summary], ["前後", "要約"]);
  // 以前（除く前）に書かれた行には NUL が入っていることがある。読む側は切らずに返す
  db.raw.prepare("UPDATE memories SET content = ? WHERE id = ?").run("前\u0000後", id);
  assert.equal((await call("GET", `/memory/${id}`)).body.content, "前\u0000後");
});

test("/batch の監査ログ: ふつうは 1 行。長い ID が多いときは行を分け、どの行も D1 の文の上限に収まり、中身は欠けない", async () => {
  const { auditParts } = await import("../src/routes/batch");
  const short = auditParts([{ op: "store", id: "abcd1234" }], Array.from({ length: 2500 }, (_, i) => `id${String(i).padStart(6, "0")}`));
  assert.equal(short.length, 1, "8 文字の ID なら、50 操作 × 置き換え 50 件でも 1 行");
  assert.deepEqual(auditParts([], []), [{ operations: [], superseded: [] }], "空でも 1 行（境界）");
  // 128 文字の 4 バイトの文字の ID と、引用符だけの ID（SQL で 2 倍になる）
  const longIds = Array.from({ length: 2500 }, (_, i) => (i % 2 ? "🎉".repeat(124) : "'".repeat(124)) + String(i).padStart(4, "0"));
  const operations = longIds.slice(0, 50).map((id) => ({ op: "update", id }));
  const parts = auditParts(operations, longIds);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    const sqlBytes = Buffer.byteLength(JSON.stringify({ actor: "a".repeat(64), ...part }).replaceAll("'", "''"));
    assert.ok(sqlBytes < 90000, `1 行が ${sqlBytes} バイト`);
  }
  assert.deepEqual(parts.flatMap((p) => p.operations), operations);
  assert.deepEqual(parts.flatMap((p) => p.superseded), longIds);
});
