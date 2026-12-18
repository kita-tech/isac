// IF-02 のイベントを状態の更新と Effect にする（interfaces/events.md「遷移表」「発言時の案内」「状態を更新するときの順序」）。
// 本人・/context・状態表示・マスクは Adapter が渡す差し替え口（ports）だけで扱い、鍵を持ったまま ports を呼ばない。
// 印の発行は、通信をすべて終えた後に、経路 → 本人 → セッション 1 つの鍵を 1 回の withLocks で取り、照らし直し・予約・保存までを一続きで行う。
// 例外は投げない（試験用の異常終了の模擬 StoreCrash だけは通す）。状態を保存できなければ印を案内せず、停止もしない。
import { randomBytes } from "node:crypto";
import { IsacError } from "../../../client/src/errors";
import { LockTimeout, newLockBudget, withLocks, type LockBudget, type LockDiag, type LockOptions, type LockStage } from "./lock";
import type {
  Capabilities, ContextItem, Effect, EnqueuedTurn, EventV1, IssuedRef, PrincipalTurns, RouteState, SessionBinding, SessionState, Todo,
} from "./model";
import { principalKey as principalKeyOf, sessionRef as sessionRefOf, pickTurn } from "./ids";
import { EXPIRE_MS } from "./model";
import { readBoundary } from "./boundary";
import {
  StoreCrash, findOtherOriginSession, hasQuarantined, lockFile, pastTime, peekPrincipal, peekRoute, peekSession, readForDrain, readOriginRecord, readPrincipal, readRoute, readSession,
  removeRoute, writeOriginRecord, writePrincipal, writeRoute, writeSession,
  conversationHasUnknownFormat, sessionHasUnknownFormat, type StatePaths, type StoreFaults,
} from "./store";
import {
  applyBoundaryReset, applyPendingReset, beginHumanUtterance, confirmGuidance, issueTurn, onStop, pruneReservation, reconcileBinding,
  reserveTurn, sameIssue, startSession,
} from "./transition";

/**
 * /context の結果。invalid は 200 でも本文の形が違う（案内なし・印なし）。timeout の reachable は、その要求の接続が確立し、
 * 同じ呼び出しでサービスの応答を得た（/me か短い /health）ときだけ true（Phase 3C 決めること 14）。unreachable は接続の確立の失敗。
 */
export type ContextResult =
  | { kind: "ok"; todos: Todo[]; reviewIds: string[]; memories: ContextItem[] }
  | { kind: "http"; status: 401 | 403 | 405 | number }
  | { kind: "timeout"; reachable: boolean }
  | { kind: "unreachable" }
  | { kind: "invalid" };

/**
 * 状態表示の結果（Phase 3C 決めること 6）。auth（401・403）・timed-out（時間切れ）・unreaped（子を回収できない）なら、
 * このイベントの以後の通信をしない。source-missing（入口が無い）・failed（それ以外の失敗）は summary を続ける。
 */
export type StatusOutcome = "ok" | "source-missing" | "auth" | "failed" | "timed-out" | "unreaped";
/** 以後の通信をしない状態表示の結果。 */
const STATUS_STOPS: ReadonlySet<StatusOutcome> = new Set(["auth", "timed-out", "unreaped"]);

export type HandlePorts = {
  /** 今の照合値（本人は /me かそのキャッシュ）。鍵を持たない状態で呼ぶ。 */
  binding(): Promise<SessionBinding | "unknown" | "denied">;
  /**
   * /context の POST。405 の互換 GET を送るかは Adapter（3C）。excludeIds は区切りの 2 段目（経路 → セッションの鍵の中）で読んだ
   * このセッションの injected（古い順。Ruling P7）。保存した照合値の所属が今の本人の所属と違えば空（決めること 2）。
   */
  context(mode: "index" | "summary", query: string, excludeIds?: string[]): Promise<ContextResult>;
  /** summary だけが 405 の後に 1 回呼ぶ互換 GET。URL の上限（2,048 バイト）の判定は Adapter。excludeIds は context と同じ。 */
  compatGet?(query: string, excludeIds?: string[]): Promise<ContextResult>;
  /** 固定の status を 1 回だけ実行する。無ければ状態表示を省く。outcome で以後の通信を続けるかを決める。 */
  showStatus?(): Promise<{ ok: boolean; authFailed: boolean; outcome: StatusOutcome }>;
  mask(text: string): Promise<string>;
  random8(): string;
};

/** 印の発行の保存に差し込む障害。at を省くと予約・セッション・経路のすべての書き込みに当てる。 */
export type IssueFaults = StoreFaults & { at?: "principal" | "session" | "route" };

export type HandleContext = {
  paths: StatePaths;
  capabilities: Capabilities;
  mode: "index" | "summary";
  routeIndex: string;
  session: { ref: string; principalKey: string; httpSessionId: string; projectId: string };
  /** 起点の実体パス（Phase 3C 決めること 9）。新しく作るセッションの状態に残す */
  origin: string;
  /**
   * 今の起点の照合値（HookConfig.originHash。決めること 1）。handle が自分で行う区切りの前半も beginBoundary と同じく経路に固定した
   * 起点と照らし、発行・summary の記録・Stop は経路の鍵の中で経路とセッションの起点と、compact・resume はセッションの鍵の中で
   * 保存した binding.originHash と照らす（Ruling P4 で必須）。
   */
  originHash: string;
  /**
   * 本人を使い始めたときの無効化の世代（start）と、今の世代を読む関数（now。世代のファイルを読むだけ。HTTP・キャッシュの鍵なし。
   * 読めなければ null）。発行・summary の記録は書く前に now() === start を確かめ、発行は経路に start を stopGen として残す。
   * Stop は経路の stopGen と now() を比べる（決めること 4。Ruling P4）。
   */
  gen: { start: string; now(): string | null };
  /**
   * 発言の開始時の起点で解決し直した設定と、キャッシュの本人・所属が、どちらも開始時のままか。状態の鍵を持ったまま呼ぶので、
   * HTTP 0 回・鍵なしでファイルを読むだけにする。例外は false とみなす。区切りの後半（人の発言・startup・clear）・compact・resume・
   * 発行・summary の記録・Stop が、状態の鍵を取った後、セッションと経路に書く前に照らし、false なら何も書かない。
   */
  stillValid(): boolean;
  /** 今の組（決めること 8。ターン付きの案内を出さないときは null）。発行した印に残し、Stop で印の組と照らす。 */
  combo?: string | null;
  /** 発言を作ったときの送信禁止の設定 */
  skipUsage: boolean;
  /**
   * この呼び出しの発言の世代（boundary.ts の recordBoundary の戻り値。Phase 3F）。発行する印に残す。読み直さない。
   * null（記録できなかった・発言でない）なら付けず、その印では Stop を止めない。
   */
  promptGen: string | null;
  /** この呼び出しで記録したリセット。compact の後半で本体が読めなくても照合できる。 */
  recordedResetGen?: string | null;
  /** 状態に残す時刻（試験の時計） */
  now(): number;
  /** 呼び出しの絶対の期限。lock.now と同じ時計で見る */
  deadline: number;
  /** 鍵の待ちの時計・間隔など。操作名と段階は呼び出しごとに足す。 */
  lock: Omit<LockOptions, "op" | "stage" | "diag">;
  maxWaitMs?: number;
  diag: LockDiag;
  issueWrite?: IssueFaults;
};

/** Adapter が案内に添える決まった文。 */
export const GUIDANCE_TEXT = {
  /** index の reviewCount が正のときの知らせ。 */
  reviewNotice: (n: number): string => `関連する記憶に要確認が ${n} 件あります`,
} as const;

const TURN_RE = /^[0-9a-f]{8}$/;
const CLOSED = new Set(["reported", "forced", "missing", "interrupted"]);
const BINDING_KEYS = ["url", "keyFingerprint", "originHash", "agent", "projectId", "principal", "teamId"] as const;
const iso = (ms: number): string => new Date(ms).toISOString();
/**
 * 内部の結果。enqueue はこのイベントで確定して送信待ちに入った印（Effect では "usage" 1 つにまとめる）。
 * issued は index の案内を返すときの発行の参照（出力できた後に recordGuidanceShown に渡す）。
 */
type Outcome = Omit<Effect, "enqueue"> & { enqueue: EnqueuedTurn[]; issued?: IssuedRef };
const none = (enqueue: EnqueuedTurn[] = []): Outcome => ({ enqueue });

function sameBinding(a: SessionBinding, b: SessionBinding): boolean {
  return BINDING_KEYS.every((k) => a[k] === b[k]);
}

/** before → after で確定して送信待ちになった印。 */
function finalized(ref: string, before: SessionState | null, after: SessionState): EnqueuedTurn[] {
  const out: EnqueuedTurn[] = [];
  for (const t of Object.values(after.turns)) {
    const prev = before?.turns[t.turn];
    if (CLOSED.has(t.status) && t.send === "queued" && !(prev && CLOSED.has(prev.status))) out.push({ sessionRef: ref, turn: t.turn });
  }
  return out;
}

