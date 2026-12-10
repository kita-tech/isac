// 移植した関数が、Python 版から作った正解データ（fixtures/golden.json）と同じ結果を返すことを確かめる。
// 正解データは Python 版だった頃の出力。意図して挙動を変えるときは、変える項目の期待値を手で直す（tests/README.md）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hashApiKey } from "../src/core/auth-hash";
import { selectWithinBudget, truncateToTokens } from "../src/core/budget";
import { actorOf, autoDetectCategory, contentNotEmpty, createSummary, mergeTags, sanitizeControlChars, sanitizeMetadata } from "../src/core/classify";
import * as C from "../src/core/constants";
import { pyLen, pyRound, pyStrip } from "../src/core/py";
import * as TM from "../src/core/text_match";
import { extractTerms, normalize, rankDetailed } from "../src/core/text_match";
import { isIsoDatetime } from "../src/core/time";
import { countTokens } from "../src/core/tokens";
import * as V from "../src/core/validate";

const dir = process.env.FIXTURES_DIR ?? "test/fixtures";
const inputs = JSON.parse(readFileSync(`${dir}/inputs.json`, "utf8"));
const golden = JSON.parse(readFileSync(`${dir}/golden.json`, "utf8"));
const SCORE_TOLERANCE = 1e-9; // Math.log の最後の桁は実行環境で変わりうる

/** 各ケースを比べ、違うものの番号をまとめて報告する */
function each<I, O>(name: string, cases: I[], expected: O[], actual: (input: I) => O | Promise<O>): void {
  test(name, async () => {
    assert.equal(cases.length, expected.length);
    const differ: string[] = [];
    for (let i = 0; i < cases.length; i++) {
      const got = await actual(cases[i]);
      try {
        assert.deepStrictEqual(got, expected[i]);
      } catch {
        differ.push(`#${i} 入力 ${JSON.stringify(cases[i])?.slice(0, 80)} 期待 ${JSON.stringify(expected[i])?.slice(0, 120)} 実際 ${JSON.stringify(got)?.slice(0, 120)}`);
      }
    }
    assert.equal(differ.length, 0, `${differ.length} 件が違う:\n${differ.slice(0, 8).join("\n")}`);
  });
}

each("normalize", inputs.texts, golden.normalize, (t: string) => normalize(t));
each("extract_terms", [...inputs.texts, ...inputs.queries], golden.extract_terms, (q: string) => extractTerms(q));
each("count_tokens", inputs.texts, golden.count_tokens, (t: string) => countTokens(t));
each("category", inputs.category_cases, golden.category, (c: any) => autoDetectCategory(c.content, c.file_path));
each("tags", inputs.tags_cases, golden.tags, (c: any) => mergeTags(c.explicit, c.content, c.file_path));
each("summary", inputs.summary_cases, golden.summary, (t: string) => createSummary(t));
each("sanitize", inputs.texts, golden.sanitize, (t: string) => sanitizeControlChars(t));
each("sanitize_metadata", inputs.metadata_cases, golden.sanitize_metadata, (m: any) => sanitizeMetadata(m));
each("content_not_empty", [...inputs.texts, ...inputs.strip_cases], golden.content_not_empty, (t: string) => contentNotEmpty(t));
each("expires_at_valid", inputs.expires_at_cases, golden.expires_at_valid, (t: string) => isIsoDatetime(t));
each("actor", inputs.actor_cases, golden.actor, (a: string | null) => actorOf(a));
each("strip", inputs.strip_cases, golden.strip, (t: string) => pyStrip(t));
each("hash_api_key", inputs.api_key_cases, golden.hash_api_key, (k: string) => hashApiKey(k));
each("length", inputs.texts, golden.length, (t: string) => pyLen(t));
each("round", inputs.round_cases, golden.round, ([x, n]: [number, number]) => pyRound(x, n));
each("truncate", inputs.truncate_cases, golden.truncate, (c: any) => truncateToTokens(inputs.truncate_texts[c.text], c.max_tokens, c.id));
each("budget", inputs.budget_cases, golden.budget, (c: any) => {
  const memories = inputs.budget_pools[c.pool].map((m: any) => ({ ...m, tokens: countTokens(m.content), abridged: null }));
  return selectWithinBudget(memories, c.max_tokens).map((m: any) => [m.id, m.content, m.tokens, m.abridged]);
});

