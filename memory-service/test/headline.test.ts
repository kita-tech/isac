// 記憶の見出し（headline）: 値の検査（normalizeHeadline）と、書く所・返す所・前の版の記録。
// 必須にする所（todo 以外の /store・/batch・key での上書き・本文を変える PATCH）は、ファイルの後ろの節で見る（docs/superpowers/specs/2026-12-07-memory-headline-design.md）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { MAX_HEADLINE_LENGTH } from "../src/core/constants";
import { normalizeHeadline } from "../src/core/memory";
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
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", ADMIN_API_KEY: ADMIN_KEY, RATE_LIMIT_REQUESTS: "0", ...env };
  return async (method: string, path: string, opts: { key?: string; json?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.key) headers["X-API-Key"] = opts.key;
    const sent = opts.json === undefined ? undefined : JSON.stringify(opts.json);
    if (sent !== undefined) headers["Content-Type"] = "application/json";
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body: sent }), bindings);
    const text = await response.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body };
  };
}

const entry = (content: string, extra: Record<string, unknown> = {}) =>
  ({ content, type: "knowledge", scope: "project", scope_id: "p", category: "other", tags: ["t"], ...extra });
const headlineOf = (db: SqliteDb, id: string) => (db.raw.prepare("SELECT headline FROM memories WHERE id = ?").get(id) as { headline: string | null }).headline;

test("normalizeHeadline: 前後の空白を除き、1〜80 文字（コードポイント）で改行の無いものだけを通す", () => {
  assert.equal(MAX_HEADLINE_LENGTH, 80);
  assert.deepEqual(normalizeHeadline("a".repeat(80)), { ok: true, value: "a".repeat(80) });
  assert.deepEqual(normalizeHeadline("😀".repeat(80)), { ok: true, value: "😀".repeat(80) }, "絵文字は 1 文字（UTF-16 の 2 単位でも）");
  assert.deepEqual(normalizeHeadline(" 見出し "), { ok: true, value: "見出し" });
  assert.deepEqual(normalizeHeadline(`  ${"a".repeat(80)}　`), { ok: true, value: "a".repeat(80) }, "前後の空白は長さに数えない");
  assert.deepEqual(normalizeHeadline("x"), { ok: true, value: "x" }, "1 文字は通す");
  assert.deepEqual(normalizeHeadline("見\x01出\x00し\x7f"), { ok: true, value: "見出し" }, "制御文字と NUL は除く");
  assert.deepEqual(normalizeHeadline("タブ\tあり"), { ok: true, value: "タブ\tあり" }, "タブは改行ではない");
  for (const bad of ["a".repeat(81), "😀".repeat(81), "", "   ", "　", "x\ny", "x\ry", "x\r\ny", "見出し\n", "x\u0085y", "x\u2028y", "x\u2029y", "見出し\u2028", "\x01\x02", 1, null, undefined, ["a"], { a: 1 }]) {
    const r = normalizeHeadline(bad);
    assert.equal(r.ok, false, `不可のはず: ${JSON.stringify(bad)}`);
    if (!r.ok) assert.ok(r.reason.length > 0, "理由がある");
  }
});

