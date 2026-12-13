import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, type Client } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import { validateRequest } from "../runtime/src/validate";
import { execute, type RuntimeContext } from "../runtime/src/execute";
import type { V1Request, V1Response } from "../runtime/src/types";
import { checkResponse } from "./schema-check";

const PROJECT = "demo";
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const hit = (id: string, scenes = ["design"]) => ({ id, headline: `h-${id}`, review_flag: null, scenes });
const row = (o: Record<string, unknown> = {}) => ({
  id: "m1", scope: "project", scope_id: PROJECT, type: "knowledge", content: "本文-SECRET-BODY",
  headline: "見出し", revision: 1, review_flag: null, deprecated: false, provisional: false, ...o,
});

type Call = { url: string; init: RequestInit };
/** 本物の createClient に偽の fetch を差し込む。routes はパスの末尾で引く。 */
function mk(routes: Record<string, () => Response | Promise<Response>>, ctxOver: Partial<RuntimeContext> = {}) {
  const calls: Call[] = [];
  const fetchFn = (async (url: any, init: any) => {
    const u = String(url);
    calls.push({ url: u, init });
    const path = new URL(u).pathname;
    const key = Object.keys(routes).find((k) => path === k || path.endsWith(k));
    if (!key) return json({ detail: "no route" }, 500);
    return routes[key]();
  }) as typeof fetch;
  const client = createClient({
    baseUrl: "http://stub.test", apiKey: null, fetch: fetchFn, deadline: Date.now() + 10_000, now: Date.now,
    actor: "agent:codex",
  });
  const ctx: RuntimeContext = {
    projectId: PROJECT, projectSource: "local", client, agent: "codex", writable: true, mask: async (t) => t, ...ctxOver,
  };
  return { ctx, calls };
}

const ALL_CALLS: Call[] = [];
async function exec(ctx: RuntimeContext, req: V1Request, calls: Call[]): Promise<V1Response> {
  const res = await execute(ctx, req);
  assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
  ALL_CALLS.push(...calls);
  return res;
}
function errCode(res: V1Response): string {
  return res.ok ? "OK" : res.error.code;
}

const findReq = (o: Partial<{ query: string; extra: number }> = {}): V1Request =>
  validateRequest({ v: 1, op: "find", input: { scenes: ["design"], query: o.query ?? "検索語", extra: o.extra ?? 10 } });
const readReq = (id = "m1"): V1Request => validateRequest({ v: 1, op: "read", input: { id } });
const saveInput = {
  type: "knowledge", content: "本文", headline: "見出し", category: "test", tags: ["agent-runtime"], scenes: ["test"],
};
const saveReq = (o: Record<string, unknown> = {}): V1Request =>
  validateRequest({ v: 1, op: "save", input: { ...saveInput, ...o } });

// ---- find ----

test("find: 合計 101 件なら extra を全件残し、scene を先頭から削って truncated:true", async () => {
  const scene = Array.from({ length: 51 }, (_, i) => hit(`s${i}`));
  const extra = Array.from({ length: 50 }, (_, i) => hit(`e${i}`, ["build"]));
  const { ctx, calls } = mk({ "/find": () => json({ scene, extra }) });
  const res = await exec(ctx, findReq({ extra: 50 }), calls);
  assert.ok(res.ok && res.op === "find");
  assert.equal(res.data.truncated, true);
  assert.equal(res.data.extra.length, 50);
  assert.deepEqual(res.data.scene.map((h) => h.id), scene.slice(0, 50).map((h) => h.id));
});

test("find: ちょうど 100 件は削らず truncated:false", async () => {
  const scene = Array.from({ length: 50 }, (_, i) => hit(`s${i}`));
  const extra = Array.from({ length: 50 }, (_, i) => hit(`e${i}`));
  const { ctx, calls } = mk({ "/find": () => json({ scene, extra }) });
  const res = await exec(ctx, findReq({ extra: 50 }), calls);
  assert.ok(res.ok && res.op === "find");
  assert.equal(res.data.truncated, false);
  assert.equal(res.data.scene.length + res.data.extra.length, 100);
});

