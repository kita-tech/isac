import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MEMORY_SCENES, MEMORY_CATEGORIES } from "../../memory-service/src/core/constants";
import { renderBlock, renderBlockFrom, blockBodyHash, MARK_START, MARK_END, type Sep } from "../init/src/render";
import common from "../../templates/agents/memory-common.md";
import codex from "../../templates/agents/codex.md";

const OPS = new URL("../../docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json", import.meta.url);
const ops: Array<{ name: string; request: unknown }> = JSON.parse(readFileSync(fileURLToPath(OPS), "utf8"));
const SEPS: Sep[] = ["created", "empty", "eol", "noeol"];

test("両端の印・ハッシュの行・sep", () => {
  for (const sep of SEPS) {
    const lines = renderBlock("codex", sep).split("\n");
    assert.equal(lines[0], MARK_START);
    assert.equal(lines[lines.length - 1], MARK_END);
    const m = /^<!-- isac:memory:hash sha256:([0-9a-f]{64}) sep:(\w+) -->$/.exec(lines[1]);
    assert.ok(m, `ハッシュの行の形: ${lines[1]}`);
    assert.equal(m[2], sep);
    assert.equal(m[1], blockBodyHash(lines.slice(2, -1), sep));
  }
});

test("sep を変えるとハッシュが変わる", () => {
  assert.notEqual(blockBodyHash(["a"], "eol"), blockBodyHash(["a"], "noeol"));
  assert.notEqual(blockBodyHash(["a"], "eol"), blockBodyHash(["b"], "eol"));
});

test("場面と分類の一覧がすべて入る", () => {
  const b = renderBlock("codex", "created");
  const lines = b.split("\n");
  const list = (a: readonly string[]) => a.map((x) => `\`${x}\``).join("・");
  assert.ok(lines.includes(`場面は次から選ぶ（複数可）: ${list(MEMORY_SCENES)}`), "場面の行");
  assert.ok(lines.includes(`- \`category\` は主題に合うものを次から 1 つ選ぶ: ${list(MEMORY_CATEGORIES)}`), "分類の行");
  assert.ok(!b.includes("{{"), "差し込み漏れ");
});

test("operations.json の要求がそのまま入る", () => {
  const b = renderBlock("codex", "created");
  for (const name of ["save-new", "find-one", "read-review"]) {
    const c = ops.find((x) => x.name === name);
    assert.ok(c, name);
    assert.ok(b.includes(JSON.stringify(c.request)), name);
  }
});

test("呼び方が入り、前提にしない物が入らない", () => {
  const b = renderBlock("codex", "created");
  assert.ok(b.includes("isac memory --json --agent codex"));
  for (const bad of ["isac-memory-report", "--turn", "/isac-", "http://", "https://", "/home/", "昇格"]) {
    assert.ok(!b.includes(bad), `含まれてはいけない: ${bad}`);
  }
  assert.ok(!/escalat/i.test(b), "escalat（大文字小文字を問わない）");
});

test("標準入力で渡す具体例（echo は使わない）", () => {
  const b = renderBlock("codex", "created");
  assert.ok(b.includes("isac memory --json --agent codex <<'EOF'\n"));
  assert.ok(/\n\{[^\n]*\}\nEOF\n/.test(b));
  assert.ok(!b.includes("printf"));
  assert.ok(!/echo [^\n]*\| *isac/.test(b));
});

test("固定の 3 つの規則の文", () => {
  const b = renderBlock("codex", "created");
  assert.ok(b.includes("接続できなければ、記憶を使わずに作業を続ける。"));
  assert.ok(b.includes("保存できなかったら、利用者に伝える。"));
  assert.ok(b.includes("`WRITE_UNKNOWN` は保存されたかを確かめるまで送り直さない。"));
});

test("接続の案内は短く、権限の設定は README に任せる", () => {
  const b = renderBlock("codex", "created");
  assert.ok(b.includes("ISAC は Codex の設定を変えない。"));
  assert.ok(!b.includes(":root"), "ファイルシステム全体の読み取りを勧めない");
  assert.ok(!b.includes("permissions."), "権限のプロファイルの設定は区画に書かない");
  assert.ok(!b.includes("config.toml"));
  assert.ok(!b.includes("0.177.4"), "版の番号は区画に入れない");
  assert.ok(b.includes("ISAC の README の「Codex で使う」"));
  assert.ok(b.includes("`UNAVAILABLE` を返す。そのときは記憶を使わずに作業を続け、記憶を使えなかったことを利用者に伝える。"));
  assert.ok(b.includes("Codex の設定や権限を変えるよう利用者に求めない"));
});

test("同じ入力は同じ文字列・改行は \\n だけ", () => {
  assert.equal(renderBlock("codex", "eol"), renderBlock("codex", "eol"));
  assert.ok(!renderBlock("codex", "eol").includes("\r"));
  assert.ok(!renderBlock("codex", "eol").endsWith("\n"));
});

test("雛形の改行が CRLF・CR だけでも、LF の雛形と同じ区画（ハッシュも同じ）になる", () => {
  const toCrlf = (t: string) => t.split("\n").join("\r\n");
  const toCr = (t: string) => t.split("\n").join("\r");
  const [commonLF, codexLF] = [common, codex].map(t => t.replace(/\r\n?/g, "\n"));
  for (const sep of SEPS) {
    const lf = renderBlock("codex", sep);
    // LF の雛形からは renderBlock と同じバイト列（雛形を分けたことで変わらない）
    assert.equal(renderBlockFrom([commonLF, codexLF], sep), lf, `lf ${sep}`);
    assert.equal(renderBlockFrom([toCrlf(commonLF), toCrlf(codexLF)], sep), lf, `crlf ${sep}`);
    assert.equal(renderBlockFrom([toCr(commonLF), toCr(codexLF)], sep), lf, `cr ${sep}`);
    // 混ざっていても同じ
    assert.equal(renderBlockFrom([toCrlf(commonLF), toCr(codexLF)], sep), lf, `mixed ${sep}`);
    assert.ok(!renderBlockFrom([toCrlf(commonLF), toCrlf(codexLF)], sep).includes("\r"), `\\r が残らない ${sep}`);
  }
});
