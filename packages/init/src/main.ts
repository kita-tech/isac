// isac init の Node 側の入口（packages/dist/init.mjs）。
//   node packages/dist/init.mjs agents-md --root <dir> [--dry-run] [--remove]
//   node packages/dist/init.mjs project-id --root <dir>
//   node packages/dist/init.mjs project-id --check <id>
// 触るのは <root>/AGENTS.md だけ（子のディレクトリの AGENTS.md は見ない）。
// 標準出力の 1 行目は `<create|append|update|unchanged|removed|absent> <path>`。unchanged・absent 以外は続けて差分を出す。
// 断るときは標準エラーに `<理由> <path>` と説明を出して終了 1。引数の誤り・生成物とソースの不一致は終了 2。
// project-id は <root>/.isac.yaml だけを読み（親は探さない）、ID を標準出力に出す。ファイルが無ければ空で終了 0、
// project_id の行が無ければ `missing-project-id <path>` で終了 1、値が不正・行末コメント付き・通常のファイルでない・
// 読めないときは `CONFIG <path>` で終了 2（読み方は Phase 1 の resolveConfig と同じ parseProjectId）。
// project-id --check <id> は、isac init が新しく書く `project_id: <id>` の行を同じ読み方で読み戻して <id> になるかを確かめる。
// なれば終了 0（何も出さない）、ならなければ `invalid-project-id` と説明を標準エラーに出して終了 1。
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildHash } from "../../cli/src/buildhash";
import { IsacError } from "../../client/src/errors";
import { parseProjectId } from "../../runtime/src/config";
import { planAgentsMd, removeBlock } from "./agentsmd";
import { renderBlock } from "./render";

declare const __ISAC_BUILD_HASH__: string | undefined;

export type InitIo = {
  stdout(s: string): void;
  stderr(s: string): void;
  /** ISAC のソースのディレクトリ。省略時は dist/init.mjs の実パスの 2 つ上。 */
  isacDir?: string;
  /** 生成物に埋めたハッシュ。省略時は __ISAC_BUILD_HASH__。 */
  buildHash?: string | null;
};

const processIo: InitIo = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
};

class UsageError extends Error {}

const REASON_TEXT: Record<string, string> = {
  "partial-marker": "ISAC の区画の開始か終わりの印の片方だけがあります。印を直してから流し直してください",
  "multiple-blocks": "ISAC の区画が 2 つ以上あります。1 つにしてから流し直してください",
  "hand-edited": "ISAC の区画が手で変えられています（ハッシュが合いません）。区画を消すか元に戻してから流し直してください",
  symlink: "AGENTS.md がシンボリックリンクです。リンク先は変えません",
  hardlink: "AGENTS.md にハードリンクがあります（リンクの数が 2 以上）。置き換えるとリンクが切れるので変えません",
  "read-failed": "AGENTS.md を読めません（通常のファイルでない・権限が無い・UTF-8 でない）",
  "write-failed": "AGENTS.md を書けませんでした（元のファイルは変えていません）",
};

function refuse(io: InitIo, reason: string, path: string): number {
  io.stderr(`${reason} ${path}\n${REASON_TEXT[reason] ?? ""}\n`);
  return 1;
}

/** project-id の引数: --root <dir> か --check <id> のどちらか 1 つ。 */
type ProjectIdArgs = { root: string } | { check: string };
function parseProjectIdArgs(argv: string[]): ProjectIdArgs {
  let root: string | null = null;
  let check: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") {
      if (root !== null) throw new UsageError("--root が重なっています");
      if (i + 1 >= argv.length || argv[i + 1] === "") throw new UsageError("--root の値がありません");
      root = argv[++i];
    } else if (a === "--check") {
      if (check !== null) throw new UsageError("--check が重なっています");
      if (i + 1 >= argv.length) throw new UsageError("--check の値がありません");
      check = argv[++i];
    } else {
      throw new UsageError(`知らない引数です: ${a}`);
    }
  }
  if (root !== null && check !== null) throw new UsageError("--root と --check は一緒に使えません");
  if (check !== null) return { check };
  if (root === null) throw new UsageError("--root か --check が必要です");
  return { root };
}

