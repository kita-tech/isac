// 機密情報のマスク（TypeScript 版。Phase 3E）。定義は .claude/hooks/sensitive-patterns.json で、sensitive-filter.sh と同じものを読む。
// 置き換えの結果は sh と同じにする。sh（perl）と同じくバイト単位で当てるため、UTF-8 のバイト列を latin1 の文字列にした形に当てる。
// 結果の置き換えとは別に、検出対象の一部が残るかを確かめる（residue）。残るときは送らない（createMask が FILTER_FAILED）。
// 子プロセスは起こさない。同じプロセスの正規表現は時間切れで止められないので、定義は線形の形だけにする（試験が上限を見る）。
// エラーの文に本文・定義の中身を入れない。
import { readFileSync } from "node:fs";
import { IsacError } from "../../client/src/errors";

export type MaskResult = {
  filtered: string;
  detected: string[];
  is_sensitive: boolean;
  masking_error: boolean; // ここまで sh と同じ
  residue: "overlap" | "budget" | null; // 送信の可否だけに使う
};

type RegexPattern = { kind: "regex"; name: string; keep: boolean; global: RegExp; sticky: RegExp };
type BlockPattern = { kind: "block"; name: string; keep: false; begin: RegExp; end: RegExp };
type CompiledPattern = RegexPattern | BlockPattern;
export type MaskPatterns = ReadonlyArray<CompiledPattern>;

/** 一致 1 件。keep は置き換えずに残す先頭の長さ（keep_prefix の捕捉 1）。 */
type Match = { start: number; end: number; keep: number };

const NAME_RE = /^[a-z0-9_]+$/;
const ASCII_RE = /^[\x20-\x7e]+$/;
const BUDGET_PER_BYTE = 16;
const BUDGET_BASE = 4096;

function fail(reason: string): IsacError {
  return new IsacError("FILTER_FAILED", `機密情報のマスクに失敗しました（${reason}）`);
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** 定義の文字列は ASCII だけ（latin1 に当てるので、ほかの文字は黙って当たらなくなる）。 */
const isSource = (v: unknown): v is string => typeof v === "string" && ASCII_RE.test(v);

function compile(item: unknown): CompiledPattern {
  if (!isRec(item)) throw fail("定義が不正です");
  const { name, keep_prefix: keepPrefix, regex, block } = item;
  if (typeof name !== "string" || !NAME_RE.test(name)) throw fail("定義の名前が不正です");
  if (keepPrefix !== undefined && typeof keepPrefix !== "boolean") throw fail("定義が不正です");
  if ((regex === undefined) === (block === undefined)) throw fail("定義は regex か block の一方です");
  try {
    if (regex !== undefined) {
      if (!isSource(regex)) throw fail("定義が不正です");
      return { kind: "regex", name, keep: keepPrefix === true, global: new RegExp(regex, "gi"), sticky: new RegExp(regex, "iy") };
    }
    if (keepPrefix === true || !isRec(block) || !isSource(block.begin) || !isSource(block.end)) throw fail("定義が不正です");
    return { kind: "block", name, keep: false, begin: new RegExp(block.begin, "gi"), end: new RegExp(block.end, "gi") };
  } catch (e) {
    if (e instanceof IsacError) throw e;
    throw fail("定義の正規表現が不正です");
  }
}

/** 定義の JSON を読み替える。不正は FILTER_FAILED。 */
export function parsePatterns(json: unknown): MaskPatterns {
  if (!isRec(json) || json.v !== 1 || !Array.isArray(json.patterns) || json.patterns.length === 0) throw fail("定義が不正です");
  return json.patterns.map(compile);
}

/**
 * s の一致（sh と同じ、左から重ならないもの）。limit 件で打ち切る。長さ 0 の一致（block は begin・end のどちらか）は定義の誤りとして
 * FILTER_FAILED（block は from が進まず、同じプロセスの同期の繰り返しが止まらなくなる）。
 */
function matchesOf(p: CompiledPattern, s: string, limit = Infinity): Match[] {
  const out: Match[] = [];
  if (p.kind === "regex") {
    p.global.lastIndex = 0;
    while (out.length < limit) {
      const m = p.global.exec(s);
      if (m === null) break;
      if (m[0].length === 0) throw fail("定義が空の文字列に一致します");
      out.push({ start: m.index, end: m.index + m[0].length, keep: p.keep ? (m[1] ?? "").length : 0 });
    }
    return out;
  }
  // block: BEGIN を探す → その後の最初の END を探す → 続きから（END が無ければ打ち切る。perl の begin[\s\S]*?end と同じ）
  let from = 0;
  while (out.length < limit) {
    p.begin.lastIndex = from;
    const b = p.begin.exec(s);
    if (b === null) break;
    // end が無いと打ち切るので、begin の長さは end を探す前に見る
    if (b[0].length === 0) throw fail("定義が空の文字列に一致します");
    p.end.lastIndex = b.index + b[0].length;
    const e = p.end.exec(s);
    if (e === null) break;
    if (e[0].length === 0) throw fail("定義が空の文字列に一致します");
    from = e.index + e[0].length;
    out.push({ start: b.index, end: from, keep: 0 });
  }
  return out;
}

const has = (p: CompiledPattern, s: string): boolean => matchesOf(p, s, 1).length > 0;

/** 置き換えの途中の文字列と、各文字の元の位置（置き換えで入れた文字は -1）。 */
type Tracked = { text: string; pos: Int32Array };

function replace(cur: Tracked, name: string, found: Match[]): Tracked {
  if (found.length === 0) return cur;
  const tag = `[MASKED:${name}]`;
  let length = cur.text.length;
  for (const m of found) length += tag.length - (m.end - m.start - m.keep);
  const pos = new Int32Array(length);
  const parts: string[] = [];
  let from = 0;
  let at = 0;
  for (const m of found) {
    const cut = m.start + m.keep;
    parts.push(cur.text.slice(from, cut), tag);
    pos.set(cur.pos.subarray(from, cut), at);
    at += cut - from;
    pos.fill(-1, at, at + tag.length);
    at += tag.length;
    from = m.end;
  }
  parts.push(cur.text.slice(from));
  pos.set(cur.pos.subarray(from), at);
  return { text: parts.join(""), pos };
}

/**
 * 消えるべき位置。各パターンの (a) 元の文字列の左から重ならない一致と、(b) その一致の内側の各位置から固定で当てた一致
 * （範囲が伸びたら伸びた所まで続ける）。keep_prefix の捕捉 1 は除く。block は (a) だけ（内側の BEGIN は同じ END で終わる）。
 * (b) の一致の長さの合計が予算を超えたら null（調べ切れない）。
 */
function mustErase(orig: string, patterns: MaskPatterns, outer: Match[][]): Uint8Array | null {
  const must = new Uint8Array(orig.length);
  const budget = BUDGET_PER_BYTE * orig.length + BUDGET_BASE;
  let total = 0;
  for (let i = 0; i < patterns.length; i++) {
    const p = patterns[i];
    let scanned = 0; // この位置より前は、前の一致の内側として調べ済み
    for (const m of outer[i]) {
      must.fill(1, m.start + m.keep, m.end);
      if (p.kind === "block") continue;
      let end = m.end;
      for (let at = Math.max(m.start + 1, scanned); at < end; at++) {
        p.sticky.lastIndex = at;
        const found = p.sticky.exec(orig);
        if (found === null || found[0].length === 0) continue;
        total += found[0].length; // 塗る長さの合計もこの予算で抑える
        if (total > budget) return null;
        const to = at + found[0].length;
        must.fill(1, at + (p.keep ? (found[1] ?? "").length : 0), to);
        if (to > end) end = to;
      }
      scanned = Math.max(scanned, end);
    }
  }
  return must;
}

function residueOf(orig: string, patterns: MaskPatterns, outer: Match[][], pos: Int32Array): MaskResult["residue"] {
  const must = mustErase(orig, patterns, outer);
  if (must === null) return "budget";
  for (let i = 0; i < pos.length; i++) if (pos[i] >= 0 && must[pos[i]] === 1) return "overlap";
  return null;
}

/** NUL と末尾の改行を落とす（sh の $(cat) と同じ）。 */
function normalize(text: string): string {
  const s = text.replaceAll("\0", "");
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 10) end--;
  return s.slice(0, end);
}

