import { belongsToVersion, writePendingMarker } from "./marker";
// 状態（セッション・経路・本人ごとの印の予約）の永続化。JSON を同じディレクトリの一時ファイルから置換する。
// 壊れた状態は上書きも削除もせず quarantine/ に移す。鍵（lock）のファイルはここでは作らない（パスだけ決める）。
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { IsacError } from "../../../client/src/errors";
import { principalKey as principalKeyOf, routeIndex as routeIndexOf, sessionRef as sessionRefOf } from "./ids";
import type { OriginRecord, PrincipalTurns, RouteState, SessionState, TurnRecord } from "./model";

export type StatePaths = {
  versionHash?: string;
  allowed?(): boolean;
  /** 復帰後の送信役だけ、会話開始時に代えて巡回開始時の制御世代を照合する。 */
  drainGeneration?: string;
  root: string; sessions: string; routes: string; principals: string; locks: string; quarantine: string; secret: string;
  /** 会話ごとの起点の記録（OriginRecord） */
  origins: string;
};
/**
 * unknown-format は読めない新しい形式（版が 1 でない数）。移しも書き換えもせず、そのファイルはそのまま残す（決めること D4）。
 * 呼び出し側は「無い」と同じに扱わない（作り直すと上書きになる）。
 */
export type ReadResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "absent" }
  | { kind: "unknown-format" }
  | { kind: "quarantined"; reason: "corrupt" };
/** 試験用の差し込み口。crash* はそこで StoreCrash を投げ、プロセスの異常終了を模す。 */
export type StoreFaults = { failWrite?: boolean; crashBeforeRename?: boolean; crashAfterRename?: boolean };

/** 試験の差し込み口が投げる、プロセスの異常終了の模擬。 */
export class StoreCrash extends Error {
  constructor(where: string) {
    super(`store crash: ${where}`);
    this.name = "StoreCrash";
  }
}

function checkControl(p: StatePaths): void {
  if (p.allowed?.() === false) throw new IsacError("CONFIG", "v1 は停止中です");
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SAFE_ID = /^[0-9A-Za-z_-]{1,200}$/;

/** 状態の置き場所（<globalDir>/state/runtime/v1/ の下）を決める。作りはしない。 */
export function statePaths(globalDir: string): StatePaths {
  const root = join(globalDir, "state", "runtime", "v1");
  return {
    root, sessions: join(root, "sessions"), routes: join(root, "routes"), principals: join(root, "principals"),
    locks: join(root, "locks"), quarantine: join(root, "quarantine"), secret: join(root, "secret"),
    origins: join(root, "origins"),
  };
}

/**
 * 鍵のファイルのパス。鍵のパスはここだけで作る（別のパスだと別々の鍵が取れてしまう）。
 * "cache" は本人のキャッシュ専用の鍵（lock.ts の withCacheLock だけが取る。withLocks の種類には入れない）。
 */
export function lockFile(p: StatePaths, kind: "route" | "principal" | "session" | "cache" | "boundary", id: string): string {
  checkId(id);
  return join(p.locks, kind === "session" ? `${id}.sqlite` : `${kind}-${id}.sqlite`);
}

/** 鍵の補助ファイルは件数に入れない。 */
export function isLockName(name: string): boolean {
  return name.endsWith(".sqlite");
}

function checkId(id: string): void {
  if (!SAFE_ID.test(id)) throw new IsacError("INTERNAL", "状態の識別子が不正です");
}

function internal(what: string, e: unknown): IsacError {
  const code = (e as NodeJS.ErrnoException)?.code;
  return new IsacError("INTERNAL", `状態の${what}に失敗しました${code ? `（${code}）` : ""}`);
}

/** 0700 でディレクトリを作る（無ければ。作ったものと中間のものを chmod する）。 */
function ensureDir(dir: string): void {
  if (existsSync(dir)) return;
  const made = mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (made === undefined) return;
  // made は最初に作ったディレクトリ。そこから dir までを 0700 にする。
  let cur = dir;
  while (cur.length >= made.length) {
    chmodSync(cur, DIR_MODE);
    if (cur === made) break;
    cur = join(cur, "..");
  }
}

function fsyncDirBestEffort(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort */ }
}