/** isac init が書く行を共通の読み方で読み戻し、同じ ID になるかを確かめる（空・空白・NBSP・引用符・改行などを断る）。 */
function checkProjectIdCmd(id: string, io: InitIo): number {
  let back: string | null = null;
  try {
    back = parseProjectId(`project_id: ${id}\n`);
  } catch (e) {
    if (!(e instanceof IsacError)) throw e;
  }
  if (back !== id) {
    io.stderr("invalid-project-id\nプロジェクト ID が不正です（isac memory が同じ ID として読めません。空白・引用符・制御文字・先頭や末尾の . と - は使えません）\n");
    return 1;
  }
  return 0;
}

function rootDir(arg: string): string {
  const root = resolve(arg);
  try {
    if (!statSync(root).isDirectory()) throw new Error();
  } catch {
    throw new UsageError(`--root がディレクトリではありません: ${root}`);
  }
  return root;
}

/**
 * <root>/.isac.yaml の project_id を出す（親のディレクトリは探さない。isac init の対象は実行したディレクトリだけのため）。
 * 「無い」（ENOENT）ときだけ空。リンク切れ・ディレクトリ・読めないファイルは resolveConfig と同じく CONFIG。
 */
function projectIdCmd(argRoot: string, io: InitIo): number {
  const path = join(rootDir(argRoot), ".isac.yaml");
  const config = (msg: string): number => {
    io.stderr(`CONFIG ${path}\n${msg}\n`);
    return 2;
  };
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return 0;
    return config(".isac.yaml を確かめられません");
  }
  let text: string;
  try {
    if (!statSync(path).isFile()) return config(".isac.yaml が通常のファイルではありません（リンク切れ・ディレクトリなど）");
    text = readFileSync(path, "utf8");
  } catch {
    return config(".isac.yaml が通常のファイルではないか、読めません（リンク切れ・権限など）");
  }
  let id: string | null;
  try {
    id = parseProjectId(text);
  } catch (e) {
    if (e instanceof IsacError) {
      return config(`.isac.yaml の project_id が不正です（${e.message}）。行末コメントは付けられません。直してから流し直してください`);
    }
    throw e;
  }
  if (id === null) {
    io.stderr(`missing-project-id ${path}\n.isac.yaml に project_id の行がありません。project_id: <ID> を書いてから流し直してください\n`);
    return 1;
  }
  io.stdout(`${id}\n`);
  return 0;
}

type AgentsMdArgs = { root: string; dryRun: boolean; remove: boolean };

function parseAgentsMdArgs(argv: string[]): AgentsMdArgs {
  let root: string | null = null;
  let dryRun = false;
  let remove = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") {
      if (root !== null) throw new UsageError("--root が重なっています");
      if (i + 1 >= argv.length || argv[i + 1] === "") throw new UsageError("--root の値がありません");
      root = argv[++i];
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (a === "--remove") {
      remove = true;
    } else {
      throw new UsageError(`知らない引数です: ${a}`);
    }
  }
  if (root === null) throw new UsageError("--root が必要です");
  return { root, dryRun, remove };
}

/** 行に分けて、行末の \r を除く（差分の表示用）。最後の行に改行が無ければ noeol を立てる。 */
function displayLines(s: string | null): { lines: string[]; raw: string[]; noeol: boolean } {
  if (s === null || s === "") return { lines: [], raw: [], noeol: false };
  const raw = s.split(/(?<=\n)/);
  const noeol = !s.endsWith("\n");
  return { lines: raw.map((l) => l.replace(/\r?\n$/, "")), raw, noeol };
}

