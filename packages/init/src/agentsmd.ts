// AGENTS.md の ISAC の管理区画の判定・追記・更新・取り除き。純粋な関数だけで、ファイルは読み書きしない。
// 区画は「行全体が開始の印と一致する行」から「行全体が終わりの印と一致する行」まで（行末の \r は除いて比べる）。
// 区画の外は 1 バイトも変えない。追記で足した区切りは区画のハッシュの行の sep に記録し、取り除くと元のバイト列に戻す。
import { MARK_START, MARK_END, blockBodyHash, type Sep } from "./render";

export type RefuseReason = "partial-marker" | "multiple-blocks" | "hand-edited";
export type Plan =
  | { action: "create" | "append" | "update" | "unchanged"; next: string }
  | { action: "refuse"; reason: RefuseReason };
export type RemoveResult =
  | { action: "removed"; next: string | null }
  | { action: "absent" }
  | { action: "refuse"; reason: RefuseReason };

const BOM = "\uFEFF";
const HASH_LINE = /^<!-- isac:memory:hash sha256:([0-9a-f]{64}) sep:(created|empty|eol|noeol) -->$/;

/** 1 行。text は行末の改行（\n か \r\n）を除いた中身、eol はその改行（最後の行で改行が無ければ ""）。 */
type Line = { text: string; eol: string };

/** ファイルの改行の形。最初の改行の前が \r なら \r\n、それ以外（改行が無いときも）は \n。 */
export function eolOf(s: string): "\n" | "\r\n" {
  const i = s.indexOf("\n");
  return i > 0 && s[i - 1] === "\r" ? "\r\n" : "\n";
}

/** 行に分ける。つなぎ直す（text + eol を並べる）と元の文字列に戻る。 */
function splitLines(s: string): Line[] {
  const out: Line[] = [];
  let pos = 0;
  while (pos < s.length) {
    const i = s.indexOf("\n", pos);
    if (i < 0) {
      out.push({ text: s.slice(pos), eol: "" });
      break;
    }
    const cr = i > pos && s[i - 1] === "\r";
    out.push({ text: s.slice(pos, cr ? i - 1 : i), eol: cr ? "\r\n" : "\n" });
    pos = i + 1;
  }
  return out;
}

const join = (lines: Line[]) => lines.map((l) => l.text + l.eol).join("");

type Found =
  | { kind: "none" }
  | { kind: "refuse"; reason: RefuseReason }
  | { kind: "block"; start: number; end: number; sep: Sep };

/** 区画を探して確かめる。印の数・順序・ハッシュの行・本文のハッシュを見る。 */
function findBlock(lines: Line[]): Found {
  const starts: number[] = [];
  const ends: number[] = [];
  lines.forEach((l, i) => {
    // ファイルの先頭の BOM（U+FEFF）1 つだけは印との比較で無視する（エディタが足すことがある）
    const t = i === 0 && l.text.startsWith(BOM) ? l.text.slice(1) : l.text;
    if (t === MARK_START) starts.push(i);
    else if (t === MARK_END) ends.push(i);
  });
  if (starts.length === 0 && ends.length === 0) return { kind: "none" };
  if (starts.length !== ends.length) return { kind: "refuse", reason: "partial-marker" };
  if (starts.length > 1) return { kind: "refuse", reason: "multiple-blocks" };
  const start = starts[0];
  const end = ends[0];
  if (end < start) return { kind: "refuse", reason: "partial-marker" };
  const m = start + 1 < end ? HASH_LINE.exec(lines[start + 1].text) : null;
  if (!m) return { kind: "refuse", reason: "hand-edited" };
  const sep = m[2] as Sep;
  const body = lines.slice(start + 2, end).map((l) => l.text);
  if (blockBodyHash(body, sep) !== m[1]) return { kind: "refuse", reason: "hand-edited" };
  return { kind: "block", start, end, sep };
}

/** 区画がファイルの先頭の行から始まり、その行が BOM 付きなら BOM（置き換え・取り除きで残すため）。 */
const leadingBom = (lines: Line[], start: number) => (start === 0 && lines[0].text.startsWith(BOM) ? BOM : "");

