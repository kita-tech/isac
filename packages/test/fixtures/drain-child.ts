// Hook が記録した裏の起動を、本物の送信役（drainTestMain → runDrain）で 1 回動かす（Phase 3D Task 6・7 の結合試験）。
// 引数は本物の backgroundCommand から作るので、起動の種類と --sweep-only の対応も通る。通信は呼び出し側の偽の fetch だけ。
import { join } from "node:path";
import { backgroundCommand, type BackgroundKind } from "../../adapters/claude/src/spawn";
import type { UsageTurnBody } from "../../runtime/src/turn/usage";
import { drainTestMain } from "./drain-test-main";
import { json, type StubRequest } from "./memory-stub";

/** /usage/report を全件受理する（memory-stub の既定は未対応）。ほかの要求は undefined（既定の応答）。 */
export function acceptUsage(q: StubRequest): Response | undefined {
  if (q.path !== "/usage/report") return undefined;
  const { turns } = q.body as { turns: UsageTurnBody[] };
  return json({ results: turns.map((t) => ({ turn: t.turn, session_id: t.session_id, result: "accepted" })) });
}

/** 記録した起動（usage・usage-sweep）の引数で送信役を動かす。 */
export async function runSpawnedDrain(
  kind: string, w: { env: NodeJS.ProcessEnv; dir: string; gd: string; t: number; stub: { fetch: typeof fetch } },
): Promise<void> {
  const { args } = backgroundCommand(kind as BackgroundKind, { execPath: process.execPath, drainEntry: "drain.mjs", globalDir: w.gd });
  await drainTestMain({ ...w.env, ISAC_BACKUP_DIR: join(w.dir, "backups") }, args.slice(1), { now: () => w.t, fetch: w.stub.fetch });
}
