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

// ---- 集計 ----

const JST = 9 * 3600000;
/** 日本時間で今日から n 日前の日付 */
const jstDate = (daysAgo: number) => new Date(Date.now() + JST - daysAgo * DAY).toISOString().slice(0, 10);
/** 記憶 ID → 結果 の表から、報告の items を作る */
const itemsOf = (outcomes: Record<string, string | null>) => Object.entries(outcomes).map(([memory_id, outcome]) => ({ memory_id, outcome }));
async function daily(call: Call, qs = ""): Promise<any[]> {
  const r = await call("GET", `/usage/daily?project_id=p${qs}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.days;
}
const today = async (call: Call) => (await daily(call)).at(-1);
const ZERO = { shown: 0, read: 0, used: 0, skipped: 0, unread: 0, unknown: 0, read_outside: 0, turns: { reported: 0, forced: 0, missing: 0, interrupted: 0 } };

test("日ごと: 見せた・読んだ・使った を 発言×記憶 で数える", async () => {
  const call = client(newDb());
  const [m4, m9] = [await store(call, "索引から読む記憶"), await store(call, "索引の外の記憶")];
  for (const id of [m4, m9]) await call("GET", `/memory/${id}?turn=aaaa0001`);
  await report(call,
    turnOf({ items: itemsOf({ m1: "used", m2: "skipped", m3: "unread", [m4]: "unread" }) }),
    turnOf({ turn: "aaaa0002", status: "missing", items: itemsOf({ m1: null }) }));
  assert.deepEqual(await today(call), {
    date: jstDate(0), shown: 5, read: 3, used: 1, skipped: 1, unread: 2, unknown: 1, read_outside: 1,
    turns: { reported: 1, forced: 0, missing: 1, interrupted: 0 },
  });
});

test("日ごと: 使ったと報告した記憶を実際にも読んでいても、読んだは 1 件", async () => {
  const call = client(newDb());
  const id = await store(call, "読んで使った記憶");
  await call("GET", `/memory/${id}?turn=aaaa0001`);
  await report(call, turnOf({ items: itemsOf({ [id]: "used" }) }));
  const d = await today(call);
  assert.deepEqual([d.shown, d.read, d.used, d.read_outside], [1, 1, 1, 0]);
});

test("日ごと: 日本時間の 0 時で区切り、0 件の日も出す", async () => {
  const call = client(newDb());
  // 日本時間で 2 日前の 0 時（UTC では 3 日前の 15:00）と、その 1 ミリ秒前
  const midnight = Date.parse(`${jstDate(2)}T00:00:00+09:00`);
  const at = (ms: number) => new Date(ms).toISOString();
  await report(call, turnOf({ turn: mark(1), shown_at: at(midnight - 1), items: itemsOf({ a: "unread" }) }),
    turnOf({ turn: mark(2), shown_at: at(midnight), items: itemsOf({ b: "unread", c: "unread" }) }));
  const days = await daily(call, "&days=7");
  assert.deepEqual(days.map((d) => d.date), [6, 5, 4, 3, 2, 1, 0].map(jstDate));
  assert.deepEqual(days.map((d) => d.shown), [0, 0, 0, 1, 2, 0, 0]);
  assert.deepEqual(days.map((d) => d.turns.reported), [0, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual(days[0], { date: jstDate(6), ...ZERO });
  // 期間の始まりも日本時間の 0 時
  assert.deepEqual((await daily(call, "&days=3")).map((d) => d.shown), [2, 0, 0]);
  assert.equal((await daily(call)).length, 30, "既定は 30 日");
});

test("日ごと: 相手の発言の無い読み取り・別の利用者の同じ印の読み取りは数えない", async () => {
  const db = newDb();
  const call = client(db);
  const id = await store(call, "読む記憶");
  await call("GET", `/memory/${id}?turn=ffff0001`);
  assert.deepEqual(await today(call), { date: jstDate(0), ...ZERO });
  await report(call, turnOf({ items: itemsOf({ m1: "unread" }) }));
  for (const memory of ["m1", "m8"]) await db.run("INSERT INTO usage_reads (turn, user_id, memory_id, read_at) VALUES ('aaaa0001', 'bob', ?, ?)", [memory, toIso(Date.now())]);
  const d = await today(call);
  assert.deepEqual([d.shown, d.read, d.read_outside], [1, 0, 0]);
});

test("日ごと: ほかのプロジェクト・期間の外の発言は入らない", async () => {
  const call = client(newDb());
  await report(call, turnOf({ project_id: "q" }), turnOf({ turn: "aaaa0002", shown_at: new Date(Date.now() - 8 * DAY).toISOString() }));
  assert.ok((await daily(call, "&days=7")).every((d) => d.shown === 0 && d.turns.reported === 0));
});

async function memories(call: Call, qs = ""): Promise<any[]> {
  const r = await call("GET", `/usage/memories?project_id=p${qs}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.memories;
}

test("記憶別: 使わなかった回数の多い順、同じなら使った回数の少ない順", async () => {
  const call = client(newDb());
  const ids: Record<string, string> = {};
  for (const name of ["a", "b", "c", "d"]) ids[name] = await store(call, `記憶${name}`);
  const plan: [string, string | null][][] = [
    [["a", "unread"], ["b", "used"], ["c", "unread"], ["d", null]],
    [["a", "unread"], ["b", "used"], ["c", "unread"], ["d", null]],
    [["a", "unread"], ["b", "skipped"], ["d", null]],
    [["b", "unread"], ["d", null]],
    [["d", null]],
  ];
  await report(call, ...plan.map((p, i) => turnOf({ turn: mark(i), items: p.map(([n, outcome]) => ({ memory_id: ids[n], outcome })) })));
  const list = await memories(call);
  assert.deepEqual(list.map((m) => m.id), [ids.a, ids.c, ids.b, ids.d]);
  assert.deepEqual(list[2], { id: ids.b, headline: "記憶bの見出し", type: "work", scope: "project", shown: 4, read: 3, used: 2, skipped: 1, unread: 1, unknown: 0 });
  assert.deepEqual([list[3].shown, list[3].unknown, list[3].unread, list[3].read], [5, 5, 0, 0]);
  assert.deepEqual((await memories(call, "&limit=1")).map((m) => m.id), [ids.a]);
});

test("記憶別: 廃止済み・期限切れ・消えた記憶、ほかのプロジェクトの発言は出ない", async () => {
  const db = newDb();
  const call = client(db);
  const ok = await store(call, "残る記憶");
  const deprecated = await store(call, "廃止する記憶");
  const expired = await store(call, "期限の切れる記憶");
  await call("PATCH", `/memory/${deprecated}/deprecate`, { deprecated: true });
  await db.run("UPDATE memories SET expires_at = ? WHERE id = ?", [toIso(Date.now() - 1000), expired]);
  await report(call, turnOf({ items: itemsOf({ [ok]: "unread", [deprecated]: "unread", [expired]: "unread", gone: "unread" }) }),
    turnOf({ turn: "aaaa0002", project_id: "q", items: itemsOf({ [ok]: "unread" }) }));
  const list = await memories(call);
  assert.deepEqual(list.map((m) => [m.id, m.shown]), [[ok, 1]]);
});

test("集計の引数: days は 1〜90、limit は 1〜200。project_id は必須", async () => {
  const call = client(newDb());
  const status = async (path: string) => (await call("GET", path)).status;
  for (const path of ["/usage/daily", "/usage/memories"]) {
    assert.equal(await status(path), 422, path);
    for (const days of ["0", "91", "x"]) assert.equal(await status(`${path}?project_id=p&days=${days}`), 422, `${path} ${days}`);
    for (const days of ["1", "90"]) assert.equal(await status(`${path}?project_id=p&days=${days}`), 200, `${path} ${days}`);
  }
  for (const limit of ["0", "201"]) assert.equal(await status(`/usage/memories?project_id=p&limit=${limit}`), 422);
  for (const limit of ["1", "200"]) assert.equal(await status(`/usage/memories?project_id=p&limit=${limit}`), 200);
});

test("集計の応答に、利用者・セッション・一致した語が出ない", async () => {
  const call = client(newDb());
  const id = await store(call, "見せた記憶");
  await report(call, turnOf({ session_id: "session-secret", items: [{ memory_id: id, outcome: "unread", terms: ["ナイショの語"] }] }));
  for (const path of ["/usage/daily", "/usage/memories"]) {
    const r = await call("GET", `${path}?project_id=p`);
    const text = JSON.stringify(r.body);
    assert.ok(text.includes('"shown":1'), path);
    for (const secret of ["anonymous", "session-secret", "ナイショの語"]) assert.ok(!text.includes(secret), `${path} ${secret}`);
  }
});

// ---- 記憶×場面の回数（usage_scene_counts。設計: 2026-12-11-memory-scene-selection-design.md §5） ----

const sceneRows = (db: SqliteDb) =>
  db.all<any>("SELECT memory_id, scene, day, shown, read, used FROM usage_scene_counts ORDER BY memory_id, scene, day");
const rowsOf = async (db: SqliteDb) => (await sceneRows(db)).map((r) => [r.memory_id, r.scene, r.shown, r.read, r.used]);
/** 合った記憶（matched）つきの発言 */
const sceneTurn = (over: Record<string, unknown> = {}) => turnOf({
  scenes: ["design", "test"],
  matched: [{ memory_id: "m1", scenes: ["design", "test"] }, { memory_id: "m2", scenes: ["extra"] }, { memory_id: "m3", scenes: ["none"] }],
  items: itemsOf({ m1: "used", m2: "skipped" }),
  ...over,
});

test("場面ごとの回数: 合った場面ごとに、見せた・読んだ・使った を数える", async () => {
  const db = newDb();
  const r = await report(client(db), sceneTurn());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await rowsOf(db), [["m1", "design", 1, 1, 1], ["m1", "test", 1, 1, 1], ["m2", "extra", 1, 1, 0], ["m3", "none", 1, 0, 0]]);
  assert.equal((await sceneRows(db))[0].day, jstDate(0));
  const [t] = await db.all<any>("SELECT shown, scenes FROM usage_turns");
  assert.deepEqual([t.shown, JSON.parse(t.scenes)], [3, ["design", "test"]]);
});

