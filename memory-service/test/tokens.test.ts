// トークン数の計算の、自前の結合（src/core/tokens.ts）を確かめる。
// 正しい数は Python 版の tiktoken（cl100k_base。disallowed_special=()）で数えたもの。
import assert from "node:assert/strict";
import { test } from "node:test";
import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";
import { countTokens, mergeCountHeap, mergeCountSimple, ranksForTest } from "../src/core/tokens";

function base64Like(length: number): string {
  let out = "";
  let x = 12345;
  while (out.length < length) {
    // 32 ビットの掛け算にして、Python で同じ式（& 0x7fffffff）を計算したときと同じ列にする
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    out += "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(x >> 16) % 64];
  }
  return out;
}

test("区切りの無い長い本文も、Python 版と同じ数を、実用的な時間で数える", () => {
  const b64 = base64Like(65536);
  const cases: [string, string, number][] = [
    ["a × 65536", "a".repeat(65536), 8192],
    ["あ × 65536", "あ".repeat(65536), 65536],
    ["空白 × 65536", " ".repeat(65536), 512],
    ["base64 風 65536", b64, 47040],
    ["base64 風 8192", b64.slice(0, 8192), 5874],
    ["ab × 30000", "ab".repeat(30000), 30000],
    ["絵文字 × 20000", "🎉".repeat(20000), 60000],
    ["改行 × 65536", "\n".repeat(65536), 2048],
    ["数字 60000", "1234567890".repeat(6000), 20000],
    ["混在", "あa1 ".repeat(10000), 40000],
    ["特殊トークンの文字列", "x<|endoftext|>y".repeat(100), 801],
  ];
  assert.equal(b64.slice(0, 40), "cElqftdaalsbefTw5s9Q/ZvgdEs0dCrG4z6yffu3", "Python で数えたときと同じ文字列");
  countTokens("表の準備");
  for (const [name, text, expected] of cases) {
    const started = performance.now();
    assert.equal(countTokens(text), expected, name);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 3000, `${name}: ${elapsed.toFixed(0)} ms かかった`);
  }
});

test("ヒープでの結合は、単純な結合（js-tiktoken と同じ手順）と同じ数になる", () => {
  const ranks = ranksForTest();
  const utf8 = new TextEncoder();
  const alphabets = ["ab", "abc", "aA1", "etaoinshr", "あい", "日本語の文字列テスト", "0123456789", "_-./", "aあ1🎉", "xyzXYZ"];
  let seed = 42;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  let checked = 0;
  for (let round = 0; round < 1500; round++) {
    const chars = [...alphabets[random(alphabets.length)]];
    const length = 2 + random(round % 10 === 0 ? 400 : 60);
    let text = "";
    for (let i = 0; i < length; i++) text += chars[random(chars.length)];
    const piece = utf8.encode(text);
    assert.equal(mergeCountHeap(piece, ranks), mergeCountSimple(piece, ranks), JSON.stringify(text));
    checked++;
  }
  // 同じ順位の組が並ぶ場合（左から結合する）と、ごく短い場合
  for (const text of ["aa", "aaa", "aaaa", "aaaaa", "a".repeat(97), "abab".repeat(31), "ああああああ", "  ".repeat(50), "\n\n\n"]) {
    const piece = utf8.encode(text);
    assert.equal(mergeCountHeap(piece, ranks), mergeCountSimple(piece, ranks), JSON.stringify(text));
  }
  assert.equal(checked, 1500);
});

test("ふつうの文章では、js-tiktoken の数え方と同じ数になる", () => {
  const library = new Tiktoken(cl100k_base);
  const texts = [
    "", " ", "hello world", "決定事項として、認証には JWT を使う。理由はステートレスで扱いやすいから。",
    "def f(x):\n    return x * 2  # コメント\n", "https://example.com/a/b/c?query=1&x=%E3%81%82#frag", "🎉 絵文字と ＡＢＣ（全角）と\ttab\r\n改行",
    "a".repeat(300), "antidisestablishmentarianism ".repeat(20), "x<|endoftext|>y",
  ];
  for (const text of texts) assert.equal(countTokens(text), library.encode(text, [], []).length, JSON.stringify(text.slice(0, 40)));
});
