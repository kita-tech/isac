// 入力の検証（Python 版の pydantic のモデルと同じ規則・同じエラーの種類と場所。test/golden.test.ts が正解データと突き合わせる）。
// 検証ライブラリを使わないのは、エラーの形を今の API（422 の detail）に合わせるため。
import {
  BATCH_MAX_OPERATIONS, CONTEXT_MAX_EXCLUDE_IDS, FIND_DEFAULT_EXTRA, FIND_MAX_EXTRA, CONTEXT_MAX_QUERY_LENGTH, MAX_DATETIME_LENGTH, MAX_ID_LENGTH, MAX_SUMMARY_LENGTH, MEMORY_CATEGORIES, MEMORY_SCENES, MEMORY_SCOPES, MEMORY_TYPES,
  USAGE_KEEP_DAYS, USAGE_MAX_ITEMS, USAGE_MAX_MATCHED, USAGE_MAX_TERMS, USAGE_MAX_TERM_LENGTH, USAGE_MAX_TURNS,
} from "./constants";
import { pyLen } from "./py";

export interface ValidationIssue {
  type: string;
  loc: (string | number)[];
  msg: string;
  input: unknown;
  ctx?: Record<string, unknown>;
}

type Field =
  | { kind: "str"; min?: number; max?: number; pattern?: string }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "float"; ge?: number; le?: number }
  | { kind: "int"; ge?: number; le?: number }
  | { kind: "bool" }
  | { kind: "strList"; max?: number; itemMax?: number }
  | { kind: "dict" }
  | { kind: "model"; model: Model }
  | { kind: "modelList"; model: Model; min?: number; max?: number };

interface FieldSpec {
  field: Field;
  /** 必須（既定値なし） */
  required?: boolean;
  /** null を受け付ける（Optional[...]） */
  nullable?: boolean;
  /** 省略時の値を作る */
  default?: () => unknown;
}

export type Model = Record<string, FieldSpec>;

export type Validated<T> = { ok: true; value: T; fieldsSet: Set<string> } | { ok: false; errors: ValidationIssue[] };

const TRUE_STRINGS = new Set(["1", "true", "t", "yes", "y", "on"]);
const FALSE_STRINGS = new Set(["0", "false", "f", "no", "n", "off"]);

