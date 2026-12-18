import { controlCheck, controlledFetch } from "../../../runtime/src/turn/control";
// Claude Code の送信役（Phase 3D）。設定・本人・無効化の世代・保留印・通信を受け持ち、順序は Runtime の drainUsage に任せる。
// Hook とは別のプロセスで 1 回だけ動き、どの失敗でも例外を投げない。診断とログに残すのは操作名・理由・件数・日時だけ。
import { verifyManifest } from "../../../cli/src/manifest";
import { drainVersion } from "../../../runtime/src/turn/marker";
import { renameSync, lstatSync, readFileSync, unlinkSync, closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "../../../client/src/client";
import { IsacError } from "../../../client/src/errors";
import { drainUsage, type DrainContext, type DrainPorts, type HoldSet } from "../../../runtime/src/turn/drain";
import { statePaths, fingerprintSalt, writeFileAtomic, type StatePaths, type StoreFaults } from "../../../runtime/src/turn/store";
import type { Identity } from "../../../runtime/src/turn/turnops";
import { resolveHookConfig, type HookConfig } from "./config";
import type { HookIo } from "./hook";
import { identityStore, resolveIdentity, type Hold, type IdentityStore, type IdentityStoreOptions } from "./identity";
import { CLAUDE_AGENT } from "./input";
import { readLockSupport } from "./probe";

/** 送信役の 1 回の期限（起動から）。 */
export const DRAIN_DEADLINE_MS = 60_000;
/** 利用報告の 1 要求の期限の上限（残り時間と短い方）。 */
export const USAGE_REQUEST_MS = 20_000;
/** 保留印の until に足す余裕（期限を状態の時計に直した値 + この値）。 */
export const HOLD_UNTIL_MARGIN_MS = 5_000;

/** 試験用の差し込み口。 */
export type DrainFaults = {
  /** 保留印を 1 件取る直前 */
  beforeHold?(projectId: string): void | Promise<void>;
  /** 保留印を取れず、取った分を消す直前 */
  beforeHoldCleanup?(): void | Promise<void>;
  /** 印を取って照らし直した後、本人の照合（/me）に入る直前（await を挟まないので同期だけ） */
  beforeResolve?(): void;
  /** 最後の送信可否の照合直前 */
  beforePost?(): void;
  /** 401・403 を受けた後、failed の印を書く直前 */
  beforeFail?(): void | Promise<void>;
  /** 本人を確かめて印を消した後 */
  afterIdentity?(): void | Promise<void>;
  /** プロジェクトごとの本人のキャッシュの失敗の注入 */
  identity?(projectId: string): IdentityStoreOptions["faults"];
  /** セッションの状態の書き込みの失敗の注入 */
  store?: StoreFaults;
};

export type DrainIo = Pick<HookIo, "env" | "fs" | "originFs" | "salt" | "now" | "clock" | "fetch" | "diag" | "versionHash" | "allowed"> & {
  /** 巡回と予約の掃除だけをする（HTTP 0 回）。401・403 を受けた Hook が頼む */
  sweepOnly: boolean;
  /** $ISAC_GLOBAL_DIR/logs/runtime-usage.log に 1 行足す（appendUsageLog） */
  appendLog(line: string): void;
  faults?: DrainFaults;
};

/** ディレクトリもファイルもリンクを開かず、検査した記述子にだけ書く。 */
function appendPrivate(globalDir: string, name: string, data: object): void {
  const dir = join(globalDir, "logs");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const parent = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
    try {
      fchmodSync(parent, 0o700);
      const file = join(dir, name);
      const line = JSON.stringify(data) + "\n";
      for (let attempt = 0; attempt < 3; attempt++) {
        const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
          | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const st = fstatSync(fd);
          if (!st.isFile() || st.nlink !== 1) return;
          fchmodSync(fd, 0o600);
          if (name === "runtime-usage.log" && st.size + Buffer.byteLength(line) > 1024 * 1024) {
            const current = lstatSync(file, { throwIfNoEntry: false });
            if (!current || current.dev !== st.dev || current.ino !== st.ino) continue;
            const previous = lstatSync(file+".1", { throwIfNoEntry: false });
            if (!previous || (previous.isFile() && previous.nlink === 1)) {
              try { renameSync(file, file+".1"); }
              catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
              // 自分か別の送信役が切り替えた。古い記述子を閉じて開き直す。
              continue;
            }
          }
          writeSync(fd, line);
          return;
        } finally { closeSync(fd); }
      }
    } finally { closeSync(parent); }
  } catch { /* 記録の失敗で処理を変えない */ }
}

