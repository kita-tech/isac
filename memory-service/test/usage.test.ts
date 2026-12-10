// 記憶の使われ方の記録と集計（routes/usage.ts）を、メモリ上の SQLite で確かめる。
// 設計: docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { toIso } from "../src/core/time";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

const DAY = 86400000;

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, process.env.MIGRATIONS_DIR ?? "migrations");
  return db;
}

/** 認証なしのサーバー（利用者は anonymous） */
function client(db: SqliteDb) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0" };
  return async (method: string, path: string, json?: unknown) => {
    const init: RequestInit = { method };
    if (json !== undefined) Object.assign(init, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) });
    const response = await app.fetch(new Request(`http://test${path}`, init), bindings);
    return { status: response.status, body: (await response.json()) as any };
  };
}
type Call = ReturnType<typeof client>;

const turnOf = (over: Record<string, unknown> = {}) => ({
  turn: "aaaa0001", session_id: "s1", project_id: "p", status: "reported", shown_at: new Date().toISOString(),
  items: [
    { memory_id: "m1", outcome: "used", layer: "project_recent", score: 2.5, weight: 1.5, terms: ["テスト", "a'b\"%_"] },
    { memory_id: "m2", outcome: null },
  ] as unknown[],
  ...over,
});
/** i 番目の印（8 文字の 16 進） */
const mark = (i: number) => i.toString(16).padStart(8, "0");
const report = (call: Call, ...turns: unknown[]) => call("POST", "/usage/report", { turns });
const resultsOf = (r: { body: any }) => r.body.results.map((x: any) => x.result);

async function store(call: Call, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call("POST", "/store", { content, scope: "project", scope_id: "p", category: "test", tags: ["t"], headline: `${content}の見出し`, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
}

test("報告を記録する（語は JSON、結果なしは NULL）", async () => {
  const db = newDb();
  const r = await report(client(db), turnOf());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.results, [{ turn: "aaaa0001", session_id: "s1", result: "accepted" }]);
  const turns = await db.all<any>("SELECT * FROM usage_turns");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].user_id, "anonymous");
  assert.equal(turns[0].project_id, "p");
  assert.equal(turns[0].status, "reported");
  assert.match(turns[0].shown_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/);
  const [m1, m2] = await db.all<any>("SELECT * FROM usage_items ORDER BY memory_id");
  assert.deepEqual([m1.outcome, m1.layer, m1.score, m1.weight, JSON.parse(m1.terms)], ["used", "project_recent", 2.5, 1.5, ["テスト", "a'b\"%_"]]);
  assert.deepEqual([m2.outcome, m2.layer, m2.score, m2.weight, m2.terms], [null, null, null, null, null]);
});

test("同じ発言をもう一度送っても増えず、最初の記録のまま", async () => {
  const db = newDb();
  const call = client(db);
  await report(call, turnOf());
  const again = await report(call, turnOf({ status: "missing", items: [{ memory_id: "m3", outcome: null }] }));
  assert.deepEqual(resultsOf(again), ["accepted"]);
  // 1 回の要求に同じ発言が 2 つあっても、最初の方だけ
  const twice = await report(call, turnOf({ turn: "bbbb0001" }), turnOf({ turn: "bbbb0001", status: "missing", items: [{ memory_id: "m3", outcome: null }] }));
  assert.deepEqual(resultsOf(twice), ["accepted", "accepted"]);
  assert.deepEqual((await db.all<any>("SELECT turn, status FROM usage_turns ORDER BY turn")).map((t) => [t.turn, t.status]),
    [["aaaa0001", "reported"], ["bbbb0001", "reported"]]);
  assert.deepEqual((await db.all<any>("SELECT turn, memory_id FROM usage_items ORDER BY turn, memory_id")).map((i) => [i.turn, i.memory_id]),
    [["aaaa0001", "m1"], ["aaaa0001", "m2"], ["bbbb0001", "m1"], ["bbbb0001", "m2"]]);
});

test("見せた日時: 90 日より前・1 日より先・日時でない値は、その発言だけ rejected", async () => {
  const db = newDb();
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const r = await report(client(db), ...[
    at(-91 * DAY), at(-89 * DAY), at(25 * 3600000), at(23 * 3600000), "2026-12-10", "きのう", "2026-13-45T00:00:00Z",
  ].map((shown_at, i) => turnOf({ turn: mark(i), shown_at })));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(resultsOf(r), ["rejected", "accepted", "rejected", "accepted", "rejected", "rejected", "rejected"]);
  assert.ok(r.body.results[0].reason);
  assert.deepEqual((await db.all<any>("SELECT turn FROM usage_turns ORDER BY turn")).map((t) => t.turn), [mark(1), mark(3)]);
  assert.equal((await db.all("SELECT * FROM usage_items")).length, 4);
});