function quoteList(values: readonly string[]): string {
  const quoted = values.map((v) => `'${v}'`);
  return quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function checkField(field: Field, input: unknown, loc: (string | number)[], errors: ValidationIssue[]): unknown {
  const fail = (type: string, msg: string, ctx?: Record<string, unknown>) => {
    errors.push({ type, loc, msg, input, ...(ctx ? { ctx } : {}) });
    return undefined;
  };
  switch (field.kind) {
    case "str": {
      if (typeof input !== "string") return fail("string_type", "Input should be a valid string");
      const length = pyLen(input);
      if (field.min !== undefined && length < field.min) {
        return fail("string_too_short", `String should have at least ${plural(field.min, "character")}`, { min_length: field.min });
      }
      if (field.max !== undefined && length > field.max) {
        return fail("string_too_long", `String should have at most ${plural(field.max, "character")}`, { max_length: field.max });
      }
      if (field.pattern !== undefined && !new RegExp(field.pattern).test(input)) {
        return fail("string_pattern_mismatch", `String should match pattern '${field.pattern}'`, { pattern: field.pattern });
      }
      return input;
    }
    case "enum":
      if (typeof input !== "string" || !field.values.includes(input)) {
        return fail("enum", `Input should be ${quoteList(field.values)}`, { expected: quoteList(field.values) });
      }
      return input;
    case "float": {
      let value: number;
      if (typeof input === "number") value = input;
      else if (typeof input === "boolean") value = input ? 1 : 0;
      else if (typeof input === "string") {
        const text = input.trim();
        if (!/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)$/.test(text)) {
          return fail("float_parsing", "Input should be a valid number, unable to parse string as a number");
        }
        value = Number(text);
      } else return fail("float_type", "Input should be a valid number");
      if (field.ge !== undefined && !(value >= field.ge)) {
        return fail("greater_than_equal", `Input should be greater than or equal to ${field.ge}`, { ge: field.ge });
      }
      if (field.le !== undefined && !(value <= field.le)) {
        return fail("less_than_equal", `Input should be less than or equal to ${field.le}`, { le: field.le });
      }
      return value;
    }
    case "int": {
      let value: number;
      if (typeof input === "number") {
        if (!Number.isInteger(input)) return fail("int_from_float", "Input should be a valid integer, got a number with a fractional part");
        value = input;
      } else if (typeof input === "boolean") value = input ? 1 : 0;
      else if (typeof input === "string") {
        const text = input.trim();
        if (!/^[+-]?\d+(\.0*)?$/.test(text)) return fail("int_parsing", "Input should be a valid integer, unable to parse string as an integer");
        value = Number(text.replace(/\.0*$/, ""));
      } else return fail("int_type", "Input should be a valid integer");
      if (field.ge !== undefined && !(value >= field.ge)) {
        return fail("greater_than_equal", `Input should be greater than or equal to ${field.ge}`, { ge: field.ge });
      }
      if (field.le !== undefined && !(value <= field.le)) {
        return fail("less_than_equal", `Input should be less than or equal to ${field.le}`, { le: field.le });
      }
      return value;
    }
    case "bool": {
      if (typeof input === "boolean") return input;
      if (typeof input === "number") {
        if (input === 1) return true;
        if (input === 0) return false;
        return fail("bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
      if (typeof input === "string") {
        const text = input.toLowerCase();
        if (TRUE_STRINGS.has(text)) return true;
        if (FALSE_STRINGS.has(text)) return false;
        return fail("bool_parsing", "Input should be a valid boolean, unable to interpret input");
      }
      return fail("bool_type", "Input should be a valid boolean");
    }
    case "strList": {
      if (!Array.isArray(input)) return fail("list_type", "Input should be a valid list");
      if (field.max !== undefined && input.length > field.max) {
        return fail("too_long", `List should have at most ${plural(field.max, "item")} after validation, not ${input.length}`,
          { field_type: "List", max_length: field.max, actual_length: input.length });
      }
      return input.map((item, i) => checkField({ kind: "str", max: field.itemMax }, item, [...loc, i], errors));
    }
    case "dict":
      if (input === null || typeof input !== "object" || Array.isArray(input)) return fail("dict_type", "Input should be a valid dictionary");
      return input;
    case "model":
      return checkModel(field.model, input, loc, errors)?.value;
    case "modelList": {
      if (!Array.isArray(input)) return fail("list_type", "Input should be a valid list");
      if (field.min !== undefined && input.length < field.min) {
        return fail("too_short", `List should have at least ${plural(field.min, "item")} after validation, not ${input.length}`,
          { field_type: "List", min_length: field.min, actual_length: input.length });
      }
      if (field.max !== undefined && input.length > field.max) {
        return fail("too_long", `List should have at most ${plural(field.max, "item")} after validation, not ${input.length}`,
          { field_type: "List", max_length: field.max, actual_length: input.length });
      }
      return input.map((item, i) => checkModel(field.model, item, [...loc, i], errors)?.value);
    }
  }
}

function checkModel(model: Model, input: unknown, loc: (string | number)[], errors: ValidationIssue[]):
  { value: Record<string, unknown>; fieldsSet: Set<string> } | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    errors.push({ type: "model_attributes_type", loc, msg: "Input should be a valid dictionary or object to extract fields from", input });
    return undefined;
  }
  const source = input as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  const fieldsSet = new Set<string>();
  for (const [name, spec] of Object.entries(model)) {
    if (!Object.prototype.hasOwnProperty.call(source, name)) {
      if (spec.required) errors.push({ type: "missing", loc: [...loc, name], msg: "Field required", input });
      else value[name] = spec.default ? spec.default() : null;
      continue;
    }
    fieldsSet.add(name);
    const raw = source[name];
    value[name] = raw === null && spec.nullable ? null : checkField(spec.field, raw, [...loc, name], errors);
  }
  return { value, fieldsSet };
}

/** モデルに照らして検証する。fieldsSet は、リクエストに実際に入っていた項目（null と「項目なし」を区別するため） */
export function validate<T>(model: Model, input: unknown): Validated<T> {
  const errors: ValidationIssue[] = [];
  const result = checkModel(model, input, [], errors);
  if (errors.length || !result) return { ok: false, errors };
  return { ok: true, value: result.value as T, fieldsSet: result.fieldsSet };
}

// ---- モデル（Python 版だった頃の main.py の pydantic のモデルと同じ項目・同じ順） ----

const optStr = (max?: number, extra: Partial<{ min: number; pattern: string }> = {}): FieldSpec =>
  ({ field: { kind: "str", max, ...extra }, nullable: true });
const optCategory: FieldSpec = { field: { kind: "enum", values: MEMORY_CATEGORIES }, nullable: true };
const flag: FieldSpec = { field: { kind: "bool" }, default: () => false };

