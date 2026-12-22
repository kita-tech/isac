import { controlCheck, controlledFetch } from "../../../runtime/src/turn/control";
import { addRouteRef, pinned } from "../../../runtime/src/turn/marker";
// Claude Code の Hook の本体（Phase 3C Task 10）。入力を IF-02 のイベントにし、区切りの前半（本人より先）・本人の確認・
// handle・出力の組み立てを 1 回の呼び出しで行う。どの失敗でも終了 0 で、標準出力は Claude に見せる文か Stop の JSON だけ。
//
// 読めない新しい形式の状態がある会話では、経路に触れる前・どの通信の前にも終える（出力・編集の記録なし。Phase 3F D4）。
//
// PostToolUse（Edit / Write）は handle を通さず、元のファイル名で除外してから設定を解決し、編集の記録を保存する（edit.ts）。出力はしない。
// PreCompact・SessionEnd は設定の解決より前に終える（Phase 3D。要約は別の登録の担当で、v1 は何もしない）。
// index の案内を出すときだけ afterWrite を返す。入口は標準出力に書けた後にだけ呼び、印に shown を残す（Phase 3D）。
// 裏の起動（Phase 3D）。送信役は 1 回の呼び出しで多くて 1 回。バックアップは SessionStart で、設定を解決した直後に
// 排他の確認・本人・送信役と関係なく起こす（道具があり、無効の指定が無いときだけ）。
//
// UserPromptSubmit（人の発言）:
//   1. 入力の変換。skip・背景の通知・マスクの差し替え口が無い → 何もしない（経路にも触れない）
//   2. 設定・排他の確認（lockSupportFor。判定できなければ何もしない）・試行条件（permission_mode はこの入力のもの）
//   3. 区切りの前半 beginBoundary（決めること 1）。鍵を取れない・起点が違う → 終える（HTTP 0 回）
//   4. 鍵を持たずに本人を確かめる（新しいキャッシュか /me・/health）。分からない・401 / 403 → 終える（前半の記録は残る）
//   5. 本人から ctx.session を作り、前半の結果を渡して handle（前半は 1 回だけ）
//   6. 出力の前に、設定・無効化の世代・本人・所属が開始時のままで、経路の発言が前半の値のままかを照らす（違えば出力 0 件。決めること 4）
//   7. 確定して送信待ちに入った印があれば spawnBackground("usage")。この発言の /context・互換 GET・状態表示が 401 / 403 なら、
//      代わりに "usage-sweep"（巡回だけ）。無効化を記録できなければ起こさない（/me の 401 / 403 は手順 4 で終える）
// SessionStart（HTTP 0 回）: startup / clear は本人と関係なく前半を行い、キャッシュの本人（fresh・expired）があればその参照で後半。
//   compact / resume はキャッシュの本人があるときだけ。排他の確認が通れば、後半の成否に関わらず、終わった後に "usage" を 1 回。
// Stop（HTTP 0 回）: キャッシュの本人（fresh・expired）があるときだけ、その参照で handle。組は今の入力の permission_mode から。
//   確定して送信待ちに入った印があれば "usage"。
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { boundaryHasUnknownFormat, recordBoundary, type BoundaryRecord, type BoundaryKind } from "../../../runtime/src/turn/boundary";
import { fsReader } from "../../../cli/src/io";
import { resolveConfig, type ConfigFs } from "../../../runtime/src/config";
import { isExcludedFile } from "../../../runtime/src/edit";
import {
  beginBoundary, handleDetailed, recordGuidanceShown, type Boundary, type HandleContext, type HandlePorts, type HandleResult,
  type RouteContext,
} from "../../../runtime/src/turn/handle";
import { keyFingerprint, principalKey, routeIndex, sessionRef } from "../../../runtime/src/turn/ids";
import { CACHE_LOCK_MAX_WAIT_MS, withLocks, newLockBudget, type LockDiag, type ProbeResult } from "../../../runtime/src/turn/lock";
import type { Effect, EventV1, IssuedRef } from "../../../runtime/src/turn/model";
import { conversationHasUnknownFormat, fingerprintSalt, lockFile, statePaths, type StatePaths } from "../../../runtime/src/turn/store";
import type { Identity } from "../../../runtime/src/turn/turnops";
import { hookOrigin, resolveHookConfig, type HookConfig, type OriginFs } from "./config";
import { createCommPorts } from "./context";
import { recordEdit } from "./edit";
import { cacheStillValid, identityStore, toBinding, type IdentityStore } from "./identity";
import { CLAUDE_AGENT, exceedsInputLimit, parseHookInput, type ClaudeHookName } from "./input";
import { lockSupportFor } from "./probe";
import { composeOutput, renderStatus, renderBlock, renderIndex, renderSummary, renderTodos, type EntryText } from "./render";
import type { BackgroundKind } from "./spawn";
import { runStatusChild } from "./status";
import { capabilitiesFor, optInFromEnv, type CommandStyles, type TrialSelection } from "./trial";

