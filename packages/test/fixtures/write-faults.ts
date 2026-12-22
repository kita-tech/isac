// 試験用: fs.writeSync の短い書き込み・進まない書き込み・書き込みの失敗を模す（syncBuiltinESMExports で
// "node:fs" の名前付きの取り込みにも効かせる）。対象は isTarget が真を返した最初の書き込みの記述子だけで、
// その記述子への書き込みに steps を 1 つずつ当てる（使い切ったら素通し）。終わったら必ず元に戻す。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** short: 前半（半分）だけ書く / pass: 全部書く / zero: 何も書かず 0 を返す / efbig: EFBIG を投げる */
export type WriteStep = "short" | "pass" | "zero" | "efbig";
export type WriteFaultLog = { targeted: number; steps: WriteStep[] };

/** 発言の世代の記録（boundary.ts）への書き込みだけを狙う。 */
export const boundaryJson = (b: Buffer): boolean => b.subarray(0, 19).toString() === '{"v":1,"promptGen":';

/**
 * 状態の JSON（{"v":1 で始まる）への書き込みだけを狙う。発言の世代の記録は、どの発言でも最初に書くので含めない
 * （含めると、狙いの経路・セッション・記録の書き込みより先に障害を使ってしまう）。
 */
export const stateJson = (b: Buffer): boolean => b.subarray(0, 6).toString() === '{"v":1' && !boundaryJson(b);

export async function withWriteFaults<T>(
  steps: WriteStep[], fn: () => T | Promise<T>, isTarget: (b: Buffer) => boolean = stateJson,
): Promise<{ log: WriteFaultLog; value?: T; error?: unknown }> {
  const origWrite = fs.writeSync;
  const origClose = fs.closeSync;
  const targets = new Set<number>();
  const log: WriteFaultLog = { targeted: 0, steps: [] };
  let i = 0;
  const view = (data: unknown, args: unknown[]): Buffer => {
    if (typeof data === "string") return Buffer.from(data, typeof args[1] === "string" ? (args[1] as BufferEncoding) : "utf8");
    const b = Buffer.isBuffer(data) ? data : Buffer.from((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
    const off = typeof args[0] === "number" ? args[0] : 0;
    const len = typeof args[1] === "number" ? args[1] : b.length - off;
    return b.subarray(off, off + len);
  };
  (fs as { writeSync: unknown }).writeSync = function (fd: number, data: unknown, ...args: unknown[]): number {
    const v = view(data, args);
    if (!targets.has(fd) && isTarget(v)) targets.add(fd);
    if (!targets.has(fd)) return (origWrite as (...a: unknown[]) => number)(fd, data, ...args);
    log.targeted++;
    const step = steps[i++] ?? "pass";
    log.steps.push(step);
    if (step === "zero") return 0;
    if (step === "efbig") throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
    if (step === "short") {
      if (v.length < 2) throw new Error("試験の前提: 短い書き込みには 2 バイト以上が要る");
      return origWrite(fd, v, 0, Math.floor(v.length / 2));
    }
    return origWrite(fd, v, 0, v.length);
  };
  (fs as { closeSync: unknown }).closeSync = function (fd: number): void {
    targets.delete(fd);
    origClose(fd);
  };
  syncBuiltinESMExports();
  try {
    return { log, value: await fn() };
  } catch (error) {
    return { log, error };
  } finally {
    (fs as { writeSync: unknown }).writeSync = origWrite;
    (fs as { closeSync: unknown }).closeSync = origClose;
    syncBuiltinESMExports();
  }
}
