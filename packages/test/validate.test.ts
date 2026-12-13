import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateRequest } from "../runtime/src/validate";
import { IsacError } from "../client/src/errors";

const cases = JSON.parse(
  readFileSync(new URL("../../docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json", import.meta.url), "utf8"),
) as { name: string; schemaValid: boolean; request: any; response: any }[];

function codeOf(raw: unknown): string | null {
  try {
    validateRequest(raw);
    return null;
  } catch (e) {
    if (e instanceof IsacError) return e.code;
    throw e;
  }
}

for (const c of cases) {
  test(`例: ${c.name}`, () => {
    let expected: string | null;
    if (c.request.op === "report") expected = "UNSUPPORTED";
    else if (!c.schemaValid) expected = c.response.error.code;
    else if (c.name === "save-dup-tag-after-trim" || c.name === "save-tag-normalized-too-long") expected = "INVALID_INPUT";
    else if (["find", "read", "save"].includes(c.request.op) && c.response?.ok !== false) expected = null;
    else expected = null; // 実行時の失敗の例（検証は通る）
    assert.equal(codeOf(c.request), expected);
  });
}

const save = (o: Record<string, unknown> = {}) => ({
  v: 1,
  op: "save",
  input: { type: "knowledge", content: "本文", headline: "見出し", category: "test", tags: ["t"], scenes: [], ...o },
});
const find = (o: Record<string, unknown> = {}) => ({
  v: 1,
  op: "find",
  input: { scenes: ["design"], query: "q", ...o },
});

test("find: query の境界とコードポイント", () => {
  assert.equal(codeOf(find({ query: "a".repeat(20000) })), null);
  assert.equal(codeOf(find({ query: "a".repeat(20001) })), "INVALID_INPUT");
  assert.equal(codeOf(find({ query: "😀".repeat(20000) })), null);
  assert.equal(codeOf(find({ query: "😀".repeat(20001) })), "INVALID_INPUT");
  assert.equal(codeOf(find({ query: "" })), "INVALID_INPUT");
  assert.equal(codeOf(find({ query: " 　\n" })), "INVALID_INPUT");
});

test("find: extra の境界と既定", () => {
  assert.equal(codeOf(find({ extra: 0 })), null);
  assert.equal(codeOf(find({ extra: 50 })), null);
  assert.equal(codeOf(find({ extra: 51 })), "INVALID_INPUT");
  assert.equal(codeOf(find({ extra: -1 })), "INVALID_INPUT");
  assert.equal(codeOf(find({ extra: 1.5 })), "INVALID_INPUT");
  assert.equal(codeOf(find({ extra: "1" })), "INVALID_INPUT");
  assert.equal((validateRequest(find()) as any).input.extra, 10);
  assert.equal((validateRequest(find({ extra: 0 })) as any).input.extra, 0);
});

test("find: scenes", () => {
  assert.equal(codeOf(find({ scenes: [] })), "INVALID_INPUT");
  assert.equal(codeOf(find({ scenes: ["design", "design"] })), "INVALID_INPUT");
  assert.equal(codeOf(find({ scenes: ["x"] })), "INVALID_INPUT");
  assert.equal(codeOf(find({ scenes: "design" })), "INVALID_INPUT");
  assert.equal(
    codeOf(find({ scenes: ["design", "build", "test", "review", "release", "investigate", "operate"] })),
    null,
  );
});

test("turn は UNSUPPORTED（未知キーより先）", () => {
  assert.equal(codeOf(find({ turn: "abcd1234" })), "UNSUPPORTED");
  assert.equal(codeOf({ v: 1, op: "read", input: { id: "m1", turn: "abcd1234" } }), "UNSUPPORTED");
  assert.equal(codeOf(save({ turn: "abcd1234" })), "UNSUPPORTED");
  assert.equal(codeOf(find({ turn: "zz", extra: 99 })), "UNSUPPORTED");
});

test("report は入力が不正でも UNSUPPORTED", () => {
  assert.equal(codeOf({ v: 1, op: "report", input: {} }), "UNSUPPORTED");
  assert.equal(codeOf({ v: 1, op: "report", input: { turn: "abcd1234", use: [], skip: [], unread: "rest" } }), "UNSUPPORTED");
});

test("形の異常", () => {
  for (const raw of [null, 1, "x", [], {}, { v: 2, op: "find", input: {} }, { v: 1, op: "nope", input: {} }, { v: 1, op: "find" }, { v: 1, op: "find", input: [] }, { v: 1, op: "find", input: find().input, extra: 1 }]) {
    assert.equal(codeOf(raw), "INVALID_INPUT", JSON.stringify(raw));
  }
});