/** 呼び出しの期限（起動から。出力と終了に 500 ms を残す。決めること 10）。 */
export const HOOK_DEADLINE_MS = 4_500;
/** afterWrite の鍵の待ちの上限（呼び出しの期限の方が短ければそちら）。 */
export const SHOWN_LOCK_WAIT_MS = 200;

/**
 * 本物のファイルシステムの ConfigFs。単発の CLI と同じ fsReader を使う（exists はリンクをたどらない: リンク切れの .isac.yaml は
 * 「ある」として CONFIG になり、親のプロジェクトに結ばない。runtime/src/config.ts の ConfigFs の決まり）。
 */
export const nodeConfigFs: ConfigFs = fsReader;

/** Hook の 1 回の呼び出しの差し替え口。 */
export type HookIo = {
  /** 標準入力（文字列か、読んだままのバイト列） */
  stdin: string | Uint8Array;
  env: NodeJS.ProcessEnv;
  fs: ConfigFs;
  /** 起点の解決（Ruling S5） */
  originFs: OriginFs;
  /** 鍵の指紋の塩（既定 fingerprintSalt。準備に失敗したら投げてよい: 終了 0・出力なしになる） */
  salt?: (paths: StatePaths) => Buffer;
  /** 状態に残す時計 */
  now(): number;
  /** 期限の時計（鍵の待ち・通信・子の期限） */
  clock(): number;
  /** 送り口。試験は偽の fetch。既定は createTransport */
  fetch: typeof fetch;
  /** マスク（Ruling S10。無ければ v1 を始めない。Adapter は既定のマスクを持たない） */
  mask?: (text: string) => Promise<string>;
  random8(): string;
  trial(c: { originHash: string; permissionMode: string | null }): TrialSelection | null;
  stopRegistered(): boolean | null;
  entryPresent(): boolean;
  versionHash?: string;
  /** 配布版の入口で固定した制御世代と、その照合。 */
  allowed?: ReturnType<typeof controlCheck>;
  startNotice?(project: string | null): string;
  entry: EntryText;
  /** 状態表示の起動先（無ければ状態表示を省く） */
  statusFile: string | null;
  /** 状態表示の子の起動（既定 runStatusChild。試験の差し替え口） */
  runStatus?: typeof runStatusChild;
  /** 起点を作業場所にした git config user.email（無ければ null） */
  gitEmail(cwd: string): Promise<string | null>;
  /** 排他の判定（判定のキャッシュを書く）。期限は lockSupportFor が渡す */
  probe(locksDir: string, deadline: number): Promise<ProbeResult>;
  /** 裏の起動（送信役・巡回だけの送信役・バックアップ）。待たない */
  spawnBackground(kind: BackgroundKind): void;
  /** 診断（操作名・理由・件数だけ） */
  diag(d: { op: string; reason: string; count: 1 }): void;
  /** handle の差し替え口（試験で呼び出しを数える。既定 handleDetailed） */
  handle?: typeof handleDetailed;
};

/** afterWrite は index の案内を出すときだけある。標準出力に書けた後に呼ぶ。例外を投げない。 */
export type HookResult = { stdout: string; exitCode: 0; afterWrite?: () => Promise<void> };

/** 後の処理を受け取る入れ物。write は出力の後（出力しないときは使わない）、done は処理の終わり（成否に関わらず）。 */
type After = { write?: () => Promise<void>; done?: () => void };

