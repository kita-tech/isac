// 記憶の行と応答の変換、保存時に一緒に作る列。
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

export interface MemoryRow {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  summary: string | null;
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
