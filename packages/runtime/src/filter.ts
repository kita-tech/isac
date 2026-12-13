// 機密情報のマスク。sensitive-filter.sh を子プロセスで呼び、本文は標準入力で渡す
// （argv はプロセス一覧に見え、長さにも限りがあるため使わない）。
// どの失敗も FILTER_FAILED にし、マスクしていない本文を返さない。
import { spawn } from "node:child_process";
import { IsacError } from "../../client/src/errors";

export type MaskOpts = {
  filterPath: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
};

function fail(reason: string): IsacError {
  // 本文・マスク後の文字列・フィルターの標準エラーはメッセージに入れない。
  return new IsacError("FILTER_FAILED", `機密情報のマスクに失敗しました（${reason}）`);
}

/** text をマスクして返す。失敗は FILTER_FAILED。末尾の改行は元のまま保つ。 */
export function maskText(text: string, opts: MaskOpts): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    let child;
    try {
      child = spawn("bash", [opts.filterPath], {
        env: opts.env ?? process.env,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      reject(fail("起動できません"));
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(() => reject(fail("時間切れ")));
    }, opts.timeoutMs);

    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", () => done(() => reject(fail("起動できません"))));
    child.stdin.on("error", () => {
      // 子が先に終わったときの EPIPE。結果は close で判定する。
    });
    child.on("close", (code) => {
      done(() => {
        if (code !== 0) return reject(fail("異常終了"));
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return reject(fail("応答が JSON ではありません"));
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return reject(fail("応答の形が不正です"));
        }
        const r = parsed as Record<string, unknown>;
        if (typeof r.filtered !== "string") return reject(fail("filtered が不正です"));
        if (typeof r.masking_error !== "boolean") return reject(fail("masking_error が不正です"));
        if (r.masking_error) return reject(fail("マスクを完了できませんでした"));
        if (/\S/.test(text) && !/\S/.test(r.filtered)) return reject(fail("結果が空です"));
        // フィルターは $(cat) で末尾の改行を落とすので、元の改行の連なりを戻す。
        const trail = /\n+$/.exec(text)?.[0] ?? "";
        resolve(trail && !r.filtered.endsWith("\n") ? r.filtered + trail : r.filtered);
      });
    });
    child.stdin.end(text);
  });
}
