// dist/cli.mjs と dist/init.mjs を作る。ソースとロックファイルのハッシュを __ISAC_BUILD_HASH__ に埋める
// （計算は cli/src/buildhash.ts の 1 か所。CLI が起動時に同じ関数で確かめる）。
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isacDir = resolve(pkgDir, "..");

// buildhash.ts を esbuild で JS にしてから読み込む（Node の型の取り除きに頼らない）
const hashMod = await build({
  entryPoints: [resolve(pkgDir, "cli/src/buildhash.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "warning",
});
const { computeBuildHash } = await import(
  "data:text/javascript;base64," + Buffer.from(hashMod.outputFiles[0].text).toString("base64")
);
const hash = computeBuildHash(isacDir);
if (!hash) throw new Error("build hash: 対象のファイルを読めません");

await build({
  entryPoints: [resolve(pkgDir, "cli/src/main.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: resolve(pkgDir, "dist/cli.mjs"),
  define: { __ISAC_BUILD_HASH__: JSON.stringify(hash) },
  logLevel: "warning",
});

// isac init の Node 側（AGENTS.md の区画）。雛形の Markdown を文字列として取り込む
await build({
  entryPoints: [resolve(pkgDir, "init/src/main.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: resolve(pkgDir, "dist/init.mjs"),
  define: { __ISAC_BUILD_HASH__: JSON.stringify(hash) },
  loader: { ".md": "text" },
  logLevel: "warning",
});
