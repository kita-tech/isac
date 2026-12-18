// 排他が使えるかの判定（3B の probeLockSupport）を呼ぶ時期と、判定のキャッシュの読み取り（Phase 3C 決めること 3）。
// キャッシュは state/runtime/v1/lock-support.json（probeLockSupport が書く。locksDir の realpath・st_dev・判定・時刻）。
// - キャッシュが無い・壊れている・realpath か st_dev が違う → どのイベントでも、そのイベントで 1 回だけ判定する
// - 前回が ok:false → startup のときだけ判定し直す（ほかのイベントは判定せず何もしない）
// 判定の期限は min(呼び出しの期限, 開始 + 1,500 ms)。段階ごとの待ちは 400 ms（nodeProbe が渡す）。
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeLockSupport, type LockHolder, type ProbeResult } from "../../../runtime/src/turn/lock";
import type { StatePaths } from "../../../runtime/src/turn/store";
import type { ClaudeHookName } from "./input";

/** 判定の段階ごとの待ち（ms）。 */
export const PROBE_STAGE_MS = 400;
/** 判定の合計の上限（ms）。 */
export const PROBE_TOTAL_MS = 1_500;

/** 判定のキャッシュのパス（probeLockSupport の cacheFile）。 */
export function lockSupportFile(paths: StatePaths): string {
  return join(paths.root, "lock-support.json");
}

/**
 * 判定を走らせずにキャッシュを読む（Ruling P10。ターン付き CLI も使う）。
 * ok: 前回 ok:true で locksDir の realpath・st_dev が合う。failed: 前回 ok:false（realpath・st_dev は合う）。
 * mismatch: realpath か st_dev が違う・locksDir を確かめられない。absent: キャッシュが無い・壊れている。
 */
export function readLockSupport(paths: StatePaths): "ok" | "mismatch" | "absent" | "failed" {
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(lockSupportFile(paths), "utf8"));
  } catch {
    return "absent";
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return "absent";
  const c = j as Record<string, unknown>;
  if (typeof c.realpath !== "string" || typeof c.dev !== "number" || typeof c.ok !== "boolean") return "absent";
  let real: string;
  let dev: number;
  try {
    real = realpathSync(paths.locks);
    dev = statSync(paths.locks).dev;
  } catch {
    return "mismatch";
  }
  if (c.realpath !== real || c.dev !== dev) return "mismatch";
  return c.ok ? "ok" : "failed";
}

/**
 * このイベントで排他を使ってよいか（判定できなければ false。そのイベントは出力も通信もしない）。
 * キャッシュが合えば判定しない。必要なら io.probe を 1 回だけ、期限 min(deadline, clock() + 1,500) で呼ぶ。
 */
export async function lockSupportFor(
  name: ClaudeHookName, source: string | null, paths: StatePaths,
  io: { allowed?(): boolean; probe(locksDir: string, deadline: number): Promise<ProbeResult>; clock(): number }, deadline: number,
): Promise<boolean> {
  if (io.allowed?.() === false) return false;
  const cached = readLockSupport(paths);
  if (cached === "ok") return true;
  if (cached === "failed" && !(name === "SessionStart" && source === "startup")) return false;
  try {
    const end = Math.min(deadline, io.clock() + PROBE_TOTAL_MS);
    if (io.allowed?.() === false) return false;
    const r = await io.probe(paths.locks, end);
    return r.ok === true && io.allowed?.() !== false;
  } catch {
    return false;
  }
}

/**
 * 本物の判定（node で holderScript を起動して鍵を持たせる）。段階ごとの待ちは 400 ms、期限は呼び出し元が渡す。
 * 判定のキャッシュは locksDir の親（state/runtime/v1/）の lock-support.json。onPid は試験で子の PID を知るため。
 */
export function nodeProbe(
  holderScript: string, now: () => number, onPid?: (pid: number) => void, allowed?: () => boolean,
): (locksDir: string, deadline: number) => Promise<ProbeResult> {
  return (locksDir, deadline) => probeLockSupport(locksDir, {
    allowed, cacheFile: join(dirname(locksDir), "lock-support.json"), now, timeoutMs: PROBE_STAGE_MS, deadline,
    spawnHolder: (file) => spawnHolder(holderScript, file, onPid),
  });
}

/** 鍵を持つ別プロセスを起動する。ready は「locked」の行で解決、kill は SIGKILL して exit を待つ。 */
function spawnHolder(script: string, file: string, onPid?: (pid: number) => void): LockHolder {
  const child = spawn(process.execPath, [script, file], { stdio: ["ignore", "pipe", "ignore"] });
  if (child.pid !== undefined) onPid?.(child.pid);
  const exited = new Promise<void>((r) => {
    if (child.exitCode !== null || child.signalCode !== null) r();
    else child.once("exit", () => r());
  });
  child.on("error", () => { /* 起動の失敗は ready の失敗で扱う */ });
  let out = "";
  const ready = new Promise<void>((res, rej) => {
    child.stdout?.on("data", (b) => {
      out += String(b);
      if (out.includes("locked\n")) res();
    });
    child.once("error", rej);
    child.once("exit", () => rej(new Error("holder exited")));
  });
  ready.catch(() => { /* 判定の側で扱う */ });
  return {
    pid: child.pid ?? 0,
    ready,
    kill: async () => {
      if (child.pid === undefined) return;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}