/** 同じ名前の対象の、前に残った一時ファイルを片付ける。 */
function sweepTemp(dir: string, name: string): void {
  const prefix = `.${name}.`;
  for (const f of readdirSync(dir)) {
    if (f.startsWith(prefix) && f.endsWith(".tmp")) {
      try { unlinkSync(join(dir, f)); } catch { /* 他で消えた */ }
    }
  }
}

/**
 * data を fd に最後まで書く。writeSync が要求より短く書いたら残りを書き足す。
 * 書き込みが失敗するか 1 バイトも進まなければ投げる（呼び出し側は置換せず、一時ファイルを消す）。
 */
export function writeFully(fd: number, data: string | Uint8Array): void {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw Object.assign(new Error("short write"), { code: "ESHORTWRITE" });
    off += n;
  }
}

function writeJson(dir: string, name: string, value: unknown, f?: StoreFaults): void {
  let tmp: string | undefined;
  try {
    if (f?.failWrite) throw Object.assign(new Error("injected"), { code: "EINJECTED" });
    ensureDir(dir);
    sweepTemp(dir, name);
    const path = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(path, "wx", FILE_MODE);
    tmp = path;
    try {
      writeFully(fd, JSON.stringify(value));
      fchmodSafe(path);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (f?.crashBeforeRename) throw new StoreCrash("before-rename");
    renameSync(path, join(dir, name));
    tmp = undefined;
    if (f?.crashAfterRename) throw new StoreCrash("after-rename");
    fsyncDirBestEffort(dir);
  } catch (e) {
    // 異常終了の模擬では一時ファイルを残す（次の書き込みの sweepTemp が片付ける）
    if (e instanceof StoreCrash) throw e;
    // 書き切れなかった一時ファイルは置換せずに消す（前の状態をそのまま残す）
    if (tmp !== undefined) { try { unlinkSync(tmp); } catch { /* 無くてよい */ } }
    throw internal("書き込み", e);
  }
}

/**
 * text を path に、同じディレクトリの一時ファイル（書き手ごとに一意の名前: pid と乱数）から置換で書く（0600。ディレクトリが無ければ 0700 で作る）。
 * 失敗したら自分の一時ファイルだけを消して IsacError(INTERNAL) を投げる。他の書き手の一時ファイルは消さない（sweepTemp を呼ばない。
 * Phase 3C 決めること 4。異常終了で残った一時ファイルの掃除は 3F）。
 */
export function writeFileAtomic(path: string, text: string | Uint8Array): void {
  const dir = dirname(path);
  let tmp: string | undefined;
  try {
    ensureDir(dir);
    const name = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    const fd = openSync(name, "wx", FILE_MODE);
    tmp = name;
    try {
      writeFully(fd, text);
      fchmodSafe(name);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(name, path);
    tmp = undefined;
    fsyncDirBestEffort(dir);
  } catch (e) {
    if (tmp !== undefined) { try { unlinkSync(tmp); } catch { /* 無くてよい */ } }
    throw internal("書き込み", e);
  }
}

function fchmodSafe(path: string): void {
  chmodSync(path, FILE_MODE);
}

/** 壊れたファイルを quarantine/<kind>-<id>.<epochms>.json に移す（既存の隔離ファイルは消さない）。 */
function quarantineFile(p: StatePaths, kind: string, id: string, from: string): void {
  checkControl(p);
  ensureDir(p.quarantine);
  let ms = Date.now();
  let to = join(p.quarantine, `${kind}-${id}.${ms}.json`);
  while (existsSync(to)) { ms += 1; to = join(p.quarantine, `${kind}-${id}.${ms}.json`); }
  renameSync(from, to);
}

function readJson<T>(p: StatePaths, dir: string, kind: string, id: string, validate: (v: unknown) => "ok" | "corrupt" | "unknown-format"): ReadResult<T> {
  checkControl(p);
  checkId(id);
  const file = join(dir, `${id}.json`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw internal("読み込み", e);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const r = validate(parsed);
    if (r === "ok") return { kind: "ok", value: parsed as T };
    // 読めない新しい形式は動かさない
    if (r === "unknown-format") return { kind: "unknown-format" };
  } catch { /* 途中で切れた JSON など */ }
  try { quarantineFile(p, kind, id, file); } catch (e) { throw internal("隔離", e); }
  return { kind: "quarantined", reason: "corrupt" };
}

// ---- 構造の検査 ----
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const strOrNull = (v: unknown): boolean => v === null || isStr(v);

/** 版が 1 でない数のものだけを新しい形式とする。版が無い・数でないものは壊れた形（隔離して作り直せる）。 */
function versioned(v: unknown): "unknown-format" | Record<string, unknown> | "corrupt" {
  if (!isObj(v) || typeof v.v !== "number") return "corrupt";
  return v.v === 1 ? v : "unknown-format";
}

function isBinding(v: unknown): boolean {
  return isObj(v) && ["url", "keyFingerprint", "originHash", "agent", "projectId", "principal"].every((k) => isStr(v[k])) && strOrNull(v.teamId);
}

function isTurn(v: unknown): v is TurnRecord {
  if (!isObj(v)) return false;
  const rep = v.report;
  const repOk = rep === null || (isObj(rep) && isStrArr(rep.use) && isStrArr(rep.skip) && (rep.unread === "rest" || isStrArr(rep.unread)) && isStr(rep.at));
  const matched = v.matched;
  const matchedOk = isObj(matched) && Object.values(matched).every(isStrArr);
  return ["turn", "createdAt", "updatedAt", "utterance"].every((k) => isStr(v[k]))
    && isNum(v.displayGen) && isStrArr(v.scenes) && isStrArr(v.candidates) && matchedOk && isStrArr(v.overflow)
    && ["searched", "emptyReport", "blocked", "skipUsage"].every((k) => typeof v[k] === "boolean")
    && repOk && strOrNull(v.finalizedAt)
    && (v.combo === undefined || strOrNull(v.combo)) && (v.team === undefined || strOrNull(v.team))
    && (v.shown === undefined || v.shown === true)
    && (v.promptGen === undefined || isStr(v.promptGen))
    && ["open", "reported", "forced", "missing", "interrupted", "exempt"].includes(v.status as string)
    && ["none", "queued", "skip", "sent", "rejected"].includes(v.send as string);
}

/** セッション状態の構造を検査する。 */
export function checkSession(v: unknown): "ok" | "corrupt" | "unknown-format" {
  const o = versioned(v);
  if (typeof o === "string") return o;
  const ok = isStr(o.sessionRef) && isBinding(o.binding) && isStr(o.httpSessionId) && strOrNull(o.latest)
    && isNum(o.displayGen) && isStrArr(o.seen) && isStrArr(o.injected) && isStr(o.updatedAt)
    && (o.resetApplied === undefined || isStr(o.resetApplied))
    && (o.origin === undefined || isStr(o.origin))
    && (o.boundaryResetApplied === undefined || isStr(o.boundaryResetApplied))
    && isObj(o.turns) && Object.values(o.turns).every(isTurn);
  return ok ? "ok" : "corrupt";
}

/** 経路状態の構造を検査する。 */
export function checkRoute(v: unknown): "ok" | "corrupt" | "unknown-format" {
  const o = versioned(v);
  if (typeof o === "string") return o;
  const pr = o.pendingReset;
  const prOk = pr === undefined || pr === null || (isObj(pr) && isStr(pr.sessionRef) && isStr(pr.id));
  // resetAll・originHash・stopGen は、あれば空でない文字列。3B の pendingReset（null は「無し」と同じ）と resetAll の両方は壊れた形
  const optOk = ["resetAll", "originHash", "stopGen"].every((k) => o[k] === undefined || (isStr(o[k]) && o[k] !== ""));
  const bothReset = o.resetAll !== undefined && pr !== undefined && pr !== null;
  // 仮の経路は true だけで表し、起点があり Stop の対象が無い
  const provisionalOk = o.provisional === undefined || (o.provisional === true && o.originHash !== undefined && o.stopTurn === null);
  return isStr(o.utterance) && strOrNull(o.sessionRef) && strOrNull(o.stopTurn) && isStr(o.updatedAt) && prOk && optOk && !bothReset && provisionalOk
    ? "ok" : "corrupt";
}

/** 本人ごとの予約の構造を検査する。 */
export function checkPrincipal(v: unknown): "ok" | "corrupt" | "unknown-format" {
  const o = versioned(v);
  if (typeof o === "string") return o;
  const r = o.reserved;
  return isObj(r) && Object.values(r).every((e) => isObj(e) && isStr(e.sessionRef) && isStr(e.at)) ? "ok" : "corrupt";
}

/** CLI が、読めない新しい形式の状態を断るときの文。 */
export const NEWER_STATE_MESSAGE = "印の状態が新しい版の形式です。ISAC を更新してください";

/** 読むだけで、版が 1 でなければ "unknown-format"、版 1 ならその中身。無い・読めない・壊れたものは null（鍵の中の読み取りが扱う）。 */
function peekVersioned(dir: string, id: string): "unknown-format" | Record<string, unknown> | null {
  checkId(id);
  const r = readRegular(join(dir, `${id}.json`));
  if (r.kind !== "ok") return null;
  try {
    const o = versioned(JSON.parse(r.text));
    return o === "corrupt" ? null : o;
  } catch {
    return null;
  }
}

/**
 * この会話の状態に、読めない新しい形式があるか（決めること D4。あれば、この会話では v1 の処理をしない）。
 * 読むだけで何も動かさず、通信もしない。見るのは、会話の経路、与えた参照と経路が指す参照のセッション、
 * 与えた本人とそれらのセッションの本人の予約。
 */
export function conversationHasUnknownFormat(
  p: StatePaths, q: { routeIndex: string; sessionRef?: string; principalKey?: string },
): boolean {
  const route = peekVersioned(p.routes, q.routeIndex);
  if (route === "unknown-format") return true;
  const pinned = isStr(route?.sessionRef) && SAFE_ID.test(route.sessionRef) ? route.sessionRef : undefined;
  const principals = new Set(q.principalKey === undefined ? [] : [q.principalKey]);
  for (const ref of new Set([q.sessionRef, pinned])) {
    if (ref === undefined) continue;
    const s = peekVersioned(p.sessions, ref);
    if (s === "unknown-format") return true;
    const b = s?.binding;
    if (isObj(b) && isStr(b.url) && isStr(b.principal)) principals.add(principalKeyOf({ url: b.url, principal: b.principal }));
  }
  return [...principals].some((key) => peekVersioned(p.principals, key) === "unknown-format");
}

/** 読めたセッションの会話（その経路と本人の予約を含む）に、読めない新しい形式があるか。ターン付き CLI と送信役が使う。 */
export function sessionHasUnknownFormat(p: StatePaths, s: SessionState): boolean {
  return conversationHasUnknownFormat(p, {
    routeIndex: routeIndexOf(s.binding.agent, s.httpSessionId), sessionRef: s.sessionRef, principalKey: principalKeyOf(s.binding),
  });
}

/** セッション状態を読む。壊れていれば隔離して quarantined を返す。 */
export function readSession(p: StatePaths, ref: string): ReadResult<SessionState> {
  return readJson<SessionState>(p, p.sessions, "session", ref, checkSession);
}
/**
 * セッション状態を読むだけ（排他の外で使う。ファイルを動かさず、隔離もディレクトリの作成もしない）。
 * 読めない新しい形式は unknown-format、壊れている・形が違うは corrupt。読めない（ENOENT 以外）は IsacError("INTERNAL")。
 */
export function peekSession(
  p: StatePaths, ref: string,
): { kind: "ok"; value: SessionState } | { kind: "absent" } | { kind: "unknown-format" } | { kind: "corrupt" } {
  checkId(ref);
  let text: string;
  try {
    text = readFileSync(join(p.sessions, `${ref}.json`), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw internal("読み込み", e);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const r = checkSession(parsed);
    if (r === "ok") return { kind: "ok", value: parsed as SessionState };
    if (r === "unknown-format") return { kind: "unknown-format" };
  } catch { /* 途中で切れた JSON など */ }
  return { kind: "corrupt" };
}
// ---- 送信役と予約の掃除の読み取り（Phase 3D）。動かさず、隔離もディレクトリの作成もしない ----

/** 通常ファイルだけを、リンクをたどらず、開くのを待たずに読む。無い以外の失敗は unusable（例外は投げない）。 */
export function readRegular(file: string): { kind: "ok"; text: string } | { kind: "absent" } | { kind: "unusable" } {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return { kind: "unusable" };
    return { kind: "ok", text: readFileSync(fd, "utf8") };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unusable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const TURN_ID = /^[0-9a-f]{8}$/;

/** toISOString() と往復で同じ形の、now より未来でない時刻。違えば null。 */
export function pastTime(v: string, now: number): number | null {
  const ms = Date.parse(v);
  return Number.isFinite(ms) && ms <= now && new Date(ms).toISOString() === v ? ms : null;
}

/** 持ち主（ファイル名・中の参照・binding から計算した参照）、印のキー、時刻の順、状態と send・skipUsage の整合。 */
function consistent(s: SessionState, ref: string, now: number): boolean {
  const b = s.binding;
  const derived = sessionRefOf({ url: b.url, principal: b.principal, projectId: b.projectId, agent: b.agent, sessionId: s.httpSessionId });
  if (s.sessionRef !== ref || derived !== ref || pastTime(s.updatedAt, now) === null) return false;
  return Object.entries(s.turns).every(([key, t]) => {
    if (key !== t.turn || !TURN_ID.test(key)) return false;
    const created = pastTime(t.createdAt, now);
    const updated = pastTime(t.updatedAt, now);
    if (created === null || updated === null || created > updated) return false;
    if (t.status === "open" || t.status === "exempt") return t.finalizedAt === null && t.send === "none";
    const finalized = t.finalizedAt === null ? null : pastTime(t.finalizedAt, now);
    if (finalized === null || updated > finalized) return false;
    if (t.skipUsage) return t.send === "skip";
    // Stop が、Claude が見たと確かめられない（検索もしていない）印を確定したものは送らない（onStop）
    if (t.send === "none") return t.status === "missing" && !t.searched;
    return t.send === "queued" || t.send === "sent" || t.send === "rejected";
  });
}

/**
 * 送信役と予約の掃除がセッションを読む（now は状態の時計）。持ち主・時刻・状態の整合まで確かめ、未知の形・不整合・読めないファイルと
 * 通常ファイルでないものは unusable。何も動かさず、例外を投げない。
 */
export function readForDrain(
  p: StatePaths, ref: string, now: number,
): { kind: "ok"; value: SessionState } | { kind: "absent" } | { kind: "unusable" } {
  if (!SAFE_ID.test(ref)) return { kind: "unusable" };
  const r = readRegular(join(p.sessions, `${ref}.json`));
  if (r.kind !== "ok") return r;
  try {
    const parsed: unknown = JSON.parse(r.text);
    if (checkSession(parsed) === "ok" && consistent(parsed as SessionState, ref, now)
      && (!p.versionHash || belongsToVersion(p, parsed as SessionState, p.versionHash))) return { kind: "ok", value: parsed as SessionState };
  } catch { /* 途中で切れた JSON など */ }
  return { kind: "unusable" };
}

/** 本人ごとの予約を読むだけ（readPrincipal の、隔離しない版）。壊れた・知らない形・読めないものは unusable。 */
export function peekPrincipal(
  p: StatePaths, key: string,
): { kind: "ok"; value: PrincipalTurns } | { kind: "absent" } | { kind: "unusable" } {
  checkId(key);
  const r = readRegular(join(p.principals, `${key}.json`));
  if (r.kind !== "ok") return r;
  try {
    const parsed: unknown = JSON.parse(r.text);
    if (checkPrincipal(parsed) === "ok") return { kind: "ok", value: parsed as PrincipalTurns };
  } catch { /* 途中で切れた JSON など */ }
  return { kind: "unusable" };
}

const STATE_FILE = /^[0-9a-f]{64}\.json$/;

function listStateIds(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => STATE_FILE.test(f)).map((f) => f.slice(0, 64));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw internal("読み込み", e);
  }
}

/** 保存されているセッションの参照。ディレクトリが無ければ空。 */
export function listSessionRefs(p: StatePaths): string[] {
  return listStateIds(p.sessions);
}
/** 予約の一覧がある本人の鍵。ディレクトリが無ければ空。 */
export function listPrincipalKeys(p: StatePaths): string[] {
  return listStateIds(p.principals);
}

/** 先頭で会話の ID を探す範囲（newSession は httpSessionId を binding の次に置くので、ふつうここに入る。入らなければ全部を読む）。 */
const HEAD_BYTES = 4096;
const HTTP_SESSION_ID = /"httpSessionId"\s*:\s*"([A-Za-z0-9_-]+)"/;
function readHead(file: string): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(HEAD_BYTES);
    return buf.toString("utf8", 0, readSync(fd, buf, 0, HEAD_BYTES, 0));
  } finally { closeSync(fd); }
}
/**
 * 同じ会話（httpSessionId・agent）で、起点が originHash と違うセッションを探す。あれば found、無ければ none。接続先・本人・プロジェクトは問わない
 * （起点が違えばふつうプロジェクトも違い、参照からは見つけられないため。PR #210 レビュー B）。
 * 読むだけで、隔離もディレクトリの作成もしない。壊れた・読めない・知らない形のファイルと一時ファイルは飛ばす。
 * 全セッションを読むので、起点を新しく決めたときだけに使う。一覧を読めなければ IsacError("INTERNAL")（ディレクトリが無ければ none）。
 * ファイルの数に比例するので、1 つ読む前ごとに keepGoing を呼び、false なら stopped（全部は確かめられていない）で終える。
 */
