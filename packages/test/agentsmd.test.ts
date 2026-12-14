// AGENTS.md の管理区画の判定・追記・更新・取り除き（packages/init/src/agentsmd.ts）。
// 取り除くと元のバイト列に戻ること（restore）と、断る場合・印の数え方・区画の後ろの本文を確かめる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { planAgentsMd, removeBlock, eolOf } from "../init/src/agentsmd";
import { renderBlock, renderBlockFrom, blockBodyHash, MARK_START, MARK_END, type Sep } from "../init/src/render";
import common from "../../templates/agents/memory-common.md";
import codex from "../../templates/agents/codex.md";

const real = (sep: Sep) => renderBlock("codex", sep);

/** 本文を変えた、正しいハッシュの区画を作る（区画の版を変えた render の代わり）。 */
function fake(body: string[]) {
  return (sep: Sep) =>
    [MARK_START, `<!-- isac:memory:hash sha256:${blockBodyHash(body, sep)} sep:${sep} -->`, ...body, MARK_END].join("\n");
}
const fakeV2 = fake(["## 版 2", "", "別の本文"]);
const crlf = (s: string) => s.split("\n").join("\r\n");

type Case = { name: string; orig: string | null; appended: (b: (sep: Sep) => string) => string; sep: Sep; action: "create" | "append" };
const CASES: Case[] = [
  { name: "absent", orig: null, appended: (b) => b("created") + "\n", sep: "created", action: "create" },
  { name: "empty", orig: "", appended: (b) => b("empty") + "\n", sep: "empty", action: "append" },
  { name: "lf", orig: "# Team\n", appended: (b) => "# Team\n\n" + b("eol") + "\n", sep: "eol", action: "append" },
  { name: "no-trailing-newline", orig: "# Team", appended: (b) => "# Team\n\n" + b("noeol") + "\n", sep: "noeol", action: "append" },
  { name: "crlf-file", orig: "# Team\r\n", appended: (b) => "# Team\r\n\r\n" + crlf(b("eol")) + "\r\n", sep: "eol", action: "append" },
  { name: "blank-lines", orig: "# Team\n\n\n", appended: (b) => "# Team\n\n\n\n" + b("eol") + "\n", sep: "eol", action: "append" },
  // 改行の無い末尾が \r: 区切りを \r\n にして、元の \r を行の中身として残す
  { name: "trailing-cr", orig: "# Team\r", appended: (b) => "# Team\r\r\n\r\n" + crlf(b("noeol")) + "\r\n", sep: "noeol", action: "append" },
  { name: "lf-trailing-cr", orig: "a\nb\r", appended: (b) => "a\nb\r\r\n\r\n" + b("noeol") + "\n", sep: "noeol", action: "append" },
  { name: "crlf-trailing-cr", orig: "a\r\nb\r", appended: (b) => "a\r\nb\r\r\n\r\n" + crlf(b("noeol")) + "\r\n", sep: "noeol", action: "append" },
  { name: "only-cr", orig: "\r", appended: (b) => "\r\r\n\r\n" + crlf(b("noeol")) + "\r\n", sep: "noeol", action: "append" },
];

for (const c of CASES) {
  test(`restore: ${c.name}（追記 → 区画の版を変えて update → 取り除くと元に戻る）`, () => {
    const p1 = planAgentsMd(c.orig, real);
    assert.ok(p1.action !== "refuse");
    assert.equal(p1.action, c.action);
    assert.equal(p1.next, c.appended(real), "追記後");
    assert.match(p1.next, new RegExp(`sep:${c.sep} -->`));

    // 同じ render でもう一度 → unchanged（バイト列も同じ）
    const p2 = planAgentsMd(p1.next, real);
    assert.deepEqual(p2, { action: "unchanged", next: p1.next });

    // 区画の版を変えた render → update（既存の sep を引き継ぐ）
    const p3 = planAgentsMd(p1.next, fakeV2);
    assert.ok(p3.action !== "refuse");
    assert.equal(p3.action, "update");
    assert.equal(p3.next, c.appended(fakeV2), "更新後");

    // 取り除く → 元のバイト列（null は next: null）
    assert.deepEqual(removeBlock(p3.next), { action: "removed", next: c.orig });
    // 版を変える前の区画からでも同じ
    assert.deepEqual(removeBlock(p1.next), { action: "removed", next: c.orig });
  });
}