test("find: scene が 100 件を超え extra が 0 件なら scene の先頭 100 件", async () => {
  const scene = Array.from({ length: 120 }, (_, i) => hit(`s${i}`));
  const { ctx, calls } = mk({ "/find": () => json({ scene, extra: [] }) });
  const res = await exec(ctx, findReq({ extra: 0 }), calls);
  assert.ok(res.ok && res.op === "find");
  assert.equal(res.data.truncated, true);
  assert.equal(res.data.scene.length, 100);
  assert.equal(res.data.scene[99].id, "s99");
});

test("find: ID が重なれば先に出た方を残す（scene → extra の順、同じ列の中でも）", async () => {
  const { ctx, calls } = mk({
    "/find": () => json({ scene: [hit("a"), hit("b"), hit("a")], extra: [hit("b", ["build"]), hit("c", ["build"])] }),
  });
  const res = await exec(ctx, findReq(), calls);
  assert.ok(res.ok && res.op === "find");
  assert.deepEqual(res.data.scene.map((h) => h.id), ["a", "b"]);
  assert.deepEqual(res.data.extra.map((h) => h.id), ["c"]);
  assert.equal(res.data.truncated, false);
});

test("find: 重複を除いた後で 100 件以内なら truncated:false", async () => {
  const scene = Array.from({ length: 60 }, (_, i) => hit(`s${i}`));
  const extra = Array.from({ length: 50 }, (_, i) => hit(`s${i}`)); // 全部 scene と重なる
  const { ctx, calls } = mk({ "/find": () => json({ scene, extra }) });
  const res = await exec(ctx, findReq({ extra: 50 }), calls);
  assert.ok(res.ok && res.op === "find");
  assert.equal(res.data.truncated, false);
  assert.equal(res.data.scene.length, 60);
  assert.equal(res.data.extra.length, 0);
});

test("find: 余分な項目は投影で落とし、送る本文は scenes・query・extra で URL はプロジェクト", async () => {
  const { ctx, calls } = mk({ "/find": () => json({ scene: [{ ...hit("a"), access_count: 9 }], extra: [], x: 1 }) });
  const res = await exec(ctx, findReq({ query: "q1", extra: 3 }), calls);
  assert.ok(res.ok && res.op === "find");
  assert.deepStrictEqual(res.data.scene[0], hit("a"));
  assert.equal(calls[0].url, "http://stub.test/context/demo/find");
  assert.deepStrictEqual(JSON.parse(String(calls[0].init.body)), { scenes: ["design"], query: "q1", extra: 3 });
});

test("find: 知らない場面・不正な ID の命中は INVALID_RESPONSE", async () => {
  for (const bad of [hit("a", ["nope"]), hit("a b"), { ...hit("a"), headline: "" }, hit("a", ["design", "design"])]) {
    const { ctx, calls } = mk({ "/find": () => json({ scene: [bad], extra: [] }) });
    assert.equal(errCode(await exec(ctx, findReq(), calls)), "INVALID_RESPONSE");
  }
});

test("find: 404 は UNSUPPORTED（古いサービス）", async () => {
  const { ctx, calls } = mk({ "/find": () => json({ detail: "x" }, 404) });
  const res = await exec(ctx, findReq(), calls);
  assert.equal(errCode(res), "UNSUPPORTED");
  assert.equal(calls.length, 1);
});

test("find: 検索語をマスクしてから送る", async () => {
  const { ctx, calls } = mk({ "/find": () => json({ scene: [], extra: [] }) }, {
    mask: async (t) => t.replace("TOKEN", "[MASKED]"),
  });
  await exec(ctx, findReq({ query: "a TOKEN b" }), calls);
  assert.equal(JSON.parse(String(calls[0].init.body)).query, "a [MASKED] b");
});

