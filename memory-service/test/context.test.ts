// /context の振る舞い（一致しない層を埋め合わせない・exclude_ids・record_access）を、メモリ上の SQLite で確かめる。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app";
import type { Bindings } from "../src/context";
import { applyMigrations } from "../src/db/migrate";
import { SqliteDb } from "../src/db/sqlite";

const MIGRATIONS = process.env.MIGRATIONS_DIR ?? "migrations";

function newDb(): SqliteDb {
  const db = new SqliteDb(":memory:");
  applyMigrations(db, MIGRATIONS);
  return db;
}

function client(db: SqliteDb) {
  const app = createApp();
  const bindings: Bindings = { db, REQUIRE_AUTH: "false", RATE_LIMIT_REQUESTS: "0" };
  return async (method: string, path: string, opts: { json?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.json !== undefined) headers["Content-Type"] = "application/json";
    const body = opts.json === undefined ? undefined : JSON.stringify(opts.json);
    const response = await app.fetch(new Request(`http://test${path}`, { method, headers, body }), bindings);
    const text = await response.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* JSON でない応答はそのまま */ }
    return { status: response.status, body: parsed };
  };
}

const LAYERS = ["global_knowledge", "team_knowledge", "project_decisions", "project_recent", "my_todos"];

/** 記憶を保存して ID を返す */
async function store(call: ReturnType<typeof client>, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call("POST", "/store", { json: { content, scope: "project", scope_id: "p", category: "process", tags: ["t"], headline: "テストの見出し", ...extra } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
}

const ids = (list: any[]) => list.map((m) => m.id);

test("一致しないクエリでは、どの層も空", async () => {
  const call = client(newDb());
  await store(call, "デプロイの手順を決めた", { type: "decision" });
  await store(call, "デプロイの知見", { type: "knowledge" });
  await store(call, "デプロイはグローバルの知見", { scope: "global", scope_id: null, type: "knowledge" });
  const r = await call("POST", "/context/p", { json: { query: "まったく関係のない語句" } });
  assert.equal(r.status, 200);
  for (const layer of LAYERS) assert.deepEqual(r.body[layer], [], layer);
  assert.equal(r.body.total_tokens, 0);
});

test("一致する層だけに入り、一致しない層は空（層ごとに埋め合わせない）", async () => {
  const call = client(newDb());
  const decision = await store(call, "署名の検証は必ず行う", { type: "decision" });
  await store(call, "デプロイの知見", { type: "knowledge" });
  await store(call, "グローバルの別の話", { scope: "global", scope_id: null, type: "knowledge" });
  const r = await call("POST", "/context/p", { json: { query: "署名" } });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.body.project_decisions), [decision]);
  for (const layer of ["global_knowledge", "team_knowledge", "project_recent", "my_todos"]) assert.deepEqual(r.body[layer], [], layer);
});

test("カテゴリ指定のときは、一致しなくてもそのカテゴリの記憶が入る（今どおり）", async () => {
  const call = client(newDb());
  const sec = await store(call, "認証の話", { type: "decision", category: "security" });
  await store(call, "別の話", { type: "decision", category: "api" });
  const r = await call("POST", "/context/p", { json: { query: "まったく関係のない語句", category: "security" } });
  assert.deepEqual(ids(r.body.project_decisions), [sec]);
});