test("crlf-file: 区画の行がすべて \\r\\n で、素の \\n が無い", () => {
  const p = planAgentsMd("# Team\r\n", real);
  assert.ok(p.action === "append");
  assert.ok(!/[^\r]\n/.test(p.next), "\\r の無い \\n がある");
  assert.ok(p.next.endsWith(MARK_END + "\r\n"));
});

test("eolOf: 最初の改行で決める（無ければ \\n）", () => {
  assert.equal(eolOf("a\r\nb\n"), "\r\n");
  assert.equal(eolOf("a\nb\r\n"), "\n");
  assert.equal(eolOf("abc"), "\n");
  assert.equal(eolOf(""), "\n");
  assert.equal(eolOf("\n"), "\n");
  assert.equal(eolOf("\r\n"), "\r\n");
});

test("crlf-file: CRLF の区画の改行を一部 \\n に変えた → update で CRLF に戻す（区画の外は同じ）", () => {
  const p = planAgentsMd("# Team\r\n", real);
  assert.ok(p.action === "append");
  const broken = p.next.replace("\r\n## ISAC", "\n## ISAC");
  assert.notEqual(broken, p.next);
  const u = planAgentsMd(broken, real);
  assert.deepEqual(u, { action: "update", next: p.next });
});

const appendedLf = "# Team\n\n" + real("eol") + "\n";

test("hand-edited: 区画の中の 1 文字を変えた → refuse（plan と remove）", () => {
  const edited = appendedLf.replace("## ISAC の記憶", "## ISAC の記臆");
  assert.notEqual(edited, appendedLf);
  assert.deepEqual(planAgentsMd(edited, real), { action: "refuse", reason: "hand-edited" });
  assert.deepEqual(removeBlock(edited), { action: "refuse", reason: "hand-edited" });
});