test("find: マスクで検索語が空白だけ・長すぎになれば INVALID_INPUT で送らない", async () => {
  for (const mask of [async () => "  ", async () => "", async (t: string) => t + "x".repeat(20_000)]) {
    const { ctx, calls } = mk({ "/find": () => json({ scene: [], extra: [] }) }, { mask });
    assert.equal(errCode(await exec(ctx, findReq(), calls)), "INVALID_INPUT");
    assert.equal(calls.length, 0);
  }
});

test("find: マスクが FILTER_FAILED なら送らない", async () => {
  const { ctx, calls } = mk({ "/find": () => json({ scene: [], extra: [] }) }, {
    mask: async () => {
      throw new IsacError("FILTER_FAILED", "x");
    },
  });
  assert.equal(errCode(await exec(ctx, findReq(), calls)), "FILTER_FAILED");
  assert.equal(calls.length, 0);
});

// ---- read ----

test("read: project の記憶は /me を呼ばず、公開する項目だけを返す", async () => {
  const { ctx, calls } = mk({ "/memory/m1": () => json(row({ review_flag: "needs_review", deprecated: true, access_count: 2 })) });
  const res = await exec(ctx, readReq(), calls);
  assert.ok(res.ok && res.op === "read");
  assert.deepStrictEqual(res.data, {
    id: "m1", type: "knowledge", content: "本文-SECRET-BODY", headline: "見出し", revision: 1,
    review_flag: "needs_review", deprecated: true,
  });
  assert.equal(calls.filter((c) => c.url.endsWith("/me")).length, 0);
});

test("read: team の記憶は /me を 1 回呼び、team_id が合えば返す", async () => {
  const { ctx, calls } = mk({
    "/memory/m1": () => json(row({ scope: "team", scope_id: "t1" })),
    "/me": () => json({ user_id: "u", team_id: "t1" }),
  });
  const res = await exec(ctx, readReq(), calls);
  assert.equal(res.ok, true);
  assert.equal(calls.filter((c) => c.url.endsWith("/me")).length, 1);
});

test("read: team_id が違う・null なら DENIED で本文を含めない", async () => {
  for (const team_id of ["t2", null]) {
    const { ctx, calls } = mk({
      "/memory/m1": () => json(row({ scope: "team", scope_id: "t1" })),
      "/me": () => json({ user_id: "u", team_id }),
    });
    const res = await exec(ctx, readReq(), calls);
    assert.equal(errCode(res), "DENIED");
    assert.ok(!JSON.stringify(res).includes("SECRET-BODY"));
  }
});

test("read: global は /me を呼ばずに返す", async () => {
  const { ctx, calls } = mk({ "/memory/m1": () => json(row({ scope: "global", scope_id: null })) });
  const res = await exec(ctx, readReq(), calls);
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
});

test("read: 別プロジェクト・provisional・知らないスコープは DENIED で本文を含めない", async () => {
  const cases = [
    row({ scope_id: "other" }),
    row({ scope_id: null }),
    row({ provisional: true }),
    row({ scope: "global", scope_id: null, provisional: true }),
    row({ scope: "user", scope_id: PROJECT }),
  ];
  for (const r of cases) {
    const { ctx, calls } = mk({ "/memory/m1": () => json(r), "/me": () => json({ user_id: "u", team_id: "t1" }) });
    const res = await exec(ctx, readReq(), calls);
    assert.equal(errCode(res), "DENIED", JSON.stringify(r));
    assert.ok(!JSON.stringify(res).includes("SECRET-BODY"));
  }
});

test("read: 返った ID が要求と違えば INVALID_RESPONSE", async () => {
  const { ctx, calls } = mk({ "/memory/m1": () => json(row({ id: "m2" })) });
  const res = await exec(ctx, readReq(), calls);
  assert.equal(errCode(res), "INVALID_RESPONSE");
  assert.ok(!JSON.stringify(res).includes("SECRET-BODY"));
});

test("read: 応答の種類・本文・版が v1 の形でなければ INVALID_RESPONSE", async () => {
  for (const r of [row({ type: "other" }), row({ content: "" }), row({ revision: 0 })]) {
    const { ctx, calls } = mk({ "/memory/m1": () => json(r) });
    assert.equal(errCode(await exec(ctx, readReq(), calls)), "INVALID_RESPONSE", JSON.stringify(r));
  }
});

