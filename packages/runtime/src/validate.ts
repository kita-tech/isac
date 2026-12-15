// 要求（v1）の検証。JSON Schema（request.schema.json）と同じ判定を手書きし、その後に Schema で書けない検査をする。
// エラーメッセージは固定の文で、入力の値を含めない。
import { IsacError } from "../../client/src/errors";
import { CATEGORIES, LIMITS, SAVE_TYPES, SCENES } from "./limits";
import type { Category, FindInput, ReadInput, SaveInput, Scene, V1Request } from "./types";
import { pyLen, pyStrip } from "../../../memory-service/src/core/py";
import { normalize } from "../../../memory-service/src/core/text_match";

const bad = (msg: string): never => {
  throw new IsacError("INVALID_INPUT", msg);
};

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const hasOwn = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** 許可したキーだけで、必須キーがそろっていること。 */
function checkKeys(o: Obj, allowed: readonly string[], required: readonly string[], what: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${what}に未知の項目があります`);
  for (const k of required) if (!hasOwn(o, k)) bad(`${what}に必須の項目がありません`);
}

/** 文字列で、コードポイントの数が min〜max であること。 */
function str(v: unknown, min: number, max: number, what: string): string {
  if (typeof v !== "string") return bad(`${what}は文字列にしてください`);
  const n = pyLen(v);
  if (n < min || n > max) bad(`${what}の長さが範囲外です`);
  return v;
}

/** 列挙値の配列で、重複なし、個数が min〜max であること。 */
function enumArray<T extends string>(v: unknown, values: readonly T[], min: number, max: number, what: string): T[] {
  if (!Array.isArray(v)) return bad(`${what}は配列にしてください`);
  if (v.length < min || v.length > max) bad(`${what}の個数が範囲外です`);
  for (const x of v) if (typeof x !== "string" || !(values as readonly string[]).includes(x)) bad(`${what}に使えない値があります`);
  if (new Set(v).size !== v.length) bad(`${what}に重複があります`);
  return v as T[];
}

const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const HEADLINE_RE = new RegExp("^[^\\r\\n\\u0085\\u2028\\u2029]+$");
const NONSPACE_RE = /\S/;

/** find の入力（turn を除く）を検証する。 */
export function validateFind(i: Obj): FindInput {
  checkKeys(i, ["scenes", "query", "extra"], ["scenes", "query"], "find の入力");
  const scenes = enumArray<Scene>(i.scenes, SCENES, 1, SCENES.length, "scenes");
  const query = str(i.query, 1, LIMITS.query, "query");
  let extra: number = LIMITS.extraDefault;
  if (hasOwn(i, "extra")) {
    const e = i.extra;
    if (typeof e !== "number" || !Number.isInteger(e) || e < 0 || e > LIMITS.extraMax) bad("extra が範囲外です");
    extra = e as number;
  }
  if (pyStrip(query) === "") bad("query が空です");
  return { scenes, query, extra };
}

/** read の入力（turn を除く）を検証する。 */
export function validateRead(i: Obj): ReadInput {
  checkKeys(i, ["id"], ["id"], "read の入力");
  if (typeof i.id !== "string" || !ID_RE.test(i.id)) return bad("id の形が正しくありません");
  return { id: i.id };
}

function validateSave(i: Obj): SaveInput {
  checkKeys(i, ["type", "content", "headline", "scenes", "category", "tags"], ["type", "content", "headline", "category", "tags", "scenes"], "save の入力");
  if (typeof i.type !== "string" || !(SAVE_TYPES as readonly string[]).includes(i.type)) bad("type は knowledge か work にしてください");
  const content = str(i.content, 1, LIMITS.content, "content");
  const rawHeadline = str(i.headline, 1, LIMITS.headline, "headline");
  if (!HEADLINE_RE.test(rawHeadline)) bad("headline に改行は使えません");
  const scenes = enumArray<Scene>(i.scenes, SCENES, 0, SCENES.length, "scenes");
  if (typeof i.category !== "string" || !(CATEGORIES as readonly string[]).includes(i.category)) bad("category が一覧にありません");
  if (!Array.isArray(i.tags)) bad("tags は配列にしてください");
  const rawTags = i.tags as unknown[];
  if (rawTags.length < 1 || rawTags.length > LIMITS.tags) bad("tags の個数が範囲外です");
  const rawStrs = rawTags.map((t) => {
    const s = str(t, 1, LIMITS.tag, "tag");
    if (!NONSPACE_RE.test(s)) bad("tag が空白だけです");
    return s;
  });
  if (new Set(rawStrs).size !== rawStrs.length) bad("tags に重複があります");

  // Schema の後の検査
  if (pyStrip(content) === "") bad("content が空です");
  const headline = pyStrip(rawHeadline);
  const hl = pyLen(headline);
  if (hl < 1 || hl > LIMITS.headline) bad("headline の長さが範囲外です");
  const tags = rawStrs.map((s) => pyStrip(s));
  const seen = new Set<string>();
  for (const t of tags) {
    if (t === "") bad("tag が空白だけです");
    if (Math.max(pyLen(t), pyLen(normalize(t))) > LIMITS.tag) bad("tag が長すぎます");
    if (seen.has(t)) bad("tags に重複があります");
    seen.add(t);
  }
  return { type: i.type as SaveInput["type"], content, headline, category: i.category as Category, tags, scenes };
}

/** 要求を検証して正規化する。不正なら IsacError（INVALID_INPUT・UNSUPPORTED）を投げる。 */
export function validateRequest(raw: unknown): V1Request {
  if (!isObj(raw)) return bad("要求は JSON のオブジェクトにしてください");
  // report は Phase 3 まで未提供（入力の正しさに関わらず）
  if (raw.op === "report") throw new IsacError("UNSUPPORTED", "report はまだ使えません");
  // none はターン付き（--session あり）だけの操作（入力の正しさに関わらず）
  if (raw.op === "none") throw new IsacError("UNSUPPORTED", "none は --session を付けたときだけ使えます");
  if (raw.v !== 1) bad("v は 1 にしてください");
  if (raw.op !== "find" && raw.op !== "read" && raw.op !== "save") bad("op が正しくありません");
  checkKeys(raw, ["v", "op", "input"], ["v", "op", "input"], "要求");
  if (!isObj(raw.input)) return bad("input はオブジェクトにしてください");
  // turn は v1 の項目だが Phase 1 は未対応（未知の項目として断る前に判定する）
  if (hasOwn(raw.input, "turn")) throw new IsacError("UNSUPPORTED", "turn は使えません");
  switch (raw.op) {
    case "find":
      return { v: 1, op: "find", input: validateFind(raw.input) };
    case "read":
      return { v: 1, op: "read", input: validateRead(raw.input) };
    default:
      return { v: 1, op: "save", input: validateSave(raw.input) };
  }
}
