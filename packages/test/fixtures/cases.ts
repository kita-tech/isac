// 試験用: 表の全部の行を流し、落ちた行をまとめて 1 回で報告する（最初の 1 行で止めない）。
import assert from "node:assert/strict";

export async function eachCase(cases: [label: string, run: () => Promise<void> | void][]): Promise<void> {
  assert.ok(cases.length > 0, "行が無い");
  const failed: string[] = [];
  for (const [label, run] of cases) {
    try {
      await run();
    } catch (e) {
      // 差分の色と改行を詰めて 1 行にする
      failed.push(`${label}: ${String((e as Error).message ?? e).replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ").slice(0, 300)}`);
    }
  }
  assert.equal(failed.length, 0, `${failed.length}/${cases.length} 行が落ちた\n${failed.join("\n")}`);
}

/** p が ms のうちに決着しなければ失敗にする（決着しない Promise で試験の後片付けまで止めない）。 */
export async function settles<T>(p: Promise<T>, ms = 2000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(new Error(`${ms} ms で決着しない`)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
