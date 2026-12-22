// 全入口の実際の入力を、CLI と配置前の検査が共用するハッシュの対象と照合する。
import { build } from "esbuild";
import { copyFileSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const dist = resolve(root, "packages/dist");
const runtime = resolve(dist, "runtime");
const common = {
  absWorkingDir: root, bundle: true, platform: "node", format: "esm",
  metafile: true, write: false, logLevel: "warning", loader: { ".md": "text" },
};

// Node の型の取り除きに頼らず、ビルド用の関数も同じ条件で束ねる。
const helpers = await build({
  ...common, stdin: {
    contents: 'export * from "./buildhash"; export * from "./manifest";',
    resolveDir: resolve(root, "packages/cli/src"),
  },
});
const { buildHashFiles, computeBuildHash, buildManifest, verifyManifest } = await import(
  "data:text/javascript;base64," + Buffer.from(helpers.outputFiles[0].contents).toString("base64")
);
const inputs = new Set(buildHashFiles(root));
const hash = computeBuildHash(root);
if (!hash) throw new Error("build hash: 対象のファイルを読めません");

const output = {
  outdir: "packages/dist", outExtension: { ".js": ".mjs" },
  define: { __ISAC_BUILD_HASH__: JSON.stringify(hash) },
};
const result = await build({
  ...common,
  entryPoints: {
    cli: "packages/cli/src/main.ts",
    init: "packages/init/src/main.ts",
    check: "packages/cli/src/check-dist.ts",
    "runtime/hook-body": "packages/adapters/claude/src/main.ts",
    "runtime/lock-holder": "packages/adapters/claude/src/lock-holder.ts",
    "runtime/turn": "packages/cli/src/turn-main.ts",
  },
  ...output,
});
// node_modules を束ねてよいのは mcp だけ。ほかの生成物に SDK が混ざらないよう、別に束ねて別に照合する。
const mcp = await build({ ...common, entryPoints: { mcp: "packages/mcp-server/src/main.ts" }, ...output });
const mcpPackages = ["@modelcontextprotocol/server", "@modelcontextprotocol/core", "zod", "@opentelemetry/api"];
/** パスの最後の node_modules/ の後ろが、許可したパッケージか（リンク先がソースの外でも、入れ子でも判定できる）。 */
function allowedForMcp(path) {
  const [, ...rest] = path.split(/(?:^|\/)node_modules\//);
  return rest.length > 0 && mcpPackages.some((name) => rest.at(-1).startsWith(name + "/"));
}
const copied = {
  "hook.mjs": "packages/adapters/claude/entry/hook.mjs",
  "sensitive-patterns.json": ".claude/hooks/sensitive-patterns.json",
};
for (const path of [...Object.keys(helpers.metafile.inputs), ...Object.keys(result.metafile.inputs), ...Object.values(copied)]) {
  if (path !== "<stdin>" && !inputs.has(path)) throw new Error("build hash: 未登録の入力 " + path);
}
for (const path of Object.keys(mcp.metafile.inputs)) {
  if (!inputs.has(path) && !allowedForMcp(path)) throw new Error("build hash: 未登録の入力 " + path);
}
// 入力の照合が済んでから、配布専用の runtime だけを作り直す。
// dist がリンクなら、その先の runtime を消す前に止める。
const parent = lstatSync(dist, { throwIfNoEntry: false });
if (!parent) mkdirSync(dist);
else if (!parent.isDirectory()) throw new Error("packages/dist が実ディレクトリではありません");
rmSync(runtime, { recursive: true, force: true });
mkdirSync(runtime);
for (const file of [...result.outputFiles, ...mcp.outputFiles]) {
  // dist 直下の既存の出力もリンク先を上書きしない。
  rmSync(file.path, { force: true });
  writeFileSync(file.path, file.contents, { flag: "wx" });
}
for (const [name, path] of Object.entries(copied)) copyFileSync(resolve(root, path), resolve(runtime, name));
writeFileSync(resolve(runtime, "manifest.json"), buildManifest(runtime, hash));
if (!verifyManifest(runtime).ok) throw new Error("配布物の照合に失敗しました");