test("保存した見出しは、記憶を返すすべての所で同じ値で返る。見出しの無い（古い）記憶は null", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("認証の方式を決めた経緯", { headline: " 認証の方式の決定。ログインを直すときに要る " }) })).body.id;
  const plain = (await call("POST", "/store", { json: entry("見出しの無い認証の記憶", { headline: "消す見出し" }) })).body.id;
  db.raw.prepare("UPDATE memories SET headline = NULL WHERE id = ?").run(plain); // マイグレーション前の行と同じ
  const todo = (await call("POST", "/store", { json: entry("認証の todo", { type: "todo", metadata: { owner: "u" }, headline: "認証の todo の見出し" }) })).body.id;
  const want = "認証の方式の決定。ログインを直すときに要る";
  assert.equal(headlineOf(db, id), want);

  assert.equal((await call("GET", `/memory/${id}`)).body.headline, want);
  assert.equal((await call("GET", `/memory/${plain}`)).body.headline, null);
  const searched = (await call("GET", "/search?query=認証&scope_id=p&fallback=false")).body.memories;
  assert.equal(searched.find((m: any) => m.id === id).headline, want);
  assert.equal(searched.find((m: any) => m.id === plain).headline, null);
  const listed = (await call("GET", "/memories?scope_id=p")).body.memories;
  assert.equal(listed.find((m: any) => m.id === id).headline, want);
  const ctx = (await call("GET", "/context/p?query=認証&max_tokens=5000")).body;
  const inContext = [...ctx.project_decisions, ...ctx.project_recent, ...ctx.global_knowledge].find((m: any) => m.id === id);
  assert.equal(inContext?.headline, want);
  const exported = (await call("GET", "/export/p")).body.memories;
  assert.equal(exported.find((m: any) => m.id === id).headline, want);
  assert.equal(exported.find((m: any) => m.id === plain).headline, null);
  const todos = (await call("GET", "/my/todos?owner=u&project_id=p")).body;
  assert.equal(todos.todos.find((m: any) => m.id === todo).headline, "認証の todo の見出し");
});

test("見出しは検索の対象に入れない（見出しにだけある語では当たらない）", async () => {
  const db = newDb();
  const call = client(db);
  await call("POST", "/store", { json: entry("本文の語だけ", { headline: "ゾウリムシの見出し" }) });
  assert.equal((await call("GET", "/search?query=ゾウリムシ&scope_id=p&fallback=false")).body.count, 0);
  const norm = (db.raw.prepare("SELECT content_norm FROM memories").get() as { content_norm: string }).content_norm;
  assert.ok(!norm.includes("ゾウリムシ"));
});

test("不正な見出しは /store・/batch・PATCH で 422。何も書かない", async () => {
  const db = newDb();
  const call = client(db);
  for (const bad of ["a".repeat(81), "   ", "x\ny", 5]) {
    const r = await call("POST", "/store", { json: entry("本文", { headline: bad }) });
    assert.equal(r.status, 422, `/store ${JSON.stringify(bad)}`);
  }
  const b = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("1 件目", { headline: "よい見出し" }) },
    { op: "store", entry: entry("2 件目", { headline: "改行\n入り" }) },
  ] } });
  assert.equal(b.status, 422);
  assert.equal(b.body.detail.failed_index, 1);
  assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 0, "1 件目も書かない");

  const id = (await call("POST", "/store", { json: entry("本文", { headline: "元の見出し" }) })).body.id;
  for (const bad of ["a".repeat(81), "", "x\ry"]) {
    assert.equal((await call("PATCH", `/memory/${id}`, { json: { headline: bad } })).status, 422, `PATCH ${JSON.stringify(bad)}`);
  }
  assert.equal(headlineOf(db, id), "元の見出し");
  assert.equal((db.raw.prepare("SELECT COUNT(*) AS n FROM memory_revisions").get() as { n: number }).n, 0);
});

test("/batch の保存も見出しを書き、前後の空白と制御文字を除く", async () => {
  const db = newDb();
  const call = client(db);
  const r = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("1 件目", { headline: "\t一つ目\x01の見出し " }) },
    { op: "store", entry: entry("2 件目", { type: "todo", metadata: { owner: "u" } }) },
  ] } });
  assert.equal(r.status, 200);
  assert.equal(headlineOf(db, r.body.results[0].id), "一つ目の見出し");
  assert.equal(headlineOf(db, r.body.results[1].id), null);
});

