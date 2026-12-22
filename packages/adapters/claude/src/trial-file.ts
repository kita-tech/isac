import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { EntryText } from "./render";
import type { CommandStyles, TrialSelection } from "./trial";

type Executable = { realPath: string; sha256: string };
export type TrialProfile = {
  name: string; originHash: string; claudeVersion: string; runtimeHash: string; permissionDigest: string;
  trusted: true; interactive: boolean; settingSources: string; managed: boolean; permissionMode: string;
  entry: "path" | "absolute"; executable: Executable; styles: CommandStyles; confirmedAt: string;
};
type Observed = Pick<TrialProfile, "name" | "originHash" | "claudeVersion" | "runtimeHash" | "permissionDigest" | "entry" | "executable">
  & { permissionMode: string | null; trusted: boolean | null };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const validHash = (v: string) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();

/** 起動時に指定した一意の記録と、今回観測できた条件を照合する。 */
export function selectTrial(file: { v: number; profiles: TrialProfile[] }, o: Observed): TrialSelection | null {
  if (file?.v !== 1 || !Array.isArray(file.profiles) || !text(o.name)) return null;
  const matches = file.profiles.filter(p => p?.name === o.name);
  const p = matches[0];
  if (matches.length !== 1 || !text(p.permissionMode) || !text(p.claudeVersion) ||
      !text(p.settingSources) || typeof p.managed !== "boolean" || typeof p.interactive !== "boolean" ||
      !text(p.confirmedAt) || !Number.isFinite(Date.parse(p.confirmedAt)) ||
      ![p.originHash, p.runtimeHash, p.permissionDigest, p.executable?.sha256].every(validHash) ||
      !text(p.executable?.realPath) || !isAbsolute(p.executable.realPath) ||
      p.trusted !== true || o.trusted !== true || p.originHash !== o.originHash ||
      p.claudeVersion !== o.claudeVersion || p.permissionMode !== o.permissionMode ||
      p.runtimeHash !== o.runtimeHash || p.permissionDigest !== o.permissionDigest ||
      (p.entry !== "path" && p.entry !== "absolute") || p.entry !== o.entry || !o.executable ||
      p.executable.realPath !== o.executable.realPath || p.executable.sha256 !== o.executable.sha256 ||
      !p.styles || ![p.styles.find,p.styles.read,p.styles.report,p.styles.none].every(s => s === "pipe" || s === "heredoc")) return null;
  const { styles, runtimeHash, permissionDigest, permissionMode, entry } = p;
  const common = { styles, runtimeHash, permissionDigest, executableSha256: p.executable.sha256 };
  return { ...common, record: { v: 1, combos: [{ ...common, permissionMode, entry }] } };
}

function read(path: string): string {
  if (!statSync(path).isFile()) throw Error("not regular");
  return readFileSync(path, "utf8");
}

function settings(path: string) {
  try { lstatSync(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  const data = JSON.parse(read(path));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("invalid settings");
  return data;
}

/** プロジェクト、プロジェクト個人、本人の順。配列の順序は保つ。 */
export function permissionDigest(files: string[]): string {
  const permissions = files.map(f => {
    const { permissions = {} } = settings(f);
    if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) throw Error("invalid permissions");
    return permissions;
  });
  return hash(JSON.stringify(permissions, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value));
}

function executable(paths: string[]): Executable {
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (!statSync(path).isFile()) continue;
    } catch { continue; }
    return { realPath: realpathSync(path), sha256: hash(readFileSync(path)) };
  }
  throw Error("missing executable");
}

function transcriptVersion(path: string): string {
  if (!isAbsolute(path)) throw Error("missing transcript");
  const lines = read(path).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    const row = JSON.parse(lines[i]);
    if (row.version !== undefined) return row.version;
  }
  throw Error("unknown version");
}

/** 確認記録は読み取り専用。観測不能なら案内を出さない。 */
export function trialPorts(global: string, runtimeHash: string, env: NodeJS.ProcessEnv, stdin: Uint8Array) {
  const fixed = join(global, "bin/isac");
  let entry: EntryText = { kind: "path" };
  let observed: Executable | undefined;
  const resolve = () => executable(entry.kind === "absolute" ? [fixed]
    : env.PATH ? env.PATH.split(delimiter).map(d => join(d, "isac")) : []);
  return {
    get entry() { return entry; },
    entryPresent() {
      try {
        const exe = resolve();
        if (observed && (exe.realPath !== observed.realPath || exe.sha256 !== observed.sha256)) return false;
        if (exe.realPath === realpathSync(fixed)) return true;
        return exe.realPath.endsWith("/bin/isac") && /^# isac-session-forward: 1$/m.test(read(exe.realPath));
      } catch { return false; }
    },
    stopRegistered() {
      try {
        const project = realpathSync(env.CLAUDE_PROJECT_DIR!);
        return ["settings.json", "settings.local.json"].some(name => {
          const stop = settings(join(project, ".claude", name)).hooks?.Stop;
          return Array.isArray(stop) && stop.some(group => Array.isArray(group?.hooks) &&
            group.hooks.some((h: { command?: unknown }) => typeof h?.command === "string" && h.command.includes("on-stop-memory-report.sh")));
        });
      } catch { return false; }
    },
    trial(c: { originHash: string; permissionMode: string | null }) {
      try {
        const name = env.ISAC_V1_TRIAL_PROFILE;
        if (!name) return null;
        const file = JSON.parse(read(join(global, "state/runtime/trial-record.json")));
        const kind = file.profiles.find((p: TrialProfile) => p.name === name)?.entry;
        if (kind !== "absolute" && kind !== "path") return null;
        entry = kind === "path" ? { kind } : { kind, file: fixed };
        const exe = resolve();
        observed = exe;
        const project = realpathSync(env.CLAUDE_PROJECT_DIR!);
        if (hash(project) !== c.originHash) return null;
        const base = env.CLAUDE_CONFIG_DIR || env.HOME!;
        const trusted = JSON.parse(read(join(base, ".claude.json"))).projects?.[project]?.hasTrustDialogAccepted;
        const files = ["settings.json", "settings.local.json"].map(n => join(project,".claude",n));
        files.push(join(env.CLAUDE_CONFIG_DIR || join(env.HOME!, ".claude"), "settings.json"));
        const claudeVersion = transcriptVersion(JSON.parse(Buffer.from(stdin).toString()).transcript_path);
        return selectTrial(file, { ...c, name, runtimeHash, permissionDigest: permissionDigest(files), entry: kind,
          executable: exe, trusted, claudeVersion });
      } catch { return null; }
    },
  };
}
