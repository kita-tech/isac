// 状態の排他。鍵のファイル（パスは store.ts の lockFile だけが作る）を node:sqlite で開き、BEGIN IMMEDIATE で取る。
// SQLITE_BUSY だけを待ち直し、1 回の操作の待ちは LockBudget で共有する。鍵のファイルは奪わない・消さない・置き換えない。
// 取った鍵は finally で逆順に放す（ROLLBACK と close）。保持プロセスが異常終了すると OS が鍵を返す。
import { AsyncLocalStorage } from "node:async_hooks";
import {
  lstatSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { IsacError } from "../../../client/src/errors";
import { lockFile, statePaths, writeFully, type StatePaths } from "./store";

export type LockStage = "before-request" | "reacquire" | "stop" | "sweep" | "issue" | "write";
type LockName = "route" | "principal" | "session";

/** 鍵の待ちが予算（2 秒か呼び出しの期限の短い方）を使い切った。 */
export class LockTimeout extends Error {
  constructor() {
    super("鍵の待ちが時間切れになりました");
    this.name = "LockTimeout";
  }
}

/** 1 回の操作で共有する待ちの予算。通信の前と取り直しの両方で同じものを使う */
export type LockBudget = { readonly limitMs: number; readonly deadline: number; spentMs: number };

/** 待ちの予算を作る（既定で 2,000 ms、かつ deadline まで）。 */
export function newLockBudget(o: { deadline: number; maxWaitMs?: number }): LockBudget {
  return { limitMs: o.maxWaitMs ?? 2000, deadline: o.deadline, spentMs: 0 };
}

/** 次に待てる時間。max(0, min(limitMs - spentMs, deadline - now))。 */
export function remainingWait(b: LockBudget, now: number): number {
  return Math.max(0, Math.min(b.limitMs - b.spentMs, b.deadline - now));
}

/**
 * 診断。操作名・段階・理由・件数 1 だけを渡す（印・本人・パスは渡さない）。失敗した withLocks ごとに 1 回。
 * ORIGIN_MISMATCH は、経路に固定した起点と今の起点が違う・確かめられないので区切りを見送ったとき（handle.ts。Phase 3C 決めること 1）。
 * MASK_FAILED は、発言のマスクに失敗して /context を送らなかったとき（handle.ts）。
 * UNKNOWN_FORMAT は、読めない新しい形式の状態があって何もしなかったとき（handle.ts）。
 */
export type LockDiag = (d: { op: string; stage: LockStage; reason: "LOCK_TIMEOUT" | "LOCK_ERROR" | "ORIGIN_MISMATCH" | "DENIED" | "MASK_FAILED" | "UNKNOWN_FORMAT"; count: 1 }) => void;

export type LockOptions = {
  allowed?(): boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollMs?: number; // 既定 20
  trace?: (e: { kind: "acquire" | "release"; name: LockName }) => void;
  /** 診断に出す操作名と取得段階 */
  op: string;
  stage: LockStage;
  diag?: LockDiag;
};

/** それぞれ lockFile が返すパス。名前で渡し、順序は経路 → 本人 → セッションに固定。会話全体の掃除では参照順に全セッションを取る */
export type LockSet = { route?: string; principal?: string; session?: string | string[] };

const ORDER: readonly LockName[] = ["route", "principal", "session"];
const SQLITE_BUSY = 5;

/**
 * 今の非同期の流れで持っている鍵（withLocks の組か、withCacheLock のキャッシュの鍵）。入れ子の検査用。
 * 鍵を持っている間に別の鍵（withLocks・withCacheLock のどちらでも）を取ろうとしたら断る。
 */
const holding = new AsyncLocalStorage<"locks" | "route" | "cache">();

let sqliteMod: Promise<typeof import("node:sqlite")> | undefined;
function loadSqlite(): Promise<typeof import("node:sqlite")> {
  installSqliteWarningFilter();
  sqliteMod ??= import("node:sqlite");
  return sqliteMod;
}

function isBusy(e: unknown): boolean {
  const code = (e as { errcode?: unknown })?.errcode;
  return typeof code === "number" && (code & 0xff) === SQLITE_BUSY;
}

/**
 * 鍵のファイルを 0600 で用意する（無ければ作るだけ。既存のものは開きも切り詰めも置き換えもしない）。ディレクトリは 0700。
 * 既存のファイルを SQLite 以外の記述子で開いて閉じると、同じプロセスの別の接続が持つ POSIX の鍵まで外れる
 * （https://www.sqlite.org/howtocorrupt.html §2.2）。そのため作るときだけ "wx" で開き、EEXIST ならそのまま SQLite に渡す。
 */
function prepareLockFile(file: string): void {
  const dir = dirname(file);
  const parent = lstatSync(dir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw Error("invalid lock directory");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const st = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error("invalid lock");
  }
  if (!parent) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    throw e;
  }
  closeSync(fd);
}

