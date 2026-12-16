// 要約の登録（.claude/hooks/on-auto-summary.sh）を隔離して動かす（Phase 3D Task 8）。
// 本物のシェルは隣の本物の auto-summary-worker.py を優先して起こすので、一時 HOME だけでは隔離できない。
// シェルだけを一時ディレクトリへコピーし、その隣と $ISAC_GLOBAL_DIR/hooks の両方に、引数を記録するだけの偽のワーカーを置く。
// リポジトリの中のシェルは直接起動しない。
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** リポジトリの根（dist-test/*.mjs から 2 つ上）。 */
const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const REAL_SUMMARY_SHELL = join(REPO, ".claude", "hooks", "on-auto-summary.sh");
export const REAL_SUMMARY_WORKER = join(REPO, ".claude", "hooks", "auto-summary-worker.py");
/** 子のグループが終わるまでの待ちの上限。 */
const GROUP_WAIT_MS = 10_000;

/** 偽のワーカーが残す 1 行（自分のパスと、受けた引数）。 */
export type WorkerRecord = { file: string; argv: string[] };

export type SummaryShell = {
  /** コピーしたシェル */
  script: string;
  /** 偽のワーカー（隣と global） */
  workers: [string, string];
  /** ワーカーの起動の記録（すべて） */
  records(): WorkerRecord[];
  /** シェルを 1 回起こし、裏のワーカーが終わるまで待つ。標準入出力・終了値を返す */
  run(event: string, input: unknown, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string }>;
};

const fakeWorker = (log: string): string => `#!/usr/bin/env python3
# 試験用の偽のワーカー: 引数を記録するだけ
import json, sys
with open(${JSON.stringify(log)}, "a", encoding="utf-8") as f:
    f.write(json.dumps({"file": sys.argv[0], "argv": sys.argv[1:]}, ensure_ascii=False) + "\\n")
`;

/** プロセスグループが空になるまで待つ（nohup の子は同じグループに残る）。 */
async function groupGone(pgid: number): Promise<void> {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`不正なプロセスグループ: ${pgid}`);
  const end = Date.now() + GROUP_WAIT_MS;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    if (Date.now() >= end) {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* 終わっている */ }
      throw new Error("要約の登録の子が終わらない");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** root の下にコピーと偽のワーカーを用意する。 */
export function createSummaryShell(root: string, globalDir: string): SummaryShell {
  const hooks = join(root, "summary-hooks");
  const log = join(root, "summary-worker.log");
  mkdirSync(hooks, { recursive: true });
  mkdirSync(join(globalDir, "hooks"), { recursive: true });
  const script = join(hooks, "on-auto-summary.sh");
  copyFileSync(REAL_SUMMARY_SHELL, script);
  const workers: [string, string] = [join(hooks, "auto-summary-worker.py"), join(globalDir, "hooks", "auto-summary-worker.py")];
  for (const w of workers) writeFileSync(w, fakeWorker(log), { mode: 0o700 });
  return {
    script,
    workers,
    records() {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as WorkerRecord);
    },
    async run(event, input, env) {
      const child = spawn("bash", [script, event], { detached: true, env, stdio: ["pipe", "pipe", "ignore"] });
      let stdout = "";
      child.stdout.on("data", (b: Buffer) => { stdout += b.toString("utf8"); });
      child.stdin.on("error", () => { /* 読まずに終わるシェル（ワーカーの中）の EPIPE */ });
      child.stdin.end(JSON.stringify(input));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (c) => resolve(c));
      });
      await groupGone(child.pid ?? 0);
      return { code, stdout };
    },
  };
}
