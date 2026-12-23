// isac mcp の引数。serve --stdio [--project-dir <絶対パス>] だけを受け付ける。
import { isAbsolute } from "node:path";
import { IsacError } from "../../client/src/errors";

export type ServeArgs = { projectDir: string | null };

const invalid = (msg: string) => new IsacError("INVALID_INPUT", msg);

/** 引数を読む。知らない引数・重複・相対パスは INVALID_INPUT（値は文に入れない）。 */
export function parseServeArgs(argv: string[]): ServeArgs {
  if (argv[0] !== "serve") throw invalid("serve が必要です");
  let stdio = false;
  let projectDir: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--stdio") {
      if (stdio) throw invalid("--stdio が重なっています");
      stdio = true;
    } else if (a === "--project-dir" || a.startsWith("--project-dir=")) {
      if (projectDir !== null) throw invalid("--project-dir が重なっています");
      const value = a === "--project-dir" ? argv[++i] : a.slice("--project-dir=".length);
      if (!value || !isAbsolute(value)) throw invalid("--project-dir には絶対パスが必要です");
      projectDir = value;
    } else {
      throw invalid("使える引数は --stdio と --project-dir だけです");
    }
  }
  if (!stdio) throw invalid("--stdio が必要です");
  return { projectDir };
}