function lockOpts(ctx: Pick<HandleContext, "lock" | "diag">, op: string, stage: LockStage): LockOptions {
  return { ...ctx.lock, op, stage, diag: ctx.diag };
}

/** 鍵の待ちの時間切れ・読み書きの失敗を値にする（異常終了の模擬だけは通す）。 */
async function guarded<T>(fn: () => Promise<T>, onFail: T): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StoreCrash) throw e;
    if (e instanceof LockTimeout || e instanceof IsacError) return onFail;
    throw e;
  }
}

/** 診断を 1 件残す（ログが書けなくても結果を変えない）。 */
function note(ctx: Pick<HandleContext, "diag">, op: string, stage: LockStage, reason: "ORIGIN_MISMATCH" | "DENIED" | "MASK_FAILED" | "UNKNOWN_FORMAT"): void {
  try { ctx.diag({ op, stage, reason, count: 1 }); } catch { /* ログが書けなくても結果を変えない */ }
}

/** 今の無効化の世代。読めなければ null。 */
function genNow(ctx: HandleContext): string | null {
  try { return ctx.gen.now(); } catch { return null; }
}

/** 本人を使い始めたときの世代のままか（決めること 4 の条件 1。書く前に照らす）。 */
function genValid(ctx: HandleContext): boolean {
  return genNow(ctx) === ctx.gen.start;
}

/** 設定・本人・所属が開始時のままか（ctx.stillValid。確かめられなければ false）。 */
function stillValid(ctx: HandleContext): boolean {
  try { return ctx.stillValid() === true; } catch { return false; }
}

/** 印の組が空でない文字列で、今の組と同じか（決めること 8。null どうし・組の無い 3B の形の印では止めない）。 */
function comboMatches(t: { combo?: string | null } | undefined, combo: string | null | undefined): boolean {
  return typeof t?.combo === "string" && t.combo !== "" && t.combo === combo;
}

/** 照合値がこのセッション（接続先・本人・project・agent・sessionId から作った参照）のものか。 */
function bindingFits(ctx: HandleContext, event: EventV1, b: SessionBinding): boolean {
  return b.projectId === event.projectId && b.agent === event.agent && b.projectId === ctx.session.projectId
    && principalKeyOf(b) === ctx.session.principalKey
    && sessionRefOf({ url: b.url, principal: b.principal, projectId: b.projectId, agent: b.agent, sessionId: event.sessionId }) === ctx.session.ref;
}

async function currentBinding(ctx: HandleContext, ports: HandlePorts, event: EventV1): Promise<SessionBinding | null> {
  let b: SessionBinding | "unknown" | "denied";
  try { b = await ports.binding(); } catch { return null; }
  return typeof b === "object" && b !== null && bindingFits(ctx, event, b) ? b : null;
}

function newSession(ctx: HandleContext, b: SessionBinding, now: number): SessionState {
  return {
    v: 1, sessionRef: ctx.session.ref, binding: { ...b }, httpSessionId: ctx.session.httpSessionId, latest: null,
    displayGen: 0, seen: [], injected: [], turns: {}, updatedAt: iso(now), origin: ctx.origin,
  };
}

/** 読んだセッションがこの参照・照合値のものか。 */
function sessionFits(ctx: HandleContext, s: SessionState, b: SessionBinding): boolean {
  return s.sessionRef === ctx.session.ref && s.httpSessionId === ctx.session.httpSessionId && sameBinding(s.binding, b);
}

function addInjected(s: SessionState, ids: string[]): SessionState {
  const add = ids.filter((id, i) => !s.injected.includes(id) && ids.indexOf(id) === i);
  return add.length ? { ...s, injected: [...s.injected, ...add] } : s;
}

/**
 * 経路に記録された、このセッションに当てる startup/clear のリセットの値（無ければ null）。会話全体のリセット（resetAll）があればそれ。
 * 無ければ 3B の形の pendingReset を、対象の参照にだけ当てる（決めること 1）。
 */
function pendingResetOf(ctx: HandleContext, route: ReturnType<typeof readRoute> | null): string | null {
  if (route?.kind !== "ok") return null;
  if (route.value.resetAll !== undefined) return route.value.resetAll;
  const p = route.value.pendingReset;
  return p && p.sessionRef === ctx.session.ref ? p.id : null;
}

/** 発言の世代の記録にある表示のリセットの値（無ければ null）。鍵の中で、ほかの読み取りと一緒に読む。 */
function boundaryResetOf(ctx: HandleContext): string | null {
  return readBoundary(ctx.paths, ctx.routeIndex, ctx.originHash).resetGen;
}

/**
 * 経路と発言の世代の記録に残るリセットを、まだ当てていなければ当てる（経路 → セッションの鍵を持つ処理が、セッションを読んだ直後に呼ぶ）。
 * 両方が残っていれば、表示の世代は 1 回だけ進める。
 */
function withPendingReset(
  ctx: HandleContext, route: ReturnType<typeof readRoute> | null, s: SessionState, now: number, resetGen: string | null,
): SessionState {
  const id = pendingResetOf(ctx, route);
  const next = id === null ? s : applyPendingReset(s, id, now);
  return resetGen === null ? next : applyBoundaryReset(next, resetGen, now, next !== s);
}

/**
 * 新しく作るセッションは、経路に残るリセット（resetAll・自分宛ての 3B の pendingReset）と、発言の世代の記録のリセットを
 * 当て済みとして始める（空の履歴をもう一度消さない）。
 */
function freshSession(
  ctx: HandleContext, route: ReturnType<typeof readRoute> | null, b: SessionBinding, now: number, resetGen: string | null,
): SessionState {
  const id = pendingResetOf(ctx, route);
  const s = newSession(ctx, b, now);
  return { ...s, ...(id !== null ? { resetApplied: id } : {}), ...(resetGen !== null ? { boundaryResetApplied: resetGen } : {}) };
}

// ---- 発言の区切り（人の発言・startup・clear） ----
//
// 区切りは 2 段で記録する。1 段目（前半。beginBoundary）は経路の鍵だけで経路の「現在の発言」を替え、Stop の対象（stopTurn）を外す
// （セッションの鍵が混んでいても、前の発言の印で Stop が止まらないように）。前半は本人を使わないので、Adapter は本人を確かめる前に呼び、
// 結果を handle に渡す（決めること 1）。2 段目（後半）で経路 → セッションの鍵を取り、経路がまだ前半の値のときだけセッション側
// （直前の印の確定・切り離し）を当てる。後の発言が間に割り込んでいれば、セッション側はその発言の処理が当てるので、前の処理は後の印を外さない。
//
// 前半は、経路の鍵の中で、書き換える前に経路に固定した起点（originHash）と今の起点を照らす。違う・確かめられなければ何も書かない。
// 経路が無い（壊れて隔離した場合を含む）・3B の形で sessionRef が null なら今の起点を書く。3B の形で sessionRef が結ばれていれば
// 前半ではセッションを読まずに「確かめられない」とする（休止。決めること 1）。
//
// 起点を新しく決めた経路は「仮」（provisional）として書く。経路だけが失われて、別の起点のセッションが残っているかもしれないため
// （PR #210 レビュー B）。後半が、リセット・確定・書き込みより先に、このセッションと、同じ会話のほかの参照のセッション（プロジェクト・
// 接続先・本人が違うもの）の起点を照らし、違うものが無ければ仮を外してから進む。
// 違えば何もせず、経路がまだ自分の発言の仮の経路なら消して元の起点に返す。確かめられなければ（鍵の時間切れ・壊れたセッション・
// 仮を外す書き込みの失敗）仮のまま残して何も出さない。仮の経路は別の起点の前半が無いものとして書き直せる。
// 確かめ終えた起点は、経路とは別の場所（origins/。OriginRecord）にも 1 回だけ残す。経路が失われ、元のセッションが読めず、参照も違う
// ときに、その会話が別の起点のものだと分かるようにするため（再レビュー R1）。記録が別の起点なら前半も後半も何も書かず、記録が
// あるのに使えなければ確かめられないとして仮のまま何も出さない。
//
// startup/clear の表示の履歴のリセットは、前半で経路に resetAll（前半の発言の値）として記録する（会話のすべての参照に効く）。
// 人の発言の前半はこれを引き継いで消さない。2 段目、または次に経路 → セッションの鍵を取る処理（人の発言の 2 段目・印の発行・
// summary の記録・Stop）が、各セッションの resetApplied と違う間だけ 1 回当てる。3B の形の pendingReset は対象の参照にだけ当て、
// 次の startup/clear で resetAll に置き換える。

/** 経路の今の値の目印。読めなければ "unreadable"（1 段目と 2 段目で同じなら、その間に誰も記録できていない）。 */
export type RouteMark = string | null | "unreadable";

/** 区切りの前半が使う ctx の部分（本人・セッションを含まない）。 */
type RouteCore = Pick<HandleContext, "paths" | "routeIndex" | "lock" | "diag" | "now">;

/** 区切りの前半の文脈。originHash は今の起点の照合値（HookConfig.originHash）。 */
export type RouteContext = Pick<HandleContext, "paths" | "routeIndex" | "lock" | "maxWaitMs" | "diag" | "deadline" | "now"> & { originHash: string };

