// Python 版（main.py）と同じ値。test/golden.test.ts が、正解データの constants と一致することを確かめる。

export const MEMORY_TYPES = ["decision", "work", "knowledge", "todo"] as const;
export const MEMORY_SCOPES = ["global", "team", "project"] as const;
export const MEMORY_CATEGORIES = [
  "backend", "frontend", "infra", "security", "database", "api", "ui", "test", "docs", "architecture",
  "github", "tooling", "process", "operations", "other",
] as const;

export const MAX_CONTENT_LENGTH = 65536;
export const MAX_TAGS = 10;
export const BATCH_MAX_OPERATIONS = 50;
export const SEARCH_MAX_CANDIDATES = 5000;
export const CONTEXT_MAX_CANDIDATES = 2000;
export const CONTEXT_MAX_QUERY_LENGTH = 20000;
export const CONTEXT_CATEGORY_BONUS = 5.0;
export const BUDGET_PER_ITEM_RATIO = 0.5;
export const BUDGET_MIN_TRUNCATED_TOKENS = 40;
export const TRUNCATION_MARK = "…（以下略。全文は GET /memory/{id}）";
export const SUMMARY_MARK = "（要約。全文は GET /memory/{id}）";
