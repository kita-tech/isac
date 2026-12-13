// 接続設定とプロジェクトの解決。bin/isac-memory-url・bin/isac-curl・
// .claude/hooks/resolve-project.sh・bin/isac の validate_project_id の読み方に合わせる。
import { dirname, join, parse } from "node:path";
import { IsacError } from "../../client/src/errors";

export type ResolvedConfig = {
  baseUrl: string;
  apiKey: string | null;
  projectId: string;
  projectSource: "local" | "global";
  globalDir: string;
};

/** isFile: 普通のファイルとしてあるか（bash の `[ -f ]` と同じく、リンクは先をたどる）。readFile: 読めなければ null。 */
export type ConfigFs = { isFile(p: string): boolean; readFile(p: string): string | null };

// bash の [[:space:]]（CR を含む）
const SP = "[ \\t\\r\\n\\v\\f]";
const LEADING = new RegExp(`^${SP}*`);
const COMMENT = new RegExp(`${SP}+#[\\s\\S]*$`);
const TRAILING = new RegExp(`${SP}*$`);

/** `^key:` で始まる最初の行の値（行末の ` #コメント`・末尾の空白を除く）。無ければ null。 */
function lineValue(text: string | null, key: string, stripComment: boolean): string | null {
  if (text === null) return null;
  const prefix = `${key}:`;
  const line = text.split("\n").find((l) => l.startsWith(prefix));
  if (line === undefined) return null;
  let v = line.slice(prefix.length).replace(LEADING, "");
  if (stripComment) v = v.replace(COMMENT, "");
  return v.replace(TRAILING, "");
}

const noQuotes = (s: string): string => s.replace(/["']/g, "");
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

/** 送る前に確かめる接続先の形: 解釈でき、http: か https: で、利用者名・パスワードを含まない。 */
function isUsableUrl(url: string): boolean {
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
    // resolve-project.sh と同じく、一番近いファイルで止まる。あるのに読めなければ上へ探しに行かずに CONFIG
    const p = join(dir, ".isac.yaml");
    if (fs.isFile(p)) return fs.readFile(p) ?? fail(".isac.yaml を読めません");
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** 接続先・鍵・プロジェクトを決める。失敗は CONFIG。 */
export function resolveConfig(
  env: Record<string, string | undefined>,
  cwd: string,
  fs: ConfigFs,
): ResolvedConfig {
  const globalDir = env.ISAC_GLOBAL_DIR || (env.HOME ? join(env.HOME, ".isac") : "");
  if (!globalDir) fail("HOME か ISAC_GLOBAL_DIR が必要です");
  const cfgPath = join(globalDir, "config.yaml");
  // config.yaml は、環境変数や .isac.yaml で決まらない値を探すときにだけ読む。値が要るのに、あって読めなければ CONFIG
  let cfgCache: string | null | undefined;
  const cfg = (): string | null => {
    if (cfgCache === undefined) {
      cfgCache = fs.isFile(cfgPath) ? (fs.readFile(cfgPath) ?? fail("config.yaml を読めません")) : null;
    }
    return cfgCache;
  };

  let url = env.MEMORY_SERVICE_URL || "";
  if (!url) url = noQuotes(lineValue(cfg(), "memory_service_url", true) ?? "");
  url = url || "http://localhost:8100";
  while (url.endsWith("/")) url = url.slice(0, -1);
  url = url || "http://localhost:8100";
  if (!isUsableUrl(url)) fail("接続先の URL が不正です。http:// か https:// で始め、利用者名・パスワードを含めないでください");

  let key = env.ISAC_MEMORY_API_KEY || "";
  if (!key) key = noQuotes(lineValue(cfg(), "memory_api_key", true) ?? "");

  let projectId: string;
  let projectSource: "local" | "global";
  const yaml = findIsacYaml(cwd, fs);
  const local = lineValue(yaml, "project_id", false);
  if (local !== null) {
    projectId = noQuotes(local);
    projectSource = "local";
  } else {
    const def = lineValue(cfg(), "default_project", true);
    if (def === null) return fail("プロジェクトを決められません。.isac.yaml の project_id か default_project を設定してください");
    projectId = def.replace(/"/g, "");
    projectSource = "global";
  }
  if (!validateProjectId(projectId)) fail("プロジェクト ID が不正です");

  return { baseUrl: url, apiKey: key || null, projectId, projectSource, globalDir };
}