test("read: 404 は NOT_FOUND", async () => {
  const { ctx, calls } = mk({ "/memory/m9": () => json({}, 404) });
  assert.equal(errCode(await exec(ctx, readReq("m9"), calls)), "NOT_FOUND");
});

// ---- save ----

test("save: 送る本文・ヘッダーは固定の値で、key・supersedes・provisional を送らない", async () => {
  const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: ["w1"] }) });
  const res = await exec(ctx, saveReq({ headline: "  見出し  ", tags: [" t1 ", "t2"] }), calls);
  assert.ok(res.ok && res.op === "save");
  assert.deepStrictEqual(res.data, { id: "m2", created: true, revision: 1, warnings: ["w1"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(new Headers(calls[0].init.headers).get("x-isac-actor"), "agent:codex");
  const body = JSON.parse(String(calls[0].init.body));
  for (const k of ["key", "supersedes", "provisional"]) assert.equal(k in body, false, k);
  assert.equal(body.source, "agent:codex");
  assert.deepStrictEqual(body.metadata, { isac_origin: { v: 1, agent: "codex", method: "explicit" } });
  assert.deepStrictEqual(body, {
    type: "knowledge", content: "本文", headline: "見出し", category: "test", tags: ["t1", "t2"], scenes: ["test"],
    scope: "project", scope_id: PROJECT, source: "agent:codex",
    metadata: { isac_origin: { v: 1, agent: "codex", method: "explicit" } },
  });
});

test("save: source と isac_origin.agent は ctx.agent から作る", async () => {
  const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, { agent: "cli" });
  await exec(ctx, saveReq(), calls);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.source, "agent:cli");
  assert.deepStrictEqual(body.metadata, { isac_origin: { v: 1, agent: "cli", method: "explicit" } });
});

test("save: グローバルのプロジェクト・書き込み不可は CONFIG で送らず、マスクも呼ばない", async () => {
  for (const over of [{ projectSource: "global" as const }, { writable: false }]) {
    let masked = 0;
    const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, {
      ...over,
      mask: async (t) => {
        masked++;
        return t;
      },
    });
    assert.equal(errCode(await exec(ctx, saveReq(), calls)), "CONFIG");
    assert.equal(calls.length, 0);
    assert.equal(masked, 0);
  }
});

test("save: 入力の metadata は INVALID_INPUT（検証で断る）", () => {
  assert.throws(
    () => saveReq({ metadata: { isac_origin: { v: 1, agent: "codex", method: "explicit" } } }),
    (e: unknown) => e instanceof IsacError && e.code === "INVALID_INPUT",
  );
});

test("save: 本文と見出しをマスクしてから送る", async () => {
  const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, {
    mask: async (t) => t.replaceAll("KEY", "[MASKED]"),
  });
  await exec(ctx, saveReq({ content: "a KEY b", headline: "h KEY" }), calls);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.content, "a [MASKED] b");
  assert.equal(body.headline, "h [MASKED]");
});

test("save: マスクで見出しが 81 字・改行入り・空白だけ、本文が長すぎ・空白だけなら INVALID_INPUT で送らない", async () => {
  const masks: ((t: string) => Promise<string>)[] = [
    async (t) => (t === "見出し" ? "あ".repeat(81) : t),
    async (t) => (t === "見出し" ? "見\n出し" : t),
    async (t) => (t === "見出し" ? "見\u2028出し" : t),
    async (t) => (t === "見出し" ? " 　 " : t),
    async (t) => (t === "本文" ? "x".repeat(10_001) : t),
    async (t) => (t === "本文" ? "   " : t),
  ];
  for (const mask of masks) {
    const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, { mask });
    assert.equal(errCode(await exec(ctx, saveReq(), calls)), "INVALID_INPUT", String(mask));
    assert.equal(calls.length, 0);
  }
});

