import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// 一覧自体からファイル名を受け取らない。必須の入口を欠く版やディレクトリ外への参照を防ぐ。
const paths = ["hook.mjs", "hook-body.mjs", "turn.mjs", "lock-holder.mjs", "sensitive-patterns.json"]
  .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const digest = /^[0-9a-f]{64}$/;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
type Entry = { path: string; sha256: string };
type Result = { ok: true; hash: string } | { ok: false; reason: "missing" | "extra" | "changed" | "format" };

function encode(inputDigest: string, files: Entry[]): string {
  return JSON.stringify({ format: 1, inputDigest, files }) + "\n";
}

/** 版の名前の元になる、改行を含む一覧を作る。 */
export function buildManifest(dir: string, inputDigest: string): string {
  if (!digest.test(inputDigest)) throw new Error("invalid input digest");
  return encode(inputDigest, paths.map(path => ({ path, sha256: sha(readFileSync(join(dir, path))) })));
}

/** 形式と全ファイルを照合し、成功時だけ一覧の SHA-256 を返す。 */
export function verifyManifest(dir: string, expectedDigest?: string): Result {
  try {
    const expected = [...paths, "manifest.json"];
    const actual = readdirSync(dir);
    if (expected.some(p => !actual.includes(p))) return { ok: false, reason: "missing" };
    if (actual.length !== expected.length) return { ok: false, reason: "extra" };
    if (expected.some(p => !lstatSync(join(dir, p)).isFile())) return { ok: false, reason: "format" };
    const bytes = readFileSync(join(dir, "manifest.json"));
    const { inputDigest, files } = JSON.parse(bytes.toString());
    if (typeof inputDigest !== "string" || !digest.test(inputDigest) || !Array.isArray(files)) {
      return { ok: false, reason: "format" };
    }
    const entries = paths.map((path, i) => ({ path, sha256: files[i]?.sha256 }));
    if (entries.some(e => typeof e.sha256 !== "string" || !digest.test(e.sha256)) ||
        !bytes.equals(Buffer.from(encode(inputDigest, entries)))) return { ok: false, reason: "format" };
    if (expectedDigest !== undefined && inputDigest !== expectedDigest) return { ok: false, reason: "changed" };
    if (entries.some(e => sha(readFileSync(join(dir, e.path))) !== e.sha256)) return { ok: false, reason: "changed" };
    return { ok: true, hash: sha(bytes) };
  } catch (error) {
    return { ok: false, reason: error instanceof SyntaxError || error instanceof TypeError ? "format" : "missing" };
  }
}
