import { uniform } from "./fixtures/trial-fixture";
// 案内と Stop の出力の文（packages/adapters/claude/src/render.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUIDANCE_TEXT } from "../runtime/src/turn/handle";
import type { Guidance } from "../runtime/src/turn/model";
import {
  RENDER, composeOutput, renderBlock, renderIndex, renderSummary, renderTodos, type EntryText,
} from "../adapters/claude/src/render";

type Index = Extract<Guidance, { mode: "index" }>;
const REF = "a".repeat(64);
const idx = (o: Partial<Index> = {}): Index => ({ mode: "index", sessionRef: REF, turn: "abcd1234", todos: [], reviewCount: null, ...o });
const PATH: EntryText = { kind: "path" };

/** 文の中の ``` で囲んだコマンドを順に取り出す。 */
function fences(text: string): string[] {
  return [...text.matchAll(/```[a-z]*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
}

test("render-index-heredoc: 定数どおりの文。見出し・本文は含めない", () => {
  const g = idx();
  const out = renderIndex(g, uniform("heredoc"), PATH);
  assert.ok(out.includes(RENDER.indexLead(g.turn)));
  assert.ok(out.includes(`isac memory --json --session ${REF} --agent claude-code <<'EOF'`));
  assert.ok(out.includes('{"v":1,"op":"find","input":{"turn":"abcd1234",'));
  for (const op of ["find", "read", "report", "none"]) assert.ok(out.includes(`"op":"${op}"`), op);
  assert.ok(out.includes(`"turn":"abcd1234"`));
  assert.ok(!out.includes("printf"));
  assert.equal(fences(out).length, 4);
  for (const f of fences(out)) assert.ok(f.endsWith("\nEOF"), f);
  assert.ok(!out.includes("要確認"));
});

test("render-index-pipe: パイプの書き方。ヒアドキュメントは出さない", () => {
  const out = renderIndex(idx(), uniform("pipe"), PATH);
  assert.ok(out.includes(`printf '%s\\n' '{"v":1,"op":"find","input":{"turn":"abcd1234",`));
  assert.ok(out.includes(`| isac memory --json --session ${REF} --agent claude-code`));
  assert.ok(!out.includes("<<'EOF'"));
  assert.equal(fences(out).length, 4);
  assert.notEqual(out, renderIndex(idx(), uniform("heredoc"), PATH));
});

test("render-index-review: reviewCount null と 0 は要確認の文なし、1 は GUIDANCE_TEXT の文、3 は件数を入れる", () => {
  for (const c of [null, 0]) assert.ok(!renderIndex(idx({ reviewCount: c }), uniform("heredoc"), PATH).includes("要確認"), String(c));
  const one = renderIndex(idx({ reviewCount: 1 }), uniform("heredoc"), PATH);
  assert.ok(one.includes("関連する記憶に要確認が 1 件あります"));
  assert.ok(one.includes(GUIDANCE_TEXT.reviewNotice(1)));
  assert.ok(renderIndex(idx({ reviewCount: 3 }), uniform("pipe"), PATH).includes("関連する記憶に要確認が 3 件あります"));
});

test("render-index-todos: index に添える todo は全文で、要確認の印を付ける", () => {
  const out = renderIndex(idx({ todos: [{ id: "t1", content: "API を直す", review_flag: null }, { id: "t2", content: "文書", review_flag: "needs_review" }] }), uniform("heredoc"), PATH);
  assert.ok(out.includes("- API を直す\n"));
  assert.ok(/- 文書 .*要確認/.test(out));
});

test("render-index-entry-kinds: path は isac、absolute は引用した入口を、4 つのコマンドすべてに入れる", () => {
  for (const style of ["heredoc", "pipe"] as const) {
    const p = fences(renderIndex(idx(), uniform(style), PATH));
    assert.equal(p.length, 4);
    assert.ok(p.every((f) => f.includes(`isac memory --json --session ${REF}`)));
    const a = fences(renderIndex(idx(), uniform(style), { kind: "absolute", file: "/opt/isac/bin/isac" }));
    assert.equal(a.length, 4);
    assert.ok(a.every((f) => f.includes(`'/opt/isac/bin/isac' memory --json --session ${REF} --agent claude-code`)), style);
    assert.ok(a.every((f) => !f.includes("isac memory --json")), style);
  }
});

test("render-absolute-space: 空白・引用符入りのパスでも bash -n を通り、1 つの引数として実行される", () => {
  const root = mkdtempSync(join(tmpdir(), "isac-render-"));
  try {
    for (const dirName of ["a b", "it's here", 'q"d $x']) {
      const dir = join(root, dirName);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "isac");
      writeFileSync(file, '#!/bin/sh\nprintf "ENTRY=%s\\n" "$0"\nfor a; do printf "[%s]\\n" "$a"; done\ncat\n');
      chmodSync(file, 0o755);
      for (const style of ["heredoc", "pipe"] as const) {
        const cmds = fences(renderIndex(idx(), uniform(style), { kind: "absolute", file }));
        assert.equal(cmds.length, 4);
        for (const cmd of cmds) {
          assert.equal(spawnSync("bash", ["-n"], { input: cmd + "\n", encoding: "utf8" }).status, 0, `${style}: ${cmd}`);
          const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
          assert.equal(r.status, 0, `${style} ${dirName}: ${r.stderr}`);
          const lines = r.stdout.split("\n");
          assert.equal(lines[0], `ENTRY=${file}`);
          assert.deepEqual(lines.slice(1, 7), ["[memory]", "[--json]", "[--session]", `[${REF}]`, "[--agent]", "[claude-code]"]);
          const req = JSON.parse(lines[7]);
          assert.equal(req.v, 1);
          assert.ok(["find", "read", "report", "none"].includes(req.op));
          assert.equal(req.input.turn, "abcd1234");
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("render-todos: 未完了の todo の一覧。要確認の印。0 件は空の文字列", () => {
  assert.equal(renderTodos({ mode: "todos", todos: [] }), "");
  const out = renderTodos({ mode: "todos", todos: [{ id: "t1", content: "A", review_flag: null }, { id: "t2", content: "B", review_flag: "needs_review" }] });
  assert.ok(out.includes(RENDER.todosTitle));
  assert.ok(out.includes("- A\n"));
  assert.ok(out.includes("- B ⚠️要確認"));
  assert.ok(!out.includes("isac memory"));
});

test("render-summary-review: 要約は見出しと本文を同じ行に出し（見出しが null なら本文だけ）、m1 の行に ⚠️要確認、空なら空の文字列", () => {
  assert.equal(renderSummary({ mode: "summary", memories: [], todos: [] }), "");
  const out = renderSummary({
    mode: "summary",
    memories: [
      { id: "m1", content: "接続先は設定から決める", headline: "接続先の\n見出し", review_flag: "needs_review" },
      { id: "m2", content: "二行\n目の本文", headline: null, review_flag: null },
    ],
    todos: [{ id: "t1", content: "やること", review_flag: null }],
  });
  assert.ok(out.includes(RENDER.summaryTitle));
  // 見出しと本文の両方を、改行を詰めた 1 行で出す（R114「見出しと本文を注入」）。文は RENDER.summaryItem だけが作る
  const m1 = out.split("\n").find((l) => l.includes("接続先は設定から決める"));
  assert.ok(m1 && m1.includes("接続先の 見出し") && m1.includes("⚠️要確認"), out);
  assert.equal(m1, `- ${RENDER.summaryItem("接続先の 見出し", "接続先は設定から決める")}${RENDER.reviewMark}`);
  assert.ok(m1.indexOf("接続先の 見出し") < m1.indexOf("接続先は設定から決める"), "見出しが本文より前");
  const m2 = out.split("\n").find((l) => l.includes("二行"));
  assert.ok(m2 && m2.includes("二行 目の本文") && !m2.includes("要確認"), out);
  assert.equal(m2, `- ${RENDER.summaryItem(null, "二行 目の本文")}`);
  assert.equal(RENDER.summaryItem(null, "本文"), "本文");
  assert.ok(RENDER.summaryItem("見出し", "本文").includes("見出し") && RENDER.summaryItem("見出し", "本文").includes("本文"));
  assert.ok(out.includes("- やること"));
  assert.ok(!out.includes("isac memory"));
});

test("render-block: 1 行の JSON で decision:block。reason に --session と印。特殊な値でも読める", () => {
  for (const reason of ["find", "report"] as const) {
    const s = renderBlock({ turn: "abcd1234", reason }, REF, uniform("heredoc"), PATH);
    assert.ok(!s.includes("\n"));
    const o = JSON.parse(s);
    assert.deepEqual(Object.keys(o).sort(), ["decision", "reason"]);
    assert.equal(o.decision, "block");
    assert.ok(o.reason.includes(`--session ${REF}`));
    assert.ok(o.reason.includes("abcd1234"));
    assert.ok(o.reason.includes(`"op":"${reason === "find" ? "find" : "report"}"`));
    assert.ok(o.reason.includes(reason === "find" ? RENDER.blockFind("abcd1234") : RENDER.blockReport("abcd1234")));
  }
  assert.ok(JSON.parse(renderBlock({ turn: "abcd1234", reason: "find" }, REF, uniform("heredoc"), PATH)).reason.includes('"op":"none"'));
  assert.ok(!JSON.parse(renderBlock({ turn: "abcd1234", reason: "report" }, REF, uniform("heredoc"), PATH)).reason.includes('"op":"none"'));
  const odd = JSON.parse(renderBlock({ turn: "abcd1234", reason: "find" }, REF, uniform("pipe"), { kind: "absolute", file: "/t m/\"q\"\n'x" }));
  assert.equal(odd.decision, "block");
  assert.ok(odd.reason.includes(`--session ${REF}`));
  assert.ok(odd.reason.includes("| '/t m/\"q\"\n'\\''x' memory --json") || odd.reason.includes("'/t m/\"q\"\n'\\''x' memory --json"));
});

test("render-session-ref-shape: sessionRef が 64 桁の小文字 16 進でなければ、案内も block も組まずに投げる（引用せずにコマンドへ入れるため）", () => {
  const bad = ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `${"a".repeat(63)};`, `${"a".repeat(32)} $(touch x)${"a".repeat(19)}`,
    'r"e\nf\\', `${"a".repeat(64)}\n`, ` ${"a".repeat(64)}`];
  for (const ref of bad) {
    for (const style of ["heredoc", "pipe"] as const) {
      assert.throws(() => renderIndex(idx({ sessionRef: ref }), uniform(style), PATH), /sessionRef/, `index ${JSON.stringify(ref)} ${style}`);
      for (const reason of ["find", "report"] as const) {
        assert.throws(() => renderBlock({ turn: "abcd1234", reason }, ref, uniform(style), PATH), /sessionRef/, `block ${JSON.stringify(ref)} ${reason} ${style}`);
      }
    }
  }
  // 正しい形は通る（0〜9・a〜f の 64 桁）
  const ok = "0123456789abcdef".repeat(4);
  assert.ok(renderIndex(idx({ sessionRef: ok }), uniform("heredoc"), PATH).includes(`--session ${ok} `));
  assert.ok(JSON.parse(renderBlock({ turn: "abcd1234", reason: "report" }, ok, uniform("pipe"), PATH)).reason.includes(`--session ${ok} `));
});

test("render-block-style: block の reason も style の書き方に従う", () => {
  assert.ok(JSON.parse(renderBlock({ turn: "abcd1234", reason: "report" }, REF, uniform("heredoc"), PATH)).reason.includes("<<'EOF'"));
  const p = JSON.parse(renderBlock({ turn: "abcd1234", reason: "report" }, REF, uniform("pipe"), PATH)).reason;
  assert.ok(p.includes("printf") && !p.includes("<<'EOF'"));
});

test("compose-order: 状態表示が先、案内が後。片方が null・空なら残りだけ", () => {
  const both = composeOutput("STATUS\n", "GUIDE");
  assert.ok(both.indexOf("STATUS") < both.indexOf("GUIDE"));
  assert.equal(both, "STATUS\n\nGUIDE");
  assert.equal(composeOutput(null, "GUIDE"), "GUIDE");
  assert.equal(composeOutput("", "GUIDE"), "GUIDE");
  assert.equal(composeOutput("STATUS", null), "STATUS");
  assert.equal(composeOutput("STATUS", ""), "STATUS");
  assert.equal(composeOutput(null, null), "");
  assert.equal(composeOutput("", ""), "");
});

test("render-no-duplicate: 要確認の文は GUIDANCE_TEXT から取り、RENDER に同じ文を持たない", () => {
  assert.ok(!JSON.stringify(Object.values(RENDER).map((v) => (typeof v === "function" ? (v as (a: string, b: string) => string)("1", "1") : v))).includes("件あります"));
});

test("Stop は find・none・report の書式を個別に選ぶ", () => {
  const styles = { find: "pipe", none: "heredoc", report: "heredoc", read: "pipe" } as const;
  const block = (reason: "find" | "report") =>
    JSON.parse(renderBlock({ reason, turn: "abcd1234" }, REF, styles, PATH)).reason as string;
  const find = block("find");
  assert.match(find, /printf .*"op":"find"/);
  assert.match(find, /<<'EOF'\n.*"op":"none"/);
  assert.match(block("report"), /<<'EOF'\n.*"op":"report"/);
});