test("PATCH で見出しを変えると、前の版の見出しが履歴に残る。null を送ると変えない", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("本文", { headline: "初めの見出し" }) })).body.id;
  const r = await call("PATCH", `/memory/${id}`, { json: { headline: " 次の見出し " } });
  assert.equal(r.status, 200);
  assert.equal(r.body.revision, 2);
  assert.equal((await call("GET", `/memory/${id}`)).body.headline, "次の見出し");
  const history = (await call("GET", `/memory/${id}/revisions`)).body.revisions;
  assert.deepEqual(history.map((h: any) => [h.revision, h.headline]), [[1, "初めの見出し"]]);

  // 見出しを送らない変更は、見出しを変えない
  assert.equal((await call("PATCH", `/memory/${id}`, { json: { importance: 0.9, headline: null } })).status, 200);
  assert.equal(headlineOf(db, id), "次の見出し");
  const after = (await call("GET", `/memory/${id}/revisions`)).body.revisions;
  assert.deepEqual(after.map((h: any) => [h.revision, h.headline]), [[1, "初めの見出し"], [2, "次の見出し"]]);
  // 見出しだけの PATCH は「変更なし」ではない（400 にならない）
  assert.equal((await call("PATCH", `/memory/${id}`, { json: { headline: "三つ目" } })).status, 200);
});

test("key での上書きは見出しも書き換え、前の版の見出しを履歴に残す", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("初め", { key: "k1", headline: "初めの見出し" }) })).body.id;
  const r = await call("POST", "/store", { json: entry("上書き", { key: "k1", headline: "上書きの見出し" }) });
  assert.equal(r.body.id, id);
  assert.equal(headlineOf(db, id), "上書きの見出し");
  const history = (await call("GET", `/memory/${id}/revisions`)).body.revisions;
  assert.deepEqual(history.map((h: any) => h.headline), ["初めの見出し"]);
});

test("/import と /projects/{id}/import: 見出しを持ち越す。不正な見出しは見出しだけ無しにして記憶は入れ、応答で知らせる", async () => {
  const db = newDb();
  const call = client(db);
  const base = { scope: "project", scope_id: "p", type: "knowledge", created_at: "2026-01-01T00:00:00" };
  const r = await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [
    { ...base, id: "i1", content: "一つ目", headline: " 取り込んだ見出し " },
    { ...base, id: "i2", content: "二つ目", headline: "改行\n入り" },
    { ...base, id: "i3", content: "三つ目" },
    { ...base, id: "i4", content: "四つ目", headline: 12 },
  ] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { imported: 4, headline_dropped: ["i2", "i4"] });
  assert.deepEqual(["i1", "i2", "i3", "i4"].map((id) => headlineOf(db, id)), ["取り込んだ見出し", null, null, null]);
  // 不正な見出しが無ければ、応答は今までどおり
  assert.deepEqual((await call("POST", "/import", { key: ADMIN_KEY, json: { memories: [{ ...base, id: "i5", content: "五つ目", headline: "よい" }] } })).body, { imported: 1 });

  // 書き出して別のプロジェクトに取り込むと、見出しが付いたまま入る
  const exported = (await call("GET", "/export/p", { key: ADMIN_KEY })).body.memories;
  const r2 = await call("POST", "/projects/q/import", { key: ADMIN_KEY, json: { memories: [...exported, { ...base, id: "i9", content: "九つ目", headline: "x".repeat(81) }] } });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.imported, 6);
  assert.deepEqual(r2.body.headline_dropped, ["i9"]);
  const copied = db.raw.prepare("SELECT source_ref, headline FROM memories WHERE scope_id = 'q' ORDER BY source_ref").all() as { source_ref: string; headline: string | null }[];
  assert.deepEqual(copied.map((m) => [m.source_ref, m.headline]),
    [["i1", "取り込んだ見出し"], ["i2", null], ["i3", null], ["i4", null], ["i5", "よい"], ["i9", null]]);
  // 不正な見出しが無ければ、headline_dropped は付けない
  const r3 = await call("POST", "/projects/q2/import", { key: ADMIN_KEY, json: { memories: [{ ...base, id: "j1", content: "一" }] } });
  assert.equal("headline_dropped" in r3.body, false);
});