/** Hook を 1 回処理する。どの失敗でも終了 0・出力なし。 */
export async function runHook(name: ClaudeHookName, io: HookIo): Promise<HookResult> {
  const after: After = {};
  try {
    const allowed = io.allowed ?? controlCheck(io.env, io.versionHash);
    if (!allowed()) return { stdout: "", exitCode: 0 };
    // entry の getter は試行条件を確認した後に読む。
    const guarded: HookIo = Object.create(io);
    guarded.allowed = allowed;
    guarded.fetch = controlledFetch(io.fetch, allowed);
    const stdout = await run(name, guarded, after);
    if (!allowed()) return { stdout: "", exitCode: 0 };
    return after.write && stdout !== "" ? { stdout, exitCode: 0, afterWrite: after.write } : { stdout, exitCode: 0 };
  } catch {
    return { stdout: "", exitCode: 0 };
  } finally {
    after.done?.();
  }
}

/** 裏の起動。失敗は結果を変えない。 */
function launch(io: HookIo, kind: BackgroundKind): void {
  try { if (io.allowed?.() !== false) io.spawnBackground(kind); } catch { /* 起動の失敗は結果を変えない */ }
}

/** 発言の世代を記録するイベントの種類（人の発言・startup・clear・compact）。ほかは null。 */
function boundaryKindOf(body: EventV1["body"]): BoundaryKind | null {
  if (body.kind === "user_message") return "user_message";
  if (body.kind !== "session_started") return null;
  return body.reason === "startup" || body.reason === "clear" || body.reason === "compact" ? body.reason : null;
}

/** 経路がない場合も、既存の本人キャッシュから分かる参照と予約を確かめる。 */
function newerIdentity(paths: StatePaths, sessionId: string, cfg: Pick<HookConfig, "baseUrl" | "projectId">, store: IdentityStore, now: number): boolean {
  const c = cachedIdentity(store, now);
  const q = { routeIndex: routeIndex(CLAUDE_AGENT, sessionId) };
  if (!c) return conversationHasUnknownFormat(paths, q);
  const who = { url: cfg.baseUrl, principal: c.identity.principal };
  return conversationHasUnknownFormat(paths, {
    ...q, principalKey: principalKey(who),
    sessionRef: sessionRef({ ...who, projectId: cfg.projectId, agent: CLAUDE_AGENT, sessionId }),
  });
}

/** Hook の設定を確定する前に記録する。D4 のための読み取りに失敗しても世代を進める。 */
function recordPrompt(io: HookIo, event: EventV1): BoundaryRecord | "unknown-format" | null {
  const kind = boundaryKindOf(event.body);
  const globalDir = io.env.ISAC_GLOBAL_DIR || (io.env.HOME ? join(io.env.HOME, ".isac") : "");
  const at = hookOrigin(io.env, io.originFs);
  if (kind === null || globalDir === "" || at === null) return null;
  const paths = statePaths(globalDir);
  paths.allowed = io.allowed;
  const index = routeIndex(CLAUDE_AGENT, event.sessionId);
  if (conversationHasUnknownFormat(paths, { routeIndex: index }) || boundaryHasUnknownFormat(paths, index, at.originHash)) return "unknown-format";
  try {
    // キャッシュの索引に必要な値だけを読む。塩を新しく作らず、通信もしない。
    const cfg = resolveConfig(io.env, at.origin, io.fs, { claudeProject: true });
    const fp = cfg.apiKey === null ? "none" : keyFingerprint(readFileSync(join(paths.secret, "fingerprint-salt")), cfg.apiKey);
    const store = identityStore(paths, { ...cfg, keyFingerprint: fp });
    if (newerIdentity(paths, event.sessionId, cfg, store, io.now())) return "unknown-format";
  } catch { /* 設定が壊れている・塩がまだない */ }
  const rec = recordBoundary(paths, index, at.originHash, kind, io.now());
  if (rec === null) {
    if (boundaryHasUnknownFormat(paths, index, at.originHash)) return "unknown-format";
    try { io.diag({ op: "boundary", reason: "BOUNDARY_WRITE_FAILED", count: 1 }); } catch { /* 診断の失敗は結果を変えない */ }
  }
  return rec;
}

/** 経路のファイルの発言の値を、隔離などの副作用なしに読む（読めなければ undefined）。 */
function peekRouteUtterance(paths: StatePaths, index: string): string | null | undefined {
  try {
    const j = JSON.parse(readFileSync(join(paths.routes, `${index}.json`), "utf8")) as { utterance?: unknown };
    return typeof j.utterance === "string" ? j.utterance : null;
  } catch {
    return undefined;
  }
}

