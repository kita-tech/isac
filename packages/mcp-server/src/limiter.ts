// 同時に動かす数と、待たせる数の上限。待ちは来た順に進み、期限切れと取り消しは動かさずに終わる。
import { IsacError } from "../../client/src/errors";

type RunOptions = { deadline: number; signal: AbortSignal; now: () => number };

const stopped = () => new IsacError("UNAVAILABLE", "実行を始める前に、期限が切れたか中断されました");

export class Limiter {
  readonly #running: number;
  readonly #waiting: number;
  #active = 0;
  /** 枠を待つ処理。grant は枠を渡せたら true、期限を過ぎていれば false。 */
  readonly #queue = new Set<{ grant: () => boolean }>();

  constructor(o: { running: number; waiting: number }) {
    this.#running = o.running;
    this.#waiting = o.waiting;
  }

  /** 枠を取って fn を動かす。待ちもいっぱいなら RATE_LIMITED、始める前の期限切れ・中断は UNAVAILABLE。fn の結果と誤りはそのまま返す。 */
  async run<T>(fn: () => Promise<T>, o: RunOptions): Promise<T> {
    if (o.signal.aborted || o.now() >= o.deadline) throw stopped();
    if (this.#active < this.#running) this.#active++;
    else await this.#wait(o); // 解けた時点で、枠は譲り受けている
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }

  #wait(o: RunOptions): Promise<void> {
    if (this.#queue.size >= this.#waiting) {
      return Promise.reject(new IsacError("RATE_LIMITED", "同時に受けられる数を超えました"));
    }
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.#queue.delete(entry);
        clearTimeout(timer);
        o.signal.removeEventListener("abort", stop);
      };
      const stop = () => { leave(); reject(stopped()); };
      const entry = {
        grant: () => {
          if (o.now() >= o.deadline) { stop(); return false; }
          leave();
          resolve();
          return true;
        },
      };
      const timer = setTimeout(stop, o.deadline - o.now());
      o.signal.addEventListener("abort", stop, { once: true });
      this.#queue.add(entry);
    });
  }

  /** 枠を、待っている先頭にそのまま渡す。渡す相手がいなければ空ける。 */
  #release(): void {
    for (const entry of this.#queue) if (entry.grant()) return;
    this.#active--;
  }
}
