// isac memory --json の入口。標準入力の要求 1 件を execute に渡し、応答 1 件と改行を標準出力に書く。
// 標準エラーには `isac memory <op|-> <ok|CODE> <ms>ms` の 1 行だけ（鍵・本文・検索語を出さない）。
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";
import { createClient } from "../../client/src/client";
import { IsacError, exitCodeOf } from "../../client/src/errors";
import { validateRequest } from "../../runtime/src/validate";
import { resolveConfig } from "../../runtime/src/config";
import { maskText } from "../../runtime/src/filter";
import { execute, type RuntimeContext } from "../../runtime/src/execute";
import { LIMITS } from "../../runtime/src/limits";
import type { V1Response } from "../../runtime/src/types";
import { computeBuildHash } from "./buildhash";

declare const __ISAC_BUILD_HASH__: string | undefined;

type Agent = RuntimeContext["agent"];
const AGENTS: readonly Agent[] = ["cli", "claude-code", "codex"];
const OPS = ["find", "read", "save", "report"];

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

/** 引数を読む。--json（必須）と --agent <v> / --agent=<v>（任意・1 回）だけを受け付ける。 */
function parseArgs(argv: string[]): Agent {
  let json = false;
  let agent: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      if (json) throw invalid("--json が重なっています");
      json = true;
    } else if (a === "--agent" || a.startsWith("--agent=")) {
      if (agent !== null) throw invalid("--agent が重なっています");
      if (a === "--agent") {
        if (i + 1 >= argv.length) throw invalid("--agent の値がありません");
        agent = argv[++i];
      } else {
        agent = a.slice("--agent=".length);
      }
      if (!(AGENTS as readonly string[]).includes(agent)) throw invalid("--agent は cli・claude-code・codex のどれかです");
    } else {
      throw invalid("使える引数は --json と --agent だけです");
    }
  }
  if (!json) throw invalid("--json が必要です");
  return (agent ?? "cli") as Agent;
}

/** 標準入力を上限 + 1 バイトまで読む。超えたら読むのをやめて INVALID_INPUT。 */
async function readStdin(stdin: Readable): Promise<string> {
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

function realIsacDir(): string {
  const self = realpathSync(fileURLToPath(import.meta.url));
  return resolve(dirname(self), "..", "..");
}

const fsReader = {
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

/** 引数と標準入力から応答を作る。例外は投げない。 */
export async function runCli(argv: string[], io: CliIo): Promise<CliResult> {
  const t0 = Date.now();
  let op = "-";
  let res: V1Response;
  try {
    const agent = parseArgs(argv);
    const text = await readStdin(io.stdin);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("入力は JSON 1 件にしてください");
    }
    const rawOp = (raw as { op?: unknown } | null)?.op;
    if (typeof rawOp === "string" && OPS.includes(rawOp)) op = rawOp;

    // 入力の検査より先に生成物を確かめる（古い生成物の古い規則で INVALID_INPUT を返さず、再ビルドを案内するため）
    const isacDir = io.isacDir ?? realIsacDir();
    const expected = io.buildHash !== undefined ? io.buildHash : typeof __ISAC_BUILD_HASH__ === "string" ? __ISAC_BUILD_HASH__ : null;
    const actual = computeBuildHash(isacDir);
    if (!expected || actual !== expected) {
      throw new IsacError("CONFIG", `isac memory の生成物がソースと合いません。再ビルドしてください: cd ${isacDir}/packages && npm ci && npm run build`);
    }

    const request = validateRequest(raw);

    const cfg = resolveConfig(io.env, io.cwd, fsReader);
    const now = Date.now;
    const deadline = now() + LIMITS.timeoutMs;
    const client = createClient({
      baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, fetch: globalThis.fetch, deadline, now, actor: `agent:${agent}`,
    });
    const filterPath = join(isacDir, ".claude", "hooks", "sensitive-filter.sh");
    const ctx: RuntimeContext = {
      projectId: cfg.projectId,
      projectSource: cfg.projectSource,
      client,
      agent,
      writable: true,
      mask: (t) => maskText(t, { filterPath, timeoutMs: Math.max(1000, deadline - now()), env: io.env }),
    };
    res = await execute(ctx, request);
  } catch (e) {
    res = e instanceof IsacError
      ? { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } }
      : { v: 1, ok: false, error: { code: "INTERNAL", message: "内部エラーが発生しました", retryable: false } };
  }
  const status = res.ok ? "ok" : res.error.code;
  return {
    stdout: JSON.stringify(res) + "\n",
    stderr: `isac memory ${op} ${status} ${Date.now() - t0}ms\n`,
    exitCode: res.ok ? 0 : exitCodeOf(res.error.code),
  };
}

// 実プロセスに結ぶ
const result = await runCli(process.argv.slice(2), { stdin: process.stdin, env: process.env, cwd: process.cwd() });
process.stderr.write(result.stderr);
process.stdout.write(result.stdout);
process.exitCode = result.exitCode;