test("場面ごとの回数: 同じ発言を送り直しても増えない（別の要求・同じ要求の中・中身を変えても）。別の発言は足される", async () => {
  const db = newDb();
  const call = client(db);
  await report(call, sceneTurn());
  await report(call, sceneTurn());
  await report(call, sceneTurn({ matched: [{ memory_id: "m1", scenes: ["build"] }], items: itemsOf({ m1: "used" }) }));
  await report(call, sceneTurn({ turn: "bbbb0001" }), sceneTurn({ turn: "bbbb0001", matched: [{ memory_id: "m9", scenes: ["build"] }], items: itemsOf({}) }));
  assert.deepEqual(await rowsOf(db), [["m1", "design", 2, 2, 2], ["m1", "test", 2, 2, 2], ["m2", "extra", 2, 2, 0], ["m3", "none", 2, 0, 0]]);
  await report(call, sceneTurn({ turn: "cccc0001" }));
  assert.deepEqual((await rowsOf(db))[0], ["m1", "design", 3, 3, 3]);
});

test("場面ごとの回数: 報告の無い発言（missing・interrupted）は数えない。forced は数える", async () => {
  const db = newDb();
  const call = client(db);
  await report(call, sceneTurn({ turn: "aaaa0001", status: "missing" }), sceneTurn({ turn: "aaaa0002", status: "interrupted" }));
  assert.deepEqual(await rowsOf(db), []);
  assert.deepEqual((await db.all<any>("SELECT status, shown FROM usage_turns ORDER BY turn")).map((t) => [t.status, t.shown]), [["missing", 3], ["interrupted", 3]]);
  await report(call, sceneTurn({ turn: "aaaa0003", status: "forced" }));
  assert.equal((await rowsOf(db)).length, 4);
});

