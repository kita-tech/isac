import { controlCheck, controlledFetch } from "../../runtime/src/turn/control";
// ターン付き CLI（isac memory --json --session <参照>）の入口。
// 配布版は versionHash で経路と版を照合し、単発の dist/cli.mjs とは分ける。
// 標準入力の要求 1 件を、Hook が発行したセッションの状態に照らして 3B の executeTurn に渡し、応答 1 件と改行を返す。
//
// 解決の順（食い違い 5・決めること 3・9・15）:
//   引数 → 標準入力 → peekSession（無い・起点が無い・読めない新しい形式 → CONFIG。壊れている → 排他の中の readSession が隔離して INTERNAL）
//   → 排他の判定のキャッシュ（readLockSupport。ok 以外は判定をせず CONFIG）→ 今の作業場所の実体パスが起点の下か（違えば DENIED）
//   → 保存した起点で設定を解決（claudeProject:true。起点の下の別の .isac.yaml で解決し直さない）→ --agent の照合 → executeTurn
// 本人: localIdentity は本人のキャッシュの fresh・expired だけ（HTTP 0 回）。identity は resolveIdentity（通信失敗の記録を読まず、
// 401 / 403 では無効にしない: turnops が ctx.revoke を 1 回呼ぶ）。stillValid は設定を起点で解決し直し、開始時の世代・本人と照らす。
// 設定: binding（鍵の中の照合）と stillValid は、呼ばれるたびに起点で解決し直して開始時の値と比べる（読むだけ。HTTP 0 回・塩に触れない）。
// 期限は単発と同じ 10 秒。標準エラーは `isac memory <op|-> <ok|CODE> <ms>ms` の 1 行だけ。
import { requireTurnVersion } from "../../runtime/src/turn/marker";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { createClient } from "../../client/src/client";
import { IsacError, exitCodeOf } from "../../client/src/errors";
import { resolveConfig, type ResolvedConfig } from "../../runtime/src/config";
import { LIMITS } from "../../runtime/src/limits";
import { CACHE_LOCK_MAX_WAIT_MS, LockTimeout, newLockBudget, withLocks } from "../../runtime/src/turn/lock";
import type { SessionBinding, SessionState } from "../../runtime/src/turn/model";
import { keyFingerprint } from "../../runtime/src/turn/ids";
import {
  fingerprintSalt, lockFile, peekSession, readSession, sessionHasUnknownFormat, statePaths, NEWER_STATE_MESSAGE,
  type StatePaths,
} from "../../runtime/src/turn/store";
import { commitShown, executeTurn, type Identity, type TurnContext } from "../../runtime/src/turn/turnops";
import type { V1Response } from "../../runtime/src/types";
import { cacheStillValid, identityStore, resolveIdentity } from "../../adapters/claude/src/identity";
import { CLAUDE_AGENT } from "../../adapters/claude/src/input";
import { readLockSupport } from "../../adapters/claude/src/probe";
import { fsReader, readStdin, type CliIo, type CliResult } from "./io";

/** clock は期限の時計（省略時 Date.now。試験だけが差し替える）。now は状態に残す時刻。 */
export type TurnCliIo = CliIo & { versionHash?: string; mask(text: string): Promise<string>; fetch?: typeof fetch; now?(): number; clock?(): number };
export type TurnCliResult = CliResult & { afterWrite?: () => Promise<void> };

type Agent = "cli" | "claude-code" | "codex";
const AGENTS: readonly Agent[] = ["cli", "claude-code", "codex"];
const OPS = ["find", "read", "save", "report", "none"];
const SESSION_RE = /^[0-9a-f]{64}$/;

const invalid = (msg: string) => new IsacError("INVALID_INPUT", msg);
const sessionMissing = () => new IsacError("CONFIG", "参照のセッションが見つかりません");
const deniedBinding = () => new IsacError("DENIED", "このセッションの照合値が合いません");
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 引数を読む。--json（必須）、--session <64 桁の小文字 16 進> か --session=<…>（必須・1 回）、--agent（任意・1 回）。
 * 欠落・重複・形式違い・未知の引数は INVALID_INPUT。
 */
export function parseTurnArgs(argv: string[]): { session: string; agent: Agent | null } {
  let json = false;
  let session: string | null = null;
  let agent: string | null = null;
  const value = (i: number, name: string): string => {
    if (i + 1 >= argv.length) throw invalid(`${name} の値がありません`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      if (json) throw invalid("--json が重なっています");
      json = true;
    } else if (a === "--session" || a.startsWith("--session=")) {
      if (session !== null) throw invalid("--session が重なっています");
      session = a === "--session" ? value(i++, "--session") : a.slice("--session=".length);
      if (!SESSION_RE.test(session)) throw invalid("--session は 64 桁の小文字 16 進にしてください");
    } else if (a === "--agent" || a.startsWith("--agent=")) {
      if (agent !== null) throw invalid("--agent が重なっています");
      agent = a === "--agent" ? value(i++, "--agent") : a.slice("--agent=".length);
      if (!(AGENTS as readonly string[]).includes(agent)) throw invalid("--agent は cli・claude-code・codex のどれかです");
    } else {
      throw invalid("使える引数は --json・--session・--agent だけです");
    }
  }
  if (!json) throw invalid("--json が必要です");
  if (session === null) throw invalid("--session が必要です");
  return { session, agent: agent as Agent | null };
}