test("マイグレーション 0003 は memories と memory_revisions に headline の列を足す（既存の行は NULL）", () => {
  const db = newDb();
  for (const table of ["memories", "memory_revisions"]) {
    const columns = (db.raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number }[]);
    const headline = columns.find((c) => c.name === "headline");
    assert.ok(headline, `${table} に headline がある`);
    assert.equal(headline!.notnull, 0, "NULL を許す");
  }
});

// ---- 必須にする所（todo 以外の /store・/batch・key での上書き・本文を変える PATCH） ----

const count = (db: SqliteDb) => (db.raw.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n;
/** 422 の detail が、見出しの語と書くこと（何についてか・いつ要るか・答えは書かない・80 文字以内の 1 行）を含む */
function assertHeadlineGuidance(detail: unknown): void {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  for (const word of ["headline", "見出し", "何について", "どんなときに要るか", "答え", "80 文字", "1 行"]) {
    assert.ok(text.includes(word), `detail に「${word}」がある: ${text}`);
  }
}

test("必須: 見出しの無い /store は todo 以外の型で 422（書くことを detail で伝える）。todo は見出しが無くても保存する", async () => {
  const db = newDb();
  const call = client(db);
  for (const type of ["knowledge", "decision", "work"]) {
    const r = await call("POST", "/store", { json: entry(`${type} の本文`, { type, headline: undefined }) });
    assert.equal(r.status, 422, type);
    assertHeadlineGuidance(r.body.detail);
    // null を明示しても無いのと同じ
    assert.equal((await call("POST", "/store", { json: entry(`${type} の本文`, { type, headline: null }) })).status, 422, `${type} null`);
  }
  assert.equal(count(db), 0);
  // 不正な見出しの 422 にも、書くことを入れる
  assertHeadlineGuidance((await call("POST", "/store", { json: entry("本文", { headline: "a".repeat(81) }) })).body.detail);
  assertHeadlineGuidance((await call("POST", "/store", { json: entry("本文", { headline: "  " }) })).body.detail);

  const todo = await call("POST", "/store", { json: entry("やること", { type: "todo", metadata: { owner: "u" }, headline: undefined }) });
  assert.equal(todo.status, 200);
  assert.equal(headlineOf(db, todo.body.id), null);
  const ok = await call("POST", "/store", { json: entry("知見", { headline: "知見の見出し。直すときに要る" }) });
  assert.equal(ok.status, 200);
});

test("必須: key での上書きでも、2 回目に見出しが無ければ 422 で、元の記憶は変えない", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("初め", { key: "k1", headline: "初めの見出し" }) })).body.id;
  const r = await call("POST", "/store", { json: entry("上書き", { key: "k1", headline: undefined }) });
  assert.equal(r.status, 422);
  assertHeadlineGuidance(r.body.detail);
  const row = db.raw.prepare("SELECT content, headline FROM memories WHERE id = ?").get(id) as { content: string; headline: string };
  assert.deepEqual([row.content, row.headline], ["初め", "初めの見出し"]);
});

test("必須: /batch で 2 件中 1 件に見出しが無ければ 422 で、どちらも保存しない。todo は無くてよい", async () => {
  const db = newDb();
  const call = client(db);
  const b = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("1 件目", { headline: "よい見出し" }) },
    { op: "store", entry: entry("2 件目", { headline: undefined }) },
  ] } });
  assert.equal(b.status, 422);
  assert.equal(b.body.detail.failed_index, 1);
  assertHeadlineGuidance(b.body.detail);
  assert.equal(count(db), 0);
  const ok = await call("POST", "/batch", { json: { operations: [
    { op: "store", entry: entry("1 件目", { headline: "よい見出し" }) },
    { op: "store", entry: entry("やること", { type: "todo", metadata: { owner: "u" }, headline: undefined }) },
  ] } });
  assert.equal(ok.status, 200);
  assert.equal(count(db), 2);
});

