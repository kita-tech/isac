// Python と JavaScript で結果が違う基本の操作を、Python 版に合わせる（docs/DESIGN_memory_service_ts.md §7.2）。

// str.strip() が空白とみなす文字（str.isspace() が真の文字）。JavaScript の trim() とは集合が違う
// （Python は \x1c〜\x1f と \x85 を含み、U+FEFF を含まない）
const PY_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const LSTRIP_RE = new RegExp(`^[${PY_SPACE}]+`);
const RSTRIP_RE = new RegExp(`[${PY_SPACE}]+$`);

/** Python の str.rstrip() */
export function pyRstrip(text: string): string {
  return text.replace(RSTRIP_RE, "");
}

/** Python の str.strip() */
export function pyStrip(text: string): string {
  return text.replace(LSTRIP_RE, "").replace(RSTRIP_RE, "");
}

/** Python の len(str)（コードポイントの数。JavaScript の length は UTF-16 の単位の数で、絵文字などが 2 になる） */
export function pyLen(text: string): number {
  let n = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n--;
        i++;
      }
    }
  }
  return n;
}

/** Python の text[:count]（コードポイント単位） */
export function pyPrefix(text: string, count: number): string {
  if (count <= 0) return "";
  if (text.length <= count) return text;
  let i = 0;
  for (let taken = 0; taken < count && i < text.length; taken++) {
    const c = text.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  }
  return text.slice(0, i);
}

/** コードポイントの順で比べる（Python の sorted(list[str]) と同じ順） */
export function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * Python の round(x, digits)。ちょうど中間の値は偶数の側に丸める（JavaScript の toFixed は大きい側）。
 * 中間かどうかは、値の正確な 10 進展開で判定する（0.135 のように 2 進で正確に表せない値は中間ではない）。
 */
/** Python の `not x` と同じ判定（None・False・0・空文字列・空の配列・空のオブジェクトが偽） */
export function pyFalsy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

export function pyRound(x: number, digits: number): number {
  if (!Number.isFinite(x)) return x;
  const negative = x < 0 || Object.is(x, -0);
  const exact = Math.abs(x).toFixed(Math.min(100, digits + 70));
  if (exact.includes("e")) return x; // 1e21 以上は toFixed が指数表記になる。小数部は無いのでそのまま
  const [intPart, fracPart] = exact.split(".");
  const rest = fracPart.slice(digits);
  let kept = BigInt(intPart + fracPart.slice(0, digits));
  if (/^50*$/.test(rest)) {
    if (kept % 2n === 1n) kept += 1n;
  } else if (rest[0] >= "5") {
    kept += 1n;
  }
  const s = kept.toString().padStart(digits + 1, "0");
  const value = Number(digits > 0 ? `${s.slice(0, s.length - digits)}.${s.slice(s.length - digits)}` : s);
  return negative ? -value : value;
}
