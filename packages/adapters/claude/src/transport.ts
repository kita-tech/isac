// Memory Service への HTTP の送り口（Phase 3C 決めること 14）。node:http・node:https で、接続の確立（connectTimeoutMs）と
// 応答の待ち（init.signal）を別に区切り、どちらで失敗したか（phase）を呼び出し元に返す。keep-alive は使わない（agent:false）。
// リダイレクトは失敗にする。400 以上はヘッダーで決め、本文を待たずに本文なしの応答を返す。
// タイマー・ソケット・中断の待ち受けは、成功・失敗・期限切れのどれでも片付ける。
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";

/**
 * 送り口の失敗。phase は接続の確立の前（connect）か後（response）か。
 * reason: timeout（接続の確立の時間切れ）・aborted（呼び出し元の signal で中断）・error（ソケットの誤り）・redirect（3xx）。
 */
export type TransportError = Error & {
  phase: "connect" | "response";
  reason: "timeout" | "aborted" | "error" | "redirect" | "INVALID_RESPONSE";
};

function transportError(
  phase: TransportError["phase"], reason: TransportError["reason"], cause?: unknown,
): TransportError {
  // client.ts は cause.code（ECONNREFUSED など）と cause.message（unexpected redirect）で失敗を分けるので、同じ形で渡す
  const c = reason === "redirect" ? { message: "unexpected redirect" } : cause;
  const e = new Error(`transport ${phase} ${reason}`, c === undefined ? undefined : { cause: c }) as TransportError;
  e.name = reason === "aborted" ? "AbortError" : "TransportError";
  e.phase = phase;
  e.reason = reason;
  return e;
}

/** e が送り口の失敗か。 */
export function isTransportError(e: unknown): e is TransportError {
  const x = e as { phase?: unknown; reason?: unknown } | null;
  return typeof x === "object" && x !== null && (x.phase === "connect" || x.phase === "response") && typeof x.reason === "string";
}

function headerRecord(h: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(h ?? {}).forEach((v, k) => { out[k] = v; });
  return out;
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);
/** 状態コードだけで扱いが決まる応答の下限。呼び出し元はどれも本文を使わないので、途中の切断で状態を失わないよう本文を待たない。 */
const HEADER_ONLY_FROM = 400;
/** Response で表せる状態コードの上限。node:http は 999 まで受けるので、超えたものはこの値（サーバーの誤り）として返す。 */
const STATUS_MAX = 599;

/** 応答のヘッダーを写す。例外は投げない（写せないヘッダーは落とす。1 つのために状態コードを失わないため）。 */
function responseHeaders(r: IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(r.headers)) {
    try {
      if (typeof v === "string") h.set(k, v);
      else if (Array.isArray(v)) for (const x of v) h.append(k, x);
    } catch { /* 写せない名前・値 */ }
  }
  return h;
}

/**
 * fetch と同じ形の送り口を作る。失敗は TransportError で投げる（本文・鍵・URL はメッセージに入れない）。
 * connect は試験用の差し替え口（node:net の Socket を返す。http の createConnection に渡す）。
 */
export function createTransport(o: { connectTimeoutMs: number; connect?: (opts: object) => Socket }): typeof fetch {
  const send = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(transportError("connect", "aborted"));
      return;
    }
    const body = typeof init.body === "string" ? init.body : init.body == null ? null : undefined;
    if (body === undefined) {
      reject(transportError("connect", "error", new TypeError("unsupported body")));
      return;
    }
    const headers = headerRecord(init.headers);
    if (body !== null) headers["content-length"] = String(Buffer.byteLength(body, "utf8"));
    const opts: RequestOptions = { method: init.method ?? "GET", headers };
    if (o.connect) {
      // agent を付けないときだけ createConnection が使われる（agent が無いので keep-alive もしない）
      const connect = o.connect;
      opts.createConnection = ((cOpts: object) => connect(cOpts)) as unknown as RequestOptions["createConnection"];
    } else {
      opts.agent = false;
    }
    let connected = false;
    let done = false;
    let connectTimer: NodeJS.Timeout | undefined;
    let req: ClientRequest | undefined;
    let res: IncomingMessage | undefined;
    const cleanup = () => {
      if (connectTimer) clearTimeout(connectTimer);
      connectTimer = undefined;
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (e: TransportError) => {
      if (done) return;
      done = true;
      cleanup();
      try { res?.destroy(); } catch { /* 閉じている */ }
      try { req?.destroy(); } catch { /* 閉じている */ }
      reject(e);
    };
    function onAbort(): void {
      fail(transportError(connected ? "response" : "connect", "aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, opts);
    } catch (e) {
      fail(transportError("connect", "error", e));
      return;
    }
    req.on("socket", (sock: Socket) => {
      if (done) { sock.destroy(); return; }
      const established = () => {
        connected = true;
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = undefined;
      };
      // TLS は secureConnect まで、平文は connect までを接続の確立とする
      const ev = url.protocol === "https:" ? "secureConnect" : "connect";
      if ((sock as Socket & { connecting?: boolean }).connecting || ev === "secureConnect") {
        connectTimer = setTimeout(() => fail(transportError("connect", "timeout")), o.connectTimeoutMs);
        sock.once(ev, established);
      } else {
        established();
      }
    });
    req.on("error", (e) => fail(transportError(connected ? "response" : "connect", "error", e)));
    req.on("response", (r) => {
      res = r;
      const status = r.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        fail(transportError("response", "redirect"));
        return;
      }
      // 決まった後の切断の誤りも受ける（fail は 2 回目以降は何もしない）
      r.on("error", (e) => fail(transportError("response", "error", e)));
      if (status >= HEADER_ONLY_FROM) {
        if (done) return;
        done = true;
        cleanup();
        try { r.destroy(); } catch { /* 閉じている */ }
        try { req?.destroy(); } catch { /* 閉じている */ }
        // done にした後なので、ここで投げると決着しない。状態コードは表せる範囲に収め、ヘッダーの写しは投げない
        resolve(new Response(null, { status: Math.min(status, STATUS_MAX), headers: responseHeaders(r) }));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      r.on("data", (c: Buffer) => {
        bytes += c.length;
        if (bytes > 1024 * 1024) return fail(transportError("response", "INVALID_RESPONSE"));
        chunks.push(c);
      });
      r.on("end", () => {
        if (done) return;
        done = true;
        cleanup();
        // 読み終えたソケットは keep-alive せずに閉じる
        try { r.socket?.destroy(); } catch { /* 閉じている */ }
        try {
          resolve(new Response(NULL_BODY.has(status) ? null : Buffer.concat(chunks), { status, headers: responseHeaders(r) }));
        } catch (e) {
          reject(transportError("response", "error", e));
        }
      });
    });
    req.end(body ?? undefined);
  });
  return send as typeof fetch;
}
