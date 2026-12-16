// 単発の CLI（main.ts）とターン付き CLI の試験用の入口（turn.ts）が共有する入出力の型と標準入力の読み取り。
import { lstatSync, readFileSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import type { ConfigFs } from "../../runtime/src/config";
import { IsacError } from "../../client/src/errors";
import { LIMITS } from "../../runtime/src/limits";

export type CliIo = {
  stdin: Readable;
  env: Record<string, string | undefined>;
  cwd: string;
  /** ISAC のソースのディレクトリ。省略時は dist/cli.mjs の実パスの 2 つ上。 */
  isacDir?: string;
  /** 生成物に埋めたハッシュ。省略時は __ISAC_BUILD_HASH__。 */
  buildHash?: string | null;
};
export type CliResult = { stdout: string; stderr: string; exitCode: number };

const invalid = (msg: string) => new IsacError("INVALID_INPUT", msg);

/** 標準入力を上限 + 1 バイトまで読む。超えたら読むのをやめて INVALID_INPUT。 */
export async function readStdin(stdin: Readable): Promise<string> {
  const limit = LIMITS.stdinBytes;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    chunks.push(b);
    total += b.length;
    if (total > limit) {
      stdin.destroy();
      throw invalid("入力が大きすぎます（1 MiB まで）");
    }
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw invalid("入力が UTF-8 ではありません");
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.trim() === "") throw invalid("入力が空です");
  return text;
}

/** 本物のファイルシステムの ConfigFs（exists はリンクをたどらない。runtime/src/config.ts の取り決め）。 */
export const fsReader: ConfigFs = {
  exists(p: string): boolean {
    try {
      lstatSync(p);
      return true;
    } catch (e) {
      const c = (e as { code?: unknown }).code;
      // 無いと確かめられたときだけ false。権限などで確かめられないときは「ある」として止める
      return !(c === "ENOENT" || c === "ENOTDIR");
    }
  },
  isFile(p: string): boolean {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  readFile(p: string): string | null {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
};