/** 実体パス p が起点 origin そのものか、その下か。 */
const under = (p: string, origin: string): boolean => p === origin || p.startsWith(origin.endsWith(sep) ? origin : origin + sep);

type Resolved = ResolvedConfig & { keyFingerprint: string };

/** 起点で設定を解決する。失敗は CONFIG（resolveConfig が投げる）。 */
const settingsAt = (env: TurnCliIo["env"], origin: string): ResolvedConfig => resolveConfig(env, origin, fsReader, { claudeProject: true });

/** 開始時の解決。照合に使う値（接続先・鍵・指紋・プロジェクト）を作る。塩を読む（無ければ作る）のはここだけ。 */
function resolveAt(env: TurnCliIo["env"], origin: string, paths: StatePaths): Resolved {
  const cfg = settingsAt(env, origin);
  return { ...cfg, keyFingerprint: cfg.apiKey === null ? "none" : keyFingerprint(fingerprintSalt(paths), cfg.apiKey) };
}

/**
 * 参照のセッションを、排他の外で副作用なしに読む（決めること 9）。無い → CONFIG。判定のキャッシュが合わない → CONFIG（判定しない）。
 * 読めない新しい形式（セッション。読めるセッションでは、その会話の経路・本人の予約も）→ CONFIG（鍵を取らず、何も動かさない。
 * 鍵が混んでいても CONFLICT にしない。鍵の中でも loadVerified が判定し直す）。壊れている → 排他の中の readSession に任せる（隔離して INTERNAL）。
 */
async function peekVerified(paths: StatePaths, ref: string, deadline: number, clock: () => number): Promise<SessionState> {
  requireTurnVersion(paths, ref);
  const p = peekSession(paths, ref);
  if (p.kind === "ok") requireTurnVersion(paths, ref, p.value);
  if (p.kind === "absent") throw sessionMissing();
  if (p.kind === "unknown-format" || (p.kind === "ok" && sessionHasUnknownFormat(paths, p.value))) {
    throw new IsacError("CONFIG", NEWER_STATE_MESSAGE);
  }
  if (readLockSupport(paths) !== "ok") throw new IsacError("CONFIG", "排他を確かめられていません");
  if (p.kind === "ok") return p.value;
  const r = await withLocks(
    { session: lockFile(paths, "session", ref) }, newLockBudget({ deadline }),
    { allowed: paths.allowed, now: clock, sleep, op: "resolve", stage: "before-request" },
    () => {
      requireTurnVersion(paths, ref);
      return readSession(paths, ref);
    },
  );
  if (r.kind === "quarantined") throw new IsacError("INTERNAL", "印の状態を読めませんでした");
  if (r.kind === "unknown-format") throw new IsacError("CONFIG", NEWER_STATE_MESSAGE);
  if (r.kind === "absent") throw sessionMissing();
  requireTurnVersion(paths, ref, r.value);
  return r.value;
}