test("場面ごとの回数: 日は日本時間（UTC 15:00 は翌日）", async () => {
  const db = newDb();
  const base = jstDate(2); // 日本時間の 2 日前
  const prev = new Date(Date.parse(`${base}T00:00:00Z`) - DAY).toISOString().slice(0, 10);
  const one = [{ memory_id: "m1", scenes: ["design"] }];
  await report(client(db), sceneTurn({ turn: "aaaa0001", shown_at: `${prev}T14:59:59Z`, matched: one }),
    sceneTurn({ turn: "aaaa0002", shown_at: `${prev}T15:00:00Z`, matched: one }));
  assert.deepEqual((await sceneRows(db)).map((r) => [r.day, r.shown]), [[prev, 1], [base, 1]]);
});

test("場面ごとの回数: 同じ記憶が matched に 2 回あっても 1 回。知らない場面は落とす", async () => {
  const db = newDb();
  const matched = [{ memory_id: "m1", scenes: ["design", "bogus", "design"] }, { memory_id: "m1", scenes: ["design", "build"] }, { memory_id: "m2", scenes: ["bogus"] }];
  const r = await report(client(db), sceneTurn({ matched, scenes: ["design", "bogus"], items: itemsOf({}) }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await rowsOf(db), [["m1", "build", 1, 0, 0], ["m1", "design", 1, 0, 0]]);
  assert.deepEqual((await db.all<any>("SELECT shown, scenes FROM usage_turns")).map((t) => [t.shown, JSON.parse(t.scenes)]), [[2, ["design"]]]);
});

test("場面ごとの回数: items が空でも matched があれば受ける。matched が無ければ 422。matched は 500 件まで", async () => {
  const db = newDb();
  const call = client(db);
  assert.equal((await report(call, sceneTurn({ items: [] }))).status, 200);
  assert.equal((await report(call, sceneTurn({ turn: "aaaa0002", matched: [], items: [] }))).status, 200);
  assert.equal((await report(call, turnOf({ turn: "aaaa0003", items: [] }))).status, 422);
  assert.equal((await report(call, turnOf({ turn: "aaaa0003", items: [], matched: null }))).status, 422);
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ memory_id: `x${i}`, scenes: ["none"] }));
  assert.equal((await report(call, sceneTurn({ turn: "aaaa0004", matched: many(501), items: [] }))).status, 422);
  assert.equal((await report(call, sceneTurn({ turn: "aaaa0005", matched: many(500), items: [] }))).status, 200);
  for (const bad of [{ scenes: "design" }, { scenes: Array(10).fill("design") }, { matched: [{ memory_id: "", scenes: [] }] }, { matched: [{ memory_id: "m", scenes: Array(10).fill("design") }] }]) {
    assert.equal((await report(call, sceneTurn({ turn: "aaaa0006", ...bad }))).status, 422, JSON.stringify(bad));
  }
});