/**
 * 区切りの前半の結果。utterance は記録できた新しい発言（書けなければ null。startup/clear ではリセットの値も兼ねる）、
 * mark は 2 段目で照らす経路の値、budget は後半と共有する待ちの予算、kind はどのイベントの前半か。
 * provisional は前半が起点を新しく決めたこと（仮の経路。書けなかった場合を含む）。
 */
export type Boundary = { utterance: string | null; mark: RouteMark; routeUsable: boolean; provisional?: boolean; budget: LockBudget; kind: "user_message" | "startup" | "clear" };

/** 経路を読む。読めなければ null。 */
function readRouteSafe(rc: RouteCore): ReturnType<typeof readRoute> | null {
  try {
    return readRoute(rc.paths, rc.routeIndex);
  } catch (e) {
    if (e instanceof StoreCrash) throw e;
    return null;
  }
}

function markOf(r: ReturnType<typeof readRoute> | null): RouteMark {
  return r === null ? "unreadable" : r.kind === "ok" ? r.value.utterance : null;
}

function routeMark(rc: RouteCore): RouteMark {
  return markOf(readRouteSafe(rc));
}

/** 1 段目の結果（Boundary から予算と種類を除いたもの）。 */
type Marked = Pick<Boundary, "utterance" | "mark" | "routeUsable" | "provisional">;

/**
 * 経路に固定した起点と今の起点が合うか。経路が無い・隔離した・仮の経路・3B の形で sessionRef が null なら、新しく起点を決める場合として合う。
 * 3B の形で sessionRef が結ばれていれば、経路の鍵だけでは確かめられないので合わない。
 */
function originFits(prev: ReturnType<typeof readRoute>, origin: string): boolean {
  if (prev.kind !== "ok" || prev.value.provisional) return true;
  if (prev.value.originHash !== undefined) return prev.value.originHash === origin;
  return prev.value.sessionRef === null;
}

/**
 * 1 段目。経路の鍵だけで、経路の発言を新しい値に替えて Stop の対象を外す。鍵を取れなければ null。
 * 書き換える前に経路の起点と origin を照らし、違う・確かめられない（読めない）なら何も書かず "origin-mismatch"。
 * 経路が読めない新しい形式のときも何も書かず "origin-mismatch"（呼び出し側はこのイベントで何もしない。診断は UNKNOWN_FORMAT）。
 */
async function markUtterance(
  rc: RouteCore, budget: LockBudget, op: string, stage: LockStage, reset: boolean, origin: string,
): Promise<Marked | "origin-mismatch" | null> {
  const set = { route: lockFile(rc.paths, "route", rc.routeIndex) };
  const out = await guarded(() => withLocks(set, budget, lockOpts(rc, op, stage), (): Marked | "origin-mismatch" | "unknown-format" => {
    if (conversationHasUnknownFormat(rc.paths, { routeIndex: rc.routeIndex })) return "unknown-format";
    let prev: ReturnType<typeof readRoute>;
    try {
      prev = readRoute(rc.paths, rc.routeIndex);
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      // 経路を読めない。起点を確かめられないので何も書かない
      return "origin-mismatch";
    }
    // 経路・経路が指すセッション・その本人の予約のどれかが新しい形式なら、起点の有無を問わず経路を上書きしない
    if (prev.kind === "unknown-format") return "unknown-format";
    if (!originFits(prev, origin)) return "origin-mismatch";
    // 会話の起点の記録が別の起点なら、仮の経路も取らない（元の起点の仮の経路と、そのリセットを残す）。使えない記録は後半が断る
    const rec = readOriginRecord(rc.paths, rc.routeIndex);
    if (rec.kind === "ok" && rec.value.originHash !== origin) return "origin-mismatch";
    // 起点がまだ確定していない（無い・隔離した・3B の形で起点なし・仮のまま）
    const provisional = prev.kind !== "ok" || prev.value.originHash === undefined || prev.value.provisional === true;
    try {
      const utterance = renewRoute(rc, prev, rc.now(), reset, origin, provisional);
      return { utterance, mark: utterance, routeUsable: prev.kind !== "quarantined", provisional };
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      // 経路に書けない。セッション側の切り離しは 2 段目で行う
      return { utterance: null, mark: routeMark(rc), routeUsable: false, provisional };
    }
  }), null);
  if (out === "unknown-format") {
    note(rc, op, stage, "UNKNOWN_FORMAT");
    return "origin-mismatch";
  }
  if (out === "origin-mismatch") note(rc, op, stage, "ORIGIN_MISMATCH");
  return out;
}

const BOUNDARY_STAGE = { user_message: ["user_message", "before-request"], startup: ["session_started", "write"], clear: ["session_started", "write"] } as const;

/**
 * 区切りの前半。経路の鍵だけで発言の値を替え、stopTurn を外す（startup / clear なら resetAll も書く）。本人を使わない。
 * 経路の起点と rc.originHash が違う・確かめられない・経路が読めない新しい形式なら何も書かず {kind:"origin-mismatch"}。鍵を取れなければ null。
 * 結果は同じイベントの handle に { boundary } で渡す（handle は前半を省き、同じ待ちの予算で後半から始める）。
 */
export async function beginBoundary(rc: RouteContext, kind: Boundary["kind"]): Promise<Boundary | { kind: "origin-mismatch" } | null> {
  const budget = newLockBudget({ deadline: rc.deadline, maxWaitMs: rc.maxWaitMs });
  const [op, stage] = BOUNDARY_STAGE[kind];
  const m = await markUtterance(rc, budget, op, stage, kind !== "user_message", rc.originHash);
  if (m === null) return null;
  if (m === "origin-mismatch") return { kind: "origin-mismatch" };
  return { ...m, budget, kind };
}

/**
 * 編集の記録の前に、会話の起点を確かめる（Phase 3D 決めること 10）。経路の鍵の中で経路と起点の記録を読むだけで、何も書かない
 * （起点の新設・修復・隔離をしない）。鍵は戻る前に放す。
 * - mismatch: どちらかの起点が rc.originHash と違う。
 * - unavailable: あるのに読めない、起点の値を持たない経路しか無い、鍵を取れない。
 * - ok: 起点が合う。どちらも無い初回も ok。
 */
export async function checkEditOrigin(rc: RouteContext): Promise<"ok" | "mismatch" | "unavailable"> {
  const budget = newLockBudget({ deadline: rc.deadline, maxWaitMs: rc.maxWaitMs });
  const set = { route: lockFile(rc.paths, "route", rc.routeIndex) };
  const out = await guarded(() => withLocks(set, budget, lockOpts(rc, "edit", "before-request"), (): "ok" | "mismatch" | "unavailable" => {
    const route = peekRoute(rc.paths, rc.routeIndex);
    const rec = readOriginRecord(rc.paths, rc.routeIndex);
    const pinned = route.kind === "ok" ? route.value.originHash : undefined;
    if ((rec.kind === "ok" && rec.value.originHash !== rc.originHash) || (pinned !== undefined && pinned !== rc.originHash)) return "mismatch";
    if (route.kind === "unusable" || rec.kind === "unusable") return "unavailable";
    if (route.kind === "ok" && pinned === undefined && rec.kind === "absent") return "unavailable";
    return "ok";
  }), "unavailable");
  if (out === "mismatch") note(rc, "edit", "before-request", "ORIGIN_MISMATCH");
  return out;
}

/** handle が自分で行う前半（boundary を渡さない呼び出し）。beginBoundary と同じく ctx.originHash と経路の起点を照らす。 */
async function ownBoundary(ctx: HandleContext, budget: LockBudget, kind: Boundary["kind"]): Promise<Marked | "origin-mismatch" | null> {
  const [op, stage] = BOUNDARY_STAGE[kind];
  return markUtterance(ctx, budget, op, stage, kind !== "user_message", ctx.originHash);
}

/**
 * 2 段目。経路 → セッションの鍵を取り、fn(セッションの読み取り結果, 経路がまだ 1 段目の値か, 経路の読み取り結果) を当てる。
 * 鍵を取れなければ "timeout"。
 */
async function confirmUtterance<T>(
  ctx: HandleContext, budget: LockBudget, op: string, stage: LockStage, m: Marked,
  fn: (r: ReturnType<typeof readSession>, current: boolean, route: ReturnType<typeof readRoute> | null) => T,
): Promise<T | "timeout" | "unknown-format"> {
  const set = { route: lockFile(ctx.paths, "route", ctx.routeIndex), session: lockFile(ctx.paths, "session", ctx.session.ref) };
  return guarded<T | "timeout" | "unknown-format">(() => withLocks(set, budget, lockOpts(ctx, op, stage), (): T | "unknown-format" => {
    if (newerConversation(ctx, op, stage)) return "unknown-format";
    const route = readRouteSafe(ctx);
    return fn(readSession(ctx.paths, ctx.session.ref), markOf(route) === m.mark, route);
  }), "timeout");
}

/** 起点を新しく決めたときに、同じ会話の残ったセッションを探す時間の上限（鍵を持ったまま全セッションを見るので、Hook の期限を使い切らない）。 */
export const LEFTOVER_SCAN_MAX_MS = 500;

