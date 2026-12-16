// 試験用のループバックの HTTP サーバー。決めた状態コードを、本文の届き方を変えて返す（本物の送り口 createTransport で呼ぶ）。
// 接続の閉じ・残りを数え、応答を受けた側がソケットを片付けたかを確かめられるようにする。
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { createTransport } from "../../adapters/claude/src/transport";

/**
 * 本文の届き方。
 * - complete: 本文まで届く / truncated: ヘッダーと本文の 1 バイトの後に切れる
 * - no-body: ヘッダーだけ届き、本文も切断も来ない / no-header: 何も届かない（要求は受ける）
 */
export type BodyShape = "complete" | "truncated" | "no-body" | "no-header";
export const SECRET_BODY = JSON.stringify({ detail: "BODY-SECRET" });

export type RawServer = {
  base: string;
  status: number;
  shape: BodyShape;
  /** 受けた要求（"GET /me" の形） */
  requests: string[];
  /** 開いたままの接続の数 */
  open(): number;
  /** match（"GET /me" の形）に合う要求だけを本物の送り口でこのサーバーに送り、ほかは other に渡す。log に全部の要求を残す */
  route(match: string, other: typeof fetch, log: string[]): typeof fetch;
  close(): Promise<void>;
};

export async function rawServer(status: number, shape: BodyShape): Promise<RawServer> {
  const sockets = new Set<Socket>();
  const srv = { status, shape, requests: [] as string[] } as RawServer;
  const server = createServer((req, res) => {
    req.resume();
    srv.requests.push(`${req.method} ${new URL(req.url!, "http://x").pathname}`);
    if (srv.shape === "no-header") return;
    res.writeHead(srv.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(SECRET_BODY)), "x-raw": "1" });
    if (srv.shape === "complete") { res.end(SECRET_BODY); return; }
    if (srv.shape === "no-body") { res.flushHeaders(); return; }
    res.write(SECRET_BODY.slice(0, 1));
    setTimeout(() => res.destroy(), 30);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => { /* 相手が切った */ });
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  srv.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  srv.open = () => sockets.size;
  srv.route = (match, other, log) => {
    const transport = createTransport({ connectTimeoutMs: 1000 });
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const line = `${init?.method ?? "GET"} ${u.pathname}`;
      log.push(line);
      return line === match ? transport(srv.base + u.pathname + u.search, init) : other(input, init);
    }) as typeof fetch;
  };
  srv.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return srv;
}
