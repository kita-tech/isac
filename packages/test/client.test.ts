import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { createClient, type EditStoreBody, type StoreBody } from "../client/src/client";
import { IsacError, exitCodeOf } from "../client/src/errors";

type Call = { url: string; init: RequestInit };
function mk(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  o: { apiKey?: string | null; deadline?: number } = {},
) {
  const calls: Call[] = [];
  const fetchFn = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  const client = createClient({
    baseUrl: "http://x.test",
    apiKey: o.apiKey ?? null,
    fetch: fetchFn,
    deadline: o.deadline ?? Date.now() + 10000,
    now: Date.now,
    actor: "agent:codex",
  });
  return { client, calls };
}
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const hit = { id: "a", headline: "h", review_flag: null, scenes: ["build"], extra_field: 1 };
const storeBody: StoreBody = {
  type: "knowledge", content: "c", headline: "h", category: "other", tags: ["t"], scenes: ["build"],
  scope: "project", scope_id: "p", source: "agent:codex",
  metadata: { isac_origin: { v: 1, agent: "codex", method: "explicit" } },
};
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { assert.ok(e instanceof IsacError, String(e)); return (e as IsacError).code; }
  return "OK";
}
function netErr(c: string) {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: c }) });
}

test("URL はパスごとに 1 回だけエンコードされる", async () => {
  const { client, calls } = mk(() => json({ scene: [], extra: [] }));
  await client.find("demo+あ", { scenes: ["build"], query: "q", extra: 1 });
  assert.equal(calls[0].url, "http://x.test/context/demo%2B%E3%81%82/find");
  const m = mk(() => json({ scene: [], extra: [] }));
  await m.client.find("demo+%E3", { scenes: [], query: "q", extra: 0 });
  assert.equal(m.calls[0].url, "http://x.test/context/demo%2B%25E3/find");
  assert.equal(m.calls[0].init.method, "POST");
});

test("鍵なしならヘッダー無し、鍵ありなら X-API-Key", async () => {
  const a = mk(() => json({ user_id: "u", team_id: null }));
  await a.client.me();
  assert.equal(new Headers(a.calls[0].init.headers).has("x-api-key"), false);
  const b = mk(() => json({ user_id: "u", team_id: null }), { apiKey: "k1" });
  await b.client.me();
  assert.equal(new Headers(b.calls[0].init.headers).get("x-api-key"), "k1");
  assert.equal(new Headers(b.calls[0].init.headers).has("x-isac-actor"), false);
});

test("store は X-ISAC-Actor を付け、POST /store に JSON を送る", async () => {
  const { client, calls } = mk(() => json({ id: "i", created: true, revision: 1, warnings: [], z: 1 }));
  const r = await client.store(storeBody);
  assert.deepEqual(r, { id: "i", created: true, revision: 1, warnings: [] });
  assert.equal(calls[0].url, "http://x.test/store");
  assert.equal(new Headers(calls[0].init.headers).get("x-isac-actor"), "agent:codex");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), storeBody);
});

test("read は GET /memory/{id}（turn なし）", async () => {
  const { client, calls } = mk(() => json({}));
  await code(client.read("a/b"));
  assert.equal(calls[0].url, "http://x.test/memory/a%2Fb");
  assert.equal(calls[0].init.method, "GET");
});

test("HTTP ステータスの変換（読み取り）", async () => {
  const table: Array<[number, string]> = [
    [401, "AUTH"], [403, "DENIED"], [404, "NOT_FOUND"], [409, "CONFLICT"], [429, "RATE_LIMITED"],
    [422, "INVALID_INPUT"], [400, "INVALID_INPUT"], [413, "INVALID_INPUT"], [500, "UNAVAILABLE"], [503, "UNAVAILABLE"],
  ];
  for (const [s, c] of table) {
    const { client } = mk(() => json({ detail: "secret-body" }, s));
    assert.equal(await code(client.read("a")), c, String(s));
  }
});

test("HTTP ステータスの変換（書き込み）", async () => {
  const table: Array<[number, string]> = [
    [401, "AUTH"], [403, "DENIED"], [404, "NOT_FOUND"], [409, "CONFLICT"], [429, "RATE_LIMITED"],
    [422, "INVALID_INPUT"], [500, "WRITE_UNKNOWN"], [502, "WRITE_UNKNOWN"],
  ];
  for (const [s, c] of table) {
    const { client } = mk(() => json({ detail: "x" }, s));
    assert.equal(await code(client.store(storeBody)), c, String(s));
  }
});

