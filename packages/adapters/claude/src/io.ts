import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { controlCheck } from "../../../runtime/src/turn/control";
import { appendDiagnostic } from "./drain";
import { lstatSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { createMask } from "../../../runtime/src/mask";
import { nodeOriginFs } from "./config";
import { nodeConfigFs, type HookIo } from "./hook";
import { CONNECT_TIMEOUT_MS } from "./identity";
import { renderStart } from "./render";
import { nodeProbe } from "./probe";
import { launchBackground } from "./spawn";
import { createTransport } from "./transport";
import { trialPorts } from "./trial-file";

function gitEnv(env: NodeJS.ProcessEnv) {
  return { HOME: env.HOME, PATH: env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
}

/** 通信せず、旧経路が保存したリモートの版と手元の履歴だけを照らす。 */
function updateAvailable(global: string, env: NodeJS.ProcessEnv): boolean {
  if (env.ISAC_SKIP_UPDATE_CHECK === "1") return false;
  try {
    const rev = readFileSync(join(global, ".version_cache"), "utf8").trim();
    if (!/^[0-9a-f]{7,64}$/.test(rev)) return false;
    const cwd = readFileSync(join(global, ".source_dir"), "utf8").replace(/\n$/, "");
    if (!isAbsolute(cwd) || /[\r\n]/.test(cwd)) return false;
    const dotGit = lstatSync(join(cwd, ".git"));
    if (!dotGit.isDirectory() && !dotGit.isFile()) return false;
    const opts = { cwd, env: gitEnv(env), timeout: 250, killSignal: "SIGKILL" as const, maxBuffer: 4096 };
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      ...opts, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    }).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || head.startsWith(rev)) return false;
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", rev, head], { ...opts, stdio: "ignore" });
      return false;
    } catch (e) {
      // 旧経路と同じく、手元に未取得の版（128）も知らせる。
      const status = (e as { status?: number }).status;
      return status === 1 || status === 128;
    }
  } catch { return false; }
}

/** HOME も指定も無いときは作業ディレクトリを代用しない。 */
export function hookGlobalDir(env: NodeJS.ProcessEnv): string | null {
  const dir = env.ISAC_GLOBAL_DIR || (env.HOME && join(env.HOME, ".isac"));
  return dir && isAbsolute(dir) ? dir : null;
}

export function createHookIo(o: { allowed?: ReturnType<typeof controlCheck>; versionDir: string; env: NodeJS.ProcessEnv; stdin: Uint8Array; argv: string[] }): HookIo {
  const { env, stdin, versionDir } = o;
  const globalDir = hookGlobalDir(env);
  if (!globalDir) throw Error("missing global directory");
  const versionHash = basename(versionDir);
  const allowed = o.allowed ?? controlCheck(env, versionHash);
  const clock = Date.now;
  const trial = trialPorts(globalDir, versionHash, env, stdin);
  return {
    env, stdin, allowed, versionHash, fs: nodeConfigFs, originFs: nodeOriginFs, now: clock, clock,
    trial: trial.trial, entryPresent: trial.entryPresent, stopRegistered: trial.stopRegistered,
    get entry() { return trial.entry; },
    mask: createMask(join(versionDir, "sensitive-patterns.json")),
    fetch: createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS }),
    random8: () => randomBytes(4).toString("hex"),
    probe: nodeProbe(join(versionDir, "lock-holder.mjs"), clock, undefined, allowed),
    statusFile: join(globalDir, "bin/isac"),
    gitEmail: cwd => new Promise(resolve => {
      execFile("git", ["config", "user.email"], { cwd, env: gitEnv(env), timeout: 500, killSignal: "SIGKILL", maxBuffer: 4096 },
        (err, stdout) => resolve(err ? null : stdout.trim() || null));
    }),
    spawnBackground: kind => launchBackground(kind, { allowed, globalDir, env, execPath: process.execPath, drainEntry: join(versionDir, "hook.mjs") }),
    startNotice: project => renderStart(project, updateAvailable(globalDir, env)),
    diag: d => appendDiagnostic(globalDir, d),
  };
}