const operations = new Set([
  "boundary", "route", "session_started", "user_message", "turn_ended", "guidance_shown", "file_changed",
  "edit", "identity", "identity-cache", "context", "status", "drain", "prune", "sweep", "apply",
]);
const reasons = new Set([
  "BOUNDARY_WRITE_FAILED", "INPUT_TOO_LARGE", "UNKNOWN_FORMAT", "LOCK_TIMEOUT", "LOCK_ERROR", "ORIGIN_MISMATCH",
  "MASK_FAILED", "METADATA_LIMIT", "INVALID_PATH", "REVOKE_FAILED", "OFFLINE", "IDENTITY_UNKNOWN", "HELD", "ERROR",
  "INVALID_INPUT", "CONFIG", "UNSUPPORTED", "AUTH", "DENIED", "NOT_FOUND", "UNAVAILABLE", "RATE_LIMITED",
  "CONFLICT", "FILTER_FAILED", "INVALID_RESPONSE", "WRITE_UNKNOWN", "INTERNAL",
]);

/** 外部入力や例外文を記録しない。 */
export function appendDiagnostic(globalDir: string, { op, reason }: Parameters<HookIo["diag"]>[0]): void {
  if (operations.has(op) && reasons.has(reason)) {
    appendPrivate(globalDir, "runtime-hook.log", { at: new Date().toISOString(), op, reason, count: 1 });
  }
}

/** 期限切れの件数だけを既存の形式で残す。 */
export function appendUsageLog(globalDir: string, line: string): void {
  try {
    const { at, reason, count } = JSON.parse(line);
    if (reason !== "expired" || !Number.isSafeInteger(count) || count < 1 || new Date(at).toISOString() !== at) return;
    appendPrivate(globalDir, "runtime-usage.log", { at, reason, count });
  } catch { /* 不正な行は捨てる */ }
}

/** 送信役を 1 回動かす。例外を投げない。 */
export async function runDrain(io: DrainIo): Promise<void> {
  try {
    await drain(io);
  } catch {
    try { io.diag({ op: "drain", reason: "ERROR", count: 1 }); } catch { /* 診断の失敗は無視 */ }
  }
}

async function drain(io: DrainIo): Promise<void> {
  if (io.env.ISAC_AUTO_SUMMARY_WORKER === "1") return;
  const allowed = io.allowed ?? controlCheck(io.env, io.versionHash);
  if (!allowed()) return;
  const resolve = () => resolveHookConfig(io.env, io.fs, p => {
    if (!allowed()) throw Error("v1 stopped");
    p.allowed = allowed;
    return (io.salt ?? fingerprintSalt)(p);
  }, io.originFs);
  const cfg = resolve();
  if ("skip" in cfg) return;
  const paths = statePaths(cfg.globalDir);
  paths.versionHash = io.versionHash;
  paths.allowed = allowed;
  paths.drainGeneration = allowed.generation;
  // 排他の判定は Hook がする。ok と記録されていなければ何もしない
  if (readLockSupport(paths) !== "ok") return;
  const deadline = io.clock() + DRAIN_DEADLINE_MS;
  const ctx: DrainContext = {
    owns(ref) {
      if (!io.versionHash) return "own";
      const version = drainVersion(cfg.globalDir, ref);
      if (!version) return "skip";
      if (version === io.versionHash) return "own";
      // current を確認できない場合は他版に触れず、後続の送信を続ける。
      try {
        const runtime = join(cfg.globalDir, "runtime");
        const current = join(runtime, "current");
        if (!lstatSync(runtime).isDirectory() || !lstatSync(current).isFile() ||
            readFileSync(current, "utf8") !== io.versionHash + "\n") return "skip";
        const dir = join(runtime, version);
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return "expire-only";
        const manifest = verifyManifest(dir);
        return manifest.ok && manifest.hash === version ? "skip" : "expire-only";
      } catch {
        return "skip";
      }
    },
    paths, allowed, now: io.now, deadline, skipUsage: cfg.skipUsage, faults: io.faults?.store,
    lock: { allowed, now: io.clock, sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)) },
    diag: (d) => io.diag({ op: d.op, reason: d.reason, count: d.count }),
    onLost: (count) => io.appendLog(JSON.stringify({ at: new Date(io.now()).toISOString(), reason: "expired", count })),
  };
  if (!allowed()) return;
  const jobs = join(cfg.globalDir, "state/runtime/jobs");
  const job = join(jobs, String(process.pid));
  if (io.versionHash) {
    const st = lstatSync(jobs, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) return;
    const existing = lstatSync(job, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return;
    if (!allowed()) return;
    writeFileAtomic(job, io.versionHash + "\n");
  }
  try {
    const r = await drainUsage(ctx, io.sweepOnly ? null : createPorts(io, cfg, paths, deadline, resolve, allowed));
    for (let i = 0; i < r.held; i++) io.diag({ op: "drain", reason: "HELD", count: 1 });
  } finally {
    if (io.versionHash) {
      try { unlinkSync(job); } catch { /* 終了済みの PID は掃除の対象 */ }
    }
  }
}

