// 接続設定とプロジェクトの解決。bin/isac-memory-url・bin/isac-curl・
// .claude/hooks/resolve-project.sh・bin/isac の validate_project_id の読み方に合わせる。
import { dirname, join, parse } from "node:path";
import { IsacError } from "../../client/src/errors";

export type ResolvedConfig = {
  baseUrl: string;
  apiKey: string | null;
  projectId: string;
  /** local: .isac.yaml、claude: 環境変数 CLAUDE_PROJECT（claudeProject を付けた呼び出しだけ）、global: default_project。 */
  projectSource: "local" | "claude" | "global";
  globalDir: string;
};

/**
 * exists: その名前で何かがあるか（リンクは先をたどらない。リンク切れ・ディレクトリも true。
 *   「無い」（ENOENT・ENOTDIR）と確かめられたときだけ false）。
 * isFile: 普通のファイルとしてあるか（リンクは先をたどる）。readFile: 読めなければ null。
 */
export type ConfigFs = { exists(p: string): boolean; isFile(p: string): boolean; readFile(p: string): string | null };

// bash の [[:space:]]（CR を含む）
const SP = "[ \\t\\r\\n\\v\\f]";
const LEADING = new RegExp(`^${SP}*`);
const COMMENT = new RegExp(`${SP}+#[\\s\\S]*$`);
const TRAILING = new RegExp(`${SP}*$`);

/** `^key:` で始まる最初の行の値（行末の ` #コメント`・末尾の空白を除く）。無ければ null。 */
export function lineValue(text: string | null, key: string, stripComment: boolean): string | null {
  if (text === null) return null;
  const prefix = `${key}:`;
  const line = text.split("\n").find((l) => l.startsWith(prefix));
  if (line === undefined) return null;
  let v = line.slice(prefix.length).replace(LEADING, "");
  if (stripComment) v = v.replace(COMMENT, "");
  return v.replace(TRAILING, "");
}