test("exclude_ids の記憶は入らない（POST と GET）", async () => {
  const call = client(newDb());
  const a = await store(call, "デプロイ手順その1", { type: "decision" });
  const b = await store(call, "デプロイ手順その2", { type: "decision" });
  const c = await store(call, "デプロイ手順その3", { type: "decision" });
  const all = await call("POST", "/context/p", { json: { query: "デプロイ" } });
  assert.deepEqual(ids(all.body.project_decisions).sort(), [a, b, c].sort());
  const post = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: [a, b] } });
  assert.deepEqual(ids(post.body.project_decisions), [c]);
  const get = await call("GET", `/context/p?query=${encodeURIComponent("デプロイ")}&exclude_ids=${a},${b}`);
  assert.equal(get.status, 200);
  assert.deepEqual(ids(get.body.project_decisions), [c]);
  // 空の要素は捨てる
  const empties = await call("GET", `/context/p?query=${encodeURIComponent("デプロイ")}&exclude_ids=,${a},,${b},`);
  assert.deepEqual(ids(empties.body.project_decisions), [c]);
  // カンマの前後の空白は落とす（「a, b」でも 2 つとも外れる）
  const spaced = await call("GET", `/context/p?query=${encodeURIComponent("デプロイ")}&exclude_ids=${encodeURIComponent(` ${a} , ${b} `)}`);
  assert.deepEqual(ids(spaced.body.project_decisions), [c]);
  // 全部外せば層は空
  const none = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: [a, b, c] } });
  assert.deepEqual(none.body.project_decisions, []);
  assert.equal(none.body.total_tokens, 0);
});

test("exclude_ids で外した分の予算が次の記憶に回る", async () => {
  const call = client(newDb());
  const filler = "あ".repeat(60);
  // 1 位（デプロイを 2 回含む）〜 3 位。層の予算（0.3 × max_tokens）に 1 件ぶんしか入らない大きさにする
  const first = await store(call, `デプロイ デプロイ ${filler}`, { type: "decision", importance: 0.9 });
  const second = await store(call, `デプロイ ${filler}`, { type: "decision", importance: 0.8 });
  const third = await store(call, `デプロイ ${filler}`, { type: "decision", importance: 0.7 });
  const probe = await call("POST", "/context/p", { json: { query: "デプロイ", max_tokens: 100000 } });
  const tokens = probe.body.project_decisions[0].tokens as number;
  const maxTokens = Math.ceil((tokens * 2 + 2) / 0.3);
  const base = await call("POST", "/context/p", { json: { query: "デプロイ", max_tokens: maxTokens } });
  assert.equal(base.body.project_decisions[0].id, first);
  assert.ok(!ids(base.body.project_decisions).includes(third), "外す前は 3 位が入らない大きさにしてある");
  const excluded = await call("POST", "/context/p", { json: { query: "デプロイ", max_tokens: maxTokens, exclude_ids: [first] } });
  assert.deepEqual(ids(excluded.body.project_decisions), [second, third]);
});

test("exclude_ids の存在しない ID は無視する", async () => {
  const call = client(newDb());
  await store(call, "デプロイ手順", { type: "decision" });
  const plain = await call("POST", "/context/p", { json: { query: "デプロイ" } });
  const withGhost = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: ["no-such-id", "x".repeat(10)] } });
  assert.equal(withGhost.status, 200);
  assert.deepEqual(ids(withGhost.body.project_decisions), ids(plain.body.project_decisions));
  assert.equal(withGhost.body.total_tokens, plain.body.total_tokens);
});

