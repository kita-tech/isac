// 状態表示の子（Phase 3C 決めること 6・Task 8）。固定の `status` を別のプロセスグループで起動し、同期で待って回収する。
// 受け口の取り決め: 引数は status だけ、標準入力に 1 行の JSON
//   {"v":1,"url":…,"project_id":…,"auth":"key"|"anonymous","api_key":<鍵か null>,"remaining_ms":<整数>}
// 終了値 0 = 成功（標準出力を表示）、2 = 入口だけ・ソースだけが無い、3 = 認証の失敗、それ以外 = 失敗。
// 本物の bin/isac status の受け口は 3F。ここは呼び出し側だけ。
import { spawn, type ChildProcess } from "node:child_process";
import type { StatusOutcome } from "../../../runtime/src/turn/handle";

/** 状態表示の子に渡す照合済みの値（Adapter の中の名前。受け口には snake_case の JSON で渡す）。 */
export type StatusRequest = { generation?: string; url: string; projectId: string; auth: "key" | "anonymous"; apiKey: string | null; remainingMs: number };
/** 状態表示の子の結果。output は outcome が ok のときだけ空でありうる。pgid は起動できたときの子のグループ。 */
export type StatusResult = { outcome: StatusOutcome; output: string; pgid: number | null };
/** 起動と回収の時間。deadline は呼び出しの期限（now() と同じ時計）。 */
export type StatusOptions = {
  deadline: number;
  now(): number;
  env: NodeJS.ProcessEnv;
  /** SIGTERM から SIGKILL までの待ち。既定 100 ms。 */
  termGraceMs?: number;
  /** 期限（deadline − endMarginMs）の後に、止めて回収するために残す時間。既定 300 ms。 */
  endMarginMs?: number;
  /** 止めた後に標準出力の EOF を待つ時間。既定 200 ms。 */
  closeWaitMs?: number;
  /** 先頭の終了の後・KILL の後に、グループが消えるのを待つ時間。既定 200 ms。 */
  groupWaitMs?: number;
  /** 標準出力の上限。超えたら表示を省く。既定 65,536 バイト。 */
  maxOutputBytes?: number;
};

const POLL_MS = 10;
const ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL"] as const;