/** 値から引用符（" と '）をすべて除く（bin/isac-memory-url の tr -d と同じ）。 */
export const noQuotes = (s: string): string => s.replace(/["']/g, "");
const fail = (msg: string): never => {
  throw new IsacError("CONFIG", msg);
};

/** bin/isac の validate_project_id と同じ検査。 */
export function validateProjectId(id: string): boolean {
  if (id === "" || [...id].length > 64) return false;
  if (/[\s/\\\x00-\x1f\x7f]/.test(id)) return false;
  if (/^[.-]|[.-]$/.test(id)) return false;
  return true;
}

/** 送る前に確かめる接続先の形: 解釈でき、http: か https: で、利用者名・パスワード・クエリ（?）・フラグメント（#）を含まない。 */
function isUsableUrl(url: string): boolean {
  // 末尾にパスを足して呼ぶので、? や # があると意図した API の経路にならない（空の ? や # も断る）
  if (url.includes("?") || url.includes("#")) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (u.protocol === "http:" || u.protocol === "https:") && u.username === "" && u.password === "";
}

function findIsacYaml(cwd: string, fs: ConfigFs): string | null {
  const root = parse(cwd).root;
  let dir = cwd;
  while (dir !== root) {
    // 一番近い .isac.yaml で止まる。上の階層へ進むのは「無い」ときだけ。
    // リンク切れ・同じ名前のディレクトリ・読めないファイルは CONFIG（親のプロジェクトに保存しないため。
    // resolve-project.sh の [ -f ] は、リンク切れとディレクトリを「無い」として上へ進むが、ここでは止める）
    const p = join(dir, ".isac.yaml");
    if (fs.exists(p)) {
      if (!fs.isFile(p)) fail(".isac.yaml が通常のファイルではありません（リンク切れ・ディレクトリなど）");
      return fs.readFile(p) ?? fail(".isac.yaml を読めません");
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/**
 * `.isac.yaml` の本文から project_id を読む（resolveConfig と isac init の明示の経路が共有する、ただ 1 つの読み方）。
 * `project_id:` で始まる最初の行の値から引用符を除く。行が無ければ null。
 * 値が不正（行末コメント付きを含む。` # c` が値に残り、空白で断られる）なら CONFIG を投げる。
 * 読み方を広げるときは、この関数と config.test.ts を一緒に変える。
 */
export function parseProjectId(yaml: string): string | null {
  const local = lineValue(yaml, "project_id", false);
  if (local === null) return null;
  const id = noQuotes(local);
  if (!validateProjectId(id)) fail("プロジェクト ID が不正です");
  return id;
}

/**
 * `$globalDir/config.yaml` の本文。「無い」ときだけ null。
 * .isac.yaml と同じく、リンク切れ・ディレクトリ・読めないファイルは CONFIG（値が要るときだけ呼ぶこと）。
 */
export function readGlobalConfig(globalDir: string, fs: ConfigFs): string | null {
  const cfgPath = join(globalDir, "config.yaml");
  if (!fs.exists(cfgPath)) return null;
  if (!fs.isFile(cfgPath)) fail("config.yaml が通常のファイルではありません（リンク切れ・ディレクトリなど）");
  return fs.readFile(cfgPath) ?? fail("config.yaml を読めません");
}

/**
 * 接続先・鍵・プロジェクトを決める。失敗は CONFIG。
 * プロジェクトは .isac.yaml → （o.claudeProject のときだけ）環境変数 CLAUDE_PROJECT → default_project の順
 * （.claude/hooks/resolve-project.sh と同じ順。CLI の単発の呼び出しは CLAUDE_PROJECT を読まない）。
 */
export function resolveConfig(
  env: Record<string, string | undefined>,
  cwd: string,
  fs: ConfigFs,
  o: { claudeProject?: boolean } = {},
): ResolvedConfig {
  const globalDir = env.ISAC_GLOBAL_DIR || (env.HOME ? join(env.HOME, ".isac") : "");
  if (!globalDir) fail("HOME か ISAC_GLOBAL_DIR が必要です");
  // config.yaml は、環境変数や .isac.yaml で決まらない値を探すときにだけ読む。値が要るのに、あって使えなければ CONFIG
  let cfgCache: string | null | undefined;
  const cfg = (): string | null => {
    if (cfgCache === undefined) cfgCache = readGlobalConfig(globalDir, fs);
    return cfgCache;
  };

  let url = env.MEMORY_SERVICE_URL || "";
  if (!url) url = noQuotes(lineValue(cfg(), "memory_service_url", true) ?? "");
  url = url || "http://localhost:8100";
  while (url.endsWith("/")) url = url.slice(0, -1);
  url = url || "http://localhost:8100";
  if (!isUsableUrl(url)) fail("接続先の URL が不正です。http:// か https:// で始め、利用者名・パスワード・クエリ（?）・フラグメント（#）を含めないでください");

  let key = env.ISAC_MEMORY_API_KEY || "";
  if (!key) key = noQuotes(lineValue(cfg(), "memory_api_key", true) ?? "");

  let projectId: string;
  let projectSource: "local" | "claude" | "global";
  const yaml = findIsacYaml(cwd, fs);
  const local = yaml === null ? null : parseProjectId(yaml);
  const claude = o.claudeProject === true ? env.CLAUDE_PROJECT || "" : "";
  if (local !== null) {
    projectId = local;
    projectSource = "local";
  } else if (claude !== "") {
    // resolve-project.sh は値をそのまま使う（引用符も除かない）。不正なら default_project に落とさず CONFIG
    if (!validateProjectId(claude)) fail("プロジェクト ID が不正です");
    projectId = claude;
    projectSource = "claude";
  } else {
    const def = lineValue(cfg(), "default_project", true);
    if (def === null) return fail("プロジェクトを決められません。.isac.yaml の project_id か default_project を設定してください");
    projectId = def.replace(/"/g, "");
    projectSource = "global";
    if (!validateProjectId(projectId)) fail("プロジェクト ID が不正です");
  }

  return { baseUrl: url, apiKey: key || null, projectId, projectSource, globalDir };
}
