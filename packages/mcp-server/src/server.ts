// isac mcp serve の本体。設定と本人を固定してから、SDK・ツール・関門をつなぐ。終わるまで待って終了値を返す。
// 標準エラーには「isac mcp <操作> <ok|コード> <ms>ms」と起動の失敗の行だけを出す（検索語・本文・ID・鍵・URL・パスを出さない）。
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ProtocolError, Server, type StandardSchemaV1 } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { computeBuildHash } from "../../cli/src/buildhash";
import { fsReader } from "../../cli/src/io";
import { createClient } from "../../client/src/client";
import { IsacError, exitCodeOf } from "../../client/src/errors";
import { createMask } from "../../runtime/src/mask";
import { parseServeArgs } from "./args";
import { fetchPrincipal, loadLocal, resolveProjectDir, type Env, type Fixed } from "./connection";
import { ackWritable, ConnectionGate, type CloseReason } from "./gate";
import { createMcpFetch } from "./http";
import { Limiter } from "./limiter";
import { PresentedIds } from "./presented";
import { createTools, toolDefinitions, type ToolDeps, type ToolName } from "./tools";

declare const __ISAC_BUILD_HASH__: string | undefined;

export type ServeIo = {
  stdin: Readable; stdout: Writable; stderr: Writable; env: Env; cwd: string;
  /** ISAC のソースのディレクトリ。省略時は dist/mcp.mjs の実パスの 2 つ上。 */
  isacDir?: string;
  /** 生成物に埋めたハッシュ。省略時は __ISAC_BUILD_HASH__。 */
  buildHash?: string | null;
};
const OPS = { memory_find: "find", memory_read: "read" } as const satisfies Record<ToolName, string>;
/** 1 回の呼び出しの結果を知らせる。code は ok か v1 のコード。 */
export type Report = (op: (typeof OPS)[ToolName], code: string, ms: number) => void;

const STARTUP_MS = 5_000;
/** 起動時の /me の応答の上限（呼び出しごとの上限と同じ 4 MiB）。 */
const MAX_ME_BYTES = 4 * 1_048_576;
/** SDK の未処理の溜め込みの上限。改行込みで 1 MiB の 1 行と、続く塊が収まる。 */
const MAX_INPUT_BYTES = 1_114_112;
const INVALID_PARAMS = -32602;
const REBUILD = "isac mcp の生成物を使えません。ISAC のソースの packages で npm ci && npm run build を実行してください";
const EXIT: Record<CloseReason, number> = { host: 0, output: 0, config: 2, principal: 3, auth: 3, input: 5, stalled: 5 };

/** 生成物が無い・古い。固定の案内を 1 行足す。 */
class StaleBuild extends IsacError {
  constructor() { super("CONFIG", REBUILD); }
}

/**
 * tools/call の params を、届いたまま受け取るための型。検査は足さない。
 * 名前と引数の形は、SDK がこの前に確かめて -32602 にする。ただしその結果からは、引数の __proto__ のキーが落ちる（z.record）。
 * 落ちた後では未知の項目として断れないので、変える前の引数を validateRequest に渡す。
 */
const AS_RECEIVED: StandardSchemaV1<unknown, { name: string; arguments?: unknown }> = {
  "~standard": { version: 1, vendor: "isac", validate: (params) => ({ value: params as { name: string; arguments?: unknown } }) },
};

const isTool = (name: string): name is ToolName => Object.hasOwn(OPS, name);