test("read: id", () => {
  const r = (id: unknown) => ({ v: 1, op: "read", input: { id } });
  assert.equal(codeOf(r("a".repeat(128))), null);
  assert.equal(codeOf(r("a".repeat(129))), "INVALID_INPUT");
  assert.equal(codeOf(r("")), "INVALID_INPUT");
  assert.equal(codeOf(r("a b")), "INVALID_INPUT");
  assert.equal(codeOf(r("a\n")), "INVALID_INPUT");
  assert.equal(codeOf(r(1)), "INVALID_INPUT");
  assert.equal(codeOf({ v: 1, op: "read", input: { id: "m1", x: 1 } }), "INVALID_INPUT");
});

test("save: 見出し 80/81 字（コードポイント）と改行", () => {
  assert.equal(codeOf(save({ headline: "😀".repeat(80) })), null);
  assert.equal(codeOf(save({ headline: "😀".repeat(81) })), "INVALID_INPUT");
  assert.equal(codeOf(save({ headline: "a".repeat(81) })), "INVALID_INPUT");
  for (const ch of ["\n", "\r", "\u0085", "\u2028", "\u2029"]) {
    assert.equal(codeOf(save({ headline: `a${ch}b` })), "INVALID_INPUT");
  }
  assert.equal(codeOf(save({ headline: "   " })), "INVALID_INPUT");
  assert.equal(codeOf(save({ headline: "" })), "INVALID_INPUT");
  assert.equal((validateRequest(save({ headline: "　見出し " })) as any).input.headline, "見出し");
});

test("save: content", () => {
  assert.equal(codeOf(save({ content: "a".repeat(10000) })), null);
  assert.equal(codeOf(save({ content: "a".repeat(10001) })), "INVALID_INPUT");
  assert.equal(codeOf(save({ content: "😀".repeat(10000) })), null);
  assert.equal(codeOf(save({ content: "" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ content: " \n　" })), "INVALID_INPUT");
});

test("save: type / category / scenes", () => {
  assert.equal(codeOf(save({ type: "work" })), null);
  assert.equal(codeOf(save({ type: "decision" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ type: "todo" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ category: "misc" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ scenes: ["build", "build"] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ scenes: ["nope"] })), "INVALID_INPUT");
});

test("save: 必須キーの欠落と未知キー", () => {
  for (const k of ["type", "content", "headline", "category", "tags", "scenes"]) {
    const r: any = save();
    delete r.input[k];
    assert.equal(codeOf(r), "INVALID_INPUT", k);
  }
  assert.equal(codeOf(save({ scope: "global" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ metadata: {} })), "INVALID_INPUT");
  assert.equal(codeOf(save({ key: "k" })), "INVALID_INPUT");
  assert.equal(codeOf(save({ supersedes: [] })), "INVALID_INPUT");
});

test("save: tags の個数・長さ・重複", () => {
  const n = (k: number) => Array.from({ length: k }, (_, i) => `t${i}`);
  assert.equal(codeOf(save({ tags: n(10) })), null);
  assert.equal(codeOf(save({ tags: n(11) })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: [] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: ["a".repeat(50)] })), null);
  assert.equal(codeOf(save({ tags: ["a".repeat(51)] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: ["😀".repeat(50)] })), null);
  assert.equal(codeOf(save({ tags: ["😀".repeat(51)] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: ["a", "a"] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: ["a", " a"] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: ["a", "　"] })), "INVALID_INPUT");
  assert.equal(codeOf(save({ tags: [1] })), "INVALID_INPUT");
  // 正規化（NFKC・小文字）後に 50 超: ㍿ → 株式会社（4 字）
  assert.equal(codeOf(save({ tags: ["㍿".repeat(12)] })), null);
  assert.equal(codeOf(save({ tags: ["㍿".repeat(13)] })), "INVALID_INPUT");
  // 異なる文字でも正規化で重なるものはサービスが扱うので、ここでは拒否しない
  assert.equal(codeOf(save({ tags: ["A", "a"] })), null);
  assert.deepEqual((validateRequest(save({ tags: [" a ", "　b"] })) as any).input.tags, ["a", "b"]);
});

test("エラーメッセージは入力値を含まない", () => {
  try {
    validateRequest(save({ headline: "秘密のSECRET\n見出し", content: "SECRETBODY" }));
    assert.fail();
  } catch (e: any) {
    assert.ok(!e.message.includes("SECRET"));
  }
  try {
    validateRequest(find({ query: "SECRETQ", extra: 99 }));
    assert.fail();
  } catch (e: any) {
    assert.ok(!e.message.includes("SECRET"));
  }
});
