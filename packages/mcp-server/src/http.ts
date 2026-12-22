// 呼び出しごとの fetch。閉じる信号・本文の上限・401 と 403 の通知を足し、失敗の応答は本文を待たずに返す。

/** Response で表せる状態コードの上限。fetch は 999 まで受けるので、超えたものはこの値（サーバーの誤り）として返す。 */
const STATUS_MAX = 599;

/** 使わない本文を捨て、接続を手放す。終わりは待たない。 */
const discard = (body: { cancel(): Promise<void> } | null) => { body?.cancel().catch(() => { /* 切れている */ }); };

/** 本文を maxBytes まで読む。超えたら、client.ts が INVALID_RESPONSE にする形の誤りを投げる。 */
async function readBody(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (res.body === null) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      discard(reader);
      throw Object.assign(new Error("response too large"), { reason: "INVALID_RESPONSE" });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * base を包んだ fetch を作る。signal が立つと、送信中の要求と本文の読み取りを止める。
 * 401・403 は、ヘッダーを見た時点で、応答を返す前に onAuthFailure を呼ぶ。
 * 返す応答は状態コードと本文だけを持つ（client.ts はほかを見ない）。
 */
export function createMcpFetch(o: {
  base: typeof fetch; signal: AbortSignal; maxBytes: number;
  onAuthFailure: (status: 401 | 403) => void;
}): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, o.signal]) : o.signal;
    const res = await o.base(input, { ...init, signal });
    const { status } = res;
    if (status >= 200 && status < 300) return new Response(await readBody(res, o.maxBytes), { status });
    discard(res.body);
    if (status === 401 || status === 403) o.onAuthFailure(status);
    return new Response(null, { status: Math.min(status, STATUS_MAX) });
  };
}
