import { join } from "node:path";
import { verifyManifest } from "../../../cli/src/manifest";
import { createMask } from "../../../runtime/src/mask";
import { installSqliteWarningFilter } from "../../../runtime/src/turn/lock";

installSqliteWarningFilter();

// Task 6 で通常の Hook と drain を接続する。配置前の検査では状態も通信も使わない。
if (process.argv[2] === "--self-test") {
  const dir = import.meta.dirname;
  if (!verifyManifest(dir).ok) {
    process.exitCode = 1;
  } else {
    const { DatabaseSync } = await import("node:sqlite");
    new DatabaseSync(":memory:").close();
    await createMask(join(dir, "sensitive-patterns.json"))("");
  }
}