/** マスクした結果と、残りの検査の結果。末尾の改行と NUL は落ちる。 */
export function maskDetailed(text: string, patterns: MaskPatterns): MaskResult {
  const orig = Buffer.from(normalize(text), "utf8").toString("latin1");
  const identity = new Int32Array(orig.length);
  for (let i = 0; i < identity.length; i++) identity[i] = i;
  let cur: Tracked = { text: orig, pos: identity };
  const detected = new Set<string>();
  const outer: Match[][] = [];
  // 検出は元の文字列、置き換えは当たったパターンだけを順に（sh と同じ）
  for (const p of patterns) {
    const found = matchesOf(p, orig);
    outer.push(found);
    if (found.length === 0) continue;
    detected.add(p.name);
    cur = replace(cur, p.name, cur.text === orig ? found : matchesOf(p, cur.text));
  }
  // 置き換えた後にも当たれば失敗にし、もう一度置き換える。なお当たれば全体を伏せる
  let maskingError = false;
  for (const p of patterns) {
    if (!has(p, cur.text)) continue;
    maskingError = true;
    const retry = replace(cur, p.name, matchesOf(p, cur.text));
    if (has(p, retry.text)) {
      cur = { text: "[MASKED:masking-failed]", pos: new Int32Array(0) };
      break;
    }
    cur = retry;
  }
  const names = [...detected].sort();
  return {
    filtered: Buffer.from(cur.text, "latin1").toString("utf8"),
    detected: names,
    is_sensitive: names.length > 0,
    masking_error: maskingError,
    residue: residueOf(orig, patterns, outer, cur.pos),
  };
}

/** text の末尾の改行の連なり。 */
function trailingNewlines(text: string): string {
  let start = text.length;
  while (start > 0 && text.charCodeAt(start - 1) === 10) start--;
  return text.slice(start);
}

/**
 * definitionPath の定義を使うマスク。失敗（定義の欠落・不正、置き換えの失敗、残りの検出、結果が空白だけ、実行の例外）は FILTER_FAILED。
 * 定義は読めるまで呼ぶたびに読み直し、成功した結果だけを覚える。末尾の改行は元のまま保つ。
 */
export function createMask(definitionPath: string): (text: string) => Promise<string> {
  let cached: MaskPatterns | null = null;
  const load = (): MaskPatterns => {
    if (cached !== null) return cached;
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(definitionPath, "utf8"));
    } catch {
      throw fail("定義を読めません");
    }
    cached = parsePatterns(json);
    return cached;
  };
  return async (text: string): Promise<string> => {
    const patterns = load();
    let r: MaskResult;
    try {
      r = maskDetailed(text, patterns);
    } catch {
      throw fail("実行できません");
    }
    if (r.masking_error) throw fail("マスクを完了できませんでした");
    if (r.residue !== null) throw fail("検出対象の一部が残ります");
    if (/\S/.test(text) && !/\S/.test(r.filtered)) throw fail("結果が空です");
    const trail = trailingNewlines(text);
    return trail && !r.filtered.endsWith("\n") ? r.filtered + trail : r.filtered;
  };
}
