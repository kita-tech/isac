// 記憶の行と応答の変換、保存時に一緒に作る列。
import { sanitizeControlChars } from "./classify";
import { MAX_CONTENT_LENGTH, MAX_HEADLINE_LENGTH, MAX_METADATA_BYTES, MAX_TAGS, MAX_TAG_LENGTH, MEMORY_SCENES } from "./constants";
import { pyLen, pyStrip } from "./py";
import { normalize } from "./text_match";
import { countTokens } from "./tokens";

/** 新しい id（16 進 8 桁。Python 版の uuid4 の先頭 8 桁と同じ形） */
export function generateId(): string {
  return crypto.randomUUID().slice(0, 8);
}

/**
 * 検索のために保存時に作っておく列。本文・タグを書く所（保存・上書き・PATCH・取り込み・埋め直し）は、必ずここを通す。
 * 本文とずれると、検索に黙って当たらなくなる。
 */
export function derivedColumns(content: string, tags: string[]): { tokens: number; content_norm: string; tags_norm: string } {
  return { tokens: countTokens(content), content_norm: normalize(content), tags_norm: normalize(tags.join(" ")) };
}

/** 本文が上限を超えたときに 422 で返す内容 */
export interface ContentTooLong {
  message: string;
  /** 上限を超えた長さ（正規化した後の長さで超えたときは、その長さ） */
  current_length: number;
  /** 送られた本文の文字数（正規化した後の長さで超えたときだけ付ける） */
  content_length?: number;
  max_length: number;
  hint: string;
}

/**
 * 本文が上限（MAX_CONTENT_LENGTH）を超えていれば、422 で返す内容。超えていなければ null。本文を書く所（保存・まとめて保存・PATCH・取り込み）は、必ずここを通す。
 * 検索用に正規化した写し（content_norm）の長さも同じ上限で見る: 「㍿」→「株式会社」のように正規化で文字数が増える文字があり、
 * 本文が上限内でも写しが何倍にもなって、D1 の SQL 文の大きさの上限（99,999 バイト）を超えるため
 * （✅ 実測: 「㍿」10,000 字の記憶は、書き出しの 1 文が 150,914 バイトになった）。
 */
export function contentTooLong(content: string): ContentTooLong | null {
  const limit = MAX_CONTENT_LENGTH.toLocaleString("en-US");
  const length = pyLen(content);
  if (length > MAX_CONTENT_LENGTH) {
    return {
      message: `コンテンツが上限を超えています（${limit}文字以内にしてください）`,
      current_length: length,
      max_length: MAX_CONTENT_LENGTH,
      hint: "内容を要約するか、複数の記憶に分割して保存してください",
    };
  }
  const normalized = pyLen(normalize(content));
  if (normalized > MAX_CONTENT_LENGTH) {
    return {
      message: `コンテンツが上限を超えています（検索用に正規化した後の長さも ${limit}文字以内にしてください）`,
      current_length: normalized,
      content_length: length,
      max_length: MAX_CONTENT_LENGTH,
      hint: "本文の文字数は上限内ですが、検索用の正規化で文字数が増える文字（「…」→「...」、「㍿」→「株式会社」、「㎡」「™」「½」「Ⅲ」など）が多く、" +
        "正規化した後に上限を超えます。内容を要約するか、複数の記憶に分割して保存してください",
    };
  }
  return null;
}

/** UTF-8 にしたときのバイト数 */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * タグのどれかが上限（MAX_TAG_LENGTH）を超えていれば、422 で返す文。超えていなければ null。
 * 検索用に正規化した後の長さも見る（タグも tags_norm に写しを持つため）。
 */
export function tagsTooLong(tags: string[]): string | null {
  for (const tag of tags) {
    const length = Math.max(pyLen(tag), pyLen(normalize(tag)));
    if (length > MAX_TAG_LENGTH) {
      return `タグは 1 個 ${MAX_TAG_LENGTH} 文字まで（検索用に正規化した後の長さも。受け取った長さ: ${length}、タグの先頭: ${[...tag].slice(0, 20).join("")}）`;
    }
  }
  return null;
}

/** メタデータが上限（JSON にして MAX_METADATA_BYTES バイト）を超えていれば、422 で返す文。超えていなければ null */
export function metadataTooLarge(metadata: unknown): string | null {
  const bytes = utf8Bytes(JSON.stringify(metadata ?? {}));
  if (bytes <= MAX_METADATA_BYTES) return null;
  return `metadata は JSON にして ${MAX_METADATA_BYTES.toLocaleString("en-US")} バイトまで（受け取った大きさ: ${bytes.toLocaleString("en-US")} バイト）。` +
    "長い内容は本文に書き、metadata には状態や担当などの短い値だけを入れてください";
}

/** 見出しを断るときに添える、書くことの案内（何についてか・いつ要るか、答えは書かない、80 文字以内の 1 行） */
export const HEADLINE_GUIDANCE =
  `見出し（headline）には、何についての記憶か・どんなときに要るかを ${MAX_HEADLINE_LENGTH} 文字以内の 1 行で書いてください。` +
  "答え（事実・数字・手順・結論）は書かず、本文に書きます";

/** 必須の見出しが無いときの 422 の文 */
export const HEADLINE_REQUIRED = `headline（見出し）が必要です（todo 以外の記憶）。${HEADLINE_GUIDANCE}`;