export function findOtherOriginSession(
  p: StatePaths, q: { httpSessionId: string; agent: string; originHash: string }, keepGoing: () => boolean,
): "found" | "none" | "stopped" {
  let names: string[];
  try {
    names = readdirSync(p.sessions);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none";
    throw internal("読み込み", e);
  }
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    if (!keepGoing()) return "stopped";
    try {
      const file = join(p.sessions, name);
      // ほとんどは別の会話なので、先頭だけで別の会話と分かるものは全部を読まず、解析もしない
      const id = HTTP_SESSION_ID.exec(readHead(file))?.[1];
      if (id !== undefined && id !== q.httpSessionId) continue;
      const v: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (checkSession(v) !== "ok") continue;
      const s = v as SessionState;
      if (s.httpSessionId === q.httpSessionId && s.binding.agent === q.agent && s.binding.originHash !== q.originHash) return "found";
    } catch { /* 壊れた・読めない・他で消えた */ }
  }
  return "none";
}
/** セッション状態を書く。失敗は IsacError("INTERNAL")。 */
export function writeSession(p: StatePaths, ref: string, s: SessionState, f?: StoreFaults, deferMarkerRemoval = false): void {
  checkId(ref);
  checkControl(p);
  let done: (() => void) | undefined;
  if (p.versionHash) {
    if (ref !== s.sessionRef || !belongsToVersion(p, s, p.versionHash)) throw internal("経路確認", null);
    try {
      done = writePendingMarker(p, ref, s, p.versionHash);
    } catch (e) {
      if (e instanceof StoreCrash || e instanceof IsacError) throw e;
      throw internal("目印の書き込み", e);
    }
  }
  checkControl(p);
  writeJson(p.sessions, `${ref}.json`, s, f);
  if (!deferMarkerRemoval && p.allowed?.() !== false) done?.();
}
/** 経路状態を読む。 */
export function readRoute(p: StatePaths, index: string): ReadResult<RouteState> {
  return readJson<RouteState>(p, p.routes, "route", index, checkRoute);
}
/**
 * 経路を読むだけ（Phase 3D。経路の鍵を持って呼ぶ）。readRoute と違って隔離もディレクトリの作成もしない。
 * unusable は「あるが使えない」（読めない・壊れている・知らない版・リンク・ふつうのファイルでない）で、無いこととは区別する。
 */