test("必須: PATCH で本文の値が変わるとき、todo 以外は見出しが無ければ 422 で、本文は変えない", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("元の本文", { headline: "元の見出し" }) })).body.id;
  for (const body of [{ content: "新しい本文" }, { content: "新しい本文", headline: null }, { content: "新しい本文", tags: ["x"] }]) {
    const r = await call("PATCH", `/memory/${id}`, { json: body });
    assert.equal(r.status, 422, JSON.stringify(body));
    assertHeadlineGuidance(r.body.detail);
  }
  const row = db.raw.prepare("SELECT content, headline, revision FROM memories WHERE id = ?").get(id) as { content: string; headline: string; revision: number };
  assert.deepEqual([row.content, row.headline, row.revision], ["元の本文", "元の見出し", 1]);

  // 見出しと一緒なら変えられる
  const ok = await call("PATCH", `/memory/${id}`, { json: { content: "新しい本文", headline: "新しい見出し" } });
  assert.equal(ok.status, 200);
  assert.equal(headlineOf(db, id), "新しい見出し");
});

test("必須でない PATCH: 同じ本文の再送・タグだけ・要確認の印だけは見出しが無くてよい。見出しの無い古い記憶でも同じ", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("同じ本文", { headline: "見出し" }) })).body.id;
  // 見出しの無い古い記憶（マイグレーション前の行や取り込んだ行）
  db.raw.prepare("UPDATE memories SET headline = NULL WHERE id = ?").run(id);
  for (const body of [{ content: "同じ本文" }, { tags: ["a", "b"] }, { review_flag: "needs_review", review_reason: "古いかも" }, { review_flag: null }, { importance: 0.7 }]) {
    const r = await call("PATCH", `/memory/${id}`, { json: body });
    assert.equal(r.status, 200, JSON.stringify(body));
  }
  assert.equal(headlineOf(db, id), null);
});

test("必須でない PATCH: todo の本文を変えるのに見出しは要らない", async () => {
  const db = newDb();
  const call = client(db);
  const id = (await call("POST", "/store", { json: entry("やること", { type: "todo", metadata: { owner: "u" }, headline: undefined }) })).body.id;
  const r = await call("PATCH", `/memory/${id}`, { json: { content: "やることを変えた" } });
  assert.equal(r.status, 200);
  assert.equal((db.raw.prepare("SELECT content FROM memories WHERE id = ?").get(id) as { content: string }).content, "やることを変えた");
});

test("/projects/{id}/import の headline_dropped は、実際に入れた項目だけを挙げる（重複で入らなかったものは挙げない）", async () => {
  const db = newDb();
  const call = client(db);
  const base = { scope: "project", scope_id: "p", type: "knowledge", created_at: "2026-01-01T00:00:00" };
  const items = [{ ...base, id: "d1", content: "一", headline: "x".repeat(81) }, { ...base, id: "d2", content: "二", headline: "改行\n入り" }];
  const first = await call("POST", "/projects/q/import", { key: ADMIN_KEY, json: { memories: items } });
  assert.deepEqual([first.body.imported, first.body.headline_dropped], [2, ["d1", "d2"]]);
  // 同じものをもう一度: どれも重複で入らないので、headline_dropped は付けない
  const again = await call("POST", "/projects/q/import", { key: ADMIN_KEY, json: { memories: items } });
  assert.equal(again.body.imported, 0);
  assert.equal(again.body.skipped_duplicate, 2);
  assert.equal("headline_dropped" in again.body, false);
  // 1 件だけ新しい: その 1 件だけを挙げる
  const mixed = await call("POST", "/projects/q/import", { key: ADMIN_KEY, json: { memories: [...items, { ...base, id: "d3", content: "三", headline: "" }] } });
  assert.deepEqual([mixed.body.imported, mixed.body.headline_dropped], [1, ["d3"]]);
});