test("接続前の失敗は read/store ともに UNAVAILABLE、その他の通信失敗は read=UNAVAILABLE/store=WRITE_UNKNOWN", async () => {
  for (const c of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]) {
    const { client } = mk(() => { throw netErr(c); });
    assert.equal(await code(client.me()), "UNAVAILABLE", c);
    assert.equal(await code(client.store(storeBody)), "UNAVAILABLE", c);
  }
  const direct = mk(() => { throw Object.assign(new Error("e"), { code: "ECONNREFUSED" }); });
  assert.equal(await code(direct.client.store(storeBody)), "UNAVAILABLE");
  const other = mk(() => { throw netErr("ECONNRESET"); });
  assert.equal(await code(other.client.me()), "UNAVAILABLE");
  assert.equal(await code(other.client.store(storeBody)), "WRITE_UNKNOWN");
});

test("invalid-body: 200 で HTML・欠けた JSON", async () => {
  const html = () => new Response("<html>oops</html>", { status: 200 });
  assert.equal(await code(mk(html).client.read("a")), "INVALID_RESPONSE");
  assert.equal(await code(mk(html).client.find("p", { scenes: [], query: "q", extra: 0 })), "INVALID_RESPONSE");
  assert.equal(await code(mk(html).client.me()), "INVALID_RESPONSE");
  assert.equal(await code(mk(html).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ id: "i", created: true, revision: 0, warnings: [] })).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ id: "i", created: true, revision: 1.5, warnings: [] })).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ created: true, revision: 1, warnings: [] })).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ id: "i", created: true, revision: 1 })).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ id: "i", created: true, revision: 1, warnings: [1] })).client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ scene: [] })).client.find("p", { scenes: [], query: "q", extra: 0 })), "INVALID_RESPONSE");
  assert.equal(await code(mk(() => json({ scene: [{ id: 1 }], extra: [] })).client.find("p", { scenes: [], query: "q", extra: 0 })), "INVALID_RESPONSE");
  assert.equal(await code(mk(() => json({ id: "a" })).client.read("a")), "INVALID_RESPONSE");
  assert.equal(await code(mk(() => json({ user_id: 3 })).client.me()), "INVALID_RESPONSE");
  assert.equal(await code(mk(() => json(null)).client.read("a")), "INVALID_RESPONSE");
});

test("期限切れ: fetch に AbortSignal が渡り、読み取り=UNAVAILABLE・書き込み=WRITE_UNKNOWN", async () => {
  const hang = (_u: string, init: RequestInit) =>
    new Promise<Response>((_res, rej) => {
      init.signal!.addEventListener("abort", () => rej(init.signal!.reason));
    });
  const r = mk(hang, { deadline: Date.now() + 30 });
  assert.equal(await code(r.client.me()), "UNAVAILABLE");
  assert.ok(r.calls[0].init.signal instanceof AbortSignal);
  const w = mk(hang, { deadline: Date.now() + 30 });
  assert.equal(await code(w.client.store(storeBody)), "WRITE_UNKNOWN");
});

test("期限が過ぎていれば fetch を呼ばない（読み取り・書き込みとも UNAVAILABLE）", async () => {
  const a = mk(() => json({}), { deadline: Date.now() - 1 });
  assert.equal(await code(a.client.me()), "UNAVAILABLE");
  assert.equal(await code(a.client.store(storeBody)), "UNAVAILABLE");
  assert.equal(a.calls.length, 0);
});

test("余分な項目は結果に残らない", async () => {
  const row = {
    id: "a", scope: "project", scope_id: "p", type: "knowledge", content: "c", headline: "h", revision: 2,
    review_flag: null, deprecated: false, provisional: false, owner: "x", metadata: {}, tags: ["t"],
  };
  const f = await mk(() => json({ scene: [hit], extra: [hit], other: 1 })).client.find("p", { scenes: [], query: "q", extra: 0 });
  assert.deepEqual(f, { scene: [{ id: "a", headline: "h", review_flag: null, scenes: ["build"] }], extra: [{ id: "a", headline: "h", review_flag: null, scenes: ["build"] }] });
  const r = await mk(() => json(row)).client.read("a");
  assert.deepEqual(Object.keys(r).sort(), ["content", "deprecated", "headline", "id", "provisional", "review_flag", "revision", "scope", "scope_id", "type"]);
  const m = await mk(() => json({ user_id: "u", team_id: "t", more: 1 })).client.me();
  assert.deepEqual(m, { user_id: "u", team_id: "t", is_shared_admin_key: null });
});