test("rank（順位と一致した語は同じ、スコアは許容誤差の中）", () => {
  assert.equal(inputs.rank_sets.length, golden.rank.length);
  inputs.rank_sets.forEach((rs: any, n: number) => {
    const got = rankDetailed(inputs.item_sets[rs.items] as any[], rs.query, (r) => r.content, (r) => r.tags);
    const want = golden.rank[n] as [string, number, string[]][];
    assert.deepStrictEqual(got.map(([, it, m]) => [it.id, m]), want.map(([id, , m]) => [id, m]), `rank #${n}`);
    got.forEach(([score], i) => assert.ok(Math.abs(score - want[i][1]) <= SCORE_TOLERANCE, `rank #${n} の ${i} 位のスコア`));
  });
});

const MODELS: Record<string, V.Model> = {
  MemoryEntry: V.MemoryEntryModel, MemoryUpdate: V.MemoryUpdateModel, ContextRequest: V.ContextRequestModel,
  BatchRequest: V.BatchRequestModel, FeedbackRequest: V.FeedbackRequestModel, AuditRequest: V.AuditRequestModel,
  DeprecateRequest: V.DeprecateRequestModel,
};
for (const [name, model] of Object.entries(MODELS)) {
  each(`validate ${name}`, inputs.validate_cases[name], golden.validate[name], (input: unknown) => {
    const r = V.validate<Record<string, unknown>>(model, input);
    // ContextRequest の exclude_ids・record_access・min_score・min_ratio・min_weight は、Python 版の後で足した項目（正解データに無い）。test/context.test.ts が確かめる
    if (r.ok && name === "ContextRequest") { for (const k of ["exclude_ids", "record_access", "min_score", "min_ratio", "min_weight"]) delete r.value[k]; }
    // MemoryEntry・MemoryUpdate の headline・scenes も、Python 版の後で足した項目（正解データに無い）。test/headline.test.ts・test/scenes.test.ts が確かめる
    if (r.ok && (name === "MemoryEntry" || name === "MemoryUpdate")) { delete r.value.headline; delete r.value.scenes; }
    if (r.ok && name === "BatchRequest") {
      for (const op of r.value.operations as Record<string, any>[]) if (op?.entry) { delete op.entry.headline; delete op.entry.scenes; }
    }
    return r.ok ? { ok: true, value: r.value } : { ok: false, errors: r.errors.map((e) => ({ type: e.type, loc: e.loc, msg: e.msg })) };
  });
}

test("検証するモデルが正解データと同じ", () => assert.deepStrictEqual(Object.keys(MODELS).sort(), Object.keys(golden.validate).sort()));

test("categories と constants", () => {
  assert.deepStrictEqual([...C.MEMORY_CATEGORIES], golden.categories);
  const mine: Record<string, unknown> = { ...C, MAX_TERMS: TM.MAX_TERMS, SUBTERM_WEIGHT: TM.SUBTERM_WEIGHT, TAG_BONUS: TM.TAG_BONUS, COMMON_RATIO: TM.COMMON_RATIO, COMMON_MIN_DOCS: TM.COMMON_MIN_DOCS };
  // 本文の上限だけは、Python 版（正解データの 65,536）から意図して下げた（D1 の SQL 文の大きさの上限に収めるため。constants.ts）
  const changed: Record<string, unknown> = { MAX_CONTENT_LENGTH: 10000 };
  assert.strictEqual(golden.constants.MAX_CONTENT_LENGTH, 65536);
  for (const [key, value] of Object.entries(golden.constants)) assert.deepStrictEqual(mine[key], changed[key] ?? value, key);
});

test("正解データの項目をすべて確かめている", () => {
  const covered = new Set(["normalize", "extract_terms", "rank", "count_tokens", "category", "tags", "summary", "sanitize", "sanitize_metadata",
    "content_not_empty", "expires_at_valid", "actor", "strip", "hash_api_key", "length", "round", "truncate", "budget", "validate",
    "versions", "categories", "constants"]);
  assert.deepStrictEqual(Object.keys(golden).filter((k) => !covered.has(k)), []);
});
