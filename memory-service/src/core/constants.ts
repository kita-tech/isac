// Python 版だった頃と同じ値。test/golden.test.ts が、正解データ（Python 版から作った test/fixtures/golden.json）の constants と一致することを確かめる。
// MEMORY_CATEGORIES は、自動要約のワーカー（.claude/hooks/auto-summary-worker.py の CATEGORIES）と同じ並び（tests/test_auto_summary_worker.py が確かめる）。

export const MEMORY_TYPES = ["decision", "work", "knowledge", "todo"] as const;
export const MEMORY_SCOPES = ["global", "team", "project"] as const;
export const MEMORY_CATEGORIES = [
  "backend", "frontend", "infra", "security", "database", "api", "ui", "test", "docs", "architecture",
  "github", "tooling", "process", "operations", "other",
] as const;

/** 記憶が要る場面（scenes）。設計・実装・テスト・PR とレビュー・リリース・調査・起動と操作。自動要約のワーカーの SCENES と同じ並び（tests/test_auto_summary_worker.py が確かめる） */
export const MEMORY_SCENES = ["design", "build", "test", "review", "release", "investigate", "operate"] as const;

// 本文の上限（文字数。コードポイントで数える）。Cloudflare D1 は SQL 文 1 つが 99,999 バイトまでで、1 つの記憶は書き出し（バックアップ・移行）で
// 本文と検索用の写し（content_norm）を 1 つの文に持つ。10,000 文字なら、すべて 4 バイトの文字でも約 80,000 バイトで収まる。
// 以前の 65,536 文字では、日本語でおよそ 1.6 万字を超える記憶があると、書き出したファイルを戻せなかった（docs/TEAM_SHARING.md 6.4）
export const MAX_CONTENT_LENGTH = 10000;
export const MAX_TAGS = 10;
// 本文のほかの項目の上限。1 つの記憶の行を SQL 文に書き出したとき、どの項目を上限まで使っても D1 の上限（99,999 バイト）に収まるように決めた
// （本文と検索用の写しで最大 80,000 バイト。残りの約 19,000 バイトを、下の項目と key・source_ref などで分ける。docs/MEMORY_SERVICE.md「項目の長さの上限」）。
// 上限を上げるときは、全部の項目を上限まで使った記憶を書き出して戻せることを確かめる（tests/test_service_worker.sh が流す）
/** 要約（文字数） */
export const MAX_SUMMARY_LENGTH = 500;
/** 見出し（文字数。前後の空白を除いた後のコードポイントの数。1 行で、改行を含まない。core/memory.ts の normalizeHeadline） */
export const MAX_HEADLINE_LENGTH = 80;
/** タグ 1 個（文字数。検索用に正規化した後の長さも） */
export const MAX_TAG_LENGTH = 50;
/** メタデータ（JSON にしたときの UTF-8 のバイト数） */
export const MAX_METADATA_BYTES = 2048;
/** ID の類（scope_id、利用者・チーム・プロジェクトの ID、supersedes などで指す記憶の ID。文字数） */
export const MAX_ID_LENGTH = 128;
/** 時刻の文字列（expires_at など。文字数） */
export const MAX_DATETIME_LENGTH = 64;
export const BATCH_MAX_OPERATIONS = 50;
export const SEARCH_MAX_CANDIDATES = 5000;
export const CONTEXT_MAX_CANDIDATES = 2000;
/** /context の exclude_ids の件数の上限（1 つは MAX_ID_LENGTH 文字まで）。ID を SQL に入れず、アプリの中で外すので D1 のバインドの上限には当たらない */
export const CONTEXT_MAX_EXCLUDE_IDS = 500;
export const CONTEXT_MAX_QUERY_LENGTH = 20000;
/** /context/{project_id}/find の extra（場面の外から言葉で選ぶ件数）の上限と既定 */
export const FIND_MAX_EXTRA = 50;
export const FIND_DEFAULT_EXTRA = 10;
export const CONTEXT_CATEGORY_BONUS = 5.0;
export const BUDGET_PER_ITEM_RATIO = 0.5;
export const BUDGET_MIN_TRUNCATED_TOKENS = 40;
export const TRUNCATION_MARK = "…（以下略。全文は GET /memory/{id}）";
export const SUMMARY_MARK = "（要約。全文は GET /memory/{id}）";
/**
 * /context が弱い一致を落とすしきい値の既定（null = 当てない。値は評価で決めた。docs/EVAL_context.md「2 回目の測定」。min_weight だけ 1 で、
 * 一致した語の重みの合計が 1 未満（部品の語 1 つだけの一致。0.5）の記憶を既定で落とす。部品の語 2 つなら 0.5 + 0.5 = 1 で通る）。
 * 要求の min_score / min_ratio / min_weight で上書きできる（0 なら当てない）。
 */
export const CONTEXT_MIN_SCORE: number | null = null;
export const CONTEXT_MIN_RATIO: number | null = null;
export const CONTEXT_MIN_WEIGHT: number | null = 1;

// ---- 記憶の使われ方（routes/usage.ts） ----
/** 1 回の報告の発言の数・1 つの発言の記憶の数・一致した語の数と長さ */
export const USAGE_MAX_TURNS = 20;
export const USAGE_MAX_ITEMS = 100;
export const USAGE_MAX_TERMS = 40;
/** 1 つの発言で報告できる、場面に合った記憶の件数 */
export const USAGE_MAX_MATCHED = 500;
export const USAGE_MAX_TERM_LENGTH = 100;
/** 1 回の報告を JSON にしたときのバイト数（D1 の 1 つの値の上限より十分小さくする） */
export const USAGE_MAX_REPORT_BYTES = 1_000_000;
/** 記録を残す日数と、1 回の報告のついでに表ごとに消す行数 */
export const USAGE_KEEP_DAYS = 90;
export const USAGE_CLEANUP_ROWS = 200;