/**
 * この会話の経路・セッション・本人の予約に読めない新しい形式があるか（D4）。あれば診断を残して true（呼び出し側は何も書かず・送らず・
 * 案内せず・止めない）。入口の判定の後、鍵を待つ間にも新しい版が書きうるので、鍵の中でもこれで判定し直す。
 */
function newerConversation(ctx: HandleContext, op: string, stage: LockStage): boolean {
  if (!conversationHasUnknownFormat(ctx.paths, {
    routeIndex: ctx.routeIndex, sessionRef: ctx.session.ref, principalKey: ctx.session.principalKey,
  })) return false;
  note(ctx, op, stage, "UNKNOWN_FORMAT");
  return true;
}

/**
 * 後半の鍵（経路 → セッション）の中で、セッションと経路に書く前に、このセッションと経路の起点が今の起点か確かめる（PR #210 レビュー B）。
 * false ならセッションに触れず、何も送らない・出さない。経路がまだこの発言（前半が書いた値）のときだけ経路も直す:
 * 合えば仮を外し（書けなければ確かめられないとして false）、セッションの起点が違えば仮の経路を消して元の起点に返す（消せなければ仮のまま残る）。
 * 仮を外す前と、前半が起点を新しく決めて経路に書けなかったときだけ、同じ会話のほかの参照のセッションも探し、別の起点のものがあれば起点が違うときと同じに扱う。
 * 会話の起点の記録も照らす: 別の起点なら起点が違うときと同じ、起点を新しく決めるときに使えなければ false。記録が無ければ、確かめ終えてから
 * 書き（書けなければ false）、その後で経路の仮を外す。確定した経路に記録が無ければ（以前の状態）足す。足せなくても進む。
 * 上限（LEFTOVER_SCAN_MAX_MS・全体の期限）までに探し終えなければ確かめられないとして false（仮のまま。次のイベントがやり直す）。
 * 仮の経路を消す・記録を書く・仮を外すのどれの前にも、設定・本人・所属が開始時のままか、上限に達していないかを確かめ直す（探索は同期で、
 * 最後のファイルの後や一覧が空のときは探索の側では見ないため。再レビュー R2）。変わっていれば経路もそのままで false。
 * true を返すのは、記録の読み取り・書き込みと経路の確定をすべて終えた後に、設定・本人・所属が開始時のままだと確かめたときだけ（呼び出し元は、
 * この後にほかの読み書きをはさまずにセッションを書く）。経路を確定した後に変わったと分かったときは、確かめ終えた起点の確定はそのまま残す。
 * 壊れたセッションは起点が分からないので、仮のときは false。前半が経路に書けなかった・後の発言が割り込んだときは経路に触れない。
 * 会話の経路・セッション・本人の予約のどれかが読めない新しい形式なら、何も書かず false。
 */
function settleOrigin(
  ctx: HandleContext, m: Marked, r: ReturnType<typeof readSession>, route: ReturnType<typeof readRoute> | null, agent: string, op: string, stage: LockStage,
): boolean {
  if (newerConversation(ctx, op, stage) || r.kind === "unknown-format" || route?.kind === "unknown-format") return false;
  const mine = m.utterance !== null && route?.kind === "ok" && route.value.utterance === m.utterance ? route.value : null;
  const until = Math.min(ctx.lock.now() + LEFTOVER_SCAN_MAX_MS, ctx.deadline);
  const inTime = (): boolean => ctx.lock.now() < until;
  const unchanged = (): boolean => stillValid(ctx) && inTime();
  const mismatch = (): false => {
    if (mine?.provisional && !unchanged()) return false;
    note(ctx, op, stage, "ORIGIN_MISMATCH");
    if (mine?.provisional) tryWrite(() => removeRoute(ctx.paths, ctx.routeIndex));
    return false;
  };
  const rec = readOriginRecord(ctx.paths, ctx.routeIndex);
  if (rec.kind === "ok" && rec.value.originHash !== ctx.originHash) return mismatch();
  const record = (): boolean => rec.kind === "ok"
    || tryWrite(() => writeOriginRecord(ctx.paths, ctx.routeIndex, { v: 1, originHash: ctx.originHash, confirmedAt: iso(ctx.now()) }));
  if (r.kind === "ok" && r.value.binding.originHash !== ctx.originHash) return mismatch();
  // 別の起点が仮の経路を取った後に遅れて来た後半は、その起点のリセットをこのセッションに当てない
  if (route?.kind === "ok" && route.value.originHash !== undefined && route.value.originHash !== ctx.originHash) return mismatch();
  // 経路がほかの発言の仮に変わっている（同じ起点でも）なら、その予定はその後半が起点を確かめてから当てる。仮で書いた自分の経路が
  // 消えた・読めないときも、起点は確かめられていない（再レビュー R3）。後の発言が同じ起点を確定していれば今までどおり進む
  if (!mine && route?.kind === "ok" && route.value.provisional) return false;
  if (m.provisional && m.utterance !== null && route?.kind !== "ok") return false;
  if (r.kind === "quarantined" && m.provisional) return false;
  // 前半が起点を新しく決めたが経路に書けなかった（発言の値なし）ときも、起点は確かめられていない
  if (!mine?.provisional && !(m.provisional && m.utterance === null)) {
    if (rec.kind === "absent" && route?.kind === "ok" && !route.value.provisional && route.value.originHash !== undefined) {
      if (!stillValid(ctx)) return false;
      record();
    }
    return stillValid(ctx);
  }
  if (rec.kind === "unusable") return false;
  const left = findOtherOriginSession(ctx.paths, { httpSessionId: ctx.session.httpSessionId, agent, originHash: ctx.originHash }, inTime);
  if (left === "found") return mismatch();
  if (left === "stopped" || !unchanged()) return false;
  // 記録が先。後の経路の書き込みに失敗しても仮のままで、次のイベントが続きをする
  if (!record() || !unchanged()) return false;
  if (!mine) return true;
  const { provisional: _confirmed, ...confirmed } = mine;
  return tryWrite(() => writeRoute(ctx.paths, ctx.routeIndex, confirmed)) && stillValid(ctx);
}

// ---- session_started ----

async function sessionStarted(
  ctx: HandleContext, budget: LockBudget, agent: string, reason: "startup" | "clear" | "compact" | "resume", boundary?: Marked,
): Promise<Outcome> {
  const apply = (r: ReturnType<typeof readSession>, mode: typeof reason, resetGen: string | null): Outcome => {
    if (r.kind !== "ok") return none();
    const now = ctx.now();
    // 別の発言が先に同じリセットを当てたら、その後の表示を残す。記録に失敗したとき
    // （promptGen が null）は退避した古い世代しか読めないので、今回のリセットを行う。
    // startup/clear で直前の印を切り離すときは、表示のリセットだけでは代用できない。
    if (mode === "compact" && ctx.promptGen !== null && (
      (resetGen !== null && r.value.boundaryResetApplied === resetGen)
      || (ctx.recordedResetGen != null && r.value.boundaryResetApplied === ctx.recordedResetGen)
    )) return none();
    const started = startSession(r.value, mode, now);
    if (started === r.value) return none();
    // ここで表示の履歴を消したので、発言の世代の記録のリセットは当て済みにする
    const next = resetGen === null ? started : applyBoundaryReset(started, resetGen, now, true);
    writeSession(ctx.paths, ctx.session.ref, next);
    return none(finalized(ctx.session.ref, r.value, next));
  };
  if (reason === "compact" || reason === "resume") {
    const set = { session: lockFile(ctx.paths, "session", ctx.session.ref) };
    return guarded(() => withLocks(set, budget, lockOpts(ctx, "session_started", "write"), (): Outcome => {
      if (newerConversation(ctx, "session_started", "write")) return none();
      const r = readSession(ctx.paths, ctx.session.ref);
      // 保存した起点と今の起点が違えば何もしない（決めること 1。compact・resume には区切りの前半が無い）
      if (r.kind === "ok" && r.value.binding.originHash !== ctx.originHash) {
        note(ctx, "session_started", "write", "ORIGIN_MISMATCH");
        return none();
      }
      const resetGen = boundaryResetOf(ctx);
      if (!stillValid(ctx)) return none();
      return apply(r, reason, resetGen ?? ctx.recordedResetGen ?? null);
    }), none());
  }
  // startup/clear は人の発言と同じく、前の発言の印を Stop の対象から外す（本人の照合より先）。
  // あわせて会話全体の表示の履歴のリセットを経路に記録する（2 段目が時間切れでも、次にセッションを参照する処理が当てる）。
  // 前半の結果を渡されていれば前半を省く（二重に区切らない）
  const m = boundary ?? await ownBoundary(ctx, budget, reason);
  if (m === null || m === "origin-mismatch") return none();
  const out = await confirmUtterance(ctx, budget, "session_started", "write", m, (r, current, route): Outcome => {
    // 設定・本人・所属が変わっていれば当てない。前半がリセットを経路に書けていれば、それは残り、次にセッションを参照する処理が当てる
    // （書けていなければ、発言の世代の記録のリセットが残り、次に当てる）
    const resetGen = boundaryResetOf(ctx);
    if (!stillValid(ctx)) return none();
    if (!settleOrigin(ctx, m, r, route, agent, "session_started", "write")) return none();
    try {
      if (m.utterance !== null) {
        // 経路に記録したリセットを、まだ当てていなければ当てる。後の発言などが先に当てていれば何もしない
        // （遅れて戻った 2 段目が、後の発言の表示の履歴をもう一度消さない）
        if (r.kind !== "ok") return none();
        const next = withPendingReset(ctx, route, r.value, ctx.now(), resetGen);
        if (next === r.value) return none();
        writeSession(ctx.paths, ctx.session.ref, next);
        return none(finalized(ctx.session.ref, r.value, next));
      }
      // 経路に記録できなかった。後の発言が割り込んでいれば、直前の印の切り離しはその発言が済ませている。後の印を外さず、表示の集合だけを空にする
      return apply(r, current ? reason : "compact", resetGen);
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      return none();
    }
  });
  return out === "timeout" || out === "unknown-format" ? none() : out;
}

