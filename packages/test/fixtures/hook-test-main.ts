// 試験用の Hook の入口（Phase 3C Task 13。配布しない。build.mjs の生成物にも入れない）。
// `node <束ねた入口> claude <Event>` で起動し、標準入力から Hook の入力を読み、runHook の標準出力だけを書いて終了 0 で終わる。
// 標準出力に書けたときだけ afterWrite を呼ぶ（呼んだことは afterWriteFile に 1 行残す）。
// 試験用の値は環境変数 ISAC_HOOK_TEST_CONFIG が指す JSON（hook-test-io.ts の HookTestConfig）から読む。無ければ何もしない。
// timesFile には、プロセスの開始から run の入口まで（preRunMs。標準入力の読み取りを含む）と run の時間（runMs）を書く
// （HOOK_DEADLINE_MS は run の入口から数えるので、開始から入口までが予算の残りに収まるかを試験と計測が見る）。
// 終了は明示の process.exit にしない（片付け忘れのタイマー・ソケットがあれば終われないことを、試験の「出力から終了まで」で見る）。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { runHook } from "../../adapters/claude/src/hook";
import { MAX_INPUT_BYTES, type ClaudeHookName } from "../../adapters/claude/src/input";
import { writeStdout } from "../../adapters/claude/src/stdout";
import { createTestHookIo, type HookTestConfig } from "./hook-test-io";

const EVENTS: readonly string[] = ["SessionStart", "UserPromptSubmit", "Stop", "PostToolUse", "PreCompact", "SessionEnd"];

/** 標準入力を上限 + 1 バイトまで読む（超えた入力は parseHookInput が断る）。 */
async function readInput(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(b);
    total += b.length;
    if (total > MAX_INPUT_BYTES) {
      process.stdin.destroy();
      break;
    }
  }
  return Buffer.concat(chunks);
}

async function main(): Promise<void> {
  const [agent, event] = process.argv.slice(2);
  if (agent !== "claude" || event === undefined || !EVENTS.includes(event)) return;
  const configFile = process.env.ISAC_HOOK_TEST_CONFIG;
  if (configFile === undefined || configFile === "") return;
  const config = JSON.parse(readFileSync(configFile, "utf8")) as HookTestConfig;
  const stdin = await readInput();
  const preRunMs = performance.now();
  const io = createTestHookIo({ config, env: process.env, stdin: new Uint8Array(stdin) });
  const r = await runHook(event as ClaudeHookName, io);
  const runMs = performance.now() - preRunMs;
  if (config.timesFile !== null) {
    try { writeFileSync(config.timesFile, JSON.stringify({ preRunMs, runMs }), { mode: 0o600 }); } catch { /* 書けなくてよい */ }
  }
  if (r.stdout === "" || !(await writeStdout(process.stdout, r.stdout)) || r.afterWrite === undefined) return;
  if (config.afterWriteFile) appendFileSync(config.afterWriteFile, "afterWrite\n", { mode: 0o600 });
  await r.afterWrite();
}

main().catch(() => { /* どの失敗でも終了 0・出力なし */ }).finally(() => { process.exitCode = 0; });