test("exclude_ids は 500 件まで・1 つ 128 文字まで（境界）", async () => {
  const call = client(newDb());
  await store(call, "デプロイ手順", { type: "decision" });
  const q = encodeURIComponent("デプロイ");
  const many = (n: number) => Array.from({ length: n }, (_, i) => `id${i}`);

  assert.equal((await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: many(500) } })).status, 200);
  const over = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: many(501) } });
  assert.equal(over.status, 422);
  assert.equal(over.body.detail[0].type, "too_long");
  assert.deepEqual(over.body.detail[0].loc, ["body", "exclude_ids"]);
  assert.equal(over.body.detail[0].msg, "List should have at most 500 items after validation, not 501");

  assert.equal((await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: ["a".repeat(128)] } })).status, 200);
  const long = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: ["a".repeat(129)] } });
  assert.equal(long.status, 422);
  assert.equal(long.body.detail[0].type, "string_too_long");
  assert.deepEqual(long.body.detail[0].loc, ["body", "exclude_ids", 0]);
  assert.equal(long.body.detail[0].msg, "String should have at most 128 characters");

  // GET も同じ上限
  assert.equal((await call("GET", `/context/p?query=${q}&exclude_ids=${many(500).join(",")}`)).status, 200);
  const getOver = await call("GET", `/context/p?query=${q}&exclude_ids=${many(501).join(",")}`);
  assert.equal(getOver.status, 422);
  assert.equal(getOver.body.detail[0].type, "too_long");
  assert.deepEqual(getOver.body.detail[0].loc, ["query", "exclude_ids"]);
  assert.equal(getOver.body.detail[0].msg, "List should have at most 500 items after validation, not 501");
  // 空の要素は件数に数えない（500 件 + 末尾のカンマは 200）
  assert.equal((await call("GET", `/context/p?query=${q}&exclude_ids=${many(500).join(",")},,`)).status, 200);
  assert.equal((await call("GET", `/context/p?query=${q}&exclude_ids=${"a".repeat(128)}`)).status, 200);
  const getLong = await call("GET", `/context/p?query=${q}&exclude_ids=${"a".repeat(129)}`);
  assert.equal(getLong.status, 422);
  assert.equal(getLong.body.detail[0].type, "string_too_long");
  assert.deepEqual(getLong.body.detail[0].loc, ["query", "exclude_ids", 0]);

  // 型の誤り
  const num = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: [1] } });
  assert.equal(num.status, 422);
  assert.equal(num.body.detail[0].type, "string_type");
  assert.deepEqual(num.body.detail[0].loc, ["body", "exclude_ids", 0]);
  const notList = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: "a" } });
  assert.equal(notList.status, 422);
  assert.equal(notList.body.detail[0].type, "list_type");
  assert.deepEqual(notList.body.detail[0].loc, ["body", "exclude_ids"]);
});

test("exclude_ids に特殊文字の ID（'、%、日本語、空白）を入れても 200 で、ほかの記憶は外れない", async () => {
  const call = client(newDb());
  const a = await store(call, "デプロイ手順その1", { type: "decision" });
  const weird = ["a' OR '1'='1", "%", "_", "日本語のID", "with space", "x\"y", "a;DROP TABLE memories"];
  const r = await call("POST", "/context/p", { json: { query: "デプロイ", exclude_ids: weird } });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.body.project_decisions), [a]);
  const g = await call("GET", `/context/p?query=${encodeURIComponent("デプロイ")}&exclude_ids=${weird.map(encodeURIComponent).join(",")}`);
  assert.equal(g.status, 200);
  assert.deepEqual(ids(g.body.project_decisions), [a]);
});

test("record_access: false なら access_count と last_accessed_at を変えない（既定は +1）", async () => {
  const db = newDb();
  const call = client(db);
  const id = await store(call, "デプロイ手順", { type: "decision" });
  const row = () => db.raw.prepare("SELECT access_count, last_accessed_at FROM memories WHERE id = ?").get(id) as any;
  const before = row();
  assert.equal((await call("POST", "/context/p", { json: { query: "デプロイ", record_access: false } })).status, 200);
  assert.deepEqual(row(), before);
  assert.equal((await call("GET", `/context/p?query=${encodeURIComponent("デプロイ")}&record_access=false`)).status, 200);
  assert.deepEqual(row(), before);
  await call("POST", "/context/p", { json: { query: "デプロイ" } });
  assert.equal(row().access_count, before.access_count + 1);
  assert.notEqual(row().last_accessed_at, null);
  await call("POST", "/context/p", { json: { query: "デプロイ", record_access: true } });
  assert.equal(row().access_count, before.access_count + 2);
});

// ---- しきい値（min_score・min_ratio・min_weight） ----