/** 起点別の境界だけを同期で更新する。ほかの鍵は待たず、競合の待ちは最大 50 ms。 */
export function withBoundaryLock<T>(paths: StatePaths, id: string, fn: () => T): T {
  installSqliteWarningFilter();
  const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  checkActive(paths);
  const file = lockFile(paths, "boundary", id);
  prepareLockFile(file);
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=50");
    db.exec("BEGIN IMMEDIATE");
    checkActive(paths);
    return fn();
  } finally { release(db); }
}

function checkActive(o: { allowed?(): boolean }): void {
  if (o.allowed?.() === false) throw new IsacError("CONFIG", "v1 は停止中です");
}

function release(db: DatabaseSync): void {
  try { db.exec("ROLLBACK"); } catch { /* 取れていなければ戻すものは無い */ }
  try { db.close(); } catch { /* 既に閉じている */ }
}

type Attempt = { kind: "busy" } | { kind: "ok"; db: DatabaseSync };
function tryAcquire(sqlite: typeof import("node:sqlite"), file: string): Attempt {
  let db: DatabaseSync | undefined;
  try {
    prepareLockFile(file);
    db = new sqlite.DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    return { kind: "ok", db };
  } catch (e) {
    if (db) release(db);
    if (isBusy(e)) return { kind: "busy" };
    throw e;
  }
}

