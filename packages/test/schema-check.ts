// テスト用の小さな JSON Schema 検査。response.schema.json が使うキーワードだけを扱う
// （type・properties・required・additionalProperties・enum・const・pattern・minLength・
// minimum・items・minItems・maxItems・uniqueItems・$ref・oneOf）。未知のキーワードがあれば失敗にする。
import { readFileSync } from "node:fs";

type S = Record<string, any>;
const KNOWN = new Set([
  "$schema", "$defs", "type", "properties", "required", "additionalProperties", "enum", "const", "pattern",
  "minLength", "minimum", "items", "minItems", "maxItems", "uniqueItems", "$ref", "oneOf",
]);

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon((v as S)[k])).join(",")}}`;
  }
  return JSON.stringify(v);
}
function typeOk(t: string, v: unknown): boolean {
  switch (t) {
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "number": return typeof v === "number";
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: throw new Error(`unknown type ${t}`);
  }
}
const cpLen = (s: string) => [...s].length;

/** v が schema に合わなければ理由の一覧を返す（合えば空）。 */
export function check(root: S, schema: S, v: unknown, path = "$"): string[] {
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) throw new Error(`unsupported keyword ${k}`);
  if (schema.$ref) {
    const name = String(schema.$ref).replace("#/$defs/", "");
    return check(root, root.$defs[name], v, path);
  }
  const errs: string[] = [];
  if (schema.oneOf) {
    const n = (schema.oneOf as S[]).filter((s) => check(root, s, v, path).length === 0).length;
    if (n !== 1) errs.push(`${path}: oneOf matched ${n}`);
  }
  if (schema.type !== undefined) {
    const ts = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!ts.some((t: string) => typeOk(t, v))) return [...errs, `${path}: type`];
  }
  if ("const" in schema && canon(schema.const) !== canon(v)) errs.push(`${path}: const`);
  if (schema.enum && !(schema.enum as unknown[]).some((e) => canon(e) === canon(v))) errs.push(`${path}: enum`);
  if (typeof v === "string") {
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(v)) errs.push(`${path}: pattern`);
    if (schema.minLength !== undefined && cpLen(v) < schema.minLength) errs.push(`${path}: minLength`);
  }
  if (typeof v === "number" && schema.minimum !== undefined && v < schema.minimum) errs.push(`${path}: minimum`);
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errs.push(`${path}: minItems`);
    if (schema.maxItems !== undefined && v.length > schema.maxItems) errs.push(`${path}: maxItems`);
    if (schema.uniqueItems && new Set(v.map(canon)).size !== v.length) errs.push(`${path}: uniqueItems`);
    if (schema.items) v.forEach((x, i) => errs.push(...check(root, schema.items, x, `${path}[${i}]`)));
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as S;
    for (const r of schema.required ?? []) if (!(r in o)) errs.push(`${path}: required ${r}`);
    const props: S = schema.properties ?? {};
    for (const k of Object.keys(o)) {
      if (props[k]) errs.push(...check(root, props[k], o[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}: additional ${k}`);
    }
  }
  return errs;
}

const SPEC = "../../docs/superpowers/specs/2026-12-14-agent-runtime/";
export const responseSchema: S = JSON.parse(readFileSync(new URL(SPEC + "interfaces/response.schema.json", import.meta.url), "utf8"));
export const operationCases = JSON.parse(
  readFileSync(new URL(SPEC + "examples/operations.json", import.meta.url), "utf8"),
) as { name: string; schemaValid: boolean; request: any; exit: number; response: any }[];

/** 応答が response.schema.json に合わなければ理由の一覧を返す。 */
export const checkResponse = (v: unknown) => check(responseSchema, responseSchema, v);
export const turnOperationCases = JSON.parse(
  readFileSync(new URL(SPEC + "examples/operations-turn.json", import.meta.url), "utf8"),
) as { name: string; schemaValid: boolean; request: any; exit: number; response: any }[];