/** 3 件の決定。A は 2 語、B と C は 1 語に一致する（クエリ "alpha beta"）。一致する語の idf はどちらも log(2.5) */
async function threeMemories(call: ReturnType<typeof client>) {
  const a = await store(call, "alpha beta の決定", { type: "decision" });
  const b = await store(call, "alpha だけの決定", { type: "decision" });
  const c = await store(call, "beta だけの決定", { type: "decision" });
  return { a, b, c };
}
const IDF = Math.log(2.5);
const post = (call: ReturnType<typeof client>, extra: Record<string, unknown>, query = "alpha beta") =>
  call("POST", "/context/p", { json: { query, debug: true, ...extra } });

test("min_score 未満の記憶は入らない（ちょうどは入る）", async () => {
  const call = client(newDb());
  const { a, b, c } = await threeMemories(call);
  const none = await post(call, { min_score: 0 });
  assert.deepEqual(ids(none.body.project_decisions).sort(), [a, b, c].sort());
  assert.equal(none.body.project_decisions[0].score, Math.round(IDF * 2 * 1e4) / 1e4);
  const exact = await post(call, { min_score: IDF });
  assert.deepEqual(ids(exact.body.project_decisions).sort(), [a, b, c].sort(), "B・C の点数ちょうどは入る");
  const over = await post(call, { min_score: IDF + 1e-9 });
  assert.deepEqual(ids(over.body.project_decisions), [a]);
  const huge = await post(call, { min_score: 1000 });
  assert.deepEqual(huge.body.project_decisions, []);
  // GET も同じ
  const get = await call("GET", `/context/p?query=alpha%20beta&min_score=${IDF + 1e-9}`);
  assert.deepEqual(ids(get.body.project_decisions), [a]);
});

test("min_ratio は層の最上位の点数に対する割合（ちょうどは入る）", async () => {
  const call = client(newDb());
  const { a, b, c } = await threeMemories(call);
  const half = await post(call, { min_ratio: 0.5 });
  assert.deepEqual(ids(half.body.project_decisions).sort(), [a, b, c].sort(), "B・C はちょうど最上位の半分");
  const over = await post(call, { min_ratio: 0.51 });
  assert.deepEqual(ids(over.body.project_decisions), [a]);
  const one = await post(call, { min_ratio: 1 });
  assert.deepEqual(ids(one.body.project_decisions), [a], "最上位自身は 1 でも入る");
  const zero = await post(call, { min_ratio: 0 });
  assert.equal(zero.body.project_decisions.length, 3);
});

test("min_ratio の基準は外す前の最上位（exclude_ids で最上位を外しても、2 位以下の合否は変わらない）", async () => {
  const call = client(newDb());
  const { a, b, c } = await threeMemories(call);
  const dropped = await post(call, { min_ratio: 0.6, exclude_ids: [a] });
  assert.deepEqual(dropped.body.project_decisions, [], "B・C は外す前の最上位の 0.5 倍なので落ちたまま");
  const kept = await post(call, { min_ratio: 0.5, exclude_ids: [a] });
  assert.deepEqual(ids(kept.body.project_decisions).sort(), [b, c].sort());
});

test("min_weight は一致した語の重みの合計（部品の語 1 つだけの一致は 0.5 と数える）", async () => {
  const call = client(newDb());
  const x = await store(call, "bravo だけ", { type: "decision" });
  const y = await store(call, "alpha だけ", { type: "decision" });
  const z = await store(call, "alpha と bravo-charlie", { type: "decision" });
  const q = "alpha bravo-charlie";
  const all = await post(call, { min_weight: 0 }, q);
  const w = Object.fromEntries(all.body.project_decisions.map((m: any) => [m.id, m.weight]));
  assert.deepEqual(w, { [x]: 0.5, [y]: 1, [z]: 3 });
  assert.deepEqual(ids((await post(call, { min_weight: 0.5 }, q)).body.project_decisions).sort(), [x, y, z].sort(), "ちょうどは入る");
  assert.deepEqual(ids((await post(call, { min_weight: 0.6 }, q)).body.project_decisions).sort(), [y, z].sort());
  assert.deepEqual(ids((await post(call, { min_weight: 1 }, q)).body.project_decisions).sort(), [y, z].sort());
  assert.deepEqual(ids((await post(call, { min_weight: 1.5 }, q)).body.project_decisions), [z]);
  assert.deepEqual((await post(call, { min_weight: 3.01 }, q)).body.project_decisions, []);
});