/**
 * 経路の「現在の発言」を新しい値に替え、Stop の対象（stopTurn）と発行時の世代（stopGen）を外す。prev は鍵の中で読んだ経路
 * （壊れていれば隔離済みで、新しく始める）。sessionRef は変えない（発行で付け替える）。起点は記録済みの値を保ち、無ければ origin を書く。
 * reset（startup/clear）なら resetAll を新しい発言の値にして 3B の pendingReset を消し、そうでなければ両方を引き継ぐ。書いた発言の値を返す。
 * provisional なら仮の経路として書く。別の起点の仮の経路は無いものとして扱い、そのリセットも参照も引き継がない。
 */
function renewRoute(
  rc: RouteCore, prev: ReturnType<typeof readRoute>, now: number, reset: boolean, origin: string, provisional: boolean,
): string {
  const taken = prev.kind === "ok" && prev.value.provisional === true && prev.value.originHash !== origin;
  const v = prev.kind === "ok" && !taken ? prev.value : null;
  const utterance = randomBytes(16).toString("hex");
  const originHash = v?.originHash ?? origin;
  const resetAll = reset ? utterance : v?.resetAll;
  const pendingReset = reset ? null : v?.pendingReset ?? null;
  const next: RouteState = {
    v: 1, utterance, sessionRef: v ? v.sessionRef : null, stopTurn: null, updatedAt: iso(now), originHash,
    ...(resetAll !== undefined ? { resetAll } : {}),
    ...(pendingReset ? { pendingReset } : {}),
    ...(provisional ? { provisional: true as const } : {}),
  };
  writeRoute(rc.paths, rc.routeIndex, next);
  return utterance;
}

// ---- user_message ----

/**
 * utterance は 1 段目で記録した発言。stale は 2 段目までに後の発言が割り込んだか、
 * 設定・本人・所属が変わった・起点が違う（確かめられない）こと。stored は 2 段目で読んだセッションの
 * injected と照合値の所属（/context の exclude_ids の元。セッションが無い・読めなければ null。Ruling P7）。
 */
type Detached = {
  utterance: string | null; usable: boolean; stale: boolean; enqueue: EnqueuedTurn[];
  stored: { injected: string[]; teamId: string | null } | null;
};

/** 人の発言の区切り。経路の発言を替えて Stop の対象を外し、直前の印を確定または切り離す（マスク・通信より前）。 */
async function detach(ctx: HandleContext, budget: LockBudget, agent: string, boundary?: Marked): Promise<Detached | null> {
  const m = boundary ?? await ownBoundary(ctx, budget, "user_message");
  // 起点が違う・確かめられない：経路もセッションも変えず、このイベントでは何もしない（この後の ports も呼ばない）
  if (m === "origin-mismatch") return null;
  if (m === null) return { utterance: null, usable: false, stale: false, enqueue: [], stored: null };
  const out = await confirmUtterance(ctx, budget, "user_message", "before-request", m, (r, current, route): Detached => {
    const d: Detached = { utterance: m.utterance, usable: m.routeUsable, stale: !current, enqueue: [], stored: null };
    // 後の発言が割り込んでいれば、セッション側はその発言の処理に任せる（後の印を外さない）
    if (!current) return d;
    // /me や鍵の待ちの間に設定・本人・所属が変わっていれば、セッションに触れず、この発言では何も出さない（割り込まれた場合と同じ）
    const resetGen = boundaryResetOf(ctx);
    if (!stillValid(ctx)) return { ...d, stale: true };
    // 残っていたセッションが別の起点のもの・仮の経路を確定できないなら、セッションに触れず、この発言では何も送らない・出さない
    if (!settleOrigin(ctx, m, r, route, agent, "user_message", "before-request")) return { ...d, stale: true };
    if (r.kind === "quarantined") d.usable = false;
    if (r.kind === "ok") {
      // 前の startup/clear のリセットが残っていれば先に当てる（前の報告はそこで確定する）
      const next = beginHumanUtterance(withPendingReset(ctx, route, r.value, ctx.now(), resetGen), ctx.now());
      // リセットを当てた後の injected（書けなくても、当てた後の値を送る。次の発行・記録が同じリセットを当てる）
      d.stored = { injected: [...next.injected], teamId: next.binding.teamId };
      if (next !== r.value) {
        try {
          writeSession(ctx.paths, ctx.session.ref, next);
          d.enqueue = finalized(ctx.session.ref, r.value, next);
        } catch (e) {
          if (e instanceof StoreCrash) throw e;
          // 書けなくても経路の stopTurn は外れている。発行のときにもう一度切り離す
        }
      }
    }
    return d;
  });
  // 仮の経路のままでは、残っているセッションの起点を確かめられていない。何も送らない・出さない（経路は仮のまま）
  if (out === "unknown-format" || (out === "timeout" && m.provisional)) return null;
  // セッションの鍵を取れなくても、経路の Stop の対象は 1 段目で外れている。セッションを確かめられないので印は出さない
  if (out === "timeout") return { utterance: m.utterance, usable: false, stale: false, enqueue: [], stored: null };
  return out;
}

type Issued =
  | { kind: "issued"; turn: string; ref: IssuedRef; enqueue: EnqueuedTurn[] }
  | { kind: "write-failed"; enqueue: EnqueuedTurn[] }
  | { kind: "stale" | "unavailable" };

function faultsFor(ctx: HandleContext, at: "principal" | "session" | "route"): StoreFaults | undefined {
  const f = ctx.issueWrite;
  if (!f || (f.at !== undefined && f.at !== at)) return undefined;
  return { failWrite: f.failWrite, crashBeforeRename: f.crashBeforeRename, crashAfterRename: f.crashAfterRename };
}

/** 書き込みの失敗（INTERNAL）だけを false にする。 */
function tryWrite(fn: () => void): boolean {
  try { fn(); return true; } catch (e) {
    if (e instanceof IsacError) return false;
    throw e;
  }
}

/**
 * 印の発行。経路 → 本人 → セッションの鍵を 1 回で取り、発言・起点・無効化の世代・設定と本人・照合値を照らし直して、予約 → セッション → 経路の順に保存する。
 * 保存した照合値と鍵の指紋・所属だけが違えば、照合値を付け替えた状態に発行する（reconcileBinding。同じ書き込みで保存する。決めること 2）。
 * 印には発行時の組と所属を、経路には Stop の対象と発行時の世代（stopGen）を残す（決めること 4・8）。
 * どれかの保存に失敗したら印を案内しない（予約だけが残った分は pruneReservations が外す。ただし持ち主のセッションに
 * 隔離したファイルが残る間は外さない。隔離の解決は 3F で扱う）。
 */
