// 時刻（docs/DESIGN_memory_service_ts.md §7.2）。DB の中の時刻は、タイムゾーンなしの UTC・小数 6 桁の文字列で、文字列として比べる。

let lastMs = 0;
let seq = 0;

/**
 * 今の時刻（例: 2026-12-03T04:05:06.123001）。JavaScript の時刻はミリ秒までで、1 つのリクエストの中では同じ値になりうるので、
 * 下 3 桁に「同じミリ秒の中での連番」を入れて、1 つのプロセスの中で必ず増える時刻にする（/batch の中の保存が順に並ぶように）。
 */
export function nowIso(): string {
  let ms = Date.now();
  if (ms <= lastMs) {
    ms = lastMs;
    seq++;
    if (seq > 999) {
      ms = lastMs + 1;
      seq = 0;
    }
  } else {
    seq = 0;
  }
  lastMs = ms;
  return toIso(ms, seq);
}

/** ミリ秒（UNIX 時刻）を DB の時刻の文字列にする */
export function toIso(ms: number, micros = 0): string {
  return new Date(ms).toISOString().slice(0, 23) + String(micros).padStart(3, "0");
}

/** 今から days 日後（DB の時刻の文字列） */
export function daysFromNow(days: number): string {
  return toIso(Date.now() + days * 86400000);
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

function validDate(text: string): boolean {
  let m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(text);
  if (m) {
    if (text.includes("-") && !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (y < 1 || mo < 1 || mo > 12) return false;
    return d >= 1 && d <= DAYS_IN_MONTH[mo - 1] + (mo === 2 && isLeap(y) ? 1 : 0);
  }
  m = /^(\d{4})-W(\d{2})(?:-(\d))?$/.exec(text) ?? /^(\d{4})W(\d{2})(\d)?$/.exec(text);
  if (m) {
    const [y, w, d] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 1 : Number(m[3])];
    if (y < 1 || w < 1 || d < 1 || d > 7) return false;
    // ISO の週の数: その年の 1/1 が木曜、またはうるう年で 1/1 が水曜なら 53 週
    const jan1 = new Date(Date.UTC(2000, 0, 1));
    jan1.setUTCFullYear(y, 0, 1);
    const dow = jan1.getUTCDay();
    const weeks = dow === 4 || (isLeap(y) && dow === 3) ? 53 : 52;
    return w <= weeks;
  }
  return false;
}

function validClock(text: string): boolean {
  const m = /^(\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d+))?)?)?$/.exec(text);
  if (!m) return false;
  // 区切りの「:」は、付けるなら全部に付ける
  const colons = (text.match(/:/g) ?? []).length;
  const parts = [m[1], m[2], m[3]].filter((p) => p !== undefined).length;
  if (colons !== 0 && colons !== parts - 1) return false;
  return Number(m[1]) <= 23 && (m[2] === undefined || Number(m[2]) <= 59) && (m[3] === undefined || Number(m[3]) <= 59);
}

function validTime(text: string): boolean {
  if (text.endsWith("Z")) return validClock(text.slice(0, -1));
  const i = Math.max(text.lastIndexOf("+"), text.lastIndexOf("-"));
  if (i > 0) return validClock(text.slice(0, i)) && validClock(text.slice(i + 1));
  return validClock(text);
}

/**
 * Python 3.11 の datetime.fromisoformat() が受け付ける形か（expires_at の検証）。
 * 日付は YYYY-MM-DD / YYYYMMDD / YYYY-Www[-D]、続けて任意の 1 文字の区切りと時刻（HH[:MM[:SS[.fff]]]、Z か ±HH[:MM] のタイムゾーン）。
 */
export function isIsoDatetime(text: unknown): boolean {
  if (typeof text !== "string") return false;
  for (const dateLength of [10, 8, 7]) {
    const date = text.slice(0, dateLength);
    if (!validDate(date)) continue;
    if (text.length === dateLength) return true;
    // 日付の後の 1 文字は区切り（何でもよい）。その後が時刻
    const time = text.slice(dateLength + 1);
    if (time.length > 0 && validTime(time)) return true;
  }
  return false;
}
