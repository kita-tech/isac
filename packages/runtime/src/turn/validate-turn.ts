// ターン付き（--session あり）の要求の検証。request.schema.json と同じ判定を手書きし、その後に区分の重複を見る。
// エラーメッセージは固定の文で、入力の値を含めない。状態との照合はここでは行わない（turnops.ts）。
import { IsacError } from "../../../client/src/errors";
import { validateFind, validateRead } from "../validate";
import type { TurnRequest, V1Response } from "../types";

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !Array.isArray(x);
const hasOwn = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const bad = (msg: string): never => {
  throw new IsacError("INVALID_INPUT", msg);
};

const TURN_RE = /^[0-9a-f]{8}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const OPS = ["find", "read", "save", "report", "none"];

/** input.turn を取り出して検査する。 */
function takeTurn(i: Obj): string {
  if (!hasOwn(i, "turn")) bad("turn が必要です");
  if (typeof i.turn !== "string" || !TURN_RE.test(i.turn)) bad("turn は 8 桁の小文字 16 進にしてください");
  return i.turn as string;
}

/** turn を除いた input の写し。 */
function withoutTurn(i: Obj): Obj {
  const { turn: _t, ...rest } = i;
  return rest;
}

/** ID の配列で重複なし。 */
function idList(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) return bad(`${what}は配列にしてください`);
  for (const x of v) if (typeof x !== "string" || !ID_RE.test(x)) bad(`${what}に使えない ID があります`);
  if (new Set(v).size !== v.length) bad(`${what}に重複があります`);
  return [...(v as string[])];
}

function parse(raw: unknown): TurnRequest {
  if (!isObj(raw)) return bad("要求は JSON のオブジェクトにしてください");
  if (raw.v !== 1) bad("v は 1 にしてください");
  if (typeof raw.op !== "string" || !OPS.includes(raw.op)) bad("op が正しくありません");
  if (hasOwn(raw, "turn") && !hasOwn(raw, "input")) bad("turn は input の中に書いてください");
  for (const k of Object.keys(raw)) if (!["v", "op", "input"].includes(k)) bad("要求に未知の項目があります");
  if (!hasOwn(raw, "input")) bad("要求に必須の項目がありません");
  // save はターン付きでは受けない（単発へ転送しない。入力の正しさに関わらず）
  if (raw.op === "save") throw new IsacError("UNSUPPORTED", "save は単発で実行してください");
  if (!isObj(raw.input)) return bad("input はオブジェクトにしてください");
  const i = raw.input;
  switch (raw.op) {
    case "find": {
      const turn = takeTurn(i);
      return { v: 1, op: "find", input: { ...validateFind(withoutTurn(i)), turn } };
    }
    case "read": {
      const turn = takeTurn(i);
      return { v: 1, op: "read", input: { ...validateRead(withoutTurn(i)), turn } };
    }
    case "none": {
      for (const k of Object.keys(i)) if (k !== "turn") bad("none に使えない項目があります");
      return { v: 1, op: "none", input: { turn: takeTurn(i) } };
    }
    default: {
      for (const k of Object.keys(i)) if (!["turn", "use", "skip", "unread"].includes(k)) bad("report に使えない項目があります");
      const turn = takeTurn(i);
      for (const k of ["use", "skip", "unread"]) if (!hasOwn(i, k)) bad("report に必須の項目がありません");
      const use = idList(i.use, "use ");
      const skip = idList(i.skip, "skip ");
      const unread = i.unread === "rest" ? "rest" : idList(i.unread, "unread ");
      // Schema の後の検査：同じ ID を複数の区分に書かない
      const all = [...use, ...skip, ...(unread === "rest" ? [] : unread)];
      if (new Set(all).size !== all.length) bad("同じ記憶が複数の区分にあります");
      return { v: 1, op: "report", input: { turn, use, skip, unread } };
    }
  }
}

/** ターン付きの要求を検証する。不正なら応答（INVALID_INPUT・UNSUPPORTED、終了 2）を返す。 */
export function validateTurnRequest(raw: unknown): { ok: true; request: TurnRequest } | { ok: false; response: V1Response; exit: 2 } {
  try {
    return { ok: true, request: parse(raw) };
  } catch (e) {
    if (!(e instanceof IsacError)) throw e;
    return { ok: false, response: { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } }, exit: 2 };
  }
}
