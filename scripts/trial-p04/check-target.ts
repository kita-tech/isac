// serve.sh が毎回の起動の前に、サーバーと同じ環境で動かす。本番と同じ resolveConfig の結果を、setup.sh が決めた値と照らす。
// 違えば終了 2。標準エラーには外れた項目の名前だけを出す（URL・鍵・パスは出さない）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fsReader } from "../../packages/cli/src/io";
import { resolveConfig } from "../../packages/runtime/src/config";

/** 期待と違う項目の名前。 */
function mismatches(dir: string): string[] {
  try {
    const expected = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8"));
    const actual = resolveConfig(process.env, join(dir, "project"), fsReader);
    const pairs: Array<[string, unknown, unknown]> = [
      ["url", actual.baseUrl, expected.url],
      ["key", actual.apiKey, expected.key],
      ["project", actual.projectId, expected.project],
      ["source", actual.projectSource, "local"],
      ["global-dir", actual.globalDir, expected.globalDir],
    ];
    return pairs.filter(([, a, b]) => typeof b !== "string" || a !== b).map(([name]) => name);
  } catch {
    return ["config"];
  }
}

const wrong = mismatches(process.argv[2] ?? "");
if (wrong.length > 0) {
  console.error(`trial-p04 target: ${wrong.join(" ")}`);
  process.exitCode = 2;
}
