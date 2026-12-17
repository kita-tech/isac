import { basename, join } from "node:path";
import { verifyManifest } from "../../../cli/src/manifest";
import { installSqliteWarningFilter } from "../../../runtime/src/turn/lock";
import { readControl } from "../../../runtime/src/turn/control";
import { appendDiagnostic, appendUsageLog, runDrain } from "./drain";
import { runHook } from "./hook";
import { createMask } from "../../../runtime/src/mask";
import { createHookIo, hookGlobalDir } from "./io";
import { MAX_INPUT_BYTES, type ClaudeHookName } from "./input";
import { writeStdout } from "./stdout";

installSqliteWarningFilter();

async function main(argv: string[]) {
  const versionDir = import.meta.dirname;
  const manifest = verifyManifest(versionDir);
  const env = process.env;
  const self = argv[0] === "--self-test";
  if (!manifest.ok || (!self && manifest.hash !== basename(versionDir))) {
    process.exitCode = self ? 1 : 0;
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
  if (!global || readControl(global).kind !== "on") return;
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
  const io = createHookIo({ versionDir, env, argv, stdin: Buffer.concat(chunks) });
  await io.mask!("");
  if (argv[0] === "drain") {
    await runDrain({ ...io, sweepOnly: argv[1] === "--sweep-only", appendLog: line => appendUsageLog(global, line) });
  } else {
    const r = await runHook(argv[1] as ClaudeHookName, io);
    if (r.stdout && await writeStdout(process.stdout, r.stdout)) await r.afterWrite?.();
  }
}

await main(process.argv.slice(2));