/** 状態表示の子の環境。PATH・HOME・LANG・LC_ALL（あるものだけ）と GIT_TERMINAL_PROMPT=0。鍵・接続先の環境は渡さない。 */
export function statusEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ENV_KEYS) {
    const v = base[k];
    if (typeof v === "string") out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

/** 受け口に渡す 1 行の JSON（改行つき）。 */
function requestLine(req: StatusRequest): string {
  return JSON.stringify({
    v: 1, url: req.url, project_id: req.projectId, auth: req.auth, api_key: req.apiKey,
    generation: req.generation, remaining_ms: Math.max(0, Math.floor(req.remainingMs)),
  }) + "\n";
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

/**
 * file を `status` の引数で別のプロセスグループに起動し、標準入力に要求を 1 行書いて閉じ、終了・EOF・グループの消滅を待つ。
 * ok は、期限（deadline − endMarginMs）の内に、先頭の終了 0・標準出力の EOF・グループの消滅をすべて確かめたときだけ。
 * 期限の後に回収できたら timed-out、回収を確かめられなければ unreaped（どちらも出力を捨てる）。
 * 起動の失敗・不正な PID ではシグナルを送らない。期限までの残りが 0 以下なら起動しない（failed）。
 */
export async function runStatusChild(file: string, req: StatusRequest, o: StatusOptions): Promise<StatusResult> {
  const termGraceMs = o.termGraceMs ?? 100;
  const endMarginMs = o.endMarginMs ?? 300;
  const closeWaitMs = o.closeWaitMs ?? 200;
  const groupWaitMs = o.groupWaitMs ?? 200;
  const maxOutputBytes = o.maxOutputBytes ?? 65_536;
  const endAt = o.deadline - endMarginMs;
  const failed: StatusResult = { outcome: "failed", output: "", pgid: null };
  if (endAt - o.now() <= 0) return failed;

  let child: ChildProcess;
  try {
    child = spawn(file, ["status"], { detached: true, shell: false, stdio: ["pipe", "pipe", "ignore"], env: statusEnv(o.env) });
  } catch {
    return failed;
  }
  child.on("error", () => { /* 起動の失敗は pid が無いことで分かる。ここでは握る */ });
  child.stdin?.on("error", () => { /* 受け口が読まずに終わった（EPIPE） */ });
  child.stdout?.on("error", () => { /* 読み取りの失敗は EOF が来ないことで扱う */ });
  const pid = child.pid;
  if (!Number.isInteger(pid) || (pid as number) <= 1 || !child.stdout) {
    child.stdin?.destroy();
    child.stdout?.destroy();
    return failed;
  }
  const pgid = pid as number;

  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let eof = false;
  let overflow = false;
  let size = 0;
  let chunks: Buffer[] = [];
  child.on("exit", (code, signal) => { exited = true; exitCode = code; exitSignal = signal; });
  child.stdout.on("data", (b: Buffer) => {
    if (overflow) return;   // 上限を超えた後は読み捨てる（書き手を詰まらせない）
    size += b.length;
    if (size > maxOutputBytes) { overflow = true; chunks = []; return; }
    chunks.push(b);
  });
  child.stdout.on("end", () => { eof = true; });
  child.stdout.on("close", () => { eof = true; });
  child.stdin?.end(requestLine(req));

  // グループが消えたか（ESRCH）。EPERM などはまだある・分からないとして扱う。
  const groupGone = (): boolean => {
    try { process.kill(-pgid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  // グループにシグナルを送る。ESRCH なら既に消えている。
  const signalGroup = (sig: NodeJS.Signals): void => {
    try { process.kill(-pgid, sig); } catch { /* ESRCH は次の確認で消えたと分かる */ }
  };
  // cond が真になるまで POLL_MS ごとに見る。until を過ぎたら最後に 1 回だけ見る。
  const waitUntil = async (cond: () => boolean, until: number): Promise<boolean> => {
    for (;;) {
      if (cond()) return true;
      const left = until - o.now();
      if (left <= 0) return cond();
      await sleep(Math.min(POLL_MS, left));
    }
  };

  // 1. 期限まで、先頭の終了と EOF（または出力の上限超え）を待つ。
  await waitUntil(() => (exited && eof) || overflow, endAt);
  // ok の条件の 3 つ（先頭の終了・EOF・グループの消滅）は、どれも endAt までに分かったものだけを数える。
  // 先頭の終了と EOF は、ここ（endAt まで待った後）で分かっていなければ、止めた後に来ても ok にしない
  const exitEofByEnd = exited && eof && o.now() <= endAt;
  // 2. 先頭が終わって EOF なら、グループが消えるのを groupWaitMs まで（期限を上限に）待つ。
  let reaped = false;
  if (exited && eof && !overflow) reaped = await waitUntil(groupGone, Math.min(o.now() + groupWaitMs, endAt));
  // 3. 残っていれば止める: SIGTERM → termGraceMs → SIGKILL → groupWaitMs まで確かめる（どれも全体の期限を上限に）。
  if (!reaped) {
    signalGroup("SIGTERM");
    reaped = await waitUntil(groupGone, Math.min(o.now() + termGraceMs, o.deadline));
    if (!reaped) {
      signalGroup("SIGKILL");
      reaped = await waitUntil(groupGone, Math.min(o.now() + groupWaitMs, o.deadline));
    }
  }
  const reapedAt = o.now();
  // 4. 止めた後の EOF と先頭の終了の知らせを closeWaitMs まで（全体の期限を上限に）待つ。
  if (reaped && !(exited && eof)) await waitUntil(() => exited && eof, Math.min(o.now() + closeWaitMs, o.deadline));
  if (!eof) child.stdout.destroy();

  if (!reaped) return { outcome: "unreaped", output: "", pgid };
  if (reapedAt > endAt) return { outcome: "timed-out", output: "", pgid };
  // 回収は endAt までだが、先頭の終了・EOF が endAt の後に分かった（止めた後に来た）→ 期限切れ
  if (!exitEofByEnd && !overflow) return { outcome: "timed-out", output: "", pgid };
  if (!exited || !eof || overflow || exitSignal !== null) return { outcome: "failed", output: "", pgid };
  const code = exitCode as number | null;
  if (code === 3) return { outcome: "auth", output: "", pgid };
  if (code === 2) return { outcome: "source-missing", output: "", pgid };
  if (code !== 0) return { outcome: "failed", output: "", pgid };
  const buf = Buffer.concat(chunks);
  if (buf.includes(0)) return { outcome: "failed", output: "", pgid };   // NUL を含む出力は見せない（preflight S8）
  return { outcome: "ok", output: buf.toString("utf8"), pgid };
}
