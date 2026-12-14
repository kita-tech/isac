// AGENTS.md に入れる ISAC の管理区画の生成。純粋な関数だけで、ファイルは読み書きしない。
// 雛形（templates/agents/*.md）と保存の例（examples/operations.json）はビルド時に取り込む（実行時には読まない）。
// 場面と分類の一覧は memory-service/src/core/constants.ts から作る（手で写さない）。
import { createHash } from "node:crypto";
import { MEMORY_SCENES, MEMORY_CATEGORIES } from "../../../memory-service/src/core/constants";
import common from "../../../templates/agents/memory-common.md";
import codex from "../../../templates/agents/codex.md";
import operations from "../../../docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json";

/** 追記で足した区切りの種類（ハッシュの行に記録する）。 */
export type Sep = "created" | "empty" | "eol" | "noeol";

export const MARK_START = "<!-- isac:memory:start v1 -->";
export const MARK_END = "<!-- isac:memory:end -->";

/**
 * 区画の本文のハッシュ。bodyLines は、ハッシュの行と両端の印の行を除いた本文の行。
 * 行を `\n` でつなぎ、`\0` と sep を足した文字列の SHA-256（16 進、小文字）。
 * sep を書き換えても、手での編集として見つかる。
 */
export function blockBodyHash(bodyLines: string[], sep: Sep): string {
  return createHash("sha256").update(`${bodyLines.join("\n")}\0${sep}`, "utf8").digest("hex");
}

function example(name: string): string {
  const c = (operations as Array<{ name: string; request: unknown }>).find((x) => x.name === name);
  if (!c) throw new Error(`examples/operations.json に ${name} が無い`);
  return JSON.stringify(c.request);
}

/**
 * 区画を作る。開始の印の行から終わりの印の行まで（両端を含む、末尾の改行なし、改行は `\n`）。
 * 2 行目は `<!-- isac:memory:hash sha256:<64 桁> sep:<sep> -->`。
 */
export function renderBlock(agent: "codex", sep: Sep): string {
  return renderBlockFrom([common, agent === "codex" ? codex : ""], sep);
}

/**
 * 雛形の中身（parts）から区画を作る（renderBlock の本体。雛形を差し替えて確かめるために分けている）。
 * 雛形の改行（\r\n・\r）は \n にそろえてからつなぐ。雛形のファイルが CRLF でも、区画の本文に \r を残さないため
 * （残ると、読み直したときに行末の \r が除かれてハッシュが合わず、手での編集と見なされる）。
 */
export function renderBlockFrom(parts: string[], sep: Sep): string {
  const body = parts
    .map((p) => p.replace(/\r\n?/g, "\n").replace(/\s+$/, ""))
    .join("\n\n")
    .replaceAll("{{SCENES}}", MEMORY_SCENES.map((s) => `\`${s}\``).join("・"))
    .replaceAll("{{CATEGORIES}}", MEMORY_CATEGORIES.map((s) => `\`${s}\``).join("・"))
    .replaceAll("{{SAVE_EXAMPLE}}", example("save-new"))
    .replaceAll("{{FIND_EXAMPLE}}", example("find-one"))
    .replaceAll("{{READ_EXAMPLE}}", example("read-review"));
  const bodyLines = body.split("\n");
  const hashLine = `<!-- isac:memory:hash sha256:${blockBodyHash(bodyLines, sep)} sep:${sep} -->`;
  return [MARK_START, hashLine, ...bodyLines, MARK_END].join("\n");
}
