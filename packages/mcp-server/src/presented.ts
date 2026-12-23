// この接続で返した ID の表。find の応答を書き終えるまでは読ませない（保留 → 書き込み中 → 確定）。
// 端末には書かず、接続が終われば捨てる。
import type { RequestId } from "@modelcontextprotocol/server";

/** 応答 1 件の分。done は、書き込みの結果（確定・取消）が決まったときに待ちを解く。 */
type Pending = { ids: Set<string>; writing: boolean; settled: Promise<void>; done: () => void };

export class PresentedIds {
  readonly #max: number;
  /** 確定した ID。古い順に並ぶ。 */
  readonly #confirmed = new Set<string>();
  /** 数の 1 と文字列の "1" は別の要求として扱う（Map のキーは型も見る）。 */
  readonly #pending = new Map<RequestId, Pending>();
  #closed = false;

  constructor(max = 10_000) {
    this.#max = max;
  }

  /** 応答を作った。まだ読めない。 */
  hold(req: RequestId, ids: string[]): void {
    if (this.#closed) return;
    this.discard(req);
    let done!: () => void;
    const settled = new Promise<void>((ok) => { done = ok; });
    this.#pending.set(req, { ids: new Set(ids), writing: false, settled, done });
  }

  /** 標準出力へ書き始めた。ここから allows は結果を待つ。 */
  writing(req: RequestId): void {
    const p = this.#pending.get(req);
    if (p) p.writing = true;
  }

  /** 書き終えた。ここで読めるようになる。上限を超えた分は、最後に見せたのが古い順に外す。 */
  commit(req: RequestId): void {
    const p = this.#pending.get(req);
    if (!p) return;
    for (const id of p.ids) {
      this.#confirmed.delete(id); // 見せ直した ID を末尾（新しい側）へ移す
      this.#confirmed.add(id);
    }
    for (const id of this.#confirmed) {
      if (this.#confirmed.size <= this.#max) break;
      this.#confirmed.delete(id);
    }
    this.discard(req);
  }

  /** 保留・書き込み中の分を捨てる（取り消し・失敗）。確定済みの ID は変えない。 */
  discard(req: RequestId): void {
    const p = this.#pending.get(req);
    if (!p) return;
    this.#pending.delete(req);
    p.done();
  }

  /** 確定したか、書き込み中か。待たずに今の状態だけを見る。false なら、待っても読めない ID。 */
  known(id: string): boolean {
    return this.#confirmed.has(id) || this.#writer(id) !== undefined;
  }

  #writer(id: string): Pending | undefined {
    return [...this.#pending.values()].find((x) => x.writing && x.ids.has(id));
  }

  /** 確定した ID なら true。書き込み中なら結果を待つ。ほか（待つ間の signal の中断を含む）は false。 */
  async allows(id: string, signal: AbortSignal): Promise<boolean> {
    // 待ちが解けるたびに今の状態から決め直す（解けた直後に clear された場合や、別の応答も同じ ID を書いている場合のため）
    for (;;) {
      if (this.#confirmed.has(id)) return true;
      if (signal.aborted) return false;
      const p = this.#writer(id);
      if (!p) return false;
      await settledOrAborted(p.settled, signal);
    }
  }

  /** 接続を閉じる。全部捨て、待っている allows を false で終える。以後の hold と commit は効かない。 */
  clear(): void {
    this.#closed = true;
    this.#confirmed.clear();
    for (const req of [...this.#pending.keys()]) this.discard(req);
  }
}

async function settledOrAborted(settled: Promise<void>, signal: AbortSignal): Promise<void> {
  let onAbort!: () => void;
  const aborted = new Promise<void>((ok) => { onAbort = ok; });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([settled, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