/**
 * 簡単な統一形式の差分。前後の同じ行（改行の形まで同じ）を除き、変わった所を 1 つの塊で出す。
 * 前後 3 行を文脈として付ける。
 */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  const a = displayLines(before);
  const b = displayLines(after);
  let pre = 0;
  while (pre < a.raw.length && pre < b.raw.length && a.raw[pre] === b.raw[pre]) pre++;
  let suf = 0;
  while (
    suf < a.raw.length - pre && suf < b.raw.length - pre &&
    a.raw[a.raw.length - 1 - suf] === b.raw[b.raw.length - 1 - suf]
  ) suf++;
  const ctx = 3;
  const from = Math.max(0, pre - ctx);
  const aTo = Math.min(a.raw.length, a.raw.length - suf + ctx);
  const bTo = Math.min(b.raw.length, b.raw.length - suf + ctx);
  const out: string[] = [
    `--- ${before === null ? "/dev/null" : `a/${path}`}`,
    `+++ ${after === null ? "/dev/null" : `b/${path}`}`,
  ];
  const range = (start: number, n: number) => `${n === 0 ? start : start + 1},${n}`;
  out.push(`@@ -${range(from, aTo - from)} +${range(from, bTo - from)} @@`);
  const noeolMark = "\\ No newline at end of file";
  for (let i = from; i < pre; i++) out.push(` ${a.lines[i]}`);
  for (let i = pre; i < a.raw.length - suf; i++) {
    out.push(`-${a.lines[i]}`);
    if (a.noeol && i === a.raw.length - 1) out.push(noeolMark);
  }
  for (let i = pre; i < b.raw.length - suf; i++) {
    out.push(`+${b.lines[i]}`);
    if (b.noeol && i === b.raw.length - 1) out.push(noeolMark);
  }
  for (let i = a.raw.length - suf; i < aTo; i++) {
    out.push(` ${a.lines[i]}`);
    if (a.noeol && i === a.raw.length - 1) out.push(noeolMark);
  }
  return out.join("\n") + "\n";
}

type Existing = { kind: "missing" } | { kind: "file"; text: string; mode: number } | { kind: "refuse"; reason: string };

/** <root>/AGENTS.md を読む。シンボリックリンクは追わない。UTF-8 として正しくなければ読めない扱い（書き戻すとバイト列が変わるため）。 */
function readExisting(path: string): Existing {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return { kind: "missing" };
    return { kind: "refuse", reason: "read-failed" };
  }
  if (st.isSymbolicLink()) return { kind: "refuse", reason: "symlink" };
  if (!st.isFile()) return { kind: "refuse", reason: "read-failed" };
  // 書き込みは rename での置き換えなので、ハードリンクが切れる（ほかの名前は古い中身のまま）。黙って切らずに断る。
  // 所有者・ACL・拡張属性も引き継がない（モードだけ引き継ぐ）。これは許す（AGENTS.md は普通のリポジトリのファイルのため）。
  if (st.nlink >= 2) return { kind: "refuse", reason: "hardlink" };
  try {
    const buf = readFileSync(path);
    // BOM は残す（ignoreBOM: true で文字列の先頭に U+FEFF のまま入る）
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    return { kind: "file", text, mode: st.mode & 0o7777 };
  } catch {
    return { kind: "refuse", reason: "read-failed" };
  }
}

export type WriteOps = {
  /** fd に data をすべて書く。 */
  write(fd: number, data: Buffer): void;
  rename(from: string, to: string): void;
};
const realOps: WriteOps = {
  write(fd, data) {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
  },
  rename: renameSync,
};

/**
 * 同じディレクトリの一時ファイル（AGENTS.md.isac-tmp-<pid>）に書いて rename で置き換える。
 * 一時ファイルは openSync(…, "wx") で作り（既にあれば上書きせず失敗）、作れた後のどの失敗（書き込み・fsync・chmod・rename）でも消して false。
 * ops はテストで失敗を差し込むための引数。
 */
