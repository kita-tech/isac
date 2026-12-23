// isac mcp serve --stdio の入口。実プロセスに結ぶだけで、起動と終了は server.ts が決める。
// 標準出力が読まれないままでもプロセスを残さないよう、終わったら必ず process.exit する。
import { serve } from "./server";

process.exit(await serve(process.argv.slice(2), {
  stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env,
  // 作業ディレクトリが消えていると例外になるので、serve の中で読ませる
  get cwd() { return process.cwd(); },
}));
