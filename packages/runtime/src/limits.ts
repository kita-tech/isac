// 場面・分類・上限の値。元は memory-service の constants.ts で、自前の数字は書かない
// （findTotal・stdinBytes・timeoutMs だけは Runtime 固有）。
import {
  MEMORY_SCENES,
  MEMORY_CATEGORIES,
  MAX_CONTENT_LENGTH,
  MAX_HEADLINE_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  CONTEXT_MAX_QUERY_LENGTH,
  FIND_MAX_EXTRA,
  FIND_DEFAULT_EXTRA,
  MAX_ID_LENGTH,
  MAX_METADATA_BYTES,
} from "../../../memory-service/src/core/constants";

export const SCENES = MEMORY_SCENES;
export const CATEGORIES = MEMORY_CATEGORIES;
/** save で受け付ける種類（decision・todo は専用スキルで扱う）。 */
export const SAVE_TYPES = ["knowledge", "work"] as const;

export const LIMITS = {
  content: MAX_CONTENT_LENGTH,
  headline: MAX_HEADLINE_LENGTH,
  tag: MAX_TAG_LENGTH,
  tags: MAX_TAGS,
  query: CONTEXT_MAX_QUERY_LENGTH,
  extraMax: FIND_MAX_EXTRA,
  extraDefault: FIND_DEFAULT_EXTRA,
  id: MAX_ID_LENGTH,
  metadataBytes: MAX_METADATA_BYTES,
  findTotal: 100,
  stdinBytes: 1_048_576,
  timeoutMs: 10_000,
} as const;
