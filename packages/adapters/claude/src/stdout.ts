// 標準出力への書き込み（Phase 3D Task 1）。閉じたパイプ（EPIPE）でも終了 0 にするため、書く前に error のリスナーを置く。

/**
 * text を書き、コールバックがエラー無しで終わったときだけ true。失敗しても投げず、未処理の error を残さない
 * （error はコールバックの後に出ることがあるので、リスナーは外さない）。
 */
export function writeStdout(stream: NodeJS.WritableStream, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    try {
      stream.on("error", () => finish(false));
      stream.write(text, (err?: Error | null) => finish(!err));
    } catch {
      finish(false);
    }
  });
}