async function run(name: ClaudeHookName, io: HookIo, after: After): Promise<string> {
  const deadline = io.clock() + HOOK_DEADLINE_MS;
  const mask = io.mask;
  // マスクの差し替え口が無ければ v1 を始めない（経路にも触れない）
  if (typeof mask !== "function") return "";
  const parsed = parseHookInput(name, io.stdin, { projectId: "", now: io.now, env: io.env });
  if (parsed.kind === "skip") {
    // 上限を超えた編集は記録できないので、診断だけを残す（入力の内容・パスは入れない）。
    // ワーカーの中は parseHookInput が先に "worker" を返すので、ここでは何も残さない
    if (name === "PostToolUse" && parsed.reason === "invalid-input" && exceedsInputLimit(io.stdin)) {
      try { io.diag({ op: "edit", reason: "INPUT_TOO_LARGE", count: 1 }); } catch { /* 診断の失敗は結果を変えない */ }
    }
    return "";
  }
  const body = parsed.event.body;
  // 背景の通知は、通信・案内・状態表示 0 回で、経路にも前の印にも触れない
  if (body.kind === "user_message" && body.origin !== "human") return "";
  // 要約の区切りは別の登録（on-auto-summary.sh）の担当。設定も状態も読まずに終える
  if (body.kind === "context_compacting" || body.kind === "session_ended") return "";
  // 除外するファイル名は、マスクより先に元の名前で決める
  if (body.kind === "file_changed" && isExcludedFile(basename(body.path))) return "";
  if (io.versionHash) {
    const at = hookOrigin(io.env, io.originFs);
    const global = io.env.ISAC_GLOBAL_DIR || (io.env.HOME && join(io.env.HOME, ".isac"));
    if (!global) return "";
    if (!at || !pinned(global, routeIndex(CLAUDE_AGENT, parsed.event.sessionId), io.versionHash, at.originHash)) return "";
  }
  const recorded = recordPrompt(io, parsed.event);
  if (recorded === "unknown-format") {
    try { io.diag({ op: body.kind, reason: "UNKNOWN_FORMAT", count: 1 }); } catch { /* 診断だけ */ }
    if (body.kind !== "session_started") return "";
  }
  let salt: Buffer | null = null;
  const resolved = resolveHookConfig(io.env, io.fs, p => {
    if (io.allowed?.() === false) throw Error("v1 stopped");
    p.allowed = io.allowed;
    salt = (io.salt ?? fingerprintSalt)(p);
    return salt;
  }, io.originFs);
  if ("skip" in resolved) return "";
  const cfg: HookConfig = resolved;
  const event: EventV1 = { ...parsed.event, projectId: cfg.projectId };
  const paths = statePaths(cfg.globalDir);
  paths.versionHash = io.versionHash;
  paths.allowed = io.allowed;
  const diag = (d: { op: string; reason: string; count: 1 }): void => {
    try { io.diag({ op: d.op, reason: d.reason, count: 1 }); } catch { /* 診断の失敗は結果を変えない */ }
  };
  const store = identityStore(paths, cfg, {
    clock: io.clock, deadline: () => Math.min(io.clock() + CACHE_LOCK_MAX_WAIT_MS, deadline), diag,
  });
  // 読めない新しい形式の状態がある会話では、v1 の処理をしない（D4）。/me・/health より前に見るので、本人はキャッシュ
  // （期限切れを含む）から求める。キャッシュが無くても、経路が指すセッションとその本人の予約は確かめられる
  const newerState = (op: string): boolean => {
    const found = newerIdentity(paths, event.sessionId, cfg, store, io.now())
      || boundaryHasUnknownFormat(paths, routeIndex(CLAUDE_AGENT, event.sessionId), cfg.originHash);
    if (found) diag({ op, reason: "UNKNOWN_FORMAT", count: 1 });
    return found;
  };
  if (body.kind === "file_changed") {
    if (!newerState("edit")) await recordEdit(io, cfg, event, deadline);
    return "";
  }
  // バックアップは状態を使わないので、排他の確認の前に独立して起こす。24 時間の判定は道具の側が行う
  if (body.kind === "session_started" && cfg.backupEnabled && io.fs.isFile(join(cfg.globalDir, "hooks", "memory-backup.py"))) {
    launch(io, "backup");
  }

  // 排他の確認（決めること 3）。判定できなければ出力も通信もしない
  const source = body.kind === "session_started" ? body.reason : null;
  if (!(await lockSupportFor(name, source, paths, io, deadline))) return "";
  // SessionStart の送信役は、後半の成否や Effect.enqueue に関わらず、処理（確定の保存）が終わった後に 1 回だけ起こす
  // 配布版は Bash が保存後の目印を版ごとにまとめて起動する。
  if (body.kind === "session_started" && !io.versionHash) after.done = () => launch(io, "usage");
  // 経路に触れる前に終える（送信役は起こしてよい: ほかの会話の分を送り、この会話は送信役の側でも飛ばす）
  if (io.allowed?.() === false || recorded === "unknown-format" || newerState(body.kind)) return "";

  // 試行条件（permission_mode はこのイベントの入力のもの。SessionStart の値を使い回さない）
  const trial = io.trial({ originHash: cfg.originHash, permissionMode: parsed.permissionMode });
  const caps = capabilitiesFor({
    optIn: optInFromEnv(io.env), trial: trial?.record ?? null, permissionMode: parsed.permissionMode,
    styles: trial?.styles ?? null, runtimeHash: trial?.runtimeHash ?? null,
    permissionDigest: trial?.permissionDigest ?? null, executableSha256: trial?.executableSha256 ?? null, entry: io.entry.kind,
    entryPresent: io.entryPresent(), stopRegistered: io.stopRegistered(), lockSupported: true, contextMode: cfg.contextMode,
  });

  const lockDiag: LockDiag = (d) => diag({ op: d.op, reason: d.reason, count: 1 });
  const lock = { allowed: io.allowed, now: io.clock, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
  const rc: RouteContext = {
    paths, routeIndex: routeIndex(CLAUDE_AGENT, event.sessionId), lock, diag: lockDiag, deadline, now: io.now, originHash: cfg.originHash,
  };
  const handleFn = io.handle ?? handleDetailed;

  // 開始時の起点で設定を解決し直し、キャッシュの世代・本人・所属とあわせて開始時の値と比べる（HTTP 0 回・読むだけ）。
  // handle（ctx.stillValid）・通信（createCommPorts）・出力の直前の照合は、どれもこの 1 つを使う。塩は開始時に読んだ値を使い、鍵の中で作り直さない
  // （開始時に鍵が無く塩を読んでいなければ、鍵が増えた = 変わった）。解決できなければ変わったとみなす。
  // 注入の形・トークンの予算・送信の停止は、応答の宛先を変えないので比べない
  const validSince = (start: { gen: string; identity: Identity }): boolean => {
    try {
      const again = resolveHookConfig(io.env, io.fs, () => {
        if (salt === null) throw new Error("salt not loaded");
        return salt;
      }, io.originFs);
      return !("skip" in again) && again.originHash === cfg.originHash && again.baseUrl === cfg.baseUrl
        && again.keyFingerprint === cfg.keyFingerprint && again.projectId === cfg.projectId
        && cacheStillValid(store, start, io.now()) && io.allowed?.() !== false;
    } catch {
      return false;
    }
  };

  const ctxFor = (identity: Identity, startGen: string): HandleContext => ({
    paths, capabilities: caps.capabilities, mode: caps.mode, routeIndex: rc.routeIndex,
    session: {
      ref: sessionRef({ url: cfg.baseUrl, principal: identity.principal, projectId: cfg.projectId, agent: CLAUDE_AGENT, sessionId: event.sessionId }),
      principalKey: principalKey({ url: cfg.baseUrl, principal: identity.principal }),
      httpSessionId: event.sessionId,
      projectId: cfg.projectId,
    },
    origin: cfg.origin, originHash: cfg.originHash,
    gen: { start: startGen, now: () => store.genNow() },
    stillValid: () => validSince({ gen: startGen, identity }),
    combo: caps.combo, skipUsage: cfg.skipUsage, promptGen: recorded?.promptGen ?? null, recordedResetGen: recorded?.resetGen, now: io.now, deadline, lock, diag: lockDiag,
  });

  const spawnIfQueued = (e: Effect, kind: "usage" | "usage-sweep" = "usage"): void => {
    if (e.enqueue.includes("usage")) launch(io, kind);
  };

  if (io.allowed?.() === false) return "";
  if (body.kind === "user_message") {
    const onShown = (issued: IssuedRef, ctx: HandleContext): void => {
      after.write = async () => {
        try {
          if (io.allowed?.() === false) return;
          await recordGuidanceShown({ ...ctx, maxWaitMs: SHOWN_LOCK_WAIT_MS }, issued);
        } catch { /* 記録できなくても結果を変えない（この印は送らないだけ） */ }
      };
    };
    return userMessage(io, cfg, paths, rc, store, event, mask, caps.mode, trial?.styles ?? null, deadline, ctxFor, handleFn, spawnIfQueued, validSince, diag, onShown);
  }

  // ---- SessionStart・Stop（HTTP 0 回） ----
  let boundary: Boundary | undefined;
  if (body.kind === "session_started" && (body.reason === "startup" || body.reason === "clear")) {
    // 本人と関係なく前半を行う（stopTurn を外し、resetAll を書く。決めること 12）
    const b = await beginBoundary(rc, body.reason);
    if (b === null || b.kind === "origin-mismatch") return "";
    boundary = b;
  }
  if (body.kind !== "session_started" && body.kind !== "turn_ended") return "";
  const c = cachedIdentity(store, io.now());
  if (c === null) return body.kind === "session_started" ? io.startNotice?.(null) ?? "" : "";
  const ctx = ctxFor(c.identity, c.gen);
  if (!await linkSession(cfg, ctx)) return "";
  const ports: HandlePorts = {
    binding: async () => toBinding(cfg, c.identity),
    context: async () => ({ kind: "unreachable" }),
    mask, random8: io.random8,
  };
  const r: HandleResult = await handleFn(ctx, ports, event, boundary ? { boundary } : undefined);
  if (body.kind !== "turn_ended") return io.startNotice?.(cfg.projectId) ?? "";
  spawnIfQueued(r.effect);
  if (!r.effect.block) return "";
  // 出力の前に、設定・無効化の世代・本人・所属が使い始めたときのままかを照らす（決めること 4）
  if (!ctx.stillValid()) return "";
  return trial ? renderBlock(r.effect.block, ctx.session.ref, trial.styles, io.entry) : "";
}

/** HTTP を使わない処理（Stop・SessionStart の後半）が使えるキャッシュの本人（fresh・expired だけ。決めること 5）。 */
function cachedIdentity(store: IdentityStore, now: number): { identity: Identity; gen: string } | null {
  const r = store.read(now);
  if ((r.state === "fresh" || r.state === "expired") && r.identity !== null && r.stamp.gen !== "") {
    return { identity: r.identity, gen: r.stamp.gen };
  }
  return null;
}

async function userMessage(
  io: HookIo, cfg: HookConfig, paths: StatePaths, rc: RouteContext, store: IdentityStore, event: EventV1,
  mask: (text: string) => Promise<string>, mode: "index" | "summary", styles: CommandStyles | null, deadline: number,
  ctxFor: (identity: Identity, startGen: string) => HandleContext, handleFn: typeof handleDetailed,
  spawnIfQueued: (e: Effect, kind?: "usage" | "usage-sweep") => void, validSince: (start: { gen: string; identity: Identity }) => boolean, diag: (d: { op: string; reason: string; count: 1 }) => void,
  onShown: (issued: IssuedRef, ctx: HandleContext) => void,
): Promise<string> {
  // 3. 区切りの前半（本人より先。鍵を持ったまま /me を呼ばない）
  const b0 = await beginBoundary(rc, "user_message");
  if (b0 === null || b0.kind === "origin-mismatch" || (io.versionHash && b0.utterance === null)) return "";
  const boundary: Boundary = b0;

  // 4. 本人。無効にした本体が残っていれば、/me の前に掃除する（キャッシュの鍵は単独で取る。ほかの鍵は持っていない）
  if (io.allowed?.() === false) return "";
  if (store.read(io.now()).state === "revoked") await store.sweepStaleBody();
  const comm = createCommPorts({
    cfg, store, fetch: io.fetch, allowed: io.allowed, sessionId: event.sessionId, now: io.now, clock: io.clock, deadline,
    gitEmail: () => io.gitEmail(cfg.origin), stillValid: validSince, diag,
  });
  const first = await comm.binding();
  const r0 = comm.state.first;
  if (typeof first !== "object" || r0 === null || r0.kind !== "ok") return "";
  const startGen = r0.gen;
  const ctx = ctxFor(r0.identity, startGen);
  if (!await linkSession(cfg, ctx)) return "";

  // 5. ports。binding は 1 回目に手順 4 の結果を返し、2 回目以降はキャッシュを読む（HTTP 0 回。設定・世代・本人・所属が違えば unknown）
  let firstBinding = true;
  let statusOutput: string | null = null;
  let statusAuth = false;
  let statusRevokeFailed = false;
  const ports: HandlePorts = {
    binding: async () => {
      if (firstBinding) {
        firstBinding = false;
        return first;
      }
      return comm.binding();
    },
    context: (m, q, ex) => comm.context(m, q, ex),
    mask, random8: io.random8,
  };
  if (mode === "summary") ports.compatGet = (q, ex) => comm.compatGet(q, ex);
  const statusFile = io.statusFile;
  if (statusFile !== null) {
    ports.showStatus = async () => {
      // 本人の取得の後の通信の抑制中（無効化・接続の失敗の記録）では起動しない
      // 後半が鍵の時間切れなどで照らしていないことがあるので、設定・本人・所属が開始時のままかも起動の前に照らす
      if (comm.state.stopped || store.offline(io.now()) || !ctx.stillValid()) return { ok: false, authFailed: false, outcome: "failed" };
      const runStatus = io.runStatus ?? runStatusChild;
      // 受け口には照合済みの値（この呼び出しで解決した cfg）を渡す。起動の直前に設定を読み直さない
      const res = await runStatus(statusFile, {
        url: cfg.baseUrl, projectId: cfg.projectId, auth: cfg.apiKey === null ? "anonymous" : "key", apiKey: cfg.apiKey,
        generation: io.allowed?.generation, remainingMs: deadline - io.clock(),
      }, { deadline, now: io.clock, env: io.env });
      if (io.allowed?.() === false) return { ok: false, authFailed: false, outcome: "failed" };
      if (res.outcome === "auth") {
        statusAuth = true;
        let rv: "revoked" | "failed";
        try { rv = await store.revoke(); } catch { rv = "failed"; }
        if (rv === "failed") {
          statusRevokeFailed = true;
          diag({ op: "status", reason: "REVOKE_FAILED", count: 1 });
        }
      }
      if (res.outcome === "ok") statusOutput = res.output;
      return { ok: res.outcome === "ok", authFailed: res.outcome === "auth", outcome: res.outcome };
    };
  }

  const r = await handleFn(ctx, ports, event, { boundary });
  // 401 / 403 の後は巡回だけを頼む（子が起きる前に別の発言の照合が成功しても、その子は送らないように）。
  // 無効化を記録できなかった呼び出しは、送信役を起こさない
  if (!comm.state.aborted && !statusRevokeFailed) {
    spawnIfQueued(r.effect, comm.state.stopped || statusAuth ? "usage-sweep" : "usage");
  }

  // 6. 出力の前の照合。401 / 403 の後・設定・無効化の世代・本人・所属が変わった・後の発言が経路を進めた → 状態表示を含めて出力 0 件
  if (comm.state.stopped || statusAuth) return "";
  if (!ctx.stillValid()) return "";
  // 前半で発言を記録できなかった（utterance:null）なら、今の発言だと確かめられないので出さない（経路の値が null でも一致とみなさない）
  if (boundary.utterance === null) return "";
  if (peekRouteUtterance(paths, rc.routeIndex) !== boundary.utterance) return "";
  const g = r.effect.guidance;
  const text = g === undefined ? null
    : g.mode === "index" ? (styles ? renderIndex(g, styles, io.entry) : null)
      : g.mode === "todos" ? renderTodos(g)
        : renderSummary(g);
  const status = statusOutput === null ? null : renderStatus(statusOutput);
  // index の状態表示は legacy の on-prompt.sh と同じ前後の空行を含める。
  const output = mode === "index" && statusOutput && text === null
    ? `\n${status}\n\n`
    : composeOutput(status, text);
  if (g?.mode === "index" && r.issued !== undefined) onShown(r.issued, ctx);
  return output;
}

async function linkSession(cfg: HookConfig, ctx: HandleContext): Promise<boolean> {
  const version = ctx.paths.versionHash;
  if (!version) return true;
  return withLocks({ route: lockFile(ctx.paths, "route", ctx.routeIndex) }, newLockBudget({ deadline: ctx.deadline }),
    { ...ctx.lock, op: "route", stage: "write", diag: ctx.diag },
    () => addRouteRef(cfg.globalDir, ctx.routeIndex, ctx.session.ref, { version, origin: cfg.originHash }));
}
