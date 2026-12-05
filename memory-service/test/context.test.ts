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
  const r = await call("POST", "/store", { json: { content, scope: "project", scope_id: "p", category: "process", tags: ["t"], ...extra } });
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