test("hand-edited: 区画の中に行を 1 つ足した・空行を消した → refuse", () => {
  const added = appendedLf.replace("## ISAC の記憶\n", "## ISAC の記憶\nメモ\n");
  assert.deepEqual(planAgentsMd(added, real), { action: "refuse", reason: "hand-edited" });
  const lines = appendedLf.split("\n");
  const i = lines.indexOf("", lines.indexOf(MARK_START));
  const dropped = [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n");
  assert.deepEqual(planAgentsMd(dropped, real), { action: "refuse", reason: "hand-edited" });
});

test("hand-edited: sep: の値を変えた → refuse", () => {
  for (const other of ["noeol", "created", "empty"]) {
    const edited = appendedLf.replace("sep:eol -->", `sep:${other} -->`);
    assert.notEqual(edited, appendedLf);
    assert.deepEqual(planAgentsMd(edited, real), { action: "refuse", reason: "hand-edited" }, other);
    assert.deepEqual(removeBlock(edited), { action: "refuse", reason: "hand-edited" }, other);
  }
});

test("hand-edited: ハッシュの行が無い・形が違う・知らない sep → refuse", () => {
  const lines = appendedLf.split("\n");
  const h = lines.indexOf(MARK_START) + 1;
  const variants = [
    [...lines.slice(0, h), ...lines.slice(h + 1)],
    lines.map((l, i) => (i === h ? l.toUpperCase() : l)),
    lines.map((l, i) => (i === h ? l.replace("sep:eol", "sep:other") : l)),
    lines.map((l, i) => (i === h ? l + " " : l)),
  ];
  for (const v of variants) assert.deepEqual(planAgentsMd(v.join("\n"), real), { action: "refuse", reason: "hand-edited" });
  // 印だけの区画（ハッシュの行が無い）
  assert.deepEqual(planAgentsMd(`${MARK_START}\n${MARK_END}\n`, real), { action: "refuse", reason: "hand-edited" });
});

test("partial-marker: 開始だけ・終わりだけ・終わりが先 → refuse", () => {
  for (const s of [
    `# Team\n${MARK_START}\n`,
    `# Team\n${MARK_END}\n`,
    `# Team\n${MARK_END}\nx\n${MARK_START}\n`,
    appendedLf + `${MARK_START}\n`,
  ]) {
    assert.deepEqual(planAgentsMd(s, real), { action: "refuse", reason: "partial-marker" }, s.slice(0, 60));
    assert.deepEqual(removeBlock(s), { action: "refuse", reason: "partial-marker" });
  }
});

test("multiple-blocks: 区画が 2 つ → refuse", () => {
  const two = appendedLf + "\n" + real("eol") + "\n";
  assert.deepEqual(planAgentsMd(two, real), { action: "refuse", reason: "multiple-blocks" });
  assert.deepEqual(removeBlock(two), { action: "refuse", reason: "multiple-blocks" });
});

test("marker-inline: 行の途中・` で囲んだ・前後に空白のある印は数えない → append", () => {
  const doc = [
    "# Team",
    `印は \`${MARK_START}\` と \`${MARK_END}\` の形`,
    `説明: ${MARK_START}`,
    ` ${MARK_START}`,
    `${MARK_END} `,
    "```",
    `\`${MARK_START}\``,
    "```",
    "",
  ].join("\n");
  const p = planAgentsMd(doc, real);
  assert.ok(p.action === "append");
  assert.equal(p.next, doc + "\n" + real("eol") + "\n");
  assert.deepEqual(removeBlock(doc), { action: "absent" });
  assert.deepEqual(removeBlock(p.next), { action: "removed", next: doc });
});

test("CRLF の行の印（行末の \\r）は印として数える", () => {
  const p = planAgentsMd("# Team\r\n", real);
  assert.ok(p.action === "append");
  assert.deepEqual(planAgentsMd(p.next, real), { action: "unchanged", next: p.next });
  // 印の行の後ろに \r が 2 つあれば印ではない（行末の \r は 1 つだけ除く）
  const extra = p.next.replace(MARK_START + "\r\n", MARK_START + "\r\r\n");
  assert.deepEqual(planAgentsMd(extra, real), { action: "refuse", reason: "partial-marker" });
});

test("content-after-block: 更新は区画だけを置き換え、取り除くと区画と区切りだけが消える", () => {
  const withAfter = appendedLf + "## 追記\n";
  const u = planAgentsMd(withAfter, fakeV2);
  assert.ok(u.action === "update");
  assert.equal(u.next, "# Team\n\n" + fakeV2("eol") + "\n" + "## 追記\n");
  assert.deepEqual(planAgentsMd(withAfter, real), { action: "unchanged", next: withAfter });
  assert.deepEqual(removeBlock(withAfter), { action: "removed", next: "# Team\n" + "## 追記\n" });
  assert.deepEqual(removeBlock(u.next), { action: "removed", next: "# Team\n" + "## 追記\n" });
});

test("content-after-block: 区画の前後に足した本文は、更新でも取り除きでも 1 バイトも変わらない（CRLF）", () => {
  const p = planAgentsMd("# Team\r\n", real);
  assert.ok(p.action === "append");
  const s = "前\r\n" + p.next + "\r\n## 追記\r\n末尾は改行なし";
  const u = planAgentsMd(s, fakeV2);
  assert.ok(u.action === "update");
  assert.equal(u.next, "前\r\n# Team\r\n\r\n" + crlf(fakeV2("eol")) + "\r\n\r\n## 追記\r\n末尾は改行なし");
  assert.deepEqual(removeBlock(s), { action: "removed", next: "前\r\n# Team\r\n\r\n## 追記\r\n末尾は改行なし" });
});

test("content-after-block: noeol の区画の後ろに本文 → 前の行の改行は残す（行をつなげない）", () => {
  const p = planAgentsMd("# Team", real);
  assert.ok(p.action === "append");
  assert.deepEqual(removeBlock(p.next + "## 追記\n"), { action: "removed", next: "# Team\n## 追記\n" });
});

test("created・empty の区画の外に本文がある → その本文だけを残す（ファイルは消さない）", () => {
  const created = real("created") + "\n";
  assert.deepEqual(removeBlock("# 前\n" + created + "後\n"), { action: "removed", next: "# 前\n後\n" });
  assert.deepEqual(removeBlock(created + "\n"), { action: "removed", next: "\n" });
  const empty = real("empty") + "\n";
  assert.deepEqual(removeBlock(empty), { action: "removed", next: "" });
  assert.deepEqual(removeBlock(empty + "後"), { action: "removed", next: "後" });
});

test("区画の終わりの印の後ろに改行が無い → 更新で改行を足さない・取り除ける", () => {
  const noTail = "# Team\n\n" + real("eol");
  assert.deepEqual(planAgentsMd(noTail, real), { action: "unchanged", next: noTail });
  const u = planAgentsMd(noTail, fakeV2);
  assert.deepEqual(u, { action: "update", next: "# Team\n\n" + fakeV2("eol") });
  assert.deepEqual(removeBlock(noTail), { action: "removed", next: "# Team\n" });
  assert.deepEqual(removeBlock(real("created")), { action: "removed", next: null });
});

test("記録した区切り（空行）を利用者が消した → 区画の外は消さない", () => {
  const s = "# Team\n" + real("eol") + "\n";
  assert.deepEqual(removeBlock(s), { action: "removed", next: "# Team\n" });
  const s2 = "# Team\n" + real("noeol") + "\n";
  assert.deepEqual(removeBlock(s2), { action: "removed", next: "# Team\n" });
});

test("区画の無いファイルの removeBlock → absent", () => {
  for (const s of ["", "# Team\n", "# Team", "\r\n"]) assert.deepEqual(removeBlock(s), { action: "absent" });
});

test("BOM 付きのファイル: BOM を残して追記し、取り除くと元に戻る", () => {
  const orig = "\uFEFF# Team\n";
  const p = planAgentsMd(orig, real);
  assert.ok(p.action === "append");
  assert.ok(p.next.startsWith("\uFEFF# Team\n\n"));
  assert.deepEqual(removeBlock(p.next), { action: "removed", next: orig });
});

test("特殊文字を含む本文（絵文字・NUL・タブ・$&）の前後でもバイト列が戻る", () => {
  const orig = "# チーム 🚀\t$& $1 \\n\0\n\n";
  const p = planAgentsMd(orig, real);
  assert.ok(p.action === "append");
  assert.deepEqual(removeBlock(p.next), { action: "removed", next: orig });
  const u = planAgentsMd(p.next + "後ろ $' $`\n", fakeV2);
  assert.ok(u.action === "update");
  assert.ok(u.next.endsWith("\n後ろ $' $`\n"));
});

test("BOM: created・empty の区画の前にエディタが BOM を足した → 印として数え、更新・取り除きで BOM を残す", () => {
  for (const sep of ["created", "empty"] as const) {
    const s = "\uFEFF" + real(sep) + "\n";
    assert.deepEqual(planAgentsMd(s, real), { action: "unchanged", next: s }, sep);
    assert.deepEqual(planAgentsMd(s, fakeV2), { action: "update", next: "\uFEFF" + fakeV2(sep) + "\n" }, sep);
    // created でも BOM が残るのでファイルは消さない
    assert.deepEqual(removeBlock(s), { action: "removed", next: "\uFEFF" }, sep);
    assert.deepEqual(removeBlock(s + "後\n"), { action: "removed", next: "\uFEFF後\n" }, sep);
  }
  // BOM は先頭の 1 つだけ: 2 つ目の行の BOM・BOM 2 つは印ではない
  const two = "\uFEFF\uFEFF" + real("created") + "\n";
  assert.deepEqual(planAgentsMd(two, real), { action: "refuse", reason: "partial-marker" });
  const second = "# T\n\uFEFF" + real("eol") + "\n";
  assert.deepEqual(planAgentsMd(second, real), { action: "refuse", reason: "partial-marker" });
});

test("雛形が CRLF・CR だけ: 作る → もう一度で unchanged、取り除くと元のバイト列（hand-edited にならない）", () => {
  const variants: Array<[string, (t: string) => string]> = [
    ["crlf", (t) => t.split("\n").join("\r\n")],
    ["cr", (t) => t.split("\n").join("\r")],
  ];
  for (const [name, conv] of variants) {
    const parts = [common, codex].map(t => conv(t.replace(/\r\n?/g, "\n")));
    const render = (sep: Sep) => renderBlockFrom(parts, sep);
    for (const c of CASES) {
      const p1 = planAgentsMd(c.orig, render);
      assert.ok(p1.action === c.action, `${name} ${c.name}: ${p1.action}`);
      assert.deepEqual(planAgentsMd(p1.next, render), { action: "unchanged", next: p1.next }, `${name} ${c.name} 再実行`);
      // LF の雛形で作った物と同じバイト列なので、LF の雛形でも unchanged
      assert.deepEqual(planAgentsMd(p1.next, real), { action: "unchanged", next: p1.next }, `${name} ${c.name} LF の雛形`);
      assert.deepEqual(removeBlock(p1.next), { action: "removed", next: c.orig }, `${name} ${c.name} 取り除き`);
    }
  }
});