test("debug でなければ weight は応答に付かない", async () => {
  const call = client(newDb());
  await threeMemories(call);
  const r = await call("POST", "/context/p", { json: { query: "alpha beta" } });
  assert.equal("weight" in r.body.project_decisions[0], false);
});

test("しきい値は my_todos に当てない（弱い一致の自分の todo が入る）", async () => {
  const call = client(newDb());
  const strong = await store(call, "alpha beta の todo", { type: "todo", metadata: { owner: "me", status: "pending" } });
  const weak = await store(call, "alpha だけの todo", { type: "todo", metadata: { owner: "me", status: "pending" } });
  const r = await call("POST", "/context/p", { json: { query: "alpha beta", owner: "me", min_score: 1000, min_ratio: 1, min_weight: 100 } });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.body.my_todos).sort(), [strong, weak].sort());
});

test("カテゴリが一致した記憶にはしきい値を当てない（語の一致が無くても入る）", async () => {
  const call = client(newDb());
  const strong = await store(call, "alpha beta の決定", { type: "decision", category: "api" });
  const weakOther = await store(call, "alpha だけの決定", { type: "decision", category: "api" });
  const noMatch = await store(call, "関係のない決定", { type: "decision", category: "security" });
  const weakCat = await store(call, "beta だけの決定", { type: "decision", category: "security" });
  const r = await call("POST", "/context/p", { json: { query: "alpha beta", category: "security", min_score: 1000 } });
  assert.deepEqual(ids(r.body.project_decisions).sort(), [noMatch, weakCat].sort());
  const ratio = await call("POST", "/context/p", { json: { query: "alpha beta", category: "security", min_ratio: 1 } });
  assert.deepEqual(ids(ratio.body.project_decisions).sort(), [strong, noMatch, weakCat].sort(), "最上位は category でない A、2 位以下の category 一致は残る");
  assert.ok(!ids(ratio.body.project_decisions).includes(weakOther));
});

test("しきい値 0 は当てない。null・省略はサーバーの既定（min_weight 1）が当たる（ここの 3 件は重み 1 以上なので同じ結果）", async () => {
  const call = client(newDb());
  const { a, b, c } = await threeMemories(call);
  const expected = [a, b, c].sort();
  for (const extra of [{}, { min_score: 0, min_ratio: 0, min_weight: 0 }, { min_score: null, min_ratio: null, min_weight: null }]) {
    const r = await post(call, extra);
    assert.equal(r.status, 200);
    assert.deepEqual(ids(r.body.project_decisions).sort(), expected, JSON.stringify(extra));
  }
});

test("既定の min_weight 1 は重みの合計で判定する: 部品の語 2 つに一致（0.5 + 0.5 = 1）は通り、1 つだけ（0.5）は落ちる", async () => {
  const call = client(newDb());
  const one = await store(call, "bravo だけの決定", { type: "decision" });
  const two = await store(call, "bravo と charlie の決定", { type: "decision" });
  const q = "bravo-charlie";
  const all = await post(call, { min_weight: 0 }, q);
  const w = Object.fromEntries(all.body.project_decisions.map((m: any) => [m.id, m.weight]));
  assert.deepEqual(w, { [one]: 0.5, [two]: 1 });
  assert.deepEqual(ids((await post(call, {}, q)).body.project_decisions), [two], "省略すると既定の 1 が当たる");
});

