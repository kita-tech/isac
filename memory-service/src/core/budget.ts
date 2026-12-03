// /context の予算内の選択（Python 版だった頃の main.py の truncate_to_tokens / select_within_budget の移植）。
import { BUDGET_MIN_TRUNCATED_TOKENS, BUDGET_PER_ITEM_RATIO, SUMMARY_MARK, TRUNCATION_MARK } from "./constants";
import { pyLen, pyPrefix, pyRstrip } from "./py";
import { countTokens } from "./tokens";

/** text を maxTokens 以内に切り詰める（末尾に省略の印を付ける。印の分も含めて収める） */
export function truncateToTokens(text: string, maxTokens: number, memoryId = ""): string {
  const total = countTokens(text);
  if (total <= maxTokens) return text;
  const mark = TRUNCATION_MARK.replace("{id}", memoryId || "{id}");
  const limit = Math.max(1, maxTokens - countTokens(mark));
  let chars = Math.max(1, Math.trunc((pyLen(text) * limit) / Math.max(1, total)));
  while (chars > 1 && countTokens(pyRstrip(pyPrefix(text, chars)) + mark) > maxTokens) {
    chars = Math.trunc(chars * 0.9);
  }
  return pyRstrip(pyPrefix(text, chars)) + mark;
}

export interface BudgetItem {
  id: string;
  content: string;
  tokens: number;
  summary?: string | null;
  summary_source?: string | null;
  abridged?: string | null;
}

/** 短くするときに要る中身（本文と要約） */
export interface BudgetBody {
  content: string;
  summary?: string | null;
  summary_source?: string | null;
}

export interface BudgetPick {
  id: string;
  tokens: number;
  /** 短くした本文（短くしていなければ null。そのときは元の本文を使う） */
  content: string | null;
  abridged: "summary" | "truncated" | null;
}

/**
 * 関連の強い順に並んだ記憶から、トークン予算内に収まるものを選ぶ。予算を超える記憶で打ち切らず、
 * 書き手の要約に置き換えるか（abridged="summary"）、先頭から切り詰めて入れる（abridged="truncated"）。
 *
 * 候補は id とトークン数だけでよい。本文と要約が要るのは短くする記憶だけで、bodyOf で取り出す。
 * bodyOf が undefined を返したら（まだ読んでいない）、その id を need で返す。呼び出し側が読んでからやり直す。
 */
export function planWithinBudget(
  candidates: { id: string; tokens: number }[],
  maxTokens: number,
  bodyOf: (id: string) => BudgetBody | undefined,
): { picks: BudgetPick[] } | { need: string } {
  if (maxTokens <= 0) return { picks: [] };
  const perItem = Math.max(BUDGET_MIN_TRUNCATED_TOKENS, Math.trunc(maxTokens * BUDGET_PER_ITEM_RATIO));
  const picks: BudgetPick[] = [];
  let total = 0;
  for (const candidate of candidates) {
    const remaining = maxTokens - total;
    if (remaining < Math.min(candidate.tokens, BUDGET_MIN_TRUNCATED_TOKENS)) continue;
    const limit = Math.min(perItem, remaining);
    let pick: BudgetPick = { id: candidate.id, tokens: candidate.tokens, content: null, abridged: null };
    if (candidate.tokens > limit) {
      if (limit < BUDGET_MIN_TRUNCATED_TOKENS) continue;
      const body = bodyOf(candidate.id);
      if (body === undefined) return { need: candidate.id };
      const summaryContent = pyRstrip(body.summary ?? "") + SUMMARY_MARK.replace("{id}", candidate.id);
      if (body.summary_source === "writer" && body.summary && countTokens(summaryContent) <= limit) {
        pick = { id: candidate.id, tokens: countTokens(summaryContent), content: summaryContent, abridged: "summary" };
      } else {
        const content = truncateToTokens(body.content, limit, candidate.id);
        pick = { id: candidate.id, tokens: countTokens(content), content, abridged: "truncated" };
      }
    }
    picks.push(pick);
    total += pick.tokens;
  }
  return { picks };
}

/** 予算を超える記憶が「短くする候補」になりうる大きさか（先読みする記憶を選ぶのに使う） */
export function perItemLimit(maxTokens: number): number {
  return Math.max(BUDGET_MIN_TRUNCATED_TOKENS, Math.trunc(maxTokens * BUDGET_PER_ITEM_RATIO));
}

/** planWithinBudget の、中身が手元にあるとき用の形（Python 版の select_within_budget と同じ入出力） */
export function selectWithinBudget<T extends BudgetItem>(memories: T[], maxTokens: number): T[] {
  const byId = new Map(memories.map((m) => [m.id, m]));
  const plan = planWithinBudget(memories, maxTokens, (id) => byId.get(id));
  if ("need" in plan) throw new Error("unreachable");
  return plan.picks.map((p) => {
    const memory = byId.get(p.id)!;
    return p.abridged ? { ...memory, content: p.content!, tokens: p.tokens, abridged: p.abridged } : memory;
  });
}