test("save: マスクで見出しの前後に空白が付いても 80 字以内なら空白を除いて送る", async () => {
  const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, {
    mask: async (t) => (t === "見出し" ? ` ${"あ".repeat(80)} ` : t),
  });
  const res = await exec(ctx, saveReq(), calls);
  assert.equal(res.ok, true);
  assert.equal(JSON.parse(String(calls[0].init.body)).headline, "あ".repeat(80));
});

test("save: マスクの FILTER_FAILED はそのコード、想定外の例外は INTERNAL。どちらも送らない", async () => {
  for (const [thrown, code] of [
    [new IsacError("FILTER_FAILED", "x"), "FILTER_FAILED"],
    [new Error("本文-SECRET-BODY"), "INTERNAL"],
  ] as const) {
    const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: true, revision: 1, warnings: [] }) }, {
      mask: async () => {
        throw thrown;
      },
    });
    const res = await exec(ctx, saveReq(), calls);
    assert.equal(errCode(res), code);
    assert.equal(calls.length, 0);
    assert.ok(!JSON.stringify(res).includes("SECRET-BODY"));
  }
});

test("save: created が true でなければ INVALID_RESPONSE", async () => {
  const { ctx, calls } = mk({ "/store": () => json({ id: "m2", created: false, revision: 3, warnings: [] }) });
  assert.equal(errCode(await exec(ctx, saveReq(), calls)), "INVALID_RESPONSE");
});

test("save: 不正な ID・空の警告が返れば WRITE_UNKNOWN（保存したかは分からない）", async () => {
  for (const r of [{ id: "a/b", created: true, revision: 1, warnings: [] }, { id: "m2", created: true, revision: 1, warnings: [""] }]) {
    const { ctx, calls } = mk({ "/store": () => json(r) });
    assert.equal(errCode(await exec(ctx, saveReq(), calls)), "WRITE_UNKNOWN", JSON.stringify(r));
  }
});

test("save: 送信後の 5xx は WRITE_UNKNOWN（retryable:false）", async () => {
  const { ctx, calls } = mk({ "/store": () => json({}, 503) });
  const res = await exec(ctx, saveReq(), calls);
  assert.ok(!res.ok);
  assert.deepEqual([res.error.code, res.error.retryable], ["WRITE_UNKNOWN", false]);
});

// ---- 全般 ----

test("想定外の例外は INTERNAL で、固定の文に本文・検索語を含めない", async () => {
  const boom = async () => {
    throw new Error("本文-SECRET-BODY query-SECRET");
  };
  const client: Client = { find: boom, read: boom, store: boom, me: boom } as unknown as Client;
  const ctx: RuntimeContext = { projectId: PROJECT, projectSource: "local", client, agent: "codex", writable: true, mask: async (t) => t };
  for (const req of [findReq({ query: "query-SECRET" }), readReq(), saveReq({ content: "本文-SECRET-BODY" })]) {
    const res = await execute(ctx, req);
    assert.deepEqual(checkResponse(res), []);
    assert.ok(!res.ok);
    assert.deepEqual([res.error.code, res.error.retryable], ["INTERNAL", false]);
    assert.ok(!JSON.stringify(res).includes("SECRET"));
  }
});

test("IsacError は code・message・retryable をそのまま返す", async () => {
  const client = {
    find: async () => {
      throw new IsacError("RATE_LIMITED", "rate limited (429)");
    },
  } as unknown as Client;
  const ctx: RuntimeContext = { projectId: PROJECT, projectSource: "local", client, agent: "codex", writable: true, mask: async (t) => t };
  const res = await execute(ctx, findReq());
  assert.deepStrictEqual(res, { v: 1, ok: false, error: { code: "RATE_LIMITED", message: "rate limited (429)", retryable: true } });
});

test("どのケースでも /usage/report を呼ばない", () => {
  assert.ok(ALL_CALLS.length > 0);
  assert.equal(ALL_CALLS.filter((c) => c.url.includes("/usage/report")).length, 0);
});
