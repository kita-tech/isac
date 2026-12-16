// 送信役の試験用の入口（3F の hook.mjs drain の代わり。配布物には入れない）。本物の設定・状態・送り口で runDrain を 1 回動かす。
// 接続先は呼び出し側が隔離した環境（一時 HOME・ISAC_GLOBAL_DIR とループバックのスタブ）だけにする。
import { join } from "node:path";
import { nodeOriginFs } from "../../adapters/claude/src/config";
import { appendUsageLog, runDrain, type DrainIo } from "../../adapters/claude/src/drain";
import { nodeConfigFs } from "../../adapters/claude/src/hook";
import { CONNECT_TIMEOUT_MS } from "../../adapters/claude/src/identity";
import { createTransport } from "../../adapters/claude/src/transport";

/** env と引数（--sweep-only）から送信役を 1 回動かす。over は試験の差し込み口。 */
export async function drainTestMain(
  env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2), over: Partial<DrainIo> = {},
): Promise<void> {
  const globalDir = env.ISAC_GLOBAL_DIR || join(env.HOME ?? "", ".isac");
  await runDrain({
    env, fs: nodeConfigFs, originFs: nodeOriginFs, now: Date.now, clock: Date.now,
    fetch: createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS }), diag: () => {},
    sweepOnly: argv.includes("--sweep-only"), appendLog: (line) => appendUsageLog(globalDir, line), ...over,
  });
}