async function issue(ctx: HandleContext, ports: HandlePorts, budget: LockBudget, utterance: string, b: SessionBinding, todos: Todo[]): Promise<Issued> {
  const set = {
    route: lockFile(ctx.paths, "route", ctx.routeIndex),
    principal: lockFile(ctx.paths, "principal", ctx.session.principalKey),
    session: lockFile(ctx.paths, "session", ctx.session.ref),
  };
  return guarded(() => withLocks(set, budget, lockOpts(ctx, "user_message", "issue"), (): Issued => {
    if (newerConversation(ctx, "user_message", "issue")) return { kind: "unavailable" };
    const now = ctx.now();
    const route = readRoute(ctx.paths, ctx.routeIndex);
    if (route.kind !== "ok" || route.value.utterance !== utterance) return { kind: "stale" };
    // 印を発行できるのは確定した経路だけ（後半が起点を確かめて仮を外している）
    if (route.value.provisional) return { kind: "unavailable" };
    const sr = readSession(ctx.paths, ctx.session.ref);
    // 読めない新しい形式は「無い」と扱わない（新しいセッションで上書きしない）
    if (sr.kind === "quarantined" || sr.kind === "unknown-format") return { kind: "unavailable" };
    // 経路に固定した起点・照合値の起点・保存した起点が今の起点と違えば何もしない（決めること 1）
    if (route.value.originHash !== ctx.originHash || b.originHash !== ctx.originHash
      || (sr.kind === "ok" && sr.value.binding.originHash !== ctx.originHash)) {
      note(ctx, "user_message", "issue", "ORIGIN_MISMATCH");
      return { kind: "unavailable" };
    }
    let current: SessionState | null = null;
    if (sr.kind === "ok") {
      if (sr.value.sessionRef !== ctx.session.ref || sr.value.httpSessionId !== ctx.session.httpSessionId) return { kind: "unavailable" };
      const rb = reconcileBinding(sr.value, b, now);
      if (rb.kind === "mismatch") {
        note(ctx, "user_message", "issue", "DENIED");
        return { kind: "unavailable" };
      }
      current = rb.state;
    }
    const pr = readPrincipal(ctx.paths, ctx.session.principalKey);
    // 予約の索引が壊れていたら（前に隔離したものが残っていても）、空の索引から発行し直さない（作り直しは 3F）
    if (pr.kind === "quarantined" || pr.kind === "unknown-format") return { kind: "unavailable" };
    if (pr.kind === "absent" && hasQuarantined(ctx.paths, "principal", ctx.session.principalKey)) return { kind: "unavailable" };
    const resetGen = boundaryResetOf(ctx);
    // 本人を使い始めた後に無効化された（決めること 4）・通信や鍵の待ち・読み取りの間に設定・本人・所属が変わったなら、
    // 書かない（予約・印・stopTurn・injected・照合値の付け替えを残さない）
    if (!genValid(ctx) || !stillValid(ctx)) return { kind: "stale" };
    const before = sr.kind === "ok" ? sr.value : null;
    // 前の startup/clear のリセットが残っていれば、発行より先に当てる（新しい印は進めた後の世代で始まる）
    let s = current
      ? beginHumanUtterance(withPendingReset(ctx, route, current, now, resetGen), now)
      : freshSession(ctx, route, b, now, resetGen);
    const principal: PrincipalTurns = pr.kind === "ok" ? pr.value : { v: 1, reserved: {} };
    const taken = new Set([...Object.keys(principal.reserved), ...Object.keys(s.turns)]);
    const turn = pickTurn(() => {
      const t = ports.random8();
      if (!TURN_RE.test(t)) throw new IsacError("INTERNAL", "印の値が不正です");
      return t;
    }, taken);
    if (turn === null) return { kind: "unavailable" };

    if (!tryWrite(() => writePrincipal(ctx.paths, ctx.session.principalKey, reserveTurn(principal, turn, ctx.session.ref, now), faultsFor(ctx, "principal")))) {
      return { kind: "write-failed", enqueue: [] };
    }
    // 予約を書く間に変わっていればセッションを書かない（予約だけが残る。セッションの書き込みに失敗したときと同じ）
    if (!stillValid(ctx)) return { kind: "stale" };
    const o = { combo: ctx.combo, team: b.teamId, promptGen: ctx.promptGen ?? undefined };
    s = addInjected(issueTurn(s, turn, utterance, ctx.skipUsage, now, o), todos.map((t) => t.id));
    if (!tryWrite(() => writeSession(ctx.paths, ctx.session.ref, s, faultsFor(ctx, "session")))) return { kind: "write-failed", enqueue: [] };
    const enqueue = finalized(ctx.session.ref, before, s);
    const nextRoute: RouteState = { ...route.value, sessionRef: ctx.session.ref, stopTurn: turn, stopGen: ctx.gen.start, updatedAt: iso(now) };
    // 経路の最後の保存が終わらない印は Stop の対象にならない（stopTurn が null のまま）
    if (!tryWrite(() => writeRoute(ctx.paths, ctx.routeIndex, nextRoute, faultsFor(ctx, "route")))) return { kind: "write-failed", enqueue };
    return { kind: "issued", turn, ref: { sessionRef: ctx.session.ref, turn, createdAt: iso(now), utterance }, enqueue };
  }), { kind: "unavailable" });
}

/**
 * summary の返却の前に、発言がまだ今のものかを確かめ、注入した本文・todo を injected に足す。
 * recorded は足せた（足すものが無い場合を含む）、unsaved は確かめられたが履歴だけを残せなかった（状態が壊れている・合わない・書けない）。
 * 発言が替わっていれば stale、鍵を取れず（全体の期限の後に取れた場合を含む）確かめられなければ unverified（どちらも案内しない）。
 */
type SummaryRecord = "recorded" | "unsaved" | "stale" | "unverified";
/** enqueue は、残っていた startup/clear のリセットを当てて確定した前の印。 */
async function recordSummary(
  ctx: HandleContext, budget: LockBudget, utterance: string, b: SessionBinding, ids: string[],
): Promise<{ rec: SummaryRecord; enqueue: EnqueuedTurn[] }> {
  const set = { route: lockFile(ctx.paths, "route", ctx.routeIndex), session: lockFile(ctx.paths, "session", ctx.session.ref) };
  const res = (rec: SummaryRecord, enqueue: EnqueuedTurn[] = []) => ({ rec, enqueue });
  return guarded(() => withLocks(set, budget, lockOpts(ctx, "user_message", "write"), () => {
    // /context の間に新しい版が書いていれば（本人の予約だけでも）、記録せず案内もしない
    if (newerConversation(ctx, "user_message", "write")) return res("unverified");
    let route: ReturnType<typeof readRoute>;
    try { route = readRoute(ctx.paths, ctx.routeIndex); } catch (e) {
      if (e instanceof StoreCrash) throw e;
      return res("unverified");
    }
    if (route.kind !== "ok" || route.value.utterance !== utterance) return res("stale");
    if (route.value.provisional) return res("unverified");
    // 経路に固定した起点・照合値の起点が今の起点と違えば記録しない（決めること 1）
    if (route.value.originHash !== ctx.originHash || b.originHash !== ctx.originHash) {
      note(ctx, "user_message", "write", "ORIGIN_MISMATCH");
      return res("unverified");
    }
    // 本人を使い始めた後に無効化された（決めること 4）・設定・本人・所属が変わったなら書かない
    if (!genValid(ctx) || !stillValid(ctx)) return res("unverified");
    // 足すものが無いときは、履歴を残せなくても recorded（従来どおり）
    const failed: SummaryRecord = ids.length === 0 ? "recorded" : "unsaved";
    try {
      const sr = readSession(ctx.paths, ctx.session.ref);
      const resetGen = boundaryResetOf(ctx);
      if (!stillValid(ctx)) return res("unverified");
      // 読めない新しい形式は上書きせず、何も案内しない
      if (sr.kind === "unknown-format") return res("unverified");
      if (sr.kind === "quarantined") return res(failed);
      let current: SessionState | null = null;
      if (sr.kind === "ok") {
        if (sr.value.binding.originHash !== ctx.originHash) {
          note(ctx, "user_message", "write", "ORIGIN_MISMATCH");
          return res("unverified");
        }
        if (sr.value.sessionRef !== ctx.session.ref || sr.value.httpSessionId !== ctx.session.httpSessionId) return res(failed);
        // 鍵の指紋・所属だけの違いは付け替える（決めること 2）。それ以外の違いは 3B どおり記録しない
        const rb = reconcileBinding(sr.value, b, ctx.now());
        if (rb.kind === "mismatch") {
          note(ctx, "user_message", "write", "DENIED");
          return res(failed);
        }
        current = rb.state;
      }
      // 前の startup/clear のリセットが残っていれば、注入した ID を足す前に当てる（足した後に消さない）
      const s = current
        ? withPendingReset(ctx, route, current, ctx.now(), resetGen)
        : freshSession(ctx, route, b, ctx.now(), resetGen);
      const next = addInjected(s, ids);
      if (sr.kind === "ok" ? next === sr.value : ids.length === 0) return res("recorded");
      const enqueue = finalized(ctx.session.ref, sr.kind === "ok" ? sr.value : null, next);
      return tryWrite(() => writeSession(ctx.paths, ctx.session.ref, next)) ? res("recorded", enqueue) : res(failed);
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      if (e instanceof IsacError) return res(failed);
      throw e;
    }
  }), res("unverified"));
}

/** 呼び出しの期限を過ぎたか。期限は鍵の待ちと同じ時計（ctx.lock.now）で見る（ctx.now は状態に残す試験の時計）。 */
function expired(ctx: HandleContext): boolean {
  return ctx.lock.now() >= ctx.deadline;
}

async function callContext(fn: () => Promise<ContextResult>): Promise<ContextResult> {
  try { return await fn(); } catch { return { kind: "unreachable" }; }
}

