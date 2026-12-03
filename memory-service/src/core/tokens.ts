// トークン数（cl100k_base）。Python 版の tiktoken と同じ数になる（正解データで確認）。
// 全部入りの js-tiktoken ではなく、軽量版に cl100k_base の表だけを入れる（バンドルが 5 分の 1 になる）。
import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

let encoder: Tiktoken | null = null;

/** トークン数を数える。エンコーダの初期化は重い（CPU 約 220 ms）ので、最初に数えるときまで行わない */
export function countTokens(text: string): number {
  if (encoder === null) encoder = new Tiktoken(cl100k_base);
  return encoder.encode(text).length;
}