test("入力の上限と形", async () => {
  const call = client(newDb());
  const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
  const turns = (n: number) => call("POST", "/usage/report", { turns: many(n, (i) => turnOf({ turn: mark(i) })) });
  assert.equal((await turns(0)).status, 422);
  assert.equal((await turns(21)).status, 422);
  assert.equal((await turns(20)).status, 200);
  const items = (n: number) => report(call, turnOf({ turn: "cccc0001", items: many(n, (i) => ({ memory_id: `m${i}`, outcome: "unread" })) }));
  assert.equal((await items(0)).status, 422);
  assert.equal((await items(101)).status, 422);
  assert.equal((await items(100)).status, 200);
  const terms = (list: string[]) => report(call, turnOf({ turn: "cccc0002", items: [{ memory_id: "m", outcome: "used", terms: list }] }));
  assert.equal((await terms(many(41, (i) => `t${i}`))).status, 422);
  assert.equal((await terms(many(40, (i) => `t${i}`))).status, 200);
  assert.equal((await terms(["あ".repeat(101)])).status, 422);
  assert.equal((await terms(["あ".repeat(100)])).status, 200);
  for (const bad of [{ turn: "AAAA0001" }, { turn: "aaaa001" }, { turn: "aaaa00011" }, { status: "done" }, { session_id: "" }, { project_id: "" },
    { items: [{ memory_id: "m", outcome: "x" }] }, { items: [{ memory_id: "", outcome: "used" }] }, { items: [{ memory_id: "a".repeat(129), outcome: "used" }] }]) {
    assert.equal((await report(call, turnOf(bad))).status, 422, JSON.stringify(bad));
  }
});

test("大きすぎる報告（JSON で 1,000,000 バイトを超える）は 422", async () => {
  const terms = Array.from({ length: 40 }, (_, i) => `${i}`.padEnd(100, "あ"));
  const items = Array.from({ length: 100 }, (_, i) => ({ memory_id: `m${i}`, outcome: "unread", terms }));
  const db = newDb();
  assert.equal((await report(client(db), turnOf({ items }))).status, 422);
  assert.equal((await db.all("SELECT * FROM usage_items")).length, 0);
});

test("全文の読み取り: 印の形が正しいときだけ記録し、同じ読み取りは 1 行", async () => {
  const db = newDb();
  const call = client(db);
  const id = await store(call, "読む記憶");
  for (const qs of ["", "?turn=", "?turn=zzz", "?turn=AAAA0001", "?turn=aaaa00011"]) assert.equal((await call("GET", `/memory/${id}${qs}`)).status, 200, qs);
  assert.equal((await db.all("SELECT * FROM usage_reads")).length, 0);
  for (let i = 0; i < 2; i++) assert.equal((await call("GET", `/memory/${id}?turn=aaaa0001`)).body.id, id);
  assert.equal((await call("GET", "/memory/nothing?turn=aaaa0001")).status, 404);
  const reads = await db.all<any>("SELECT turn, user_id, memory_id FROM usage_reads");
  assert.deepEqual(reads.map((r) => ({ ...r })), [{ turn: "aaaa0001", user_id: "anonymous", memory_id: id }]);
});

test("読み取りの記録が失敗しても記憶は読める", async () => {
  const db = newDb();
  const call = client(db);
  const id = await store(call, "読む記憶");
  await db.run("DROP TABLE usage_reads");
  const r = await call("GET", `/memory/${id}?turn=aaaa0001`);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, id);
});

/** days 日前の記録を直接入れる（報告の API は古い日時を断るため） */
async function oldUsage(db: SqliteDb, turn: string, days: number, count: number): Promise<void> {
  const at = toIso(Date.now() - days * DAY);
  await db.run("INSERT INTO usage_turns (user_id, session_id, turn, project_id, status, shown_at, received_at) VALUES ('u', 's', ?, 'p', 'reported', ?, ?)", [turn, at, at]);
  for (let i = 0; i < count; i++) {
    await db.run("INSERT INTO usage_items (user_id, session_id, turn, memory_id, outcome) VALUES ('u', 's', ?, ?, 'unread')", [turn, `m${i}`]);
    await db.run("INSERT INTO usage_reads (turn, user_id, memory_id, read_at) VALUES (?, 'u', ?, ?)", [turn, `m${i}`, at]);
  }
}
const countOf = async (db: SqliteDb, table: string, turn: string) =>
  Number((await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE turn = ?`, [turn]))[0].n);

test("掃除: 90 日より古い使われ方の記録だけが消え、記憶は消えない", async () => {
  const db = newDb();
  const call = client(db);
  const id = await store(call, "残る記憶");
  await db.run("UPDATE memories SET created_at = ? WHERE id = ?", [toIso(Date.now() - 200 * DAY), id]);
  await oldUsage(db, "dddd0001", 91, 3);
  await oldUsage(db, "dddd0002", 89, 3);
  await report(call, turnOf());
  for (const table of ["usage_turns", "usage_items", "usage_reads"]) assert.equal(await countOf(db, table, "dddd0001"), 0, table);
  assert.deepEqual([await countOf(db, "usage_turns", "dddd0002"), await countOf(db, "usage_items", "dddd0002"), await countOf(db, "usage_reads", "dddd0002")], [1, 3, 3]);
  assert.equal((await call("GET", `/memory/${id}`)).status, 200);
});

test("掃除は 1 回に表ごとに 200 行まで。記憶の行が残る発言の行は、残りを消すときに消える", async () => {
  const db = newDb();
  const call = client(db);
  await oldUsage(db, "dddd0001", 91, 250);
  await report(call, turnOf());
  assert.deepEqual([await countOf(db, "usage_turns", "dddd0001"), await countOf(db, "usage_items", "dddd0001"), await countOf(db, "usage_reads", "dddd0001")], [1, 50, 50]);
  await report(call, turnOf({ turn: "aaaa0002" }));
  assert.deepEqual([await countOf(db, "usage_turns", "dddd0001"), await countOf(db, "usage_items", "dddd0001"), await countOf(db, "usage_reads", "dddd0001")], [0, 0, 0]);
});
