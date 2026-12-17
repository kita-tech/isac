import { installSqliteWarningFilter } from "../../runtime/src/turn/lock";
import type { V1Response } from "../../runtime/src/types";

installSqliteWarningFilter();
// Task 7 で経路と制御の照合を経て runTurnCli に接続するまで、要求を処理しない。
const response: V1Response = {
  v: 1, ok: false,
  error: { code: "UNSUPPORTED", message: "配布版はまだ使えません", retryable: false },
};
process.stdout.write(JSON.stringify(response) + "\n");
process.exitCode = 2;