export function writeAtomic(path: string, text: string, mode: number | null, ops: Partial<WriteOps> = {}): boolean {
  const { write, rename } = { ...realOps, ...ops };
  const tmp = join(dirname(path), `AGENTS.md.isac-tmp-${process.pid}`);
  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(tmp, "wx", 0o666);
    created = true;
    write(fd, Buffer.from(text, "utf8"));
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (mode !== null) chmodSync(tmp, mode);
    rename(tmp, path);
    return true;
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 閉じられなくても消す
      }
    }
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // 消せなくても元のファイルは変わっていない
      }
    }
    return false;
  }
}

function agentsMd(args: AgentsMdArgs, io: InitIo): number {
  const root = rootDir(args.root);
  const path = join(root, "AGENTS.md");
  const ex = readExisting(path);
  if (ex.kind === "refuse") return refuse(io, ex.reason, path);
  const before = ex.kind === "file" ? ex.text : null;

  let action: string;
  let next: string | null;
  if (args.remove) {
    if (before === null) {
      io.stdout(`absent ${path}\n`);
      return 0;
    }
    const r = removeBlock(before);
    if (r.action === "refuse") return refuse(io, r.reason, path);
    if (r.action === "absent") {
      io.stdout(`absent ${path}\n`);
      return 0;
    }
    action = "removed";
    next = r.next;
  } else {
    const p = planAgentsMd(before, (sep) => renderBlock("codex", sep));
    if (p.action === "refuse") return refuse(io, p.reason, path);
    if (p.action === "unchanged") {
      io.stdout(`unchanged ${path}\n`);
      return 0;
    }
    action = p.action;
    next = p.next;
  }

  if (!args.dryRun) {
    if (next === null) {
      try {
        unlinkSync(path);
      } catch {
        return refuse(io, "write-failed", path);
      }
    } else if (!writeAtomic(path, next, ex.kind === "file" ? ex.mode : null)) {
      return refuse(io, "write-failed", path);
    }
  }
  io.stdout(`${action} ${path}\n` + unifiedDiff("AGENTS.md", before, next));
  return 0;
}

function realIsacDir(): string {
  const self = realpathSync(fileURLToPath(import.meta.url));
  return resolve(dirname(self), "..", "..");
}

/** 入口。終了値を返す（例外は投げない）。 */
export async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  io: InitIo = processIo,
): Promise<number> {
  void env; // 今は使わない
  try {
    // 何かを読む・書く前に生成物を確かめる（古い生成物の古い区画を書かないため）
    const isacDir = io.isacDir ?? realIsacDir();
    const expected = io.buildHash !== undefined ? io.buildHash : typeof __ISAC_BUILD_HASH__ === "string" ? __ISAC_BUILD_HASH__ : null;
    if (!expected || computeBuildHash(isacDir) !== expected) {
      io.stderr(`isac init の生成物がソースと合いません。再ビルドしてください: cd ${isacDir}/packages && npm ci && npm run build\n`);
      return 2;
    }
    const [cmd, ...rest] = argv;
    if (cmd === "agents-md") return agentsMd(parseAgentsMdArgs(rest), io);
    if (cmd === "project-id") {
      const a = parseProjectIdArgs(rest);
      return "check" in a ? checkProjectIdCmd(a.check, io) : projectIdCmd(a.root, io);
    }
    throw new UsageError("使い方: init.mjs agents-md --root <dir> [--dry-run] [--remove] | init.mjs project-id --root <dir>|--check <id>");
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${e.message}\n`);
      return 2;
    }
    io.stderr("内部エラーが発生しました\n");
    return 1;
  }
}

// 実プロセスに結ぶ。__ISAC_BUILD_HASH__ は build.mjs の生成物にだけ埋まるので、
// テストで main.ts を取り込んだとき（埋まっていない）は走らない。
if (typeof __ISAC_BUILD_HASH__ === "string") {
  process.exitCode = await run(process.argv.slice(2), process.env);
}
