// 編集の記録の組み立て（Phase 3D Task 5）。分類・要約・見出しは .claude/hooks/post-edit.sh と同じにする。
// 通信も状態も持たない。除外の判定はマスク前の名前で、本文の組み立てはマスク後のパスで行う（呼び出し側が順番を守る）。
import type { EditStoreBody } from "../../client/src/client";
import { LIMITS } from "./limits";

export type { EditStoreBody };

/** 記録しないファイル名か（post-edit.sh の case と同じ）。マスク前のファイル名を渡す。 */
export function isExcludedFile(filename: string): boolean {
  // post-edit.sh は $(basename …) が末尾の改行を落とした名前で判定する。改行を足して除外を抜けられないようにそろえる
  const n = filename.replace(/\n+$/, "");
  return (
    n === ".env" || n.startsWith(".env.") || n.endsWith(".pem") || n.endsWith(".key") ||
    n.startsWith("credentials.") || n.startsWith("secrets.") || n.includes("secret") || n.includes("credential")
  );
}

/** ディレクトリから決める分類。先の行が勝つ（post-edit.sh の case の順）。 */
const DIR_CATEGORIES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["test", ["test", "tests", "spec", "__tests__"]],
  ["docs", ["doc", "docs", "documentation"]],
  ["ui", ["component", "components", "ui", "view", "views", "pages"]],
  ["api", ["api", "routes", "endpoint", "handlers"]],
  ["infra", ["infra", "deploy", "ci", "cd", ".github"]],
  ["database", ["db", "database", "migration", "models", "schema"]],
  ["security", ["auth", "security", "permission"]],
];

type Kind = {
  exts: readonly string[];
  /** 要約の先頭の種類名。無ければ「ファイル編集: <名前>」 */
  label?: string;
  tags: readonly [string, ...string[]];
  /** ディレクトリで分類が決まらなかったときの分類 */
  category?: string;
};

// c・h と C++ の tags は post-edit.sh が空にする種類。v1 は必ず 1 つ以上付ける（意図した差）
const KINDS: readonly Kind[] = [
  { exts: ["py"], label: "Python", tags: ["python"], category: "backend" },
  { exts: ["js", "ts"], label: "JavaScript/TypeScript", tags: ["javascript"] },
  { exts: ["tsx", "jsx"], label: "JavaScript/TypeScript", tags: ["react"], category: "frontend" },
  { exts: ["vue"], tags: ["vue"], category: "frontend" },
  { exts: ["php"], label: "PHP", tags: ["php"], category: "backend" },
  { exts: ["md"], label: "ドキュメント", tags: ["markdown"], category: "docs" },
  { exts: ["yaml", "yml"], label: "設定", tags: ["yaml", "config"] },
  { exts: ["json"], label: "JSON", tags: ["json", "config"] },
  { exts: ["sh"], label: "シェルスクリプト", tags: ["bash", "shell"] },
  { exts: ["go"], label: "Go", tags: ["golang"], category: "backend" },
  { exts: ["rs"], label: "Rust", tags: ["rust"], category: "backend" },
  { exts: ["rb"], label: "Ruby", tags: ["ruby"], category: "backend" },
  { exts: ["java"], label: "Java", tags: ["java"], category: "backend" },
  { exts: ["swift"], label: "Swift", tags: ["swift"] },
  { exts: ["kt", "kts"], label: "Kotlin", tags: ["java"], category: "backend" },
  { exts: ["c", "h"], label: "C", tags: ["c"] },
  { exts: ["cpp", "hpp", "cc", "cxx"], label: "C++", tags: ["cpp"] },
  { exts: ["css", "scss", "sass", "less"], label: "スタイル", tags: ["css"], category: "ui" },
  { exts: ["html", "htm"], label: "HTML", tags: ["html"], category: "frontend" },
  { exts: ["sql"], label: "SQL", tags: ["sql"], category: "database" },
  { exts: ["dockerfile", "Dockerfile"], label: "Docker", tags: ["docker"], category: "infra" },
];
const UNKNOWN: Kind = { exts: [], tags: ["file-edit"] };

const HEADLINE_SUFFIX = "」の編集の記録。このファイルの変更の経緯を追うときに要る";

/** 見出し。制御文字と行を分ける文字は空白にし、80 コードポイントを超える分は名前の先頭を削って … を付ける。 */
function headlineOf(filename: string): string {
  const chars = Array.from(filename.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, " "));
  const room = LIMITS.headline - 1 - Array.from(HEADLINE_SUFFIX).length;
  const shown = chars.length <= room ? chars.join("") : "…" + chars.slice(-(room - 1)).join("");
  return "「" + shown + HEADLINE_SUFFIX;
}

/** マスク後の絶対パスから POST /store の本文を作る。送れない値は理由を返す。 */
export function buildEditRecord(i: {
  maskedPath: string;
  projectId: string;
  sessionId: string;
  user: string;
  teamId: string | null;
}): { ok: EditStoreBody } | { skip: "invalid-path" | "metadata-limit" } {
  const path = i.maskedPath;
  const slash = path.lastIndexOf("/");
  const filename = path.slice(slash + 1);
  // u フラグの \p{Surrogate} は、対になっていないサロゲートだけに当たる
  if (!path.startsWith("/") || filename === "" || /\p{Surrogate}/u.test(path)) return { skip: "invalid-path" };
  const directory = path.slice(0, slash).replace(/\/+$/, "") || "/";
  // 拡張子の無い名前は、名前の全体を拡張子として扱う（シェルの ${FILENAME##*.} と同じ）
  const extension = filename.slice(filename.lastIndexOf(".") + 1);
  const kind = KINDS.find((k) => k.exts.includes(extension)) ?? UNKNOWN;
  const byDirectory = DIR_CATEGORIES.find(([, words]) => words.some((w) => directory.includes(w)))?.[0];
  const metadata: EditStoreBody["metadata"] = {
    file: path,
    filename,
    extension,
    directory,
    action: "edit",
    user: i.user,
    team_id: i.teamId ?? "",
  };
  if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > LIMITS.metadataBytes) return { skip: "metadata-limit" };
  return {
    ok: {
      content: kind.label === undefined ? `ファイル編集: ${filename}` : `${kind.label}: ${filename} を編集`,
      headline: headlineOf(filename),
      type: "work",
      importance: 0.3,
      scope: "project",
      scope_id: i.projectId,
      category: byDirectory ?? kind.category ?? "other",
      tags: [kind.tags[0], ...kind.tags.slice(1)],
      scenes: ["build"],
      source: "hook:post-edit",
      session_id: i.sessionId,
      metadata,
    },
  };
}