test("既定のしきい値（min_weight 1）: 省略すると部品の語 1 つだけの一致は落ち、0 を送れば入る。my_todos とカテゴリ一致は対象外", async () => {
  const call = client(newDb());
  const sub = await store(call, "bravo だけ", { type: "decision" });
  const full = await store(call, "alpha だけ", { type: "decision" });
  const cat = await store(call, "関係のない決定", { type: "decision", category: "security" });
  const todo = await store(call, "bravo の todo", { type: "todo", metadata: { owner: "me", status: "pending" } });
  const q = "alpha bravo-charlie";
  const req = (extra: Record<string, unknown>) =>
    call("POST", "/context/p", { json: { query: q, category: "security", owner: "me", debug: true, ...extra } });
  const dflt = await req({});
  assert.deepEqual(ids(dflt.body.project_decisions).sort(), [full, cat].sort(), "部品の語だけ（重み 0.5）の記憶は既定で落ちる");
  assert.deepEqual(ids(dflt.body.my_todos), [todo], "my_todos は対象外");
  assert.deepEqual(ids((await req({ min_weight: 0 })).body.project_decisions).sort(), [sub, full, cat].sort(), "0 を送れば入る");
  assert.deepEqual(ids((await req({ min_weight: null })).body.project_decisions).sort(), [full, cat].sort(), "null は既定のまま");
});

test("しきい値は層ごとに判定する（別の層の最上位は基準にならない）", async () => {
  const call = client(newDb());
  await store(call, "alpha beta の決定", { type: "decision" });
  const recent = await store(call, "alpha だけの作業", { type: "work" });
  const r = await post(call, { min_ratio: 1 });
  assert.deepEqual(ids(r.body.project_recent), [recent], "work の層では alpha だけの記憶が最上位");
});

test("しきい値の範囲の外は 422（POST と GET）。境界は 200", async () => {
  const call = client(newDb());
  await threeMemories(call);
  const cases: [string, number, string, string][] = [
    ["min_score", -0.1, "greater_than_equal", "Input should be greater than or equal to 0"],
    ["min_ratio", 1.01, "less_than_equal", "Input should be less than or equal to 1"],
    ["min_ratio", -0.01, "greater_than_equal", "Input should be greater than or equal to 0"],
    ["min_weight", -1, "greater_than_equal", "Input should be greater than or equal to 0"],
  ];
  for (const [field, value, type, msg] of cases) {
    const p = await call("POST", "/context/p", { json: { query: "alpha", [field]: value } });
    assert.equal(p.status, 422, `${field}=${value}`);
    assert.equal(p.body.detail[0].type, type);
    assert.deepEqual(p.body.detail[0].loc, ["body", field]);
    assert.equal(p.body.detail[0].msg, msg);
    const g = await call("GET", `/context/p?query=alpha&${field}=${value}`);
    assert.equal(g.status, 422, `GET ${field}=${value}`);
    assert.equal(g.body.detail[0].type, type);
    assert.deepEqual(g.body.detail[0].loc, ["query", field]);
  }
  const bad = await call("POST", "/context/p", { json: { query: "alpha", min_score: "abc" } });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.detail[0].type, "float_parsing");
  const list = await call("POST", "/context/p", { json: { query: "alpha", min_weight: [1] } });
  assert.equal(list.status, 422);
  assert.equal(list.body.detail[0].type, "float_type");
  for (const ok of [{ min_score: 0 }, { min_ratio: 0 }, { min_ratio: 1 }, { min_weight: 0 }]) {
    assert.equal((await call("POST", "/context/p", { json: { query: "alpha", ...ok } })).status, 200, JSON.stringify(ok));
  }
});

test("特殊文字のクエリにしきい値を付けても 200（語が取れなければ空）", async () => {
  const call = client(newDb());
  await store(call, "100% のカバレッジ 'quote' \"dq\" ; DROP", { type: "decision" });
  for (const q of ["'; DROP TABLE memories;--", "%_", "😀🔥", "<script>alert(1)</script>"]) {
    const r = await call("POST", "/context/p", { json: { query: q, min_score: 0.5, min_ratio: 0.5, min_weight: 0.5 } });
    assert.equal(r.status, 200, q);
  }
});
