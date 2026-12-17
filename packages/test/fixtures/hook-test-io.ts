// 試験用の入口（hook-test-main.ts）が runHook に渡す HookIo を本物の部品で組み立てる（Phase 3C Task 13）。
// 製品のコードには試験用の分岐を入れず、試験用の値（確認記録・入口の有無・状態表示の受け口・判定の保持者のパス・記録先）は
// 環境変数 ISAC_HOOK_TEST_CONFIG が指すファイル（HookTestConfig）から受け取る。マスクは maskDefinitions があれば本物（runtime/src/mask.ts）、無ければ試験用。
// 時計: 期限の時計 clock と、判定（nodeProbe）が期限と比べる時計は同じものを渡す（Task 10 のレビューからの引き継ぎ。
// 判定のキャッシュの時刻にも使うので、壁時計 Date.now を既定にする）。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { nodeOriginFs } from "../../adapters/claude/src/config";
import { createMask } from "../../runtime/src/mask";
import { nodeConfigFs, type HookIo } from "../../adapters/claude/src/hook";
import { CONNECT_TIMEOUT_MS } from "../../adapters/claude/src/identity";
import { nodeProbe } from "../../adapters/claude/src/probe";
import type { EntryText } from "../../adapters/claude/src/render";
import { launchBackground } from "../../adapters/claude/src/spawn";
import { createTransport } from "../../adapters/claude/src/transport";
import type { CommandStyle, TrialRecord } from "../../adapters/claude/src/trial";

/** 試験用の値（JSON のファイル）。記録先が null なら記録しない。 */
export type HookTestConfig = {
  /** 排他の判定で鍵を持たせる別プロセスのスクリプト（fixtures/lock-holder.mjs） */
  holder: string;
  /** 状態表示の受け口（無ければ状態表示を省く） */
  statusFile: string | null;
  trial: TrialRecord | null;
  stopRegistered: boolean | null;
  entryPresent: boolean;
  style: CommandStyle;
  entry: EntryText;
  /** 入口が起動した子（判定の保持者・git）の「役 PID」を 1 行ずつ追記する */
  pidFile: string | null;
  /** 入口の時刻（プロセスの開始からの ms）を書く */
  timesFile: string | null;
  /** spawnBackground の種類を 1 行ずつ追記する */
  spawnedFile: string | null;
  /** あれば spawnBackground が本物の起動をする（送信役の起動先。バックアップは global の道具）。無ければ記録だけ */
  launch?: { execPath: string; drainEntry: string } | null;
  /** 診断（操作名・理由だけ）を 1 行ずつ追記する */
  diagFile: string | null;
  /** 入口が afterWrite を呼ぶたびに 1 行追記する（無ければ記録しない） */
  afterWriteFile?: string | null;
  /** 検出の定義（sensitive-patterns.json）。あれば本物のマスク、無ければ試験用のマスク */
  maskDefinitions?: string | null;
};

/** 試験用のマスク（Global Constraints「実際の発言を送らない」）。 */
export const TEST_MASK_RE = /SYNTH-SECRET-[0-9a-f]{8}/g;
/** git config user.email の待ちの上限（ms）。超えたら KILL して null。 */
export const GIT_TIMEOUT_MS = 500;

function note(file: string | null, line: string): void {
  if (file === null) return;
  try { appendFileSync(file, `${line}\n`, { mode: 0o600 }); } catch { /* 記録できなくても結果は変えない */ }
}

/** 起点を作業場所にした git config user.email（無い・失敗・時間切れは null）。子は終了まで待ってから返す。 */
function gitEmail(cwd: string, env: NodeJS.ProcessEnv, onPid: (pid: number) => void): Promise<string | null> {
  const childEnv: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["PATH", "HOME", "LANG", "LC_ALL", "GIT_CONFIG_NOSYSTEM"] as const) {
    if (typeof env[k] === "string") childEnv[k] = env[k];
  }
  return new Promise((resolve) => {
    try {
      const child = execFile("git", ["config", "user.email"], {
        cwd, env: childEnv, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 4096,
      }, (err, stdout) => {
        const v = typeof stdout === "string" ? stdout.trim() : "";
        resolve(err || v === "" ? null : v);
      });
      if (child.pid !== undefined) onPid(child.pid);
    } catch {
      resolve(null);
    }
  });
}

/** 本物の部品で HookIo を作る。clock は試験だけが差し替える（既定 Date.now）。 */
export function createTestHookIo(o: {
  config: HookTestConfig; env: NodeJS.ProcessEnv; stdin: string | Uint8Array; clock?: () => number;
}): HookIo {
  const c = o.config;
  const clock = o.clock ?? Date.now;
  return {
    stdin: o.stdin, env: o.env, fs: nodeConfigFs, originFs: nodeOriginFs,
    now: Date.now,
    clock,
    fetch: createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS }),
    mask: c.maskDefinitions ? createMask(c.maskDefinitions) : async (s: string) => s.replace(TEST_MASK_RE, "[MASKED:test]"),
    random8: () => randomBytes(4).toString("hex"),
    trial: () => c.trial,
    stopRegistered: () => c.stopRegistered,
    entryPresent: () => c.entryPresent,
    style: c.style,
    entry: c.entry,
    statusFile: c.statusFile,
    gitEmail: (cwd: string) => gitEmail(cwd, o.env, (pid) => note(c.pidFile, `git ${pid}`)),
    // 期限は lockSupportFor が clock で作る。判定も同じ clock で残りを見る
    probe: nodeProbe(c.holder, clock, (pid) => note(c.pidFile, `holder ${pid}`)),
    spawnBackground: (kind) => {
      note(c.spawnedFile, kind);
      if (!c.launch) return;
      const globalDir = o.env.ISAC_GLOBAL_DIR || join(o.env.HOME ?? "", ".isac");
      launchBackground(kind, { ...c.launch, globalDir, env: o.env });
    },
    diag: (d) => note(c.diagFile, `${d.op} ${d.reason}`),
  };
}
