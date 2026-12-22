import { lstatSync, unlinkSync } from "node:fs";
import { readControl } from "../../runtime/src/turn/control";
import { requireTurnVersion, runtimeRootSafe } from "../../runtime/src/turn/marker";
import { basename, dirname, join } from "node:path";
import { verifyManifest } from "./manifest";
import { parseTurnArgs, runTurnCli } from "./turn";
import { installSqliteWarningFilter } from "../../runtime/src/turn/lock";
import { peekSession, statePaths, writeFileAtomic } from "../../runtime/src/turn/store";
import { createMask } from "../../runtime/src/mask";
import { hookGlobalDir } from "../../adapters/claude/src/io";
import { CONNECT_TIMEOUT_MS } from "../../adapters/claude/src/identity";
import { createTransport } from "../../adapters/claude/src/transport";
import { writeStdout } from "../../adapters/claude/src/stdout";

installSqliteWarningFilter();

function configError() {
  process.exitCode = 2;
  process.stderr.write("isac memory - CONFIG 0ms\n");
  process.stdout.write(JSON.stringify({
    v: 1, ok: false, error: { code: "CONFIG", message: "配布版を確認できません", retryable: false },
  }) + "\n");
}

async function main() {
  const dir = import.meta.dirname;
  const manifest = verifyManifest(dir);
  const global = hookGlobalDir(process.env);
  if (!manifest.ok || manifest.hash !== basename(dir) || !global) return configError();
  if (!runtimeRootSafe(global) || readControl(global).kind !== "on") return configError();
  const argv = process.argv.slice(2);
  // 直接起動でも、別の会話のために jobs を作らない。入力後と鍵の中でも照合する。
  let ref: string | undefined;
  try { ref = parseTurnArgs(argv).session; } catch { /* 引数エラーは runTurnCli が返す */ }
  const job = join(global, "state/runtime/jobs", String(process.pid));
  try {
    if (ref) {
      const paths = statePaths(global);
      paths.versionHash = manifest.hash;
      requireTurnVersion(paths, ref);
      const session = peekSession(paths, ref);
      if (session.kind === "ok") requireTurnVersion(paths, ref, session.value);
    }
    const jobs = lstatSync(dirname(job), { throwIfNoEntry: false });
    if (jobs && !jobs.isDirectory()) return configError();
    const existing = lstatSync(job, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return configError();
    writeFileAtomic(job, manifest.hash + "\n");
  } catch { return configError(); }
  try {
    const result = await runTurnCli(argv, {
      stdin: process.stdin, cwd: process.cwd(), env: process.env, versionHash: manifest.hash,
      mask: createMask(join(dir, "sensitive-patterns.json")),
      fetch: createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS }),
    });
    process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
    if (await writeStdout(process.stdout, result.stdout)) await result.afterWrite?.();
  } finally {
    try { unlinkSync(job); } catch { /* 掃除では生きている PID だけを使う */ }
  }
}

await main();
