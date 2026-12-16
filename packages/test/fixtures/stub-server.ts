// 試験用のループバックの Memory Service（node:http。127.0.0.1 だけで待ち受け、本物のサービスには接続しない）。
// 応答の形は memory-stub.ts の 1 か所に置き（preflight G7(b)）、ここは受けた要求をその fetch に渡して返すだけ。
// 振る舞い（mode）:
// - normal: memory-stub の既定の応答（現行の形か旧版 00cc84f の形）
// - context-slow: /context/{id} だけ slowMs（既定 10 秒）待ってから応答する（ほかは normal）
// - unresponsive: 接続も要求も受けるが、何も返さない（/health も）
// 停止中（stop()）はポートを閉じる。同じポートで start() し直せる（通信失敗のキャッシュの試験で、2 回目の接続を数えるため）。
// 受けた要求の method・path・URL・ヘッダー（小文字の名前）・本文と、受けた接続の数を記録する。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { memoryStub, type StubOptions, type StubRequest } from "./memory-stub";

export type ServerMode = "normal" | "context-slow" | "unresponsive";

export type StubServer = {
  /** http://127.0.0.1:<port>（末尾の / なし） */
  url: string;
  port: number;
  /** 受けた要求（ヘッダーはこのサーバーが受けたままの小文字の名前） */
  requests: StubRequest[];
  /** "GET /me" のような列 */
  log(): string[];
  /** 受けた接続の数（要求を送らない接続も数える） */
  connections(): number;
  setMode(m: ServerMode): void;
  /** 待ち受けをやめ、残った接続を閉じる（ポートは閉じたまま） */
  stop(): Promise<void>;
  /** 同じポートで待ち受けを再開する */
  start(): Promise<void>;
};

export type StubServerOptions = Omit<StubOptions, "clock"> & { mode?: ServerMode; slowMs?: number };

/** 本文を読み切る（上限 2 MiB。超えたら捨てる）。 */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (b: Buffer) => {
      size += b.length;
      if (size <= 2 * 1024 * 1024) chunks.push(b);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

/** ループバックのスタブを起動する（port を渡せばそのポートで。既定は空いているポート）。 */
export async function startStubServer(o: StubServerOptions = {}, port = 0): Promise<StubServer> {
  let mode: ServerMode = o.mode ?? "normal";
  const slowMs = o.slowMs ?? 10_000;
  const requests: StubRequest[] = [];
  let conns = 0;
  const sockets = new Set<Socket>();
  const stub = memoryStub({ version: o.version, authRequired: o.authRequired, keys: o.keys, todos: o.todos, layers: o.layers, on: o.on });

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const ac = new AbortController();
    res.on("close", () => ac.abort());
    const body = await readBody(req);
    const url = `http://127.0.0.1:${actualPort}${req.url ?? "/"}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers[k] = v;
      else if (Array.isArray(v)) headers[k] = v.join(", ");
    }
    let parsed: unknown = null;
    if (body !== "") {
      try { parsed = JSON.parse(body); } catch { parsed = body; }
    }
    const path = new URL(url).pathname;
    requests.push({ method: req.method ?? "GET", path, url, headers, body: parsed, at: Date.now() });
    if (mode === "unresponsive") return;   // 何も返さない（接続は相手が閉じるか stop() で閉じる）
    if (mode === "context-slow" && path.startsWith("/context/")) {
      const waited = await new Promise<boolean>((r) => {
        const t = setTimeout(() => r(true), slowMs);
        ac.signal.addEventListener("abort", () => { clearTimeout(t); r(false); }, { once: true });
      });
      if (!waited) return;
    }
    // 応答の形は memory-stub の fetch に任せる（記録はこのサーバーの requests の方を使う）
    const init: RequestInit = { method: req.method, headers };
    if (body !== "" && req.method !== "GET" && req.method !== "HEAD") init.body = body;
    let r: Response;
    try {
      r = await stub.fetch(url, init);
    } catch {
      res.destroy();
      return;
    }
    if (ac.signal.aborted) return;
    const text = await r.text();
    const out: Record<string, string> = {};
    r.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(r.status, { ...out, "content-length": String(Buffer.byteLength(text)), connection: "close" });
    res.end(text);
  };

  let server: Server;
  let actualPort = port;
  const listen = (p: number): Promise<void> => new Promise((resolve, reject) => {
    server = createServer((req, res) => { void handler(req, res); });
    server.on("connection", (s: Socket) => {
      conns++;
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    server.once("error", reject);
    server.listen(p, "127.0.0.1", () => {
      actualPort = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  await listen(port);

  const self: StubServer = {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    requests,
    log: () => requests.map((r) => `${r.method} ${r.path}`),
    connections: () => conns,
    setMode(m) { mode = m; },
    async stop() {
      await new Promise<void>((r) => {
        server.close(() => r());
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
      });
    },
    async start() {
      // 直前に閉じたポートは、すぐには取り直せないことがある（短く待って数回まで）
      for (let i = 0; ; i++) {
        try {
          await listen(self.port);
          return;
        } catch (e) {
          if (i >= 20) throw e;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    },
  };
  return self;
}