/** 区画の文字列（改行は \n、末尾の改行なし）を、ファイルの改行の形にする。 */
const withEol = (block: string, eol: string) => (eol === "\n" ? block : block.split("\n").join(eol));

/**
 * AGENTS.md に区画を入れる・更新する計画を作る。existing は今の中身（ファイルが無ければ null）。
 * render(sep) は区画（renderBlock("codex", sep) など）を返す。
 * - 区画が無い: null → create（sep:created）、"" → append（sep:empty）、改行で終わる → append（sep:eol。空行を 1 つ挟む）、
 *   改行で終わらない → append（sep:noeol。改行と空行を足す）。区画の後ろにも改行を 1 つ付ける。
 * - 区画がある: 既存の sep のまま区画の行だけを置き換える（終わりの印の行の改行と、区画の外はそのまま）。
 *   バイト列が変わらなければ unchanged。
 * - 片側だけの印・区画が 2 つ以上・ハッシュの不一致 → refuse。
 */
export function planAgentsMd(existing: string | null, render: (sep: Sep) => string): Plan {
  if (existing === null) return { action: "create", next: render("created") + "\n" };
  const eol = eolOf(existing);
  const lines = splitLines(existing);
  const f = findBlock(lines);
  if (f.kind === "refuse") return { action: "refuse", reason: f.reason };
  if (f.kind === "none") {
    if (existing === "") return { action: "append", next: render("empty") + "\n" };
    if (existing.endsWith("\n")) return { action: "append", next: existing + eol + withEol(render("eol"), eol) + eol };
    // 末尾が \r（改行なし）なら、区切りを \r\n にする。\n を足すと元の \r とつながって \r\n と読まれ、
    // 取り除くときに元の \r まで消えてしまうため（\r\n なら元の \r は行の中身として残る）。
    // 区画の改行は、追記の後にファイルを読んだときの形（最初の改行で決まる）に合わせる。
    const sepEol = existing.endsWith("\r") ? "\r\n" : eol;
    const blockEol = eolOf(existing + sepEol);
    return { action: "append", next: existing + sepEol + sepEol + withEol(render("noeol"), blockEol) + blockEol };
  }
  const blockText = withEol(render(f.sep), eol);
  const next =
    join(lines.slice(0, f.start)) + leadingBom(lines, f.start) + blockText + lines[f.end].eol + join(lines.slice(f.end + 1));
  return { action: next === existing ? "unchanged" : "update", next };
}

/**
 * 区画を取り除く。区画の行・終わりの印の行の改行・sep に記録した区切りだけを消す。
 * - eol: 区画の直前の空行 1 つを消す。
 * - noeol: 区画の直前の空行 1 つを消し、区画の後ろに何も無ければ、その前の行の改行も消す
 *   （後ろに本文があるときは、行がつながらないように改行を残す）。
 * - empty・created: 前は何も消さない。created で区画の外が空なら next: null（ファイルを消す）。
 * 記録した区切りが見当たらない（利用者が消した）ときは、区画の外を消さない。
 * 区画の行の先頭の BOM（ファイルの先頭）は残す（created で BOM だけが残ればファイルは消さない）。
 * 改行の無い末尾が \r だったファイルは、追記で \r\n の区切りを足しているので、前の行の \r\n を消すと元の \r に戻る。
 */
export function removeBlock(existing: string): RemoveResult {
  const lines = splitLines(existing);
  const f = findBlock(lines);
  if (f.kind === "none") return { action: "absent" };
  if (f.kind === "refuse") return { action: "refuse", reason: f.reason };
  const before = lines.slice(0, f.start);
  const after = lines.slice(f.end + 1);
  if (f.sep === "eol" || f.sep === "noeol") {
    const last = before[before.length - 1];
    if (last && last.text === "" && last.eol !== "") {
      before.pop();
      const prev = before[before.length - 1];
      if (f.sep === "noeol" && after.length === 0 && prev && prev.eol !== "") {
        before[before.length - 1] = { text: prev.text, eol: "" };
      }
    }
  }
  const next = leadingBom(lines, f.start) + join(before) + join(after);
  if (f.sep === "created" && next === "") return { action: "removed", next: null };
  return { action: "removed", next };
}