test("client-me-shared-admin: is_shared_admin_key は真偽値・無ければ null・ほかは INVALID_RESPONSE", async () => {
  assert.deepEqual(await mk(() => json({ user_id: "u", team_id: null, is_shared_admin_key: true })).client.me(),
    { user_id: "u", team_id: null, is_shared_admin_key: true });
  assert.deepEqual(await mk(() => json({ user_id: "u", team_id: null, is_shared_admin_key: false })).client.me(),
    { user_id: "u", team_id: null, is_shared_admin_key: false });
  assert.deepEqual(await mk(() => json({ user_id: "u", team_id: null })).client.me(),
    { user_id: "u", team_id: null, is_shared_admin_key: null });
  assert.deepEqual(await mk(() => json({ user_id: "u", team_id: null, is_shared_admin_key: null })).client.me(),
    { user_id: "u", team_id: null, is_shared_admin_key: null });
  for (const bad of ["yes", 1, 0, {}, []]) {
    assert.equal(await code(mk(() => json({ user_id: "u", team_id: null, is_shared_admin_key: bad })).client.me()), "INVALID_RESPONSE", JSON.stringify(bad));
  }
  // 単発の find・read・save の出力の形は変わらない（me の項目が足されても、ほかの操作の結果の項目は同じ）
  const row = {
    id: "a", scope: "project", scope_id: "p", type: "knowledge", content: "c", headline: "h", revision: 2,
    review_flag: null, deprecated: false, provisional: false, is_shared_admin_key: "yes",
  };
  const r = await mk(() => json(row)).client.read("a");
  assert.deepEqual(Object.keys(r).sort(), ["content", "deprecated", "headline", "id", "provisional", "review_flag", "revision", "scope", "scope_id", "type"]);
  const f = await mk(() => json({ scene: [hit], extra: [], is_shared_admin_key: "yes" })).client.find("p", { scenes: [], query: "q", extra: 0 });
  assert.deepEqual(f, { scene: [{ id: "a", headline: "h", review_flag: null, scenes: ["build"] }], extra: [] });
  const st = await mk(() => json({ id: "i", created: true, revision: 1, warnings: [], is_shared_admin_key: "yes" })).client.store(storeBody);
  assert.deepEqual(st, { id: "i", created: true, revision: 1, warnings: [] });
});

test("エラーメッセージに本文・鍵・クエリを含めない", async () => {
  const { client } = mk(() => json({ detail: "SECRET-BODY" }, 500), { apiKey: "KEY123" });
  try { await client.find("p", { scenes: [], query: "SEARCHWORD", extra: 0 }); assert.fail(); } catch (e) {
    const m = (e as Error).message;
    assert.ok(!m.includes("SECRET-BODY") && !m.includes("KEY123") && !m.includes("SEARCHWORD"));
  }
});

test("IsacError.retryable と exitCodeOf", () => {
  assert.equal(new IsacError("UNAVAILABLE", "x").retryable, true);
  assert.equal(new IsacError("RATE_LIMITED", "x").retryable, true);
  assert.equal(new IsacError("WRITE_UNKNOWN", "x").retryable, false);
  assert.equal(new IsacError("AUTH", "x").retryable, false);
  const m: Record<string, number> = {
    INVALID_INPUT: 2, CONFIG: 2, UNSUPPORTED: 2, AUTH: 3, DENIED: 3, NOT_FOUND: 3,
    UNAVAILABLE: 4, RATE_LIMITED: 4, CONFLICT: 5, FILTER_FAILED: 5, INVALID_RESPONSE: 5, WRITE_UNKNOWN: 5, INTERNAL: 5,
  };
  for (const [c, n] of Object.entries(m)) assert.equal(exitCodeOf(c as any), n, c);
});