function createPorts(
  io: DrainIo, cfg: HookConfig, paths: StatePaths, deadline: number, resolve: () => ReturnType<typeof resolveHookConfig>, allowed: () => boolean,
): DrainPorts {
  const origin = cfg.projectId;
  const storeOf = (projectId: string): IdentityStore => identityStore(
    paths, { baseUrl: cfg.baseUrl, keyFingerprint: cfg.keyFingerprint, projectId },
    { clock: io.clock, now: io.now, diag: io.diag, faults: io.faults?.identity?.(projectId) },
  );
  /** hold が返した組ごとの、プロジェクトと印 */
  const taken = new WeakMap<HoldSet, Map<string, Hold>>();

  const genOf = (projectId: string, own?: HoldSet): string | null => {
    const store = storeOf(projectId);
    if (store.held(own?.names)) return null;
    const r = store.read(io.now());
    return r.state === "fresh" || r.state === "expired" ? r.stamp.gen : null;
  };
  const matches = (projectId: string, i: Identity): boolean => {
    const r = storeOf(projectId).read(io.now());
    return (r.state === "fresh" || r.state === "expired") && r.identity !== null &&
      r.identity.principal === i.principal && r.identity.teamId === i.teamId;
  };
  const configUnchanged = (): boolean => {
    try {
      if (!allowed()) return false;
      const c = resolve();
      return !("skip" in c) && c.baseUrl === cfg.baseUrl && c.keyFingerprint === cfg.keyFingerprint && c.projectId === cfg.projectId &&
        c.originHash === cfg.originHash && c.globalDir === cfg.globalDir && !c.skipUsage;
    } catch {
      return false;
    }
  };
  const offline = (): boolean => storeOf(origin).offline(io.now());

  /** 起動元から 1 件ずつ取る。1 件でも取れなければ、取った分を消して null。 */
  const hold = async (projects: string[]): Promise<HoldSet | null> => {
    const until = Math.ceil(io.now() + (deadline - io.clock()) + HOLD_UNTIL_MARGIN_MS);
    const holds = new Map<string, Hold>();
    const names = new Set<string>();
    const releaseAll = () => {
      for (const h of holds.values()) h.release();
      holds.clear();
      names.clear();
    };
    try {
      for (const p of new Set([origin, ...projects])) {
        await io.faults?.beforeHold?.(p);
        if (!allowed()) { releaseAll(); return null; }
        const h = await storeOf(p).hold(until);
        if (h === null) {
          await io.faults?.beforeHoldCleanup?.();
          releaseAll();
          return null;
        }
        holds.set(p, h);
        names.add(h.name);
      }
    } catch (e) {
      releaseAll();
      throw e;
    }
    const set: HoldSet = {
      names,
      keep(keep) {
        for (const [p, h] of holds) {
          if (p === origin || keep.includes(p)) continue;
          h.release();
          holds.delete(p);
          names.delete(h.name);
        }
      },
      release: releaseAll,
    };
    taken.set(set, holds);
    return set;
  };

  /** 401・403 の後。全部の印を failed に替えてから、無効化を順に試す（どちらも 1 つの失敗で止めない）。 */
  const onAuth = async (set: HoldSet): Promise<void> => {
    const holds = taken.get(set);
    if (!holds) return;
    if (!allowed()) return;
    await io.faults?.beforeFail?.();
    if (!allowed()) return;
    // fail が false なら sending が残る（release しない）
    for (const h of holds.values()) h.fail();
    for (const p of holds.keys()) await storeOf(p).revoke();
  };

  return {
    url: cfg.baseUrl,
    originGen: (own) => genOf(origin, own),
    targetGen: genOf,
    offline,
    configUnchanged,
    originMatches: (i) => matches(origin, i),
    targetMatches: matches,
    hold,

    async identity(expectGen) {
      const set = await hold([]);
      if (set === null) return null;
      // 印を取った後に照らし直す。ここから /me の開始まで await を挟まない
      if (deadline - io.clock() <= 0 || !configUnchanged() || offline() || genOf(origin, set) !== expectGen) {
        set.release();
        return null;
      }
      let r: Awaited<ReturnType<typeof resolveIdentity>>;
      try {
        io.faults?.beforeResolve?.();
        r = await resolveIdentity(storeOf(origin), cfg, {
          now: io.now, clock: io.clock, deadline, allowed, fetch: controlledFetch(io.fetch, allowed), force: true, expectGen, revokeOnAuth: false,
        });
      } catch (e) {
        set.release();
        throw e;
      }
      if (r.kind === "auth") {
        await onAuth(set);
        return null;
      }
      set.release();
      await io.faults?.afterIdentity?.();
      return r.kind === "ok" ? r.identity : null;
    },

    async send(body, set) {
      const client = createClient({
        baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, fetch: controlledFetch(io.fetch, () => {
          io.faults?.beforePost?.();
          return allowed();
        }), now: io.clock, actor: CLAUDE_AGENT,
        deadline: Math.min(deadline, io.clock() + USAGE_REQUEST_MS),
      });
      try {
        const r = await client.reportUsage(body);
        set.release();
        return r;
      } catch (e) {
        if (e instanceof IsacError && (e.code === "AUTH" || e.code === "DENIED")) await onAuth(set);
        else set.release();
        return { kind: "stop" };
      }
    },
  };
}