async function prepare(argv: string[], io: TurnCliIo, active: () => boolean, setOp: (op: string) => void): Promise<{ ctx: TurnContext; raw: unknown }> {
  const args = parseTurnArgs(argv);
  const text = await readStdin(io.stdin);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid("入力は JSON 1 件にしてください");
  }
  const rawOp = (raw as { op?: unknown } | null)?.op;
  if (typeof rawOp === "string" && OPS.includes(rawOp)) setOp(rawOp);

  const now = io.now ?? Date.now;
  const clock = io.clock ?? Date.now;
  const deadline = clock() + LIMITS.timeoutMs;
  const globalDir = io.env.ISAC_GLOBAL_DIR || (io.env.HOME ? join(io.env.HOME, ".isac") : "");
  if (!globalDir) throw new IsacError("CONFIG", "HOME か ISAC_GLOBAL_DIR が必要です");
  const paths = statePaths(globalDir);

  paths.versionHash = io.versionHash;
  paths.allowed = active;
  const s = await peekVerified(paths, args.session, deadline, clock);
  const origin = s.origin;
  if (origin === undefined || origin === "") throw new IsacError("CONFIG", "参照のセッションの起点が分かりません");
  // 起点の照合は保存した起点を正とし、今の作業場所の実体パスがその下にあることだけを見る
  let cwd: string | null;
  try { cwd = realpathSync(io.cwd); } catch { cwd = null; }
  if (cwd === null || !under(cwd, origin)) throw new IsacError("DENIED", "作業場所がセッションの起点の下にありません");
  const cfg = resolveAt(io.env, origin, paths);
  const agent: Agent = args.agent ?? CLAUDE_AGENT;
  if (agent !== s.binding.agent) throw deniedBinding();

  // ローカルの照合値（loadVerified が見るのは接続先・鍵の指紋・起点・agent・project。本人と所属は保存の値を写す）
  const local: SessionBinding = {
    url: cfg.baseUrl, keyFingerprint: cfg.keyFingerprint, originHash: sha256(origin), agent, projectId: cfg.projectId,
    principal: s.binding.principal, teamId: s.binding.teamId,
  };
  // 起点で設定を解決し直し、接続先・鍵・プロジェクトが開始時のままか（解決できなければ CONFIG を投げる）。鍵はそのまま比べるので塩は要らない。
  // client と本人のキャッシュは開始時の設定に結び付いているので、保存した照合値ではなく開始時の値と比べる
  const settingsUnchanged = (): boolean => {
    const again = settingsAt(io.env, origin);
    return again.baseUrl === cfg.baseUrl && again.apiKey === cfg.apiKey && again.projectId === cfg.projectId;
  };
  const store = identityStore(paths, cfg, { clock, deadline: () => Math.min(clock() + CACHE_LOCK_MAX_WAIT_MS, deadline) });
  // 本人を確かめ始めたときの世代と本人（stillValid の相手。強制の /me で同じ本人を取り直しても置き換えない）
  let start: { gen: string; identity: Identity } | null = null;
  const allowed = () => {
    if (!active()) return false;
    try { requireTurnVersion(paths, args.session, s); return true; } catch { return false; }
  };
  const transport = controlledFetch(io.fetch ?? globalThis.fetch, allowed);
  // ターン付きの明示の操作は通信失敗の記録を読まない。応答を得たら記録を消す
  const tracked = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await transport(input, init);
    if (allowed()) store.clearOffline();
    return res;
  }) as typeof fetch;
  const client = createClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, fetch: tracked, deadline, now: clock, actor: `agent:${agent}` });

  const ctx: TurnContext = {
    projectId: cfg.projectId, projectSource: cfg.projectSource, client, agent, writable: true, mask: (t) => io.mask(t),
    sessionRef: args.session, httpSessionId: s.httpSessionId, paths,
    // 開始時から変わっていれば DENIED。変わっていなければ開始時の照合値を返し、保存した照合値とは loadVerified が比べる
    binding: () => {
      if (!settingsUnchanged()) throw deniedBinding();
      return local;
    },
    localIdentity: () => {
      const r = store.read(now());
      return (r.state === "fresh" || r.state === "expired") && r.identity !== null ? r.identity : "unknown";
    },
    identity: async ({ force }) => {
      const r = await resolveIdentity(store, cfg, {
        now, clock, deadline, allowed, fetch: transport, force, ignoreOffline: true, revokeOnAuth: false,
      });
      if (r.kind === "auth") return { auth: r.status };
      if (r.kind !== "ok") return "unknown";
      if (start === null) start = { gen: r.gen, identity: r.identity };
      return r.identity;
    },
    stillValid: () => {
      if (!allowed() || start === null) return false;
      try {
        if (!settingsUnchanged()) return false;
      } catch {
        return false;
      }
      return cacheStillValid(store, start, now());
    },
    revoke: async () => {
      // 記録できなくても（REVOKE_FAILED）turnops は受け取った HTTP の AUTH / DENIED を本文なしで返す
      if (allowed()) await store.revoke();
    },
    lock: { allowed, now: clock, sleep },
    deadline, now, diag: () => { /* 診断の置き場は 3F */ },
  };
  return { ctx, raw };
}

/** 引数と標準入力から応答を作る。例外は投げない。見出しを見せたら afterWrite（標準出力に書けた後に呼ぶ）で seen に足す。 */
export async function runTurnCli(argv: string[], io: TurnCliIo): Promise<TurnCliResult> {
  const t0 = Date.now();
  let op = "-";
  let res: V1Response;
  let exit: number;
  let afterWrite: (() => Promise<void>) | undefined;
  try {
    const allowed = controlCheck(io.env, io.versionHash);
    const check = () => { if (!allowed()) throw new IsacError("CONFIG", "v1 は停止中です"); };
    check();
    const p = await prepare(argv, io, allowed, (o) => { op = o; });
    const r = await executeTurn(p.ctx, p.raw);
    check();
    res = r.response;
    exit = r.exit;
    const shown = r.shown;
    if (shown !== undefined) afterWrite = async () => { if (allowed()) await commitShown(p.ctx, shown); };
  } catch (e) {
    if (e instanceof LockTimeout) {
      res = { v: 1, ok: false, error: { code: "CONFLICT", reason: "LOCK_TIMEOUT", message: "印の状態を確認できませんでした", retryable: false } };
    } else if (e instanceof IsacError) {
      res = { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } };
    } else {
      res = { v: 1, ok: false, error: { code: "INTERNAL", message: "内部エラーが発生しました", retryable: false } };
    }
    exit = exitCodeOf(res.error.code);
  }
  const status = res.ok ? "ok" : res.error.code;
  const out: TurnCliResult = {
    stdout: JSON.stringify(res) + "\n",
    stderr: `isac memory ${op} ${status} ${Date.now() - t0}ms\n`,
    exitCode: exit,
  };
  if (afterWrite) out.afterWrite = afterWrite;
  return out;
}