test("場面ごとの回数: matched の外を使った報告は、見せた件数に足す（見せた ≧ 読んだ）", async () => {
  const db = newDb();
  await report(client(db), sceneTurn({ matched: [{ memory_id: "m1", scenes: ["design"] }], items: itemsOf({ m1: "used", m9: "used" }) }));
  assert.deepEqual((await db.all<any>("SELECT shown FROM usage_turns")).map((t) => t.shown), [2]);
  assert.deepEqual(await rowsOf(db), [["m1", "design", 1, 1, 1]]);
});

test("場面ごとの回数: matched も scenes も無い報告は今までどおり（shown・scenes は NULL、行は増えない）", async () => {
  const db = newDb();
  await report(client(db), turnOf());
  assert.deepEqual(await rowsOf(db), []);
  assert.deepEqual((await db.all<any>("SELECT shown, scenes FROM usage_turns")).map((t) => [t.shown, t.scenes]), [[null, null]]);
});

test("場面ごとの回数: 90 日を過ぎた行だけ消える", async () => {
  const db = newDb();
  const call = client(db);
  const ins = (day: string) => db.run("INSERT INTO usage_scene_counts (project_id, memory_id, scene, day, shown, read, used) VALUES ('p', 'old', 'design', ?, 1, 0, 0)", [day]);
  await ins(jstDate(91));
  await ins(jstDate(89));
  await report(call, turnOf());
  assert.deepEqual((await db.all<any>("SELECT day FROM usage_scene_counts")).map((r) => r.day), [jstDate(89)]);
});

