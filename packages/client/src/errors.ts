// エラーコードと終了値の対応。Runtime と CLI がこのファイルの値だけを使う。
export type ErrorCode =
  | "INVALID_INPUT"
  | "CONFIG"
  | "UNSUPPORTED"
  | "AUTH"
  | "DENIED"
  | "NOT_FOUND"
  | "UNAVAILABLE"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "FILTER_FAILED"
  | "INVALID_RESPONSE"
  | "WRITE_UNKNOWN"
  | "INTERNAL";

/** 失敗を表す。retryable は UNAVAILABLE / RATE_LIMITED のときだけ true。 */
export class IsacError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "IsacError";
    this.code = code;
    this.retryable = code === "UNAVAILABLE" || code === "RATE_LIMITED";
  }
}

/** エラーコードから終了値（2〜5）を決める。 */
export function exitCodeOf(code: ErrorCode): 2 | 3 | 4 | 5 {
  switch (code) {
    case "INVALID_INPUT":
    case "CONFIG":
    case "UNSUPPORTED":
      return 2;
    case "AUTH":
    case "DENIED":
    case "NOT_FOUND":
      return 3;
    case "UNAVAILABLE":
    case "RATE_LIMITED":
      return 4;
    default:
      return 5;
  }
}
