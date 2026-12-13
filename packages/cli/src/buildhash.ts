// 生成物のハッシュ。scripts/build.mjs（ビルド時に埋める）と CLI（起動時に確かめる）が同じこの関数を使う。
// 対象: packages/{client,runtime,cli}/src の *.ts すべて・packages/package-lock.json・
// packages/package.json・packages/tsconfig.json・packages/scripts/build.mjs・
// 取り込む memory-service/src/core/{constants,py,text_match}.ts。
// ISAC のソースからの相対パス（/ 区切り）の順に並べ、各ファイルの「パス + NUL + 中身」を SHA-256 に流す。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC_DIRS = ["packages/client/src", "packages/runtime/src", "packages/cli/src"];
const FIXED = [
  "packages/package-lock.json",
  "packages/package.json",
  "packages/scripts/build.mjs",
  "packages/tsconfig.json",
  "memory-service/src/core/constants.ts",
  "memory-service/src/core/py.ts",
  "memory-service/src/core/text_match.ts",
];

function walkTs(isacDir: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(isacDir, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) walkTs(isacDir, r, out);
    else if (e.isFile() && e.name.endsWith(".ts")) out.push(r);
  }
}

/** ハッシュの対象のファイル（ISAC のソースからの相対パス、並べた順）。 */
export function buildHashFiles(isacDir: string): string[] {
  const files: string[] = [...FIXED];
  for (const d of SRC_DIRS) walkTs(isacDir, d, files);
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 対象のファイルの SHA-256（16 進）。ファイルやディレクトリが読めなければ null。 */
export function computeBuildHash(isacDir: string): string | null {
  try {
    const h = createHash("sha256");
    for (const rel of buildHashFiles(isacDir)) {
      h.update(rel, "utf8");
      h.update(Buffer.from([0]));
      h.update(readFileSync(join(isacDir, rel)));
    }
    return h.digest("hex");
  } catch {
    return null;
  }
}
