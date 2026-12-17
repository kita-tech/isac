// 案内と Stop の出力の文（Phase 3C 決めること 13）。文の定数は RENDER のこの 1 か所に置く。
// 要確認の文だけは 3B の GUIDANCE_TEXT が持つので、そこから取る（再定義しない）。
// コマンドの書き方は、確認記録にある style（heredoc・pipe）だけを出す。absolute は固定の入口の絶対パスを引用して入れる。
import { GUIDANCE_TEXT } from "../../../runtime/src/turn/handle";
import type { Guidance, Todo } from "../../../runtime/src/turn/model";
import type { CommandStyle, CommandStyles } from "./trial";

/** コマンドの入口。path は PATH 上の isac、absolute は実際の固定の入口の絶対パス。 */
export type EntryText = { kind: "path" } | { kind: "absolute"; file: string };

export const RENDER = {
  indexLead: (turn: string): string =>
    `## 記憶（この発言の印: ${turn}）\n場面を選んで記憶の見出しを引き、どれを読んだかを報告するまで、返答も作業も始めない。コマンドは次のとおり（この発言の印は ${turn}）。`,
  findLabel: "場面（design・build・test・review・release・investigate・operate から選ぶ）と作業を 1〜2 行にして見出しを引く:",
  readLabel: "出た見出しのうち要る記憶を全文で読む:",
  reportLabel: "返答の前に、読んだ・使った記憶を報告する（use=使った・skip=読んだが使わなかった・unread=見出しだけで外した。残りなら \"rest\"）:",
  noneLabel: "この発言で記憶を引かないとき:",
  todosTitle: "## 関連する自分の未完了タスク",
  summaryTitle: "## 関連する記憶",
  /** summary の記憶の 1 行（見出しと本文。見出しが無ければ本文だけ。どちらも改行を詰めた値を渡す） */
  summaryItem: (headline: string | null, content: string): string => (headline === null ? content : `${headline}: ${content}`),
  reviewMark: " ⚠️要確認",
  blockFind: (turn: string): string =>
    `この発言では、記憶の見出しをまだ出していません（印 ${turn}）。作業の場面を選んで次のように呼び、出た見出しのうちどれを読んだかを報告してから終えてください。引かないなら none を呼びます。`,
  blockReport: (turn: string): string =>
    `出した記憶の見出しのうち、どれを読んだかの報告がありません（印 ${turn}）。次のように呼んでから終えてください（use=使った・skip=読んだが使わなかった・unread rest=残りは見出しだけで外した）。`,
} as const;

/** シェルの 1 語にする。単一引用符で囲み、中の ' は '\'' にする（空白・引用符・改行・$ を含んでも 1 つの引数）。 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function entryWord(e: EntryText): string {
  return e.kind === "path" ? "isac" : shQuote(e.file);
}

// sessionRef は引用せずにコマンドへ入れるので、IF-02 の形（SHA-256 の小文字 16 進 64 桁）だけを受ける
const SESSION_REF_RE = /^[0-9a-f]{64}$/;

/** 1 つのコマンド（style の書き方）。JSON はキーの順を固定した 1 行。sessionRef の形が違えば投げる（案内を出さない）。 */
function command(req: unknown, sessionRef: string, style: CommandStyle, entry: EntryText): string {
  if (!SESSION_REF_RE.test(sessionRef)) throw new Error("sessionRef の形が違います");
  const head = `${entryWord(entry)} memory --json --session ${sessionRef} --agent claude-code`;
  const json = JSON.stringify(req);
  return style === "heredoc"
    ? `${head} <<'EOF'\n${json}\nEOF`
    : `printf '%s\\n' ${shQuote(json)} | ${head}`;
}

const fence = (c: string): string => "```bash\n" + c + "\n```";

type Op = "find" | "read" | "report" | "none";
function example(op: Op, turn: string, sessionRef: string, style: CommandStyle, entry: EntryText): string {
  const input =
    op === "find" ? { turn, scenes: ["design"], query: "<作業を 1〜2 行で>" }
    : op === "read" ? { id: "<見出しの ID>", turn }
    : op === "report" ? { turn, use: ["<ID>"], skip: [], unread: "rest" }
    : { turn };
  return fence(command({ v: 1, op, input }, sessionRef, style, entry));
}