/**
 * 見出し（headline）を検査して、保存する値にする。制御文字と NUL を除き（改行は除かずに断る）、前後の空白を除く。
 * 空・MAX_HEADLINE_LENGTH 文字（コードポイント）を超える・改行（\n・\r）を含むものは不可で、理由（書くことの案内付き）を返す。
 * 見出しを書く所（保存・まとめて保存・PATCH・取り込み）は、必ずここを通す。
 */
export function normalizeHeadline(raw: unknown): { ok: true; value: string } | { ok: false; reason: string } {
  const bad = (reason: string) => ({ ok: false as const, reason: `${reason}。${HEADLINE_GUIDANCE}` });
  if (typeof raw !== "string") return bad("headline は文字列で指定してください");
  const cleaned = sanitizeControlChars(raw);
  // 改行は \n・\r のほか、行を分ける U+0085（NEL）・U+2028（行区切り）・U+2029（段落区切り）も断る
  if (/[\n\r\u0085\u2028\u2029]/.test(cleaned)) return bad("headline は 1 行で書いてください（改行を含めない）");
  const value = pyStrip(cleaned);
  if (value === "") return bad("headline は空にできません");
  const length = pyLen(value);
  if (length > MAX_HEADLINE_LENGTH) {
    return bad(`headline は ${MAX_HEADLINE_LENGTH} 文字まで（受け取った長さ: ${length}）`);
  }
  return { ok: true, value };
}

/** 場面の無い保存への警告 */
export const SCENES_MISSING = `場面（scenes）が未指定です。この記憶が要る場面を ${MEMORY_SCENES.join("・")} から選んで指定することを推奨します（無い記憶は、どの場面でも要るものとして扱います）。`;

/** 要る場面（scenes）を検査して、保存する値（決まった順・重複なし。無ければ null）にする。知らない値があれば不可 */
export function normalizeScenes(raw: unknown): { ok: true; value: string[] | null } | { ok: false; reason: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  const known: readonly unknown[] = MEMORY_SCENES;
  if (!Array.isArray(raw) || !raw.every((scene) => known.includes(scene))) {
    return { ok: false, reason: `scenes は ${MEMORY_SCENES.join(", ")} の配列で指定してください` };
  }
  return { ok: true, value: raw.length ? MEMORY_SCENES.filter((scene) => raw.includes(scene)) : null };
}

/** DB の場面の列（JSON の文字列か NULL）を配列にする */
export const parseScenes = (stored: string | null | undefined): string[] => (stored ? JSON.parse(stored) : []);

export interface MemoryRow {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  summary: string | null;
  headline: string | null;
  scenes: string | null;
  importance: number;
  metadata: string | null;
  category: string | null;
  tags: string | null;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  deprecated: number | null;
  superseded_by: string | null;
  source: string | null;
  session_id: string | null;
  source_ref: string | null;
  provisional: number | null;
  revision: number | null;
  memory_key: string | null;
  summary_source: string | null;
  review_flag: string | null;
  review_reason: string | null;
  review_flagged_at: string | null;
  tokens: number | null;
}

export interface MemoryResponse {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  summary: string | null;
  /** 見出し（何についての記憶か・いつ要るか。無ければ null） */
  headline: string | null;
  /** 要る場面（無ければ空） */
  scenes: string[];
  importance: number;
  metadata: Record<string, unknown>;
  category: string | null;
  tags: string[];
  created_by: string | null;
  created_at: string;
  tokens: number;
  expires_at: string | null;
  deprecated: boolean;
  superseded_by: string | null;
  source: string | null;
  session_id: string | null;
  source_ref: string | null;
  provisional: boolean;
  revision: number;
  key: string | null;
  score: number | null;
  matched_terms: string[] | null;
  /** /context の debug: true のときだけ付く。一致した語の重みの合計（部品の語は 0.5） */
  weight?: number;
  review_flag: string | null;
  review_reason: string | null;
  review_flagged_at: string | null;
  summary_source: string | null;
  abridged: string | null;
}

/** DB の行を応答の形にする（項目と順は Python 版の MemoryResponse と同じ） */
export function rowToMemory(row: MemoryRow): MemoryResponse {
  return {
    id: row.id,
    scope: row.scope,
    scope_id: row.scope_id,
    type: row.type,
    content: row.content,
    summary: row.summary,
    headline: row.headline ?? null,
    scenes: parseScenes(row.scenes),
    importance: row.importance,
    metadata: JSON.parse(row.metadata || "{}"),
    category: row.category,
    tags: row.tags ? JSON.parse(row.tags) : [],
    created_by: row.created_by,
    created_at: row.created_at,
    tokens: row.tokens ?? countTokens(row.content),
    expires_at: row.expires_at,
    deprecated: !!row.deprecated,
    superseded_by: row.superseded_by,
    source: row.source,
    session_id: row.session_id,
    source_ref: row.source_ref,
    provisional: !!row.provisional,
    revision: row.revision || 1,
    key: row.memory_key,
    score: null,
    matched_terms: null,
    review_flag: row.review_flag,
    review_reason: row.review_reason,
    review_flagged_at: row.review_flagged_at,
    summary_source: row.summary_source,
    abridged: null,
  };
}