test("本物のサーバーが 302 を返したら read=INVALID_RESPONSE・store=WRITE_UNKNOWN（鍵は転送されない）", async () => {
  let hits = 0;
  const srv = createServer((_req, res) => { hits++; res.writeHead(302, { location: "http://127.0.0.1:1/x" }); res.end(); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const client = createClient({
      baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", fetch, deadline: Date.now() + 5000, now: Date.now, actor: "agent:codex",
    });
    assert.equal(await code(client.read("a")), "INVALID_RESPONSE");
    assert.equal(await code(client.store(storeBody)), "WRITE_UNKNOWN");
    assert.equal(hits, 2);
  } finally {
    srv.close();
  }
});

const turnRow = {
  id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "c", headline: "h", revision: 2,
  review_flag: null, deprecated: false, provisional: true, session_id: "s1", access_count: 1,
};

test("client-turn-requests: 印付きの read は ?turn=、find の本文に session_id。応答の session_id は内部の結果に残る", async () => {
  const a = mk(() => json(turnRow));
  const r = await a.client.readTurn("m1", "abcd1234");
  assert.equal(a.calls[0].url, "http://x.test/memory/m1?turn=abcd1234");
  assert.equal(a.calls[0].init.method, "GET");
  assert.equal(r.session_id, "s1");
  // 欠けていれば null。文字列でも null でもなければ不正な応答
  const { session_id: _drop, ...noSid } = turnRow;
  assert.equal((await mk(() => json(noSid)).client.readTurn("m1", "abcd1234")).session_id, null);
  assert.equal(await code(mk(() => json({ ...turnRow, session_id: 1 })).client.readTurn("m1", "abcd1234")), "INVALID_RESPONSE");
  assert.equal(await code(mk(() => json({ id: "m1" })).client.readTurn("m1", "abcd1234")), "INVALID_RESPONSE");
  // 単発の read は ?turn= を付けない
  const b = mk(() => json(turnRow));
  await b.client.read("m1");
  assert.equal(b.calls[0].url, "http://x.test/memory/m1");
  // find：ターン付きは session_id を送り、単発は送らない
  const f = mk(() => json({ scene: [], extra: [] }));
  await f.client.find("demo", { scenes: ["design"], query: "q", extra: 1, session_id: "s1" });
  await f.client.find("demo", { scenes: ["design"], query: "q", extra: 1 });
  assert.deepEqual(JSON.parse(String(f.calls[0].init.body)), { scenes: ["design"], query: "q", extra: 1, session_id: "s1" });
  assert.deepEqual(JSON.parse(String(f.calls[1].init.body)), { scenes: ["design"], query: "q", extra: 1 });
});

test("client-turn-requests: 単発の execute は find に session_id を付けず、read の出力に session_id を出さない", async () => {
  const { execute } = await import("../runtime/src/execute");
  const m = mk((url) => (url.includes("/find") ? json({ scene: [], extra: [] }) : json({ ...turnRow, provisional: false })));
  const ctx = { projectId: "demo", projectSource: "local" as const, client: m.client, agent: "codex" as const, writable: true, mask: async (t: string) => t };
  const f = await execute(ctx, { v: 1, op: "find", input: { scenes: ["design"], query: "q", extra: 1 } });
  assert.equal(f.ok, true);
  assert.equal("session_id" in JSON.parse(String(m.calls[0].init.body)), false);
  const r = await execute(ctx, { v: 1, op: "read", input: { id: "m1" } });
  assert.equal(r.ok, true);
  assert.equal(m.calls[1].url, "http://x.test/memory/m1");
  assert.equal(JSON.stringify(r).includes("session_id"), false);
});

test("client-read-unchanged: 単発の read の結果のキーは今のまま（session_id を足さない）", async () => {
  const r = await mk(() => json(turnRow)).client.read("m1");
  assert.deepEqual(Object.keys(r).sort(), ["content", "deprecated", "headline", "id", "provisional", "review_flag", "revision", "scope", "scope_id", "type"]);
});

const editBody: EditStoreBody = {
  content: "Python: a.py を編集", headline: "「a.py」の編集の記録", type: "work", importance: 0.3, scope: "project", scope_id: "p",
  category: "backend", tags: ["python"], scenes: ["build"], source: "hook:post-edit", session_id: "s1",
  metadata: { file: "/x/a.py", filename: "a.py", extension: "py", directory: "/x", action: "edit", user: "u", team_id: "" },
};

test("client-store-edit: 編集の記録を POST /store にそのまま送り、応答と失敗は store と同じに扱う", async () => {
  const { client, calls } = mk(() => json({ id: "i", created: true, revision: 1, warnings: ["w"], z: 1 }), { apiKey: "k1" });
  assert.deepEqual(await client.storeEdit(editBody), { id: "i", created: true, revision: 1, warnings: ["w"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://x.test/store");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(new Headers(calls[0].init.headers).get("x-api-key"), "k1");
  assert.equal(new Headers(calls[0].init.headers).get("x-isac-actor"), "agent:codex");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), editBody);

  const table: Array<[number, string]> = [[401, "AUTH"], [403, "DENIED"], [422, "INVALID_INPUT"], [500, "WRITE_UNKNOWN"]];
  for (const [status, want] of table) {
    const m = mk(() => json({}, status));
    assert.equal(await code(m.client.storeEdit(editBody)), want, String(status));
    assert.equal(m.calls.length, 1, `${status}: 再送しない`);
  }
  assert.equal(await code(mk(() => json({ id: "i", created: true, revision: 1 })).client.storeEdit(editBody)), "WRITE_UNKNOWN");
});

const usageBody = {
  turns: [{
    turn: "abcd1234", session_id: "s1", project_id: "demo", shown_at: "2026-12-14T00:00:00.000Z", status: "reported" as const,
    scenes: ["design"], matched: [{ memory_id: "m1", scenes: ["design"] }], items: [{ memory_id: "m1", outcome: "used" as const }],
  }],
};
const usageRow = { turn: "abcd1234", session_id: "s1", result: "accepted" };

test("usage-response-shapes: POST /usage/report の 200 は形を確かめ、422 だけを unprocessable にする", async () => {
  const { client, calls } = mk(() => json({ results: [{ ...usageRow, reason: "x", extra: 1 }, { turn: "efef1234", session_id: "s1", result: "rejected" }] }), { apiKey: "k1" });
  assert.deepEqual(await client.reportUsage(usageBody), {
    kind: "ok", results: [usageRow, { turn: "efef1234", session_id: "s1", result: "rejected" }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://x.test/usage/report");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(new Headers(calls[0].init.headers).get("x-api-key"), "k1");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), usageBody);
  assert.deepEqual(await mk(() => json({ results: [] })).client.reportUsage(usageBody), { kind: "ok", results: [] });

  const bad: Array<[string, () => Response]> = [
    ["JSON でない", () => new Response("<html>", { status: 200 })],
    ["空の本文", () => new Response("", { status: 200 })],
    ["results が無い", () => json({})],
    ["results が配列でない", () => json({ results: {} })],
    ["results が null", () => json({ results: null })],
    ["全体が配列", () => json([usageRow])],
    ["全体が null", () => json(null)],
    ["行がオブジェクトでない", () => json({ results: ["abcd1234"] })],
    ["行が null", () => json({ results: [null] })],
    ["turn が数値", () => json({ results: [{ ...usageRow, turn: 1 }] })],
    ["turn が無い", () => json({ results: [{ session_id: "s1", result: "accepted" }] })],
    ["session_id が null", () => json({ results: [{ ...usageRow, session_id: null }] })],
    ["result が知らない値", () => json({ results: [{ ...usageRow, result: "ok" }] })],
    ["result が無い", () => json({ results: [{ turn: "abcd1234", session_id: "s1" }] })],
    ["後の行だけ壊れている", () => json({ results: [usageRow, { ...usageRow, result: 1 }] })],
  ];
  for (const [name, res] of bad) assert.equal(await code(mk(res).client.reportUsage(usageBody)), "WRITE_UNKNOWN", name);

  const u = mk(() => json({ detail: "報告が大きすぎる" }, 422));
  assert.deepEqual(await u.client.reportUsage(usageBody), { kind: "unprocessable" });
  assert.equal(u.calls.length, 1, "再送しない");
  const table: Array<[number, string]> = [
    [400, "INVALID_INPUT"], [401, "AUTH"], [403, "DENIED"], [404, "NOT_FOUND"], [405, "INVALID_INPUT"], [413, "INVALID_INPUT"],
    [429, "RATE_LIMITED"], [500, "WRITE_UNKNOWN"], [503, "WRITE_UNKNOWN"],
  ];
  for (const [status, want] of table) assert.equal(await code(mk(() => json({}, status)).client.reportUsage(usageBody)), want, String(status));
  assert.equal(await code(mk(() => { throw netErr("ECONNREFUSED"); }).client.reportUsage(usageBody)), "UNAVAILABLE");
  assert.equal(await code(mk(() => { throw netErr("ECONNRESET"); }).client.reportUsage(usageBody)), "WRITE_UNKNOWN");
  assert.equal(await code(mk(() => json({ results: [] }), { deadline: Date.now() - 1 }).client.reportUsage(usageBody)), "UNAVAILABLE");
  // 422 を unprocessable にするのは利用報告だけ
  assert.equal(await code(mk(() => json({}, 422)).client.store(storeBody)), "INVALID_INPUT");
});

test("TransportError INVALID_RESPONSE は読み取りと書き込みで区別する", async () => {
  const { client } = mk(() => {
    throw Object.assign(new Error(), { name: "TransportError", phase: "response", reason: "INVALID_RESPONSE" });
  });
  assert.equal(await code(client.me()), "INVALID_RESPONSE");
  assert.equal(await code(client.find("p", { scenes: [], query: "q", extra: 0 })), "INVALID_RESPONSE");
  assert.equal(await code(client.read("m")), "INVALID_RESPONSE");
  assert.equal(await code(client.store(storeBody)), "WRITE_UNKNOWN");
  assert.equal(await code(client.storeEdit(editBody)), "WRITE_UNKNOWN");
  assert.equal(await code(client.reportUsage(usageBody)), "WRITE_UNKNOWN");
});
