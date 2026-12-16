// tests/test_agent_drain.py が束ねて別プロセスで起動する、送信役の入口（配布しない）。診断は標準エラーに出す。
import { drainTestMain } from "./drain-test-main";

await drainTestMain(process.env, process.argv.slice(2), {
  diag: (d) => { process.stderr.write(`${d.op} ${d.reason} ${d.count}\n`); },
});
