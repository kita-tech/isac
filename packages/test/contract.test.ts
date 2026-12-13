// operations.json の全件を validateRequest → execute に通し、本物の createClient と偽の fetch で
// HTTP の応答からエラーコードへの変換までを確かめる（verification.md のスタブの対応どおり）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import { validateRequest } from "../runtime/src/validate";
import { execute, type RuntimeContext } from "../runtime/src/execute";
import type { V1Response } from "../runtime/src/types";
import { checkResponse, operationCases } from "./schema-check";

const PROJECT = "demo";
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const row = (o: Record<string, unknown> = {}) => ({
  id: "m1", scope: "project", scope_id: PROJECT, type: "knowledge", content: "接続先には利用者の設定を使う。",
  headline: "接続先は端末の設定から決める", revision: 2, review_flag: "needs_review", deprecated: false,
  provisional: false, access_count: 3, ...o,
});

type Handler = (url: string, init: RequestInit) => Promise<Response>;
const stubs: Record<string, { handler: Handler; deadlineMs?: number }> = {
  "find-one": {
    handler: async () =>
      json({ scene: [{ id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] }], extra: [] }),
  },
  "find-empty": { handler: async () => json({ scene: [], extra: [] }) },
  "read-review": { handler: async () => json(row()) },
  "read-denied": { handler: async () => json(row({ scope_id: "other-project" })) },
  "read-not-found": { handler: async () => json({ detail: "not found" }, 404) },
  "find-timeout": {
    deadlineMs: 30,
    handler: (_url, init) =>
      new Promise((_res, rej) => {
        const s = init.signal!;
        s.addEventListener("abort", () => rej(s.reason), { once: true });
      }),
  },
  "save-lost-response": {
    handler: async () => {
      throw new TypeError("fetch failed");
    },
  },
  "save-new": { handler: async () => json({ id: "m2", created: true, revision: 1, warnings: [] }) },
};

async function run(name: string, raw: unknown) {
  const calls: string[] = [];
  const stub = stubs[name] ?? { handler: async () => json({}, 500) };
  const fetchFn = (async (url: any, init: any) => {
    calls.push(String(url));
    return stub.handler(String(url), init);
  }) as typeof fetch;
  const client = createClient({
    baseUrl: "http://stub.test",
    apiKey: null,
    fetch: fetchFn,
    deadline: Date.now() + (stub.deadlineMs ?? 10_000),
    now: Date.now,
    actor: "agent:codex",
  });
  const ctx: RuntimeContext = {
    projectId: PROJECT, projectSource: "local", client, agent: "codex", writable: true, mask: async (t) => t,
  };
  let res: V1Response;
  try {
    res = await execute(ctx, validateRequest(raw));
  } catch (e) {
    if (!(e instanceof IsacError)) throw e;
    res = { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } };
  }
  return { res, calls };
}

const RUNTIME_REJECTS = new Set(["save-dup-tag-after-trim", "save-tag-normalized-too-long"]);

for (const c of operationCases) {
  test(`契約: ${c.name}`, async () => {
    const { res, calls } = await run(c.name, c.request);
    assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
    assert.equal(calls.filter((u) => u.includes("/usage/report")).length, 0);
    if (c.request.op === "report") {
      // Phase 1 は report を出さない（Phase 3 で例どおりに切り替える）
      assert.equal(res.ok, false);
      if (!res.ok) assert.deepEqual([res.error.code, res.error.retryable], ["UNSUPPORTED", false]);
      assert.equal(calls.length, 0);
      return;
    }
    if (!c.schemaValid || RUNTIME_REJECTS.has(c.name)) {
      assert.equal(calls.length, 0, "検証で断る要求は送らない");
    } else {
      assert.ok(stubs[c.name], `スタブが無い: ${c.name}`);
      assert.equal(calls.length, 1);
    }
    assert.equal(res.ok, c.response.ok);
    if (res.ok) {
      assert.equal(res.op, c.response.op);
      assert.deepStrictEqual(res.data, c.response.data);
    } else {
      assert.equal(res.error.code, c.response.error.code);
      assert.equal(res.error.retryable, c.response.error.retryable);
    }
  });
}

test("契約: 例は 20 件で、名前が重ならない", () => {
  assert.equal(operationCases.length, 20);
  assert.equal(new Set(operationCases.map((c) => c.name)).size, 20);
});
