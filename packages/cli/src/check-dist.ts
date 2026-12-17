// 配置前にだけソースを読む。検査役自体と配布物の入力も同じ版であることを確かめる。
import { join } from "node:path";
import { computeBuildHash } from "./buildhash";
import { verifyManifest } from "./manifest";

declare const __ISAC_BUILD_HASH__: string;

function check(): number {
  const hash = process.argv.length === 3 && process.argv[2] && computeBuildHash(process.argv[2]);
  if (!hash) return 2;
  const dir = join(import.meta.dirname, "runtime");
  const result = verifyManifest(dir, hash);
  if (!result.ok) return result.reason === "missing" ? 2 : 3;
  return hash === __ISAC_BUILD_HASH__ ? 0 : 3;
}

const status = check();
console.log(status === 0 ? "current" : status === 3 ? "stale" : "unreadable");
process.exitCode = status;
