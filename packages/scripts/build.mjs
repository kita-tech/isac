// Task 7 で中身を足す。いまは esbuild で 1 本にまとめるだけ。
import { build } from "esbuild";

await build({
  entryPoints: ["cli/src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: "dist/cli.mjs",
  logLevel: "warning",
});
