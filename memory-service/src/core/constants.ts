// Python 版だった頃と同じ値。test/golden.test.ts が、正解データ（Python 版から作った test/fixtures/golden.json）の constants と一致することを確かめる。
// MEMORY_CATEGORIES は、自動要約のワーカー（.claude/hooks/auto-summary-worker.py の CATEGORIES）と同じ並び（tests/test_auto_summary_worker.py が確かめる）。

export const MEMORY_TYPES = ["decision", "work", "knowledge", "todo"] as const;
export const MEMORY_SCOPES = ["global", "team", "project"] as const;
export const MEMORY_CATEGORIES = [
  "backend", "frontend", "infra", "security", "database", "api", "ui", "test", "docs", "architecture",
  "github", "tooling", "process", "operations", "other",
] as const;

// 本文の上限（文字数。コードポイントで数える）。Cloudflare D1 は SQL 文 1 つが 99,999 バイトまでで、1 つの記憶は書き出し（バックアップ・移行）で
// 本文と検索用の写し（content_norm）を 1 つの文に持つ。10,000 文字なら、すべて 4 バイトの文字でも約 80,000 バイトで収まる。
// 以前の 65,536 文字では、日本語でおよそ 1.6 万字を超える記憶があると、書き出したファイルを戻せなかった（docs/TEAM_SHARING.md 6.4）
export const MAX_CONTENT_LENGTH = 10000;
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