export function peekRoute(p: StatePaths, index: string): { kind: "ok"; value: RouteState } | { kind: "absent" } | { kind: "unusable" } {
  checkId(index);
  let fd: number | undefined;
  try {
    fd = openSync(join(p.routes, `${index}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return { kind: "unusable" };
    const v: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return checkRoute(v) === "ok" ? { kind: "ok", value: v as RouteState } : { kind: "unusable" };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unusable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** 経路状態を書く。 */
export function writeRoute(p: StatePaths, index: string, r: RouteState, f?: StoreFaults): void {
  checkId(index);
  checkControl(p);
  writeJson(p.routes, `${index}.json`, r, f);
}
/** 経路状態を消す（無ければ何もしない）。消せなければ IsacError("INTERNAL")。経路の鍵を持ち、消してよい経路だと読んで確かめてから呼ぶ。 */
export function removeRoute(p: StatePaths, index: string): void {
  checkControl(p);
  checkId(index);
  try {
    unlinkSync(join(p.routes, `${index}.json`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw internal("削除", e);
  }
  fsyncDirBestEffort(p.routes);
}
/** 起点の記録の読み取り。unusable は「あるが使えない」（読めない・壊れている・知らない版・リンクなど）で、無いこととは区別する。 */
export type OriginRead = { kind: "ok"; value: OriginRecord } | { kind: "absent" } | { kind: "unusable" };
/** 起点の記録の大きさの上限（これを超えるものは自分が書いたものではない）。 */
const ORIGIN_MAX_BYTES = 1024;
/**
 * 会話の起点の記録を読む。経路の鍵を持って呼ぶ。読むだけで、使えない記録も隔離・削除しない（あったことを失わないため）。
 * リンクはたどらず、ふつうのファイル以外は開いたまま待たない。例外は投げない（識別子が不正なときだけ INTERNAL）。
 */
export function readOriginRecord(p: StatePaths, index: string): OriginRead {
  checkId(index);
  let fd: number | undefined;
  try {
    fd = openSync(join(p.origins, `${index}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return { kind: "unusable" };
    const buf = Buffer.allocUnsafe(ORIGIN_MAX_BYTES + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > ORIGIN_MAX_BYTES) return { kind: "unusable" };
    const o = versioned(JSON.parse(buf.toString("utf8", 0, n)));
    if (typeof o === "string" || !isStr(o.originHash) || o.originHash === "" || !isStr(o.confirmedAt)) return { kind: "unusable" };
    return { kind: "ok", value: { v: 1, originHash: o.originHash, confirmedAt: o.confirmedAt } };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unusable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/** 会話の起点の記録を書く。経路の鍵を持ち、読んで absent だと確かめてから呼ぶ（使えない記録を上書きしない）。失敗は IsacError("INTERNAL")。 */
export function writeOriginRecord(p: StatePaths, index: string, r: OriginRecord, f?: StoreFaults): void {
  checkId(index);
  checkControl(p);
  writeJson(p.origins, `${index}.json`, r, f);
}
/** 本人ごとの印の予約を読む。 */
export function readPrincipal(p: StatePaths, key: string): ReadResult<PrincipalTurns> {
  return readJson<PrincipalTurns>(p, p.principals, "principal", key, checkPrincipal);
}
/** 隔離した状態が残っているか（作り直すまで、無いものとして扱わないため）。 */
export function hasQuarantined(p: StatePaths, kind: "session" | "route" | "principal", id: string): boolean {
  checkId(id);
  const prefix = `${kind}-${id}.`;
  try {
    return readdirSync(p.quarantine).some((f) => f.startsWith(prefix) && f.endsWith(".json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw internal("読み込み", e);
  }
}
/** 本人ごとの印の予約を書く。 */
export function writePrincipal(p: StatePaths, key: string, v: PrincipalTurns, f?: StoreFaults): void {
  checkId(key);
  checkControl(p);
  writeJson(p.principals, `${key}.json`, v, f);
}

/** 鍵の指紋の塩（32 バイト）。無ければ作り、先に置かれていればそれを読む。常にディスク上の値を返す。 */
export function fingerprintSalt(p: StatePaths): Buffer {
  checkControl(p);
  const file = join(p.secret, "fingerprint-salt");
  const readIt = (): Buffer | null => {
    try {
      const b = readFileSync(file);
      return b.length === 32 ? b : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw internal("読み込み", e);
    }
  };
  try {
    const have = readIt();
    if (have) return have;
    checkControl(p);
    ensureDir(p.secret);
    const tmp = join(p.secret, `.fingerprint-salt.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    const fd = openSync(tmp, "wx", FILE_MODE);
    try {
      try {
        writeFully(fd, randomBytes(32));
        chmodSync(tmp, FILE_MODE);
        fsyncSync(fd);
      } finally { closeSync(fd); }
    } catch (e) {
      // 書き切れなかった塩は公開しない
      try { unlinkSync(tmp); } catch { /* 無くてよい */ }
      throw e;
    }
    try {
      checkControl(p);
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      try { unlinkSync(tmp); } catch { /* 無くてよい */ }
    }
    const got = readIt();
    if (!got) throw new Error("salt unreadable");
    return got;
  } catch (e) {
    if (e instanceof IsacError) throw e;
    throw internal("塩の準備", e);
  }
}