test("日ごと: shown のある発言は、見せた＝shown、読まなかった＝shown−使った−読んで使わなかった。報告の無い発言は分からない", async () => {
  const call = client(newDb());
  const ten = Array.from({ length: 10 }, (_, i) => ({ memory_id: `x${i}`, scenes: ["extra"] }));
  const five = Array.from({ length: 5 }, (_, i) => ({ memory_id: `y${i}`, scenes: ["extra"] }));
  await report(call,
    turnOf({ turn: "aaaa0001", matched: ten, items: itemsOf({ x0: "used", x1: "used", x2: "skipped" }) }),
    turnOf({ turn: "aaaa0002", status: "missing", matched: five, items: [] }),
    // shown の無い古い形の発言と、同じ日に混ざっても足し算が合う
    turnOf({ turn: "aaaa0003", items: itemsOf({ m1: "used", m2: "unread", m3: null }) }));
  const day = await today(call);
  assert.deepEqual([day.shown, day.read, day.used, day.skipped, day.unread, day.unknown], [18, 4, 3, 1, 8, 6]);
  assert.equal(day.shown, day.used + day.skipped + day.unread + day.unknown);
  assert.deepEqual(day.turns, { reported: 2, forced: 0, missing: 1, interrupted: 0 });
});

test("日ごと: read_outside は shown の無い発言だけで数える", async () => {
  const call = client(newDb());
  const zz = await store(call, "索引の外の記憶");
  await call("GET", `/memory/${zz}?turn=aaaa0001`);
  await call("GET", `/memory/${zz}?turn=aaaa0002`);
  await report(call, sceneTurn({ turn: "aaaa0001", items: [] }), turnOf({ turn: "aaaa0002" }));
  assert.equal((await today(call)).read_outside, 1);
});

test("場面別: 期間・プロジェクトで絞り、見せた回数の多い順。廃止・消えた記憶は出ない", async () => {
  const db = newDb();
  const call = client(db);
  const [a, b, dep] = [await store(call, "a"), await store(call, "b"), await store(call, "dep")];
  await call("PATCH", `/memory/${dep}/deprecate`, { deprecated: true });
  const m = (id: string, ...scenes: string[]) => ({ memory_id: id, scenes });
  await report(call,
    sceneTurn({ turn: "aaaa0001", matched: [m(a, "design", "test"), m(b, "test"), m(dep, "test"), m("gone", "test")], items: itemsOf({ [a]: "used" }) }),
    sceneTurn({ turn: "aaaa0002", matched: [m(b, "test")], items: [] }),
    sceneTurn({ turn: "aaaa0003", project_id: "q", matched: [m(a, "design")], items: [] }));
  await db.run("UPDATE usage_scene_counts SET day = ? WHERE memory_id = ? AND scene = 'design' AND project_id = 'p'", [jstDate(40), a]);
  const r = await call("GET", "/usage/scenes?project_id=p");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.project_id, "p");
  assert.deepEqual(r.body.scenes.map((x: any) => [x.id, x.scene, x.shown, x.read, x.used]), [[b, "test", 2, 0, 0], [a, "test", 1, 1, 1]]);
  assert.equal(r.body.scenes[0].headline, "bの見出し");
  const wide = await call("GET", "/usage/scenes?project_id=p&days=90");
  assert.deepEqual(wide.body.scenes.map((x: any) => x.scene).sort(), ["design", "test", "test"]);
  const text = JSON.stringify(r.body);
  for (const secret of ["anonymous", "s1"]) assert.ok(!text.includes(`"${secret}"`), secret);
  for (const days of ["0", "91", "x"]) assert.equal((await call("GET", `/usage/scenes?project_id=p&days=${days}`)).status, 422);
  assert.equal((await call("GET", "/usage/scenes")).status, 422);
});