/** SDK の低水準の Server に、2 つのツールをつなぐ（McpServer は引数の誤りを自分の文で返し、v1 の JSON にならない）。 */
export function createMcpServer(gate: ConnectionGate, d: Omit<ToolDeps, "closeSignal" | "terminate">, report: Report): Server {
  const run = createTools({ ...d, closeSignal: gate.closeSignal, terminate: (reason, cause) => { gate.terminate(reason, cause); } });
  // 対応する版は 1 つだけ。ほかの版を求められたら、SDK がこの版を返す
  const server = new Server(
    { name: "isac-memory", version: "1.0.0" },
    { capabilities: { tools: {} }, supportedProtocolVersions: ["2025-11-25"] },
  );
  server.setRequestHandler("tools/list", () => ({ tools: toolDefinitions() }));
  server.setRequestHandler("tools/call", { params: AS_RECEIVED }, async (params, ctx) => {
    const { name } = params;
    if (!isTool(name)) throw new ProtocolError(INVALID_PARAMS, "そのツールはありません");
    const t0 = performance.now();
    const res = await run(name, params.arguments, { id: ctx.mcpReq.id, signal: ctx.mcpReq.signal });
    report(OPS[name], res.ok ? "ok" : res.error.code, Math.round(performance.now() - t0));
    return { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok };
  });
  return server;
}

function realIsacDir(): string {
  return resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..");
}

/** 起動して、接続が終わるまで待つ。戻り値は終了値。例外は投げない。 */
export async function serve(argv: string[], io: ServeIo): Promise<number> {
  const ignore = () => { /* 閉じた相手への書き込み。終わり方は gate が決める */ };
  io.stderr.on("error", ignore);
  io.stdin.on("error", ignore);
  const halt = new AbortController();
  const onSignal = () => { halt.abort(); };
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, onSignal);
  try {
    const args = parseServeArgs(argv);
    const isacDir = io.isacDir ?? realIsacDir();
    const expected = io.buildHash !== undefined ? io.buildHash : typeof __ISAC_BUILD_HASH__ === "string" ? __ISAC_BUILD_HASH__ : null;
    if (!expected || computeBuildHash(isacDir) !== expected) throw new StaleBuild();

    const projectDir = resolveProjectDir(args.projectDir, args.projectDir ?? io.cwd);
    const config = loadLocal(io.env, projectDir, fsReader);
    // 空文字を 1 度通して定義を読んでおく。動いている間にソースが変わっても、起動時の定義で伏せる
    const mask = createMask(join(isacDir, ".claude/hooks/sensitive-patterns.json"));
    await mask("");
    const now = Date.now;
    const principal = await fetchPrincipal(createClient({
      baseUrl: config.baseUrl, apiKey: config.apiKey, deadline: now() + STARTUP_MS, now, actor: "agent:mcp",
      fetch: createMcpFetch({ base: globalThis.fetch, signal: halt.signal, maxBytes: MAX_ME_BYTES, onAuthFailure: ignore }),
    }));
    if (halt.signal.aborted) return EXIT.host;
    return await connect(io, { config, projectDir, principal }, mask, halt.signal);
  } catch (e) {
    if (halt.signal.aborted) return EXIT.host; // 起動の途中で止められた
    const code = e instanceof IsacError ? e.code : "INTERNAL";
    io.stderr.write(`isac mcp start ${code}\n${e instanceof StaleBuild ? `${REBUILD}\n` : ""}`);
    return exitCodeOf(code);
  } finally {
    for (const s of ["SIGINT", "SIGTERM"] as const) process.off(s, onSignal);
  }
}

async function connect(io: ServeIo, fixed: Fixed, mask: ToolDeps["mask"], halt: AbortSignal): Promise<number> {
  const presented = new PresentedIds();
  const out = ackWritable(io.stdout);
  const gate = new ConnectionGate({
    wire: new StdioServerTransport(io.stdin, out, { maxBufferSize: MAX_INPUT_BYTES }), presented, stallMs: 10_000, finalMs: 1_000,
  });
  // SDK より先に登録し、wire が閉じる前に理由を決める
  const hostGone = () => { gate.terminate("host", null); };
  io.stdin.on("end", hostGone).on("close", hostGone);
  out.on("error", () => { gate.terminate("output", null); });
  halt.addEventListener("abort", hostGone, { once: true });

  const server = createMcpServer(gate, {
    fixed, presented, limiter: new Limiter({ running: 4, waiting: 32 }), mask, env: io.env, fs: fsReader, now: Date.now, fetch: globalThis.fetch,
  }, (op, code, ms) => { io.stderr.write(`isac mcp ${op} ${code} ${ms}ms\n`); });
  await server.connect(gate);
  return EXIT[await gate.closed];
}
