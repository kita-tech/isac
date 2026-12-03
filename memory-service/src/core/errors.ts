// HTTP のエラー。応答の形は Python 版（FastAPI）と同じ {"detail": ...}。
import type { ValidationIssue } from "./validate";

/** 状態コードと detail を持つエラー（FastAPI の HTTPException に当たる） */
export class HttpError extends Error {
  constructor(public status: number, public detail: unknown) {
    super(typeof detail === "string" ? detail : JSON.stringify(detail));
    this.name = "HttpError";
  }
}

/** 入力の検証の失敗（422）。where は "body" / "query" / "path" */
export function validationError(where: string, issues: ValidationIssue[]): HttpError {
  return new HttpError(422, issues.map((e) => ({
    type: e.type,
    loc: [where, ...e.loc],
    msg: e.msg,
    input: e.input,
    ...(e.ctx ? { ctx: e.ctx } : {}),
  })));
}
