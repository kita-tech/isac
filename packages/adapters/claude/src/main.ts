import { basename, join } from "node:path";
import { verifyManifest } from "../../../cli/src/manifest";
import { installSqliteWarningFilter } from "../../../runtime/src/turn/lock";
import { controlCheck } from "../../../runtime/src/turn/control";
import { appendDiagnostic, appendUsageLog, runDrain } from "./drain";
import { runHook } from "./hook";
import { createMask } from "../../../runtime/src/mask";
import { createHookIo, hookGlobalDir } from "./io";
import { MAX_INPUT_BYTES, type ClaudeHookName } from "./input";
import { writeStdout } from "./stdout";

import { diagnose, lockCount, recoverIdentity, recoverPrincipalIndex, recoverSalt, recoverSession, recoveryId } from "../../../runtime/src/turn/diagnose";
import { statePaths } from "../../../runtime/src/turn/store";

installSqliteWarningFilter();

async function maintenance(global: string, args: string[]) {
  const paths = statePaths(global);
  const [command, option, id] = args;
  if (command === "diagnose" && args.length === 1) {
    console.log("locks", lockCount(paths));
    for (const finding of diagnose(paths, Date.now())) {
      const short = finding.id.slice(0, 12);
      let next = "新しい会話を始める";
      switch (finding.code) {
        case "both-origins": case "origin-unusable": case "route-lost":
          next = "isac runtime recover --session " + short; break;
        case "principal-corrupt": next = "isac runtime recover --principal " + short; break;
        case "salt-invalid": next = "isac runtime recover --salt（既存の会話は DENIED）"; break;
      }
      console.log(finding.code, short, next);
    }
    return;
  }
  if (command !== "recover") throw new Error();
  if (option === "--session" && args.length === 3) return recoverSession(paths, recoveryId(paths, "session", id));
  if (option === "--principal" && args.length === 3) return recoverPrincipalIndex(paths, recoveryId(paths, "principal", id));
  if (option === "--identity" && args.length === 2) return recoverIdentity(paths);
  if (option === "--salt" && args.length === 2) {
    console.error("塩を作り直すと既存の会話は DENIED になります");
    return recoverSalt(paths);
  }
  throw new Error();
}

async function main(argv: string[]) {
  const versionDir = import.meta.dirname;
  const manifest = verifyManifest(versionDir);
  const env = process.env;
  const admin = argv[0] === "diagnose" || argv[0] === "recover";
  const self = argv[0] === "--self-test";
  if (!manifest.ok || (!self && manifest.hash !== basename(versionDir))) {
    process.exitCode = self ? 1 : admin ? 2 : 0;
    return;
  }
  if (self) {
    if (argv.length !== 1) { process.exitCode = 1; return; }
    await createMask(join(versionDir, "sensitive-patterns.json"))("");
    const { DatabaseSync } = await import("node:sqlite");
    new DatabaseSync(":memory:").close();
    return;
  }
  const global = hookGlobalDir(env);
  if (admin) {
    try {
      if (!global) throw new Error();
      await maintenance(global, argv);
    } catch {
      console.error("診断または復旧に失敗しました。引数・対象の状態・競合を確認してください");
      process.exitCode = 2;
    }
    return;
  }
  if (!global) return;
  const allowed = controlCheck(env, manifest.hash);
  if (!allowed()) return;
  const chunks: Buffer[] = [];
  if (argv[0] === "claude" && argv.length === 2) {
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > MAX_INPUT_BYTES) {
        if (argv[1] === "PostToolUse" && env.ISAC_AUTO_SUMMARY_WORKER !== "1") {
          appendDiagnostic(global, { op: "edit", reason: "INPUT_TOO_LARGE", count: 1 });
        }
        return;
      }
      chunks.push(chunk);
    }
  } else if (!(argv[0] === "drain" && (argv.length === 1 || (argv.length === 2 && argv[1] === "--sweep-only")))) return;
  const io = createHookIo({ allowed, versionDir, env, argv, stdin: Buffer.concat(chunks) });
  await io.mask!("");
  if (!allowed()) return;
  if (argv[0] === "drain") {
    await runDrain({ ...io, sweepOnly: argv[1] === "--sweep-only", appendLog: line => appendUsageLog(global, line) });
  } else {
    const r = await runHook(argv[1] as ClaudeHookName, io);
    if (r.stdout && allowed() && await writeStdout(process.stdout, r.stdout)) await r.afterWrite?.();
  }
}

await main(process.argv.slice(2));