async function userMessage(
  ctx: HandleContext, ports: HandlePorts, budget: LockBudget, event: EventV1, text: string, statusRequested: boolean, boundary?: Marked,
): Promise<Outcome> {
  // 1. 区切り（マスク・通信より前。前半の結果を渡されていれば後半だけ）
  const d = await detach(ctx, budget, event.agent, boundary);
  if (d === null) return none();
  const enqueue = d.enqueue;
  // 後の発言が割り込んだ・設定や本人が変わったなら、この発言では何も出さない（後の発言の案内・印を優先する）
  if (d.stale || text.trim() === "") return none(enqueue);
  const caps = ctx.capabilities;
  if (!caps.userMessage || !caps.contextInjection) return none(enqueue);
  const index = ctx.mode === "index" && caps.turnEnd && caps.turnCommands;

  // 2. 状態表示（鍵を持たずに 1 回だけ）。index はここで終える
  if (statusRequested) {
    if (ports.showStatus) {
      let r: { ok: boolean; authFailed: boolean; outcome: StatusOutcome };
      try { r = await ports.showStatus(); } catch { r = { ok: false, authFailed: false, outcome: "failed" }; }
      // 401・403・時間切れ・回収できない子では、以後の通信をしない（source-missing・failed は summary を続ける）
      if (STATUS_STOPS.has(r.outcome) || r.authFailed || expired(ctx)) return none(enqueue);
    }
    if (index) return none(enqueue);
  }
  // index は、経路の Stop の対象を外せて状態が使えるときだけ続ける（印も todo も出せないので通信しない）
  if (index && (d.utterance === null || !d.usable)) return none(enqueue);

  // 3. 本人・マスク・/context（鍵を持たない）
  const b = await currentBinding(ctx, ports, event);
  if (!b) return none(enqueue);
  let query: string;
  try { query = await ports.mask(text); } catch {
    // マスクできない本文は送らない（本文は診断にも残さない）
    note(ctx, "user_message", "before-request", "MASK_FAILED");
    return none(enqueue);
  }
  // 保存した照合値の所属が今の本人の所属と違えば、旧い所属の injected を送らない（決めること 2。鍵だけの交換では送る）
  const exclude = d.stored !== null && d.stored.teamId === b.teamId ? d.stored.injected : [];
  let res = await callContext(() => ports.context(index ? "index" : "summary", query, exclude));

  if (!index) {
    if (res.kind === "http" && res.status === 405 && ports.compatGet) {
      const get = ports.compatGet;
      res = await callContext(() => get(query, exclude));
    }
    if (res.kind !== "ok") return none(enqueue);
    // 通信の間に本人・所属・設定が変わった・分からなくなったら出さない（index と同じ再照合。通常の POST と互換 GET の両方）
    const b2 = await currentBinding(ctx, ports, event);
    if (!b2 || !sameBinding(b, b2)) return none(enqueue);
    // 全体の期限切れでは注入しない（events.md「発言時の案内」）
    if (expired(ctx)) return none(enqueue);
    // 区切りを経路に記録できず、今の発言だと確かめられなければ出さない
    if (d.utterance === null) return none(enqueue);
    const ids = [...res.memories.map((m) => m.id), ...res.todos.map((t) => t.id)];
    const { rec, enqueue: more } = await recordSummary(ctx, budget, d.utterance, b, ids);
    const all = [...enqueue, ...more];
    // 照合済みで履歴だけを残せなかった（unsaved）ときは案内する。確かめられない・替わっていれば案内しない
    if (rec !== "recorded" && rec !== "unsaved") return none(all);
    return { guidance: { mode: "summary", memories: res.memories, todos: res.todos }, enqueue: all };
  }

  // index: 応答が使えるのは成功と、到達を確かめた /context だけの時間切れ
  const ok = res.kind === "ok";
  if (!ok && !(res.kind === "timeout" && res.reachable)) return none(enqueue);
  const todos = res.kind === "ok" ? res.todos : [];
  const reviewCount = res.kind === "ok" ? new Set(res.reviewIds).size : null;
  // 通信の間に本人・照合値が変わっていれば出さない
  const b2 = await currentBinding(ctx, ports, event);
  if (!b2 || !sameBinding(b, b2)) return none(enqueue);
  // 全体の期限切れでは印も案内もなし（見せない印を保存して Stop の対象にしない）
  if (expired(ctx)) return none(enqueue);

  // 4. 印の発行（一続きの排他）
  const r = await issue(ctx, ports, budget, d.utterance!, b, todos);
  if (r.kind === "issued") {
    return {
      guidance: { mode: "index", sessionRef: ctx.session.ref, turn: r.turn, todos, reviewCount }, enqueue: [...enqueue, ...r.enqueue],
      issued: r.ref,
    };
  }
  if (r.kind === "write-failed") {
    const all = [...enqueue, ...r.enqueue];
    // 印の保存だけに失敗：検証済みの当該応答の todo だけを出す（新しい印・停止なし）
    return ok && todos.length > 0 ? { guidance: { mode: "todos", todos }, enqueue: all } : none(all);
  }
  return none(enqueue);
}

// ---- turn_ended ----

async function turnEnded(ctx: HandleContext, ports: HandlePorts, budget: LockBudget, event: EventV1): Promise<Outcome> {
  const b = await currentBinding(ctx, ports, event);
  if (!b) return none();
  // 経路の照合も読む（壊れていれば隔離する）ので、経路 → セッションの順で両方を 1 回で取る
  const set = { route: lockFile(ctx.paths, "route", ctx.routeIndex), session: lockFile(ctx.paths, "session", ctx.session.ref) };
  return guarded(() => withLocks(set, budget, lockOpts(ctx, "turn_ended", "stop"), (): Outcome => {
    // 鍵を待つ間に新しい版が書いていれば（本人の予約だけでも）、止めも確定もしない
    if (newerConversation(ctx, "turn_ended", "stop")) return none();
    const sr = readSession(ctx.paths, ctx.session.ref);
    if (sr.kind !== "ok" || !sessionFits(ctx, sr.value, b)) return none();
    const route = readRoute(ctx.paths, ctx.routeIndex);
    // 新しい形式の経路のある会話では、止めも確定も（残っているリセットを当てることも）しない
    if (route.kind === "unknown-format") return none();
    const s0 = sr.value;
    const rec = readOriginRecord(ctx.paths, ctx.routeIndex);
    const gen = genNow(ctx);
    const boundary = readBoundary(ctx.paths, ctx.routeIndex, ctx.originHash);
    // 鍵の待ち・読み取りの間に設定・本人・所属が変わっていれば、止めも確定もせず、残っているリセットや起点の書き足しも含めて何も書かない。
    // 読み取り（セッション・経路・記録・世代・発言の世代）をすべて終えてから照らし、この後はセッションを書くまで何も読まない
    if (!stillValid(ctx)) return none();
    // 起点（決めること 1）: 保存した起点・会話の起点の記録・経路に固定した起点が今と違えば何もしない
    if (s0.binding.originHash !== ctx.originHash || (rec.kind === "ok" && rec.value.originHash !== ctx.originHash)) {
      note(ctx, "turn_ended", "stop", "ORIGIN_MISMATCH");
      return none();
    }
    if (route.kind === "ok" && route.value.originHash === undefined) {
      // 3B の形の経路: このセッションを指し、保存した起点が今と同じと照らせたときだけ起点を書き足す。
      // 補ったこの Stop では過去の印を止めも確定もしない
      if (route.value.sessionRef !== ctx.session.ref) {
        note(ctx, "turn_ended", "stop", "ORIGIN_MISMATCH");
        return none();
      }
      writeRoute(ctx.paths, ctx.routeIndex, { ...route.value, originHash: ctx.originHash });
      return none();
    }
    if (route.kind === "ok" && route.value.originHash !== ctx.originHash) {
      note(ctx, "turn_ended", "stop", "ORIGIN_MISMATCH");
      return none();
    }
    // 仮の経路は起点を確かめ終えていない。予定（resetAll）も当てずに残し、次に起点を確かめた処理に任せる（再レビュー R3）
    if (route.kind === "ok" && route.value.provisional) return none();
    // 前の startup/clear のリセットが残っていれば先に当てる（前の報告はそこで確定し、前の印では止めない）
    const s = withPendingReset(ctx, route, s0, ctx.now(), boundary.resetGen);
    const t = s.latest !== null ? s.turns[s.latest] : undefined;
    const utteranceOk = route.kind === "ok" && t !== undefined && route.value.utterance === t.utterance
      && route.value.sessionRef === ctx.session.ref;
    const routeStopTurn = route.kind === "ok" ? route.value.stopTurn : null;
    // 発行時の世代が今の世代と違えば（出力の前に無効化された・読めない）見せていない印なので、止めも確定もしない（決めること 4）
    const genOk = route.kind === "ok" && route.value.stopGen !== undefined && route.value.stopGen === gen;
    // 印の組が今の組と同じときだけターン付きの案内を出した印として止める（決めること 8）
    const turnCommands = ctx.capabilities.turnCommands && comboMatches(t, ctx.combo);
    const r = genOk
      ? onStop(s, {
        canBlock: ctx.capabilities.blockCompletion, turnCommands, utteranceOk, routeStopTurn, promptGen: boundary.promptGen,
      }, ctx.now())
      : { state: s, block: undefined };
    if (r.state === s0) return none();
    // 停止済み・確定を保存できたときだけ block・送信待ちを返す
    writeSession(ctx.paths, ctx.session.ref, r.state);
    const enqueue = finalized(ctx.session.ref, s0, r.state);
    return r.block ? { block: r.block, enqueue } : none(enqueue);
  }), none());
}

const KINDS = new Set(["session_started", "user_message", "file_changed", "turn_ended", "context_compacting", "session_ended"]);