/** 復旧中だけ、経路の鍵を持ったまま 1 件を待たずに移す。競合したら直ちに中止する。 */
export function withRecoverySession(file: string, move: () => void): void {
  if (holding.getStore() !== "route") throw new Error("経路の鍵が必要です");
  const a = tryAcquire(process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite"), file);
  if (a.kind === "busy") throw new LockTimeout();
  try { holding.run("locks", move); } finally { release(a.db); }
}

function emit(o: LockOptions, reason: "LOCK_TIMEOUT" | "LOCK_ERROR"): void {
  try { o.diag?.({ op: o.op, stage: o.stage, reason, count: 1 }); } catch { /* ログが書けなくても結果を変えない */ }
}

/** 鍵を経路 → 本人 → セッションの順で取り、fn を実行して、逆順に放す。待ちきれなければ LockTimeout。 */
export async function withLocks<T>(set: LockSet, budget: LockBudget, o: LockOptions, fn: () => Promise<T> | T): Promise<T> {
  const names = ORDER.flatMap(name => {
    const value = set[name];
    const files = Array.isArray(value) ? [...new Set(value)].sort() : value ? [value] : [];
    return files.map(file => ({ name, file }));
  });
  // 鍵は 1 回の呼び出しで組ごと順に取る。入れ子で鍵を足すと、競合したときに外の鍵を放してやり直せず、
  // 順序の逆や 2 つ目のセッションの鍵も起こりうるので断る
  if (names.length > 0 && holding.getStore()) {
    throw new IsacError("INTERNAL", "鍵の取り方が不正です（鍵を持ったまま別の鍵を取ろうとした）");
  }
  const pollMs = o.pollMs ?? 20;
  const held: { name: LockName; db: DatabaseSync }[] = [];
  const releaseAll = () => {
    while (held.length > 0) {
      const h = held.pop()!;
      release(h.db);
      o.trace?.({ kind: "release", name: h.name });
    }
  };
  try {
    try {
      const sqlite = await loadSqlite();
      let waited = false;
      for (;;) {
        let busy = false;
        for (const { name, file } of names) {
          checkActive(o);
          const a = tryAcquire(sqlite, file);
          if (a.kind === "busy") { busy = true; break; }
          held.push({ name, db: a.db });
          o.trace?.({ kind: "acquire", name });
        }
        if (!busy) {
          // 待ってから取れたときは、状態を変える前に全体の期限を見直す（待ちの予算は待ち始めにしか効かないため）。
          // 待たずに取れたときは見ない（期限の後でも、競合の無い鍵は待ちの予算 0 で 1 回だけ試せる）
          if (waited && o.now() >= budget.deadline) throw new LockTimeout();
          break;
        }
        // 後ろの鍵が競合したら、先に取った鍵も放してから最初からやり直す
        releaseAll();
        const wait = remainingWait(budget, o.now());
        if (wait <= 0) throw new LockTimeout();
        const ms = Math.min(pollMs, wait);
        const before = o.now();
        await o.sleep(ms);
        waited = true;
        budget.spentMs += Math.max(ms, o.now() - before);
      }
    } catch (e) {
      releaseAll();
      if (e instanceof LockTimeout) {
        emit(o, "LOCK_TIMEOUT");
        throw e;
      }
      if (e instanceof IsacError && e.code === "CONFIG") throw e;
      emit(o, "LOCK_ERROR");
      throw new IsacError("INTERNAL", "鍵を取れませんでした");
    }
    checkActive(o);
    return names.length > 0 ? await holding.run(names.length === 1 && names[0].name === "route" ? "route" : "locks", fn) : await fn();
  } finally {
    releaseAll();
  }
}

/** キャッシュの鍵の待ちの上限（Phase 3C 決めること 4）。 */
export const CACHE_LOCK_MAX_WAIT_MS = 50;

export type CacheLockOptions = {
  /** 呼び出しの絶対の期限（now と同じ時計） */
  deadline: number;
  /** 待ちの上限。既定 50 ms。50 ms より長い値は 50 ms にする */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number; // 既定 10
};

/**
 * 本人のキャッシュ専用の鍵（lockFile の "cache"）を単独で取り、fn を実行して放す（Phase 3C 決めること 4）。
 * 待ちは min(50 ms, 期限までの残り)。待ちきれなければ LockTimeout（fn は走らない）。
 * withLocks の鍵を持っている間に呼ぶと INTERNAL、fn の中で withLocks・withCacheLock を呼んでも INTERNAL（同じ非同期の流れで数える）。
 */
export async function withCacheLock<T>(paths: StatePaths, key: string, o: CacheLockOptions, fn: () => Promise<T> | T): Promise<T> {
  if (holding.getStore()) {
    throw new IsacError("INTERNAL", "鍵の取り方が不正です（鍵を持ったまま別の鍵を取ろうとした）");
  }
  const file = lockFile(paths, "cache", key);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 10;
  const budget = newLockBudget({ deadline: o.deadline, maxWaitMs: Math.min(o.maxWaitMs ?? CACHE_LOCK_MAX_WAIT_MS, CACHE_LOCK_MAX_WAIT_MS) });
  let db: DatabaseSync | undefined;
  try {
    try {
      const sqlite = await loadSqlite();
      let waited = false;
      for (;;) {
        checkActive(paths);
        const a = tryAcquire(sqlite, file);
        if (a.kind === "ok") {
          db = a.db;
          if (waited && now() >= budget.deadline) throw new LockTimeout();
          break;
        }
        const wait = remainingWait(budget, now());
        if (wait <= 0) throw new LockTimeout();
        const ms = Math.min(pollMs, wait);
        const before = now();
        await sleep(ms);
        waited = true;
        budget.spentMs += Math.max(ms, now() - before);
      }
    } catch (e) {
      if (e instanceof LockTimeout) throw e;
      if (e instanceof IsacError && e.code === "CONFIG") throw e;
      throw new IsacError("INTERNAL", "鍵を取れませんでした");
    }
    checkActive(paths);
    return await holding.run("cache", fn);
  } finally {
    if (db) release(db);
  }
}

const FILTER_MARK = Symbol.for("isac:sqliteWarningFilter");

/** node:sqlite の ExperimentalWarning だけを捨てる（ほかの警告はそのまま出す）。何度呼んでも 1 回だけ入る。 */
export function installSqliteWarningFilter(): void {
  const proc = process as unknown as Record<symbol, unknown>;
  if (proc[FILTER_MARK]) return;
  proc[FILTER_MARK] = true;
  const original = process.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const first = rest[0];
    const type = warning instanceof Error
      ? (typeof first === "object" && first !== null && typeof (first as { type?: unknown }).type === "string"
        ? (first as { type: string }).type : warning.name)
      : typeof first === "string" ? first
        : typeof first === "object" && first !== null ? (first as { type?: string }).type : undefined;
    const message = warning instanceof Error ? warning.message : String(warning);
    if (type === "ExperimentalWarning" && /sqlite/i.test(message)) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
}

export type LockHolder = { pid: number; kill(): Promise<void>; ready: Promise<void> };
export type ProbeResult = { ok: boolean; reason?: "no-contention" | "no-recovery" | "error" };
export type ProbeOptions = {
  /** 鍵を持つ別プロセスを起動する。handle はすぐ返し、ready は鍵を取れたら解決する。kill は止めて exit を待つ */
  spawnHolder: (file: string) => LockHolder;
  allowed?(): boolean;
  cacheFile: string;
  now: () => number;
  timeoutMs?: number; // 既定 2000（段階ごと）
  /**
   * 全体の期限（now と同じ時計。Phase 3C 決めること 3）。あれば各段階の待ちを min(timeoutMs, deadline − now()) にし、
   * 残りが 0 以下なら子を起動しない。無ければ 3B のまま（段階ごとの timeoutMs だけ）。
   */
  deadline?: number;
};

class ProbeTimeout extends Error {}
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ProbeTimeout()), ms); }),
  ]).finally(() => clearTimeout(timer));
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 1 回だけ取ってすぐ放す。BUSY なら false。 */
function tryOnce(sqlite: typeof import("node:sqlite"), file: string): boolean {
  const a = tryAcquire(sqlite, file);
  if (a.kind === "busy") return false;
  release(a.db);
  return true;
}