/** /context の exclude_ids の検査（件数と 1 つの長さの上限。POST の本文と、GET のカンマ区切りを分けた後の両方で使う） */
const excludeIds: FieldSpec = { field: { kind: "strList", max: CONTEXT_MAX_EXCLUDE_IDS, itemMax: MAX_ID_LENGTH }, default: () => [] };
const recordAccess: FieldSpec = { field: { kind: "bool" }, default: () => true };
/** /context のしきい値（省略・null ならサーバーの既定、0 なら当てない） */
const minScore: FieldSpec = { field: { kind: "float", ge: 0 }, nullable: true };
const minRatio: FieldSpec = { field: { kind: "float", ge: 0, le: 1 }, nullable: true };
const minWeight: FieldSpec = { field: { kind: "float", ge: 0 }, nullable: true };

/** GET /context の exclude_ids（カンマ区切りの文字列）を ID の並びにして検査する。各要素の前後の空白を落とし、空の要素は捨てる。エラーの loc は ["exclude_ids"(, 位置)] */
export function parseExcludeIdsQuery(raw: string | null): Validated<string[]> {
  const parts = (raw ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
  const result = validate<{ exclude_ids: string[] }>({ exclude_ids: excludeIds }, { exclude_ids: parts });
  return result.ok ? { ok: true, value: result.value.exclude_ids, fieldsSet: result.fieldsSet } : result;
}

export const MemoryEntryModel: Model = {
  content: { field: { kind: "str" }, required: true },
  type: { field: { kind: "enum", values: MEMORY_TYPES }, default: () => "work" },
  scope: { field: { kind: "enum", values: MEMORY_SCOPES }, default: () => "project" },
  scope_id: optStr(MAX_ID_LENGTH),
  importance: { field: { kind: "float", ge: 0, le: 1 }, default: () => 0.5 },
  summary: optStr(MAX_SUMMARY_LENGTH),
  metadata: { field: { kind: "dict" }, default: () => ({}) },
  category: optCategory,
  tags: { field: { kind: "strList" }, default: () => [] },
  supersedes: { field: { kind: "strList" }, default: () => [] },
  expires_at: optStr(MAX_DATETIME_LENGTH),
  source: optStr(64, { pattern: "^[a-z0-9:_\\-]+$" }),
  session_id: optStr(128),
  source_ref: optStr(500),
  provisional: flag,
  key: optStr(200, { min: 1 }),
  // 見出し。長さ・改行・空の検査は、前後の空白を除いてから normalizeHeadline（core/memory.ts）で行う
  headline: optStr(),
  // 要る場面。値の検査は normalizeScenes（core/memory.ts）で行う
  scenes: { field: { kind: "strList" }, nullable: true },
};

export interface MemoryEntry {
  content: string;
  type: (typeof MEMORY_TYPES)[number];
  scope: (typeof MEMORY_SCOPES)[number];
  scope_id: string | null;
  importance: number;
  summary: string | null;
  metadata: Record<string, unknown>;
  category: string | null;
  tags: string[];
  supersedes: string[];
  expires_at: string | null;
  source: string | null;
  session_id: string | null;
  source_ref: string | null;
  provisional: boolean;
  key: string | null;
  headline: string | null;
  scenes: string[] | null;
}

export const MemoryUpdateModel: Model = {
  content: optStr(),
  category: optCategory,
  tags: { field: { kind: "strList" }, nullable: true },
  add_tags: { field: { kind: "strList" }, nullable: true },
  remove_tags: { field: { kind: "strList" }, nullable: true },
  importance: { field: { kind: "float", ge: 0, le: 1 }, nullable: true },
  summary: optStr(MAX_SUMMARY_LENGTH),
  metadata: { field: { kind: "dict" }, nullable: true },
  provisional: { field: { kind: "bool" }, nullable: true },
  source_ref: optStr(500),
  review_flag: optStr(undefined, { pattern: "^needs_review$" }),
  review_reason: optStr(200),
  // 見出し（null・省略なら変えない。検査は normalizeHeadline）
  headline: optStr(),
  // 要る場面（null・省略なら変えない。空の配列なら外す。検査は normalizeScenes）
  scenes: { field: { kind: "strList" }, nullable: true },
};

export const ContextRequestModel: Model = {
  query: { field: { kind: "str", min: 1, max: CONTEXT_MAX_QUERY_LENGTH }, required: true },
  max_tokens: { field: { kind: "int", ge: 1, le: 100000 }, default: () => 2000 },
  category: optCategory,
  include_deprecated: flag,
  session_id: optStr(128),
  owner: optStr(320),
  debug: flag,
  include_edit_logs: flag,
  exclude_ids: excludeIds,
  record_access: recordAccess,
  min_score: minScore,
  min_ratio: minRatio,
  min_weight: minWeight,
};

export interface ContextRequest {
  query: string;
  max_tokens: number;
  category: string | null;
  include_deprecated: boolean;
  session_id: string | null;
  owner: string | null;
  debug: boolean;
  include_edit_logs: boolean;
  /** 注入から外す記憶の ID（すべての層の候補から外してから予算内の選択をする。存在しない ID は無視） */
  exclude_ids: string[];
  /** false なら、選んだ記憶の access_count / last_accessed_at を増やさない（評価用） */
  record_access: boolean;
  /** 語に一致した記憶のうち、点数（カテゴリの加点を除く）がこれ未満のものを入れない（null = サーバーの既定、0 = 当てない） */
  min_score: number | null;
  /** 層の最上位の点数（外す前）に対する割合がこれ未満のものを入れない（0〜1） */
  min_ratio: number | null;
  /** 一致した語の重みの合計（部品の語は 0.5）がこれ未満のものを入れない */
  min_weight: number | null;
}

/** POST /context/{project_id}/find の本文。scenes の中身（MEMORY_SCENES の値か・1 個以上か）は routes/find.ts が見る */
export const FindRequestModel: Model = {
  scenes: { field: { kind: "strList" }, required: true },
  query: { field: { kind: "str", min: 1, max: CONTEXT_MAX_QUERY_LENGTH }, required: true },
  session_id: optStr(128),
  extra: { field: { kind: "int", ge: 0, le: FIND_MAX_EXTRA }, default: () => FIND_DEFAULT_EXTRA },
};

export interface FindRequest {
  scenes: string[];
  query: string;
  session_id: string | null;
  extra: number;
}

export const BatchOperationModel: Model = {
  op: { field: { kind: "str", pattern: "^(store|deprecate)$" }, required: true },
  entry: { field: { kind: "model", model: MemoryEntryModel }, nullable: true },
  id: optStr(MAX_ID_LENGTH),
  superseded_by: optStr(MAX_ID_LENGTH),
};

export const BatchRequestModel: Model = {
  operations: { field: { kind: "modelList", model: BatchOperationModel, min: 1, max: BATCH_MAX_OPERATIONS }, required: true },
};

export const FeedbackRequestModel: Model = {
  verdict: { field: { kind: "str", pattern: "^(stale|wrong|useful)$" }, required: true },
  reason: optStr(200),
  session_id: optStr(128),
};

export const AuditRequestModel: Model = {
  change_id: { field: { kind: "str", max: 64 }, required: true },
  verdict: { field: { kind: "str", pattern: "^(correct|wrong)$" }, required: true },
  note: optStr(500),
};

export const DeprecateRequestModel: Model = {
  deprecated: { field: { kind: "bool" }, required: true },
  superseded_by: optStr(MAX_ID_LENGTH),
};

// ---- 記憶の使われ方（routes/usage.ts） ----

/** 発言の印（フックが作る 8 文字の小文字の 16 進） */
export const USAGE_TURN_PATTERN = "^[0-9a-f]{8}$";

const requiredId: FieldSpec = { field: { kind: "str", min: 1, max: MAX_ID_LENGTH }, required: true };
const UsageItemModel: Model = {
  memory_id: requiredId,
  outcome: { field: { kind: "enum", values: ["used", "skipped", "unread"] }, nullable: true },
  layer: optStr(32),
  score: { field: { kind: "float" }, nullable: true },
  weight: { field: { kind: "float" }, nullable: true },
  terms: { field: { kind: "strList", max: USAGE_MAX_TERMS, itemMax: USAGE_MAX_TERM_LENGTH }, nullable: true },
};
/** 報告できる場面の値（MEMORY_SCENES と、言葉で選んだ記憶の extra・場面の無い記憶の none）。知らない値は落とす */
export const USAGE_SCENES: readonly string[] = [...MEMORY_SCENES, "extra", "none"];
const UsageMatchedModel: Model = {
  memory_id: requiredId,
  scenes: { field: { kind: "strList", max: USAGE_SCENES.length }, required: true },
};
const UsageTurnModel: Model = {
  turn: { field: { kind: "str", pattern: USAGE_TURN_PATTERN }, required: true },
  session_id: requiredId,
  project_id: requiredId,
  status: { field: { kind: "enum", values: ["reported", "forced", "missing", "interrupted"] }, required: true },
  shown_at: { field: { kind: "str", max: MAX_DATETIME_LENGTH }, required: true },
  // items が空でよいのは matched があるときだけ（postUsageReport が見る）
  items: { field: { kind: "modelList", model: UsageItemModel, min: 0, max: USAGE_MAX_ITEMS }, required: true },
  scenes: { field: { kind: "strList", max: USAGE_SCENES.length }, nullable: true },
  matched: { field: { kind: "modelList", model: UsageMatchedModel, max: USAGE_MAX_MATCHED }, nullable: true },
};
export const UsageReportModel: Model = {
  turns: { field: { kind: "modelList", model: UsageTurnModel, min: 1, max: USAGE_MAX_TURNS }, required: true },
};

export interface UsageReport {
  turns: {
    turn: string;
    session_id: string;
    project_id: string;
    status: string;
    shown_at: string;
    items: { memory_id: string; outcome: string | null; layer: string | null; score: number | null; weight: number | null; terms: string[] | null }[];
    scenes: string[] | null;
    matched: { memory_id: string; scenes: string[] }[] | null;
  }[];
}

// ---- クエリ文字列のモデル（GET のエンドポイント。値は文字列で届き、ここで変換する） ----

export const ContextQueryModel: Model = {
  query: { field: { kind: "str" }, required: true },
  max_tokens: { field: { kind: "int", ge: 1, le: 100000 }, default: () => 2000 },
  category: optCategory,
  include_deprecated: flag,
  session_id: optStr(),
  owner: optStr(),
  debug: flag,
  include_edit_logs: flag,
  // カンマ区切りの文字列で届く。getContext が parseExcludeIdsQuery で ID の並びにして検査する
  exclude_ids: optStr(),
  record_access: recordAccess,
  min_score: minScore,
  min_ratio: minRatio,
  min_weight: minWeight,
};

const usageProject: FieldSpec = { field: { kind: "str", min: 1 }, required: true };
const usageDays: FieldSpec = { field: { kind: "int", ge: 1, le: USAGE_KEEP_DAYS }, default: () => 30 };
export const UsageDailyQueryModel: Model = { project_id: usageProject, days: usageDays };
export const UsageScenesQueryModel: Model = { project_id: usageProject, days: usageDays };
export const UsageMemoriesQueryModel: Model = {
  project_id: usageProject,
  days: usageDays,
  limit: { field: { kind: "int", ge: 1, le: 200 }, default: () => 50 },
};

export const SearchQueryModel: Model = {
  query: { field: { kind: "str" }, required: true },
  scope: { field: { kind: "enum", values: MEMORY_SCOPES }, nullable: true },
  scope_id: optStr(),
  type: { field: { kind: "enum", values: MEMORY_TYPES }, nullable: true },
  category: optCategory,
  tags: optStr(),
  include_deprecated: flag,
  source: optStr(),
  session_id: optStr(),
  provisional: { field: { kind: "bool" }, nullable: true },
  fallback: { field: { kind: "bool" }, default: () => true },
  review_flag: optStr(undefined, { pattern: "^needs_review$" }),
  // 負の値は断る（SQLite の LIMIT -1 は「上限なし」で、le の上限をすり抜ける）
  limit: { field: { kind: "int", ge: 0, le: 100 }, default: () => 10 },
  offset: { field: { kind: "int", ge: 0 }, default: () => 0 },
};

/** GET /memories（記憶の一覧）のクエリ */
export const ListQueryModel: Model = {
  scope: { field: { kind: "enum", values: MEMORY_SCOPES }, nullable: true },
  scope_id: optStr(),
  type: { field: { kind: "enum", values: MEMORY_TYPES }, nullable: true },
  category: optCategory,
  tag: optStr(),
  // 場面。none は「場面の付け忘れ」（routes/list.ts）
  scene: { field: { kind: "enum", values: [...MEMORY_SCENES, "none"] }, nullable: true },
  query: optStr(),
  include_deprecated: flag,
  // 負の値は断る（SQLite の LIMIT -1 は「上限なし」で、le の上限をすり抜ける）
  limit: { field: { kind: "int", ge: 1, le: 100 }, default: () => 50 },
  offset: { field: { kind: "int", ge: 0 }, default: () => 0 },
};

export interface ListQuery {
  scope: string | null;
  scope_id: string | null;
  type: string | null;
  category: string | null;
  tag: string | null;
  scene: string | null;
  query: string | null;
  include_deprecated: boolean;
  limit: number;
  offset: number;
}

export interface SearchQuery {
  query: string;
  scope: string | null;
  scope_id: string | null;
  type: string | null;
  category: string | null;
  tags: string | null;
  include_deprecated: boolean;
  source: string | null;
  session_id: string | null;
  provisional: boolean | null;
  fallback: boolean;
  review_flag: string | null;
  limit: number;
  offset: number;
}
