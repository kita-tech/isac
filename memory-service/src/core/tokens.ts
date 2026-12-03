// トークン数（cl100k_base）。Python 版の tiktoken と同じ数になる（正解データで確認）。
// 全部入りの js-tiktoken ではなく、軽量版に cl100k_base の表だけを入れる（バンドルが 5 分の 1 になる）。
//
// 表（どのバイト列がどの順位か）と、文字列を区切る正規表現は js-tiktoken のものを使い、区切った 1 かたまりの中の
// 結合（BPE）は自前で行う。js-tiktoken の結合は、1 回結合するたびに全部の組を調べ直すので、かたまりの長さの 2 乗の時間が
// かかる。区切りの無い長いかたまり（同じ文字の連続、空白の無い長い英数字の列）で実用にならない（✅ 実測: "a" が 65,536 個で
// 214 秒。Python 版は 10 ミリ秒）。記憶 1 件の保存でサービス全体が止まるので、順位の小さい組から取り出すヒープで行う。
import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

interface Encoder {
  /** バイト列（10 進数をカンマでつないだ文字列）→ 順位 */
  ranks: Map<string, number>;
  /** 文字列をかたまりに区切る正規表現（毎回 lastIndex を戻して使う） */
  pattern: RegExp;
}

let encoder: Encoder | null = null;
const utf8 = new TextEncoder();

/** この長さ（バイト）までのかたまりは、単純な方法で結合する（短いかたまりではヒープの準備のほうが高くつく） */
const SIMPLE_MERGE_MAX_BYTES = 48;

function getEncoder(): Encoder {
  if (encoder === null) {
    // js-tiktoken は表を内部の項目（rankMap・patStr）に持つ。版を上げて名前が変わったら、ここで気づけるようにする
    const tiktoken = new Tiktoken(cl100k_base) as unknown as { rankMap?: Map<string, number>; patStr?: string };
    if (!(tiktoken.rankMap instanceof Map) || tiktoken.rankMap.size === 0 || typeof tiktoken.patStr !== "string") {
      throw new Error("js-tiktoken の内部の形が変わった（rankMap / patStr が無い）");
    }
    encoder = { ranks: tiktoken.rankMap, pattern: new RegExp(tiktoken.patStr, "ug") };
  }
  return encoder;
}

/** 単純な結合（js-tiktoken と同じ手順）: 順位が最小の組（同じなら左）を 1 つずつ結合する。結合の後のかたまりの数を返す */
export function mergeCountSimple(piece: Uint8Array, ranks: Map<string, number>): number {
  // parts[i] は i 番目のかたまりの開始位置。最後に終端を置く
  const parts: number[] = Array.from({ length: piece.length + 1 }, (_, i) => i);
  for (;;) {
    let best = -1;
    let bestRank = Infinity;
    for (let i = 0; i < parts.length - 2; i++) {
      const rank = ranks.get(piece.subarray(parts[i], parts[i + 2]).join(","));
      if (rank !== undefined && rank < bestRank) {
        bestRank = rank;
        best = i;
      }
    }
    if (best < 0) return parts.length - 1;
    parts.splice(best + 1, 1);
  }
}

/**
 * ヒープを使った結合。結果は mergeCountSimple と同じ（順位が最小、同じなら左の組から結合する）。
 * かたまりを「開始位置」で表し、隣どうしを前後のリンクでつなぐ。ヒープには（順位, 左の開始位置, 左の終端, 右の終端）を入れ、
 * 取り出したときに終端が今の値と違えば、古い候補として捨てる。
 */
export function mergeCountHeap(piece: Uint8Array, ranks: Map<string, number>): number {
  const n = piece.length;
  const end = new Int32Array(n);
  const next = new Int32Array(n);
  const prev = new Int32Array(n);
  const alive = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i++) {
    end[i] = i + 1;
    next[i] = i + 1 < n ? i + 1 : -1;
    prev[i] = i - 1;
  }
  // ヒープ（4 つの数を 1 件として、平らな配列に入れる）
  const heap: number[] = [];
  const less = (a: number, b: number) => heap[a] < heap[b] || (heap[a] === heap[b] && heap[a + 1] < heap[b + 1]);
  const swap = (a: number, b: number) => {
    for (let k = 0; k < 4; k++) {
      const t = heap[a + k];
      heap[a + k] = heap[b + k];
      heap[b + k] = t;
    }
  };
  const push = (left: number) => {
    const right = next[left];
    if (right < 0) return;
    const rank = ranks.get(piece.subarray(left, end[right]).join(","));
    if (rank === undefined) return;
    let at = heap.length;
    heap.push(rank, left, end[left], end[right]);
    while (at > 0) {
      const parent = (((at >> 2) - 1) >> 1) << 2;
      if (!less(at, parent)) break;
      swap(at, parent);
      at = parent;
    }
  };
  const pop = () => {
    const last = heap.length - 4;
    if (last > 0) swap(0, last);
    heap.length = last;
    let at = 0;
    for (;;) {
      const l = (((at >> 2) << 1) + 1) << 2;
      const r = l + 4;
      let min = at;
      if (l < heap.length && less(l, min)) min = l;
      if (r < heap.length && less(r, min)) min = r;
      if (min === at) return;
      swap(at, min);
      at = min;
    }
  };

  for (let i = 0; i < n - 1; i++) push(i);
  let count = n;
  while (heap.length > 0) {
    const left = heap[1];
    const leftEnd = heap[2];
    const rightEnd = heap[3];
    pop();
    const right = alive[left] ? next[left] : -1;
    if (right < 0 || end[left] !== leftEnd || end[right] !== rightEnd) continue; // 古い候補
    // 左と右を結合する
    end[left] = end[right];
    alive[right] = 0;
    next[left] = next[right];
    if (next[right] >= 0) prev[next[right]] = left;
    count--;
    if (prev[left] >= 0) push(prev[left]);
    push(left);
  }
  return count;
}

/**
 * トークン数を数える。表の準備は重い（CPU 約 200 ms）ので、最初に数えるときまで行わない。
 * 特殊トークンの文字列（<|endoftext|> など）も、ふつうの文字として数える（tiktoken の既定は例外にする。Python 版はそのままなので、
 * そういう本文の保存が 500 になる。TypeScript 版では保存できる）。
 */
export function countTokens(text: string): number {
  const { ranks, pattern } = getEncoder();
  let count = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0] === "") {
      pattern.lastIndex++; // 空の一致で止まらないように進める（この正規表現では起きないはず）
      continue;
    }
    const piece = utf8.encode(match[0]);
    if (piece.length === 1 || ranks.has(piece.join(","))) count += 1;
    else count += piece.length <= SIMPLE_MERGE_MAX_BYTES ? mergeCountSimple(piece, ranks) : mergeCountHeap(piece, ranks);
  }
  return count;
}

/** テスト用: 順位の表 */
export function ranksForTest(): Map<string, number> {
  return getEncoder().ranks;
}