const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ");

function todoLines(todos: Todo[]): string[] {
  return todos.map((t) => `- ${oneLine(t.content)}${t.review_flag === "needs_review" ? RENDER.reviewMark : ""}`);
}

/** index の案内。記憶の見出し・本文は含めない（印・呼び方・要確認の件数・todo だけ）。 */
export function renderIndex(g: Extract<Guidance, { mode: "index" }>, styles: CommandStyles, entry: EntryText): string {
  const ex = (op: Op): string => example(op, g.turn, g.sessionRef, styles[op], entry);
  const parts = [
    RENDER.indexLead(g.turn),
    RENDER.findLabel, ex("find"),
    RENDER.readLabel, ex("read"),
    RENDER.reportLabel, ex("report"),
    RENDER.noneLabel, ex("none"),
  ];
  if (g.reviewCount !== null && g.reviewCount > 0) parts.push(GUIDANCE_TEXT.reviewNotice(g.reviewCount));
  if (g.todos.length > 0) parts.push([RENDER.todosTitle, ...todoLines(g.todos)].join("\n"));
  return parts.join("\n");
}

/** 未完了の todo だけの案内（状態表示などで index にしないとき）。0 件は空。 */
export function renderTodos(g: Extract<Guidance, { mode: "todos" }>): string {
  return g.todos.length === 0 ? "" : [RENDER.todosTitle, ...todoLines(g.todos)].join("\n");
}

/** summary の案内。関連する記憶を見出しと本文で、todo を本文で出す（要確認は行に印を付ける）。どちらも無ければ空。 */
export function renderSummary(g: Extract<Guidance, { mode: "summary" }>): string {
  const blocks: string[] = [];
  if (g.memories.length > 0) {
    blocks.push([
      RENDER.summaryTitle,
      ...g.memories.map((m) => `- ${RENDER.summaryItem(m.headline === null ? null : oneLine(m.headline), oneLine(m.content))}${
        m.review_flag === "needs_review" ? RENDER.reviewMark : ""}`),
    ].join("\n"));
  }
  if (g.todos.length > 0) blocks.push([RENDER.todosTitle, ...todoLines(g.todos)].join("\n"));
  return blocks.join("\n\n");
}

/** Stop の block の出力。改行を含まない 1 行の JSON。 */
export function renderBlock(
  b: { turn: string; reason: "find" | "report" }, sessionRef: string, styles: CommandStyles, entry: EntryText,
): string {
  const lead = b.reason === "find" ? RENDER.blockFind(b.turn) : RENDER.blockReport(b.turn);
  const reason = `${lead}\n${command(
    b.reason === "find"
      ? { v: 1, op: "find", input: { turn: b.turn, scenes: ["design"], query: "<作業を 1〜2 行で>" } }
      : { v: 1, op: "report", input: { turn: b.turn, use: ["<ID>"], skip: [], unread: "rest" } },
    sessionRef, styles[b.reason], entry,
  )}`;
  const none = b.reason === "find" ? `\n${RENDER.noneLabel}\n${command({ v: 1, op: "none", input: { turn: b.turn } }, sessionRef, styles.none, entry)}` : "";
  return JSON.stringify({ decision: "block", reason: reason + none });
}

/** 状態表示を先、案内を後にして 1 つの出力にする。null・空の側は省く。 */
export function composeOutput(statusOutput: string | null, guidance: string | null): string {
  return [statusOutput, guidance].filter((s): s is string => s !== null && s !== "").map((s) => s.trimEnd()).join("\n\n");
}

/** SessionStart で手元の情報だけから出す行。 */
export function renderStart(project: string | null, update: boolean): string {
  return (project ? "ISAC: Memory connected | project: " + project + "\n" : "")
    + (update ? "ISAC: Update available (run 'isac status' for details)\n" : "");
}

/** legacy の on-prompt.sh と同じ説明と囲みで、CLI の色指定を外して表示する。 */
export function renderStatus(output: string): string {
  return [
    "## ISAC Status (CLI出力)",
    "以下は `isac status` コマンドの実際の出力です。この内容をそのまま表示してください。",
    "```", output.replace(/\x1b\[[0-9;]*m/g, "").replace(/\n$/, ""), "```",
  ].join("\n");
}