/** until の結果が want になるまで、ms の間だけ繰り返し試す。 */
async function pollUntil(sqlite: typeof import("node:sqlite"), file: string, want: boolean, ms: number, o: ProbeOptions): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    checkActive(o);
    if (tryOnce(sqlite, file) === want) return true;
    if (Date.now() >= end) return false;
    await pause(10);
  }
}

/** 試し用の鍵のファイル（パスは lockFile で作る。セッションの参照は 64 桁の 16 進なので重ならない）。 */
function probeLockFile(locksDir: string): string {
  return lockFile({ ...statePaths(locksDir), locks: locksDir }, "session", "lock-probe");
}

/** 判定を cacheFile に残す（locksDir の realpath・st_dev・判定・時刻だけ）。一時ファイルから置換し 0600。 */
function writeCache(file: string, value: Record<string, unknown>): void {
  const dir = dirname(file);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const name = join(dir, `.lock-support.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  // 消してよいのは自分で作った一時ファイルだけ（"wx" で開けた後に決める。EEXIST なら相手のものなので消さない）
  let tmp: string | undefined;
  try {
    const fd = openSync(name, "wx", 0o600);
    tmp = name;
    try {
      writeFully(fd, JSON.stringify(value));
      chmodSync(tmp, 0o600);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (e) {
    if (tmp !== undefined) {
      try { unlinkSync(tmp); } catch { /* 無くてよい */ }
    }
    throw e;
  }
}

/** 最後の子の回収の待ちの下限（ms）。期限ちょうどで段階が 0 ms になっても、止めた子の exit を少しは待つ。 */
export const PROBE_FINAL_KILL_FLOOR_MS = 50;

/**
 * 実際の locksDir で排他が使えるかを確かめる。別プロセスが鍵を持つ間はこちらが BUSY になり、
 * そのプロセスを止めた後は同じファイルで取れること。判定できなければ ok:false（v1 を始めない）。
 * どの場合も、子を止めて回収してから返す（最後の回収の待ちは残りの時間、ただし PROBE_FINAL_KILL_FLOOR_MS 以上。
 * そのため deadline を渡したときの合計は、最大で deadline − 開始 + PROBE_FINAL_KILL_FLOOR_MS になりうる）。
 * deadline を渡して、判定の途中か書く時点で期限を過ぎたら、判定の結果をキャッシュに書かない（§9.5「排他の判定」）。
 */
export async function probeLockSupport(locksDir: string, o: ProbeOptions): Promise<ProbeResult> {
  const timeoutMs = o.timeoutMs ?? 2000;
  // 段階ごとの待ち。deadline があれば残りで削る（0 以下なら待たない）
  const stage = (): number => (o.deadline === undefined ? timeoutMs : Math.max(0, Math.min(timeoutMs, o.deadline - o.now())));
  // 始める前に期限を過ぎていれば、判定せず（キャッシュも残さず）ok:false
  if (o.deadline !== undefined && stage() <= 0) return { ok: false, reason: "error" };
  let result: ProbeResult = { ok: false, reason: "error" };
  let holder: LockHolder | undefined;
  // どこかの段階の待ちを期限で短くした（timeoutMs より短い）か
  let cut = false;
  const stageCut = (): number => {
    const ms = stage();
    if (o.deadline !== undefined && ms < timeoutMs) cut = true;
    return ms;
  };
  try {
    checkActive(o);
    if (!existsSync(locksDir)) {
      mkdirSync(locksDir, { recursive: true, mode: 0o700 });
      chmodSync(locksDir, 0o700);
    }
    const sqlite = await loadSqlite();
    checkActive(o);
    const file = probeLockFile(locksDir);
    prepareLockFile(file);
    checkActive(o);
    holder = o.spawnHolder(file);
    await within(holder.ready, stageCut());
    if (!(await pollUntil(sqlite, file, false, stageCut(), o))) {
      result = { ok: false, reason: "no-contention" };
    } else {
      await within(holder.kill(), stageCut());
      result = (await pollUntil(sqlite, file, true, stageCut(), o)) ? { ok: true } : { ok: false, reason: "no-recovery" };
    }
  } catch {
    result = { ok: false, reason: "error" };
  } finally {
    // どの場合も、子を止めて exit を待ってから返す（kill 自体が終わらないときだけ時間切れで諦める）
    if (holder) {
      holder.ready.catch(() => { /* 起動の失敗は上で判定済み */ });
      // 期限の後でも止める指示は出す（kill を呼ぶ）。待つのは残りの時間まで（ただし下限 PROBE_FINAL_KILL_FLOOR_MS）
      try { await within(holder.kill(), Math.max(PROBE_FINAL_KILL_FLOOR_MS, stage())); } catch { /* 止められなかった */ }
    }
  }
  // 期限で切られた判定（期限で短くした段階があって ok にならなかった）・書く時点で期限を過ぎた判定は残さない
  // （次のイベントでもう一度確かめる）。期限で短くしても全段階が済んで ok なら、その判定は正しいので残す
  if (o.deadline !== undefined && ((cut && !result.ok) || o.now() >= o.deadline)) return result;
  try {
    const st = statSync(locksDir);
    checkActive(o);
    writeCache(o.cacheFile, {
      realpath: realpathSync(locksDir), dev: st.dev, ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}), at: new Date(o.now()).toISOString(),
    });
  } catch { /* 残せなくても判定は変えない（次の利用前にもう一度確かめる） */ }
  return result;
}
