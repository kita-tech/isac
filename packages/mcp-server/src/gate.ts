// SDK と標準入出力の間の関門。初期化の段階、応答の順番書きと ID の確定、終了の順序をここで決める。
// SDK 2.6.0 は、初期化前の要求・2 回目の initialize・処理中の ID の重なりを断らず、書き終わりも確かめない。
import { Writable } from "node:stream";
import {
  isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type JSONRPCNotification, type JSONRPCRequest, type MessageExtraInfo, type RequestId, type Transport,
} from "@modelcontextprotocol/server";
import type { PresentedIds } from "./presented";

export type Phase = "new" | "initializing" | "waiting" | "ready" | "closing";
export type CloseReason = "host" | "principal" | "auth" | "config" | "input" | "output" | "stalled";

/** 書くのを待つ 1 件。id は応答する要求の ID（応答でなければ null）。settle は SDK の send の待ちを解く。 */
type Outgoing = { message: JSONRPCMessage; id: RequestId | null; settle: () => void };

const INVALID_REQUEST = -32600;

/**
 * out を包む。write は必ず false を返し、out が扱い終えてから drain する。
 * SDK の send は write が true なら溜め込みに入っただけで成功にするので、書き終わりを drain で知らせるために使う。
 */
export function ackWritable(out: Writable): Writable {
  const ack = new Writable({ highWaterMark: 1, write: (chunk, _encoding, done) => { out.write(chunk, done); } });
  out.on("error", (e) => { ack.destroy(e); });
  return ack;
}

