// 本文からの推定と整形（Python 版だった頃の main.py の auto_detect_category / auto_extract_tags / merge_tags / create_summary / sanitize_* の移植）。
import { MAX_TAGS } from "./constants";
import { compareCodePoints, pyLen, pyPrefix, pyStrip } from "./py";

const ASCII_KEYWORD_RE = /^[a-z0-9][a-z0-9 ./+-]*$/;
const keywordPatterns = new Map<string, RegExp>();

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

/**
 * 小文字にした本文に keyword が語として出てくるか。英数字の keyword は前後が英数字でないときだけ当たり（複数形の s は許す）。
 * 日本語の keyword は部分文字列で見る。
 */
export function hasKeyword(textLower: string, keyword: string): boolean {
  if (!ASCII_KEYWORD_RE.test(keyword)) return textLower.includes(keyword);
  let pattern = keywordPatterns.get(keyword);
  if (!pattern) {
    pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(keyword)}s?(?![a-z0-9])`);
    keywordPatterns.set(keyword, pattern);
  }
  return pattern.test(textLower);
}

/** 本文やファイルパスからカテゴリを推定する（category を指定しない保存のための、おおまかな既定値） */
export function autoDetectCategory(content: string, filePath?: string | null): string | null {
  const contentLower = content.toLowerCase();
  const pathLower = (filePath ?? "").toLowerCase();
  const has = (...keywords: string[]) => keywords.some((k) => hasKeyword(contentLower, k));

  if (filePath) {
    if (pathLower.includes("/test") || pathLower.includes("_test.") || pathLower.includes("test_") || pathLower.includes(".test.")) return "test";
    if (pathLower.endsWith(".md") || pathLower.includes("/docs/") || pathLower.includes("readme")) return "docs";
    if (["/components/", "/pages/", "/views/", "/src/app/"].some((x) => pathLower.includes(x))) return "frontend";
    if ([".tsx", ".jsx", ".vue", ".svelte"].some((x) => pathLower.endsWith(x))) return "frontend";
    if (["/api/", "/server/", "/backend/", "/routes/"].some((x) => pathLower.includes(x))) return "backend";
    if (["docker", "kubernetes", "k8s", ".yml", ".yaml", "terraform", "ansible"].some((x) => pathLower.includes(x))) {
      if (pathLower.includes("docker") || pathLower.includes("compose")) return "infra";
    }
  }

  if (has("セキュリティ", "security", "認証", "authentication", "auth", "暗号", "encrypt", "encryption", "jwt", "oauth")) return "security";
  if (has("データベース", "database", "db", "sql", "postgres", "postgresql", "mysql", "mongodb", "redis", "sqlite", "マイグレーション")) return "database";
  if (has("api", "エンドポイント", "endpoint", "rest", "graphql", "grpc")) return "api";
  if (has("アーキテクチャ", "architecture", "設計", "design", "パターン", "pattern")) return "architecture";
  if (has("ui", "ux", "デザイン", "レイアウト", "スタイル", "css")) return "ui";
  if (has("テスト", "test", "testing", "pytest", "jest", "unittest")) return "test";
  if (has("インフラ", "infrastructure", "deploy", "デプロイ", "ci/cd", "pipeline")) return "infra";
  if (has("フロントエンド", "frontend", "react", "vue", "angular", "next.js", "コンポーネント")) return "frontend";
  if (has("バックエンド", "backend", "サーバー", "server", "fastapi", "django", "flask")) return "backend";
  return null;
}

const TAG_KEYWORDS: [string, string][] = [
  ["python", "python"], ["javascript", "javascript"], ["typescript", "typescript"],
  ["react", "react"], ["vue", "vue"], ["next.js", "nextjs"], ["nuxt", "nuxt"],
  ["fastapi", "fastapi"], ["django", "django"], ["flask", "flask"],
  ["postgresql", "postgresql"], ["postgres", "postgresql"], ["mysql", "mysql"],
  ["mongodb", "mongodb"], ["redis", "redis"], ["sqlite", "sqlite"],
  ["docker", "docker"], ["kubernetes", "kubernetes"], ["k8s", "kubernetes"],
  ["aws", "aws"], ["gcp", "gcp"], ["azure", "azure"],
  ["jwt", "jwt"], ["oauth", "oauth"], ["api", "api"], ["rest", "rest"],
  ["graphql", "graphql"], ["websocket", "websocket"],
  ["認証", "auth"], ["authentication", "auth"], ["authorization", "auth"],
  ["キャッシュ", "cache"], ["cache", "cache"],
  ["ログ", "logging"], ["logging", "logging"],
  ["パフォーマンス", "performance"], ["performance", "performance"],
];
const FILE_STOPWORDS = new Set(["the", "and", "for", "test", "spec"]);

/** 本文やファイル名からタグを拾う（tags を指定しない保存のための既定値） */
export function autoExtractTags(content: string, filePath?: string | null): string[] {
  const tags = new Set<string>();
  const contentLower = content.toLowerCase();
  if (filePath) {
    const filename = filePath.split("/").pop()!;
    const dot = filename.lastIndexOf(".");
    const name = dot >= 0 ? filename.slice(0, dot) : filename;
    for (const part of name.toLowerCase().split(/[-_]/)) {
      if (pyLen(part) >= 3 && !FILE_STOPWORDS.has(part)) tags.add(part);
    }
  }
  for (const [pattern, tag] of TAG_KEYWORDS) if (hasKeyword(contentLower, pattern)) tags.add(tag);
  return [...tags].sort(compareCodePoints).slice(0, MAX_TAGS);
}

/** 保存するタグを決める。指定があればそれだけ（順のまま、重複と空は除く）。無ければ本文とファイル名から拾う */
export function mergeTags(explicit: string[], content: string, filePath?: string | null): string[] {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const tag of explicit) {
    const t = pyStrip(tag);
    if (t && !seen.has(t)) {
      seen.add(t);
      cleaned.push(t);
    }
  }
  return cleaned.length ? cleaned.slice(0, MAX_TAGS) : autoExtractTags(content, filePath);
}

/** 本文の 1 行目から要約を作る（100 文字まで。超えたら 97 文字 + "..."） */
export function createSummary(content: string, maxLength = 100): string {
  const firstLine = pyStrip(content.split("\n")[0]);
  if (pyLen(firstLine) <= maxLength) return firstLine;
  return pyPrefix(firstLine, maxLength - 3) + "...";
}

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * JSON の本文の中の文字列（値とキー）から NUL 文字（U+0000）を除く。すべての書き込みの入口（readBody）で通す。
 * NUL を含む文字列が列に入ると、D1 の書き出し（wrangler d1 export）がその文字で文を切ってしまい、書き出しを戻せなくなるため
 * （tests/test_service_worker.sh が、NUL を含む本文を送った後の書き出しを戻して確かめる）。
 * キーから除いた結果、同じ名前のキーが 2 つになったら、後のものが残る（{"a": 1, "a\u0000": 2} は {"a": 2}）。
 */
export function stripNul(value: unknown): unknown {
  if (typeof value === "string") return value.includes("\0") ? value.replaceAll("\0", "") : value;
  if (Array.isArray(value)) return value.map(stripNul);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [stripNul(k) as string, stripNul(v)]));
  }
  return value;
}

/** タブ・改行・復帰以外の制御文字を除く */
export function sanitizeControlChars<T>(text: T): T {
  return (typeof text === "string" ? text.replace(CONTROL_CHARS_RE, "") : text) as T;
}

/** metadata の中の文字列の値から、制御文字を再帰的に除く（キーは直さない） */
export function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const clean = (value: unknown): unknown => {
    if (typeof value === "string") return sanitizeControlChars(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, clean(v)]));
    }
    return value;
  };
  return Object.fromEntries(Object.entries(metadata).map(([k, v]) => [k, clean(v)]));
}

/** 本文が空（空白だけを含む）でないか */
export function contentNotEmpty(content: string): boolean {
  return !!content && pyStrip(content) !== "";
}

/** X-ISAC-Actor ヘッダの値。64 文字までの英小文字・数字と :_- だけを受け付ける */
export function actorOf(header: string | null | undefined): string | null {
  if (!header) return null;
  const value = pyStrip(header);
  return /^[a-z0-9:_-]{1,64}$/.test(value) ? value : null;
}
