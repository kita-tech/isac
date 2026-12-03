// /context の予算内の選択（main.py の truncate_to_tokens / select_within_budget の移植）。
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

/**
 * 関連の強い順に並んだ記憶から、トークン予算内に収まるものを選ぶ。予算を超える記憶で打ち切らず、
 * 書き手の要約に置き換えるか（abridged="summary"）、先頭から切り詰めて入れる（abridged="truncated"）。
 */
export function selectWithinBudget<T extends BudgetItem>(memories: T[], maxTokens: number): T[] {
  if (maxTokens <= 0) return [];
  const perItem = Math.max(BUDGET_MIN_TRUNCATED_TOKENS, Math.trunc(maxTokens * BUDGET_PER_ITEM_RATIO));
  const selected: T[] = [];
  let total = 0;
  for (let memory of memories) {
    const remaining = maxTokens - total;
    if (remaining < Math.min(memory.tokens, BUDGET_MIN_TRUNCATED_TOKENS)) continue;
    const limit = Math.min(perItem, remaining);
    if (memory.tokens > limit) {
      if (limit < BUDGET_MIN_TRUNCATED_TOKENS) continue;
      const summaryContent = pyRstrip(memory.summary ?? "") + SUMMARY_MARK.replace("{id}", memory.id);
      if (memory.summary_source === "writer" && memory.summary && countTokens(summaryContent) <= limit) {
        memory = { ...memory, content: summaryContent, tokens: countTokens(summaryContent), abridged: "summary" };
      } else {
        const content = truncateToTokens(memory.content, limit, memory.id);
        memory = { ...memory, content, tokens: countTokens(content), abridged: "truncated" };
      }
    }
    selected.push(memory);
    total += memory.tokens;
  }
  return selected;
}