export class ConnectionGate implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  readonly closed: Promise<CloseReason>;

  readonly #wire: Transport;
  readonly #presented: PresentedIds;
  readonly #stallMs: number;
  readonly #finalMs: number;
  readonly #closing = new AbortController();
  #phase: Phase = "new";
  /** initializing の間だけ持つ、initialize の要求の ID。 */
  #initId: RequestId | null = null;
  /** 応答を書き終えていない要求。数の 1 と文字列の "1" は別の要求（Set は型も見る）。 */
  readonly #inflight = new Set<RequestId>();
  #queue: Outgoing[] = [];
  #writing: Outgoing | null = null;
  #stallTimer: NodeJS.Timeout | undefined;
  #finalTimer: NodeJS.Timeout | undefined;
  #reason: CloseReason = "host";
  /** closing の間、応答だけを待つ原因の要求。 */
  #cause: RequestId | null = null;
  #finished = false;
  #resolveClosed!: (reason: CloseReason) => void;

  constructor(o: { wire: Transport; presented: PresentedIds; stallMs: number; finalMs: number }) {
    this.#wire = o.wire;
    this.#presented = o.presented;
    this.#stallMs = o.stallMs;
    this.#finalMs = o.finalMs;
    this.closed = new Promise((ok) => { this.#resolveClosed = ok; });
  }

  get phase(): Phase { return this.#phase; }
  /** 接続を閉じ始めたら立つ。1 つの要求の取り消しでは立たない。 */
  get closeSignal(): AbortSignal { return this.#closing.signal; }

  async start(): Promise<void> {
    this.#wire.onmessage = (message, extra) => { this.#receive(message, extra); };
    this.#wire.onerror = (e) => { this.onerror?.(e); };
    this.#wire.onclose = () => {
      // stdin の終わりと標準出力の失敗は、呼び手が先に terminate で知らせる。どちらでもなければ溜め込みの超過
      if (this.#phase === "closing") this.#finish();
      else this.terminate("input", null);
    };
    await this.#wire.start();
  }

  /** SDK からの送信。待ち行列に置き、書き終えるか捨てたら解ける（失敗は接続の終わりとして扱うので、例外にしない）。 */
  send(message: JSONRPCMessage): Promise<void> {
    const id = isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message) ? message.id ?? null : null;
    // 取り消された要求への応答と、閉じ始めた後の、原因の要求への応答でない物は捨てる
    if (id !== null && !this.#inflight.has(id)) return Promise.resolve();
    if (this.#phase === "closing" && (id === null || id !== this.#cause)) return Promise.resolve();
    return this.#enqueue(message, id);
  }

  async close(): Promise<void> {
    this.terminate("host", null);
    await this.closed;
  }

  /**
   * 接続を閉じ始める。最初の 1 回だけ効く。その場で ID を全部捨て、通信と枠待ちを止め、待ち行列の応答を捨てる。
   * 原因の要求 cause があれば、その応答だけを finalMs まで待つ。
   */
  terminate(reason: CloseReason, cause: RequestId | null): void {
    if (this.#phase === "closing") return;
    this.#phase = "closing";
    this.#reason = reason;
    this.#cause = cause;
    clearTimeout(this.#stallTimer);
    this.#presented.clear();
    for (const o of this.#queue.splice(0)) o.settle();
    this.#closing.abort();
    // 取り消し済みの要求には応答が来ないので、待たない
    if (cause === null || !this.#inflight.has(cause)) this.#finish();
    else this.#finalTimer = setTimeout(() => { this.#finish(); }, this.#finalMs);
  }

  #receive(message: JSONRPCMessage, extra?: MessageExtraInfo): void {
    if (isJSONRPCRequest(message)) { if (this.#admit(message)) this.onmessage?.(message, extra); }
    else if (isJSONRPCNotification(message)) { if (this.#heed(message)) this.onmessage?.(message, extra); }
    else if (this.#phase !== "closing") this.onmessage?.(message, extra);
  }

  /** 要求を SDK に渡すか。断るときは応答もここで作る。 */
  #admit({ id, method }: JSONRPCRequest): boolean {
    if (this.#phase === "closing") return false;
    if (this.#inflight.has(id)) { this.terminate("input", null); return false; } // 応答の対応が決まらない
    this.#inflight.add(id);
    if (method === "initialize") {
      if (this.#phase !== "new") return this.#refuse(id, "初期化は接続ごとに 1 回だけです");
      this.#phase = "initializing";
      this.#initId = id;
    } else if (method.startsWith("tools/") && this.#phase !== "ready") {
      return this.#refuse(id, "初期化が終わっていません");
    }
    return true;
  }

  #refuse(id: RequestId, message: string): false {
    void this.#enqueue({ jsonrpc: "2.0", id, error: { code: INVALID_REQUEST, message } }, id);
    return false;
  }

  /** 通知を SDK に渡すか。 */
  #heed({ method, params }: JSONRPCNotification): boolean {
    if (method === "notifications/cancelled") return this.#cancel(params?.requestId as RequestId | undefined);
    if (this.#phase === "closing") return false;
    if (method === "notifications/initialized") {
      if (this.#phase === "waiting") this.#phase = "ready";
      return this.#phase === "ready";
    }
    return true;
  }

  #cancel(id: RequestId | undefined): boolean {
    if (this.#phase === "closing") {
      if (id !== undefined && id === this.#cause) this.#finish();
      return false;
    }
    if (id === undefined) return true;
    // initialize は取り消せない。渡すと SDK が応答を捨て、initializing から進めなくなる
    if (id === this.#initId) return false;
    // 書き始めた応答は取り戻せない。書き終えれば ID も確定する
    if (this.#writing?.id === id) return true;
    this.#inflight.delete(id);
    this.#presented.discard(id);
    const at = this.#queue.findIndex((o) => o.id === id);
    if (at >= 0) this.#queue.splice(at, 1)[0].settle();
    return true;
  }

  #enqueue(message: JSONRPCMessage, id: RequestId | null): Promise<void> {
    return new Promise((settle) => {
      this.#queue.push({ message, id, settle });
      this.#pump();
    });
  }

  /** 待ち行列の先頭を書き始める。前の 1 件を書き終えるまでは何もしない。 */
  #pump(): void {
    if (this.#writing || this.#finished) return;
    const next = this.#queue.shift();
    if (!next) return;
    this.#writing = next;
    const ok = isJSONRPCResultResponse(next.message);
    if (next.id !== null) {
      if (next.id === this.#initId) {
        this.#initId = null;
        if (this.#phase === "initializing") this.#phase = ok ? "waiting" : "new";
      }
      if (ok) this.#presented.writing(next.id);
      else this.#presented.discard(next.id);
    }
    // 閉じ始めた後は、finalMs の方で終わる
    if (this.#phase !== "closing") this.#stallTimer = setTimeout(() => { this.terminate("stalled", null); }, this.#stallMs);
    this.#wire.send(next.message).then(() => { this.#written(next, true); }, () => { this.#written(next, false); });
  }

  #written(o: Outgoing, ok: boolean): void {
    clearTimeout(this.#stallTimer);
    this.#writing = null;
    if (o.id !== null) {
      this.#inflight.delete(o.id);
      if (ok) this.#presented.commit(o.id);
      else this.#presented.discard(o.id);
    }
    o.settle();
    if (this.#phase === "closing") {
      if (!ok || o.id === this.#cause) this.#finish();
    } else if (!ok) {
      this.terminate("output", null);
    }
    this.#pump();
  }

  /** wire を閉じ、SDK に知らせてから closed を解く。 */
  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    clearTimeout(this.#finalTimer);
    void this.#wire.close().catch(() => { /* もう閉じている */ }).then(() => {
      this.onclose?.();
      this.#resolveClosed(this.#reason);
    });
  }
}
