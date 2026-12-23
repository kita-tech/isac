// 生成物のハッシュ。scripts/build.mjs（ビルド時に埋める）と CLI（起動時に確かめる）が同じこの関数を使う。
// 対象: packages/{client,runtime,cli,init,mcp-server}/src・packages/adapters/claude/src の *.ts すべて・templates/agents の *.md・packages/package-lock.json・
// packages/adapters/claude/entry の *.mjs・.claude/hooks/sensitive-patterns.json・
// packages/package.json・packages/tsconfig.json・packages/scripts/build.mjs・
// 取り込む memory-service/src/core/{constants,py,text_match}.ts・
// 取り込む docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json・
// MCP のツールの入力の元になる同じ設計の interfaces/request.schema.json。
// node_modules はどの階層でも読まない（mcp.mjs に束ねる SDK などの版は package-lock.json で見る）。
// ISAC のソースからの相対パス（/ 区切り）の順に並べ、各ファイルの「パス + NUL + 中身」を SHA-256 に流す。
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// ディレクトリと拡張子の組（下の階層も見る）。
const SRC_DIRS: Array<[string, string]> = [
  ["packages/client/src", ".ts"],
  ["packages/runtime/src", ".ts"],
  ["packages/cli/src", ".ts"],
  ["packages/init/src", ".ts"],
  ["packages/adapters/claude/src", ".ts"],
  ["packages/adapters/claude/entry", ".mjs"],
  ["packages/mcp-server/src", ".ts"],
  ["templates/agents", ".md"],
];
const FIXED = [
  ".claude/hooks/sensitive-patterns.json",
  "packages/package-lock.json",
  "packages/package.json",
  "packages/scripts/build.mjs",
  "packages/tsconfig.json",
  "memory-service/src/core/constants.ts",
  "memory-service/src/core/py.ts",
  "memory-service/src/core/text_match.ts",
  "docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json",
  "docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/request.schema.json",
];

function walk(isacDir: string, rel: string, ext: string, out: string[]): void {
  for (const e of readdirSync(join(isacDir, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(isacDir, r, ext, out);
    } else if (e.isFile() && e.name.endsWith(ext)) out.push(r);
  }
}

/** ハッシュの対象のファイル（ISAC のソースからの相対パス、並べた順）。 */
export function buildHashFiles(isacDir: string): string[] {
  const files: string[] = [...FIXED];
  for (const [d, ext] of SRC_DIRS) walk(isacDir, d, ext, files);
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