/** issued は index の案内を返すときだけある（Effect には載せない）。 */
export type HandleResult = { effect: Effect; queued: EnqueuedTurn[]; issued?: IssuedRef };

/** handle の任意の引数。boundary は同じイベントの区切りの前半（beginBoundary）の結果。 */
export type HandleOptions = { boundary?: Boundary };

/**
 * イベント 1 件を処理し、状態を更新して Effect を返す。未知の版・種別は何もしない。
 * o.boundary があれば、人の発言・startup・clear の前半を省き、その値と待ちの予算で後半から始める（種類がイベントと合わなければ何もしない）。
 */
export async function handle(ctx: HandleContext, ports: HandlePorts, event: EventV1, o?: HandleOptions): Promise<Effect> {
  return (await handleDetailed(ctx, ports, event, o)).effect;
}

/** handle と同じ処理で、このイベントで確定して送信待ちに入った印（queued）も返す（試験と送信役の起動の判断用）。 */
export async function handleDetailed(ctx: HandleContext, ports: HandlePorts, event: EventV1, o?: HandleOptions): Promise<HandleResult> {
  const { enqueue: queued, issued, ...rest } = await dispatch(ctx, ports, event, o?.boundary);
  // 要約は Phase 3 の既存登録が担うので "summary" は返さない（events.md の遷移表）
  const effect: Effect = { ...rest, enqueue: queued.length > 0 ? ["usage"] : [] };
  return issued === undefined ? { effect, queued } : { effect, queued, issued };
}

const START_REASONS = new Set<unknown>(["startup", "clear", "compact", "resume"]);

/** 前半の結果を受けるイベントの種類（受けないイベントは null）。 */
function boundaryKindOf(body: EventV1["body"]): Boundary["kind"] | null {
  if (body.kind === "user_message") return body.origin === "human" ? "user_message" : null;
  if (body.kind === "session_started") return body.reason === "startup" || body.reason === "clear" ? body.reason : null;
  return null;
}

async function dispatch(ctx: HandleContext, ports: HandlePorts, event: EventV1, boundary?: Boundary): Promise<Outcome> {
  if (!event || event.v !== 1 || !event.body || !KINDS.has(event.body.kind)) return none();
  // 別のセッション・プロジェクトのイベントは、鍵を取らず ports も呼ばずに何もしない（ctx は Adapter がこのイベントから作る）
  if (event.sessionId !== ctx.session.httpSessionId || event.projectId !== ctx.session.projectId) return none();
  // 前半の結果がこのイベントのものでなければ何もしない（二重に区切らず、別の種類の後半も当てない）
  if (boundary !== undefined && boundary.kind !== boundaryKindOf(event.body)) return none();
  // この会話の経路・セッション・本人の予約に読めない新しい形式があれば、v1 の処理をしない（移さず・書かず・送らず・止めない。D4）。
  // 鍵の中でも、書く前に同じ判定をし直す
  if (newerConversation(ctx, event.body.kind, event.body.kind === "turn_ended" ? "stop" : "before-request")) return none();
  const budget = boundary?.budget ?? newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  const marked: Marked | undefined = boundary && {
    utterance: boundary.utterance, mark: boundary.mark, routeUsable: boundary.routeUsable, provisional: boundary.provisional,
  };
  const body = event.body;
  switch (body.kind) {
    case "session_started":
      // 知らない理由は、状態を変えずに何もしない（startup/clear と compact/resume で扱いが分かれるため）
      if (!START_REASONS.has(body.reason)) return none();
      return sessionStarted(ctx, budget, event.agent, body.reason, marked);
    case "user_message":
      // 背景の通知は index・summary とも、印を変えず通信も案内もしない
      if (body.origin !== "human") return none();
      return userMessage(ctx, ports, budget, event, typeof body.text === "string" ? body.text : "", body.statusRequested === true, marked);
    case "turn_ended":
      return turnEnded(ctx, ports, budget, event);
    default:
      // file_changed・context_compacting・session_ended は Phase 3 では既存の登録が扱う
      return none();
  }
}

// ---- 案内を出力できた記録 ----

/**
 * index の案内を標準出力に書けた後に、同一の発行の印に shown を付ける（Phase 3D）。セッションの鍵だけを取る。
 * 付いた（付いていた）ら true。鍵の時間切れ・読み書きの失敗・状態が無い・別の発行なら false（例外は投げない。試験用の異常終了の模擬だけは通す）。
 */
export async function recordGuidanceShown(
  ctx: Pick<HandleContext, "paths" | "lock" | "maxWaitMs" | "diag" | "deadline"> & Partial<Pick<HandleContext, "routeIndex" | "session">>, issued: IssuedRef,
): Promise<boolean> {
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  return guarded(() => withLocks(
    { session: lockFile(ctx.paths, "session", issued.sessionRef) }, budget, lockOpts(ctx, "guidance_shown", "write"),
    (): boolean => {
      if (ctx.routeIndex && conversationHasUnknownFormat(ctx.paths, {
        routeIndex: ctx.routeIndex, sessionRef: issued.sessionRef, principalKey: ctx.session?.principalKey,
      })) {
        note(ctx, "guidance_shown", "write", "UNKNOWN_FORMAT");
        return false;
      }
      const r = peekSession(ctx.paths, issued.sessionRef);
      if (r.kind === "unknown-format" || (r.kind === "ok" && sessionHasUnknownFormat(ctx.paths, r.value))) {
        note(ctx, "guidance_shown", "write", "UNKNOWN_FORMAT");
        return false;
      }
      if (r.kind !== "ok" || !sameIssue(r.value, issued)) return false;
      const next = confirmGuidance(r.value, issued);
      if (next !== r.value) writeSession(ctx.paths, issued.sessionRef, next);
      return true;
    },
  ), false);
}

// ---- 予約の掃除 ----

export type PruneContext = {
  allowed?(): boolean;
  ownerPaths?(ref: string): StatePaths | null;
} & Pick<HandleContext, "paths" | "lock" | "maxWaitMs" | "diag" | "deadline" | "now">;

/**
 * 本人ごとの印の予約のうち、持ち主のセッションに無い印を外す（巡回の一部）。持ち主ごとに、本人と持ち主のセッションの鍵を
 * 1 回の withLocks で取り、読み直してから pruneReservation を当てる。読めない持ち主の予約は外さない。
 * 隔離した持ち主の予約は、送信役が版を照合し、予約から 8 日を超え、今の本体に印が無い場合だけ外す。
 * 読み取りはファイルを動かさない（持ち主は readForDrain、索引は peekPrincipal）。期限に達したら次の持ち主へ進まない。
 */
export async function pruneReservations(ctx: PruneContext, key: string): Promise<{ removed: number }> {
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  const allowed = ctx.allowed ?? ctx.lock.allowed;
  const opts = (stage: LockStage): LockOptions => ({ ...ctx.lock, allowed, op: "prune", stage, diag: ctx.diag });
  const principal = lockFile(ctx.paths, "principal", key);
  const owners = await guarded(() => withLocks({ principal }, budget, opts("sweep"), () => {
    const r = peekPrincipal(ctx.paths, key);
    return r.kind === "ok" ? [...new Set(Object.values(r.value.reserved).map((e) => e.sessionRef))] : [];
  }), [] as string[]);
  let removed = 0;
  for (const owner of owners) {
    if (allowed?.() === false || ctx.lock.now() >= ctx.deadline) break;
    removed += await guarded(() => withLocks({ principal, session: lockFile(ctx.paths, "session", owner) }, budget, opts("sweep"), () => {
      const r = peekPrincipal(ctx.paths, key);
      if (r.kind !== "ok") return 0;
      let quarantined = false;
      let state: "absent" | "unreadable" | { turns: ReadonlySet<string> };
      try {
        const paths = ctx.ownerPaths ? ctx.ownerPaths(owner) : ctx.paths;
        if (!paths) return 0;
        const s = readForDrain(paths, owner, ctx.now());
        // 読めない新しい形式のある会話の予約も、同じように残す（D4）
        quarantined = hasQuarantined(ctx.paths, "session", owner);
        state = (s.kind === "ok" && sessionHasUnknownFormat(ctx.paths, s.value)) ? "unreadable"
          : s.kind === "ok" ? { turns: new Set(Object.keys(s.value.turns)) }
            : s.kind === "absent" ? "absent" : "unreadable";
      } catch (e) {
        if (e instanceof StoreCrash) throw e;
        state = "unreadable";
      }
      let p = r.value;
      for (const [turn, e] of Object.entries(r.value.reserved)) {
        if (e.sessionRef !== owner) continue;
        if (quarantined) {
          const now = ctx.now();
          const at = pastTime(e.at, now);
          if (!ctx.ownerPaths || at === null || now - at <= EXPIRE_MS) continue;
        }
        p = pruneReservation(p, turn, { ref: owner, state });
      }
      const n = Object.keys(r.value.reserved).length - Object.keys(p.reserved).length;
      if (allowed?.() === false) return 0;
      if (n > 0) writePrincipal(ctx.paths, key, p);
      return n;
    }), 0);
  }
  return { removed };
}
