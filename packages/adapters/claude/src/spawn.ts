// 裏の起動（Phase 3D）。送信役（usage・巡回だけの usage-sweep）とバックアップの起動先を決め、Hook から切り離して起こす。
// 引数に入れるのは入口・道具のパスと固定の指定だけ（鍵・本文・セッションの参照は入れない。子は環境と状態から読み直す）。
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

/** 裏で起こす処理。usage-sweep は巡回だけの送信役（HTTP 0 回）。 */
export type BackgroundKind = "usage" | "usage-sweep" | "backup";

/** 起こす処理ごとの起動先と引数。 */
export function backgroundCommand(
  kind: BackgroundKind, o: { execPath: string; drainEntry: string; globalDir: string },
): { file: string; args: string[] } {
  switch (kind) {
    case "usage": return { file: o.execPath, args: [o.drainEntry, "drain"] };
    case "usage-sweep": return { file: o.execPath, args: [o.drainEntry, "drain", "--sweep-only"] };
    case "backup":
      return { file: "python3", args: [join(o.globalDir, "hooks", "memory-backup.py"), "--if-older-than-hours", "24", "--quiet"] };
  }
}

/**
 * 子を別のプロセスグループで、標準入出力を切り離して起こし、待たない。
 * 起動の失敗（起動先や作業場所が無いなど）は捨てる。呼び出し側の結果は変えない。
 */
export function spawnDetached(cmd: { file: string; args: string[] }, o: { env: NodeJS.ProcessEnv; cwd: string }): void {
  try {
    const child = spawn(cmd.file, cmd.args, { cwd: o.cwd, env: o.env, detached: true, shell: false, stdio: "ignore" });
    child.on("error", () => { /* 起動の失敗は結果を変えない */ });
    child.unref();
  } catch { /* 同期で投げる起動の失敗（不正な値）も同じ */ }
}

/**
 * Hook から裏の処理を起こす。子の作業場所は globalDir なので、相対指定のままだと子は globalDir/globalDir を見る。
 * 親の作業場所で絶対にしてから、引数・作業場所・子の環境の ISAC_GLOBAL_DIR に同じ値を渡す。
 */
export function launchBackground(
  kind: BackgroundKind, o: { execPath: string; drainEntry: string; globalDir: string; env: NodeJS.ProcessEnv; allowed?: () => boolean },
): void {
  const globalDir = resolve(o.globalDir);
  if (o.allowed?.() === false) return;
  spawnDetached(backgroundCommand(kind, { execPath: o.execPath, drainEntry: o.drainEntry, globalDir }), {
    env: { ...o.env, ISAC_GLOBAL_DIR: globalDir }, cwd: globalDir,
  });
}
