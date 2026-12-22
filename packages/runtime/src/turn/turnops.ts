// ターン付きの操作（find・read・report・none）。セッションの鍵の下で印と照合値を照らして読み、
// 鍵を放して通信し、同じ待ちの予算で鍵を取り直して照らし直してから、最新の状態に差分を当てて保存する（IF-02「状態を更新するときの順序」）。
// report・none はローカルの状態だけを変え、通信しない。例外は投げず、失敗は {v:1, ok:false, error} で返す。
// 本人の確認（Phase 3C 決めること 15）: find・read はローカルの照合の後、鍵の外で本人を確かめてから通信し、
// 本体を送る直前・通信の後・鍵を取り直した後に stillValid() で照らし直す。report・none は HTTP 0 回で、キャッシュの本人と所属だけを照らす。
import type { MemoryRow } from "../../../client/src/client";
import { IsacError, exitCodeOf, type ErrorCode } from "../../../client/src/errors";
import { pyLen, pyStrip } from "../../../../memory-service/src/core/py";
import { toHit, toReadData, type RuntimeContext } from "../execute";
import { LIMITS } from "../limits";
import type { Hit, TurnRequest, V1Response } from "../types";
import { LockTimeout, newLockBudget, withLocks, type LockBudget, type LockDiag, type LockOptions, type LockStage } from "./lock";
import type { SessionBinding, SessionState, TurnRecord } from "./model";
import { requireTurnVersion } from "./marker";
import {
  StoreCrash, lockFile, readSession, sessionHasUnknownFormat, writeSession, NEWER_STATE_MESSAGE, type StatePaths,
} from "./store";
import { applyFind, applyFindFailure, applyNone, applyReport, commitShown as commitShownState, turnExpired } from "./transition";
import { validateTurnRequest } from "./validate-turn";

/** 確かめた本人（/me かキャッシュの値）。principal は保存した照合値の principal と同じ形。 */
export type Identity = { principal: string; userId: string | null; teamId: string | null; sharedAdmin: boolean | null };

export type TurnContext = RuntimeContext & {
  sessionRef: string;
  httpSessionId: string;
  paths: StatePaths;
  /**
   * ローカルの照合値（接続先・鍵の指紋・起点・agent・project）。鍵の中で呼ぶたびに、設定を保存した起点で解決し直す（読むだけ。HTTP 0 回・
   * 鍵を取らない）。操作の開始時から変わっていれば DENIED、解決できなければ CONFIG を投げる。試験から差し替える。
   */
  binding(): SessionBinding;
  /** HTTP 0 回。本人のキャッシュの fresh・expired だけを値にする（決めること 4・5）。report・none が鍵の中で呼ぶ。 */
  localIdentity(): Identity | "unknown";
  /** fresh のキャッシュか /me。force なら必ず /me（team の read の後）。鍵を放した状態で呼ぶ。 */
  identity(o: { force: boolean }): Promise<Identity | "unknown" | { auth: 401 | 403 }>;
  /** 設定を起点で解決し直し、本人のキャッシュの世代と値が通信の前と同じか（HTTP 0 回）。 */
  stillValid(): boolean;
  /** 401 / 403 を受けたときに本人のキャッシュを無効にする（決めること 4。ローカルの照合の DENIED では呼ばない）。 */
  revoke(status: 401 | 403): Promise<void>;
  /** 鍵の待ちの時計・間隔など。操作名と段階は呼び出しごとに足す。 */
  lock: Omit<LockOptions, "op" | "stage" | "diag">;
  maxWaitMs?: number;
  deadline: number;
  now: () => number;
  diag: LockDiag;
};

export type TurnResult = { response: V1Response; exit: 0 | 2 | 3 | 4 | 5; shown?: { turn: string; ids: string[]; gen: number } };

/** 照合済みの find の検索失敗で、報告の要否を返すもの（IF-01「検索失敗時」）。 */
const FIND_FAILURES: ReadonlySet<ErrorCode> = new Set(["UNAVAILABLE", "RATE_LIMITED", "FILTER_FAILED", "INVALID_RESPONSE"]);
const CLOSED_STATUS = new Set(["reported", "forced", "missing", "interrupted"]);

/** 報告の要否を付けて返す失敗。 */
class FindFailed extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly reportRequired: boolean) {
    super(message);
  }
}

const conflict = (msg: string) => new IsacError("CONFLICT", msg);
/** 同じ 8 桁で別の発行になった印の文（verification-p03.md 食い違い 4）。確定済みの「この印は確定済みです」とは分ける。 */
export const REISSUED_MESSAGE = "操作開始時と異なる印です";
const deniedBinding = () => new IsacError("DENIED", "このセッションの照合値が合いません");
const identityUnknown = () => new IsacError("UNAVAILABLE", "本人を確かめられませんでした");
/** 401 / 403 の文（client.ts と同じ。本文は出さない）。 */
const authError = (status: 401 | 403) =>
  status === 401 ? new IsacError("AUTH", "authentication failed (401)") : new IsacError("DENIED", "access denied (403)");

/** セッションの鍵だけを取って fn を実行する（経路・本人の鍵は使わない）。 */
function underLock<T>(ctx: TurnContext, budget: LockBudget, op: string, stage: LockStage, fn: () => T): Promise<T> {
  const file = lockFile(ctx.paths, "session", ctx.sessionRef);
  return withLocks({ session: file }, budget, { ...ctx.lock, op, stage, diag: ctx.diag }, fn);
}

const LOCAL_KEYS = ["url", "keyFingerprint", "originHash", "agent", "projectId"] as const;

/**
 * 鍵の中で、セッションの状態を読み、照合値と照らす。壊れていれば INTERNAL。会話に読めない新しい形式があれば、何も書かずに CONFIG。
 * 無ければ参照からセッションを解決できないので CONFIG（食い違い 5。照合済みのセッションの中の印の誤りだけが CONFLICT）。
 */
function loadVerified(ctx: TurnContext): SessionState {
  requireTurnVersion(ctx.paths, ctx.sessionRef);
  const r = readSession(ctx.paths, ctx.sessionRef);
  if (r.kind === "quarantined") throw new IsacError("INTERNAL", "印の状態を読めませんでした");
  if (r.kind === "unknown-format") throw new IsacError("CONFIG", NEWER_STATE_MESSAGE);
  if (r.kind === "absent") throw new IsacError("CONFIG", "参照のセッションが見つかりません");
  const s = r.value;
  requireTurnVersion(ctx.paths, ctx.sessionRef, s);
  // セッションが読めても、この会話の経路・本人の予約が読めない新しい形式なら、何も書かず・通信もしない（D4）
  if (sessionHasUnknownFormat(ctx.paths, s)) throw new IsacError("CONFIG", NEWER_STATE_MESSAGE);
  const local = ctx.binding();
  if (s.sessionRef !== ctx.sessionRef || s.httpSessionId !== ctx.httpSessionId) throw deniedBinding();
  if (LOCAL_KEYS.some((k) => local[k] !== s.binding[k])) throw deniedBinding();
  if (ctx.projectId !== s.binding.projectId || ctx.agent !== s.binding.agent) throw deniedBinding();
  return s;
}

/**
 * 操作の開始時に、印がこのセッションで使えることを確かめる。未発行・確定済み・免除済み（検索失敗による免除）・
 * 期限切れ（最後の更新から 8 日以上。巡回の前でも。巡回と同じ turnExpired）は CONFLICT。
 * 空報告での免除（emptyReport）は、後の検索で開き直せるので通す（IF-02 の表示予算の表）。
 * 判定の順は、未発行（CONFLICT）→ 所属・本人の不一致（DENIED）→ 使えない状態（CONFLICT）。who は report・none だけが渡す
 * キャッシュの本人の照合で、旧い所属の確定済みの印も DENIED にするために状態より先に見る。
 */
function checkTurn(s: SessionState, turn: string, now: number, who?: () => void): TurnRecord {
  const t = s.turns[turn];
  if (!t) throw conflict("この印は発行されていません");
  checkTeam(s, t);
  who?.();
  if (CLOSED_STATUS.has(t.status)) throw conflict("この印は確定済みです");
  if (t.status === "exempt" && !t.emptyReport) throw conflict("この印は免除済みです");
  if (turnExpired(t, now)) throw conflict("この印は期限切れです");
  return t;
}

/** 印の発行時の所属（欠けている 3B の形の印は保存した binding.teamId）。checkTeam を通った後は binding.teamId と同じ。 */
const turnTeam = (s: SessionState, t: TurnRecord): string | null => (t.team === undefined ? s.binding.teamId : t.team);

/**
 * 印の発行時の所属（team。欠けている 3B の形の印だけ保存した binding.teamId。null は所属なしのまま）が、今の照合値の所属と
 * 違えば DENIED（決めること 2。旧い所属の印で新しい所属の検索・全文の取得・報告をさせない）。
 */
function checkTeam(s: SessionState, t: TurnRecord): void {
  if (turnTeam(s, t) !== s.binding.teamId) throw deniedBinding();
}

/** 鍵の中で控える、本人の照合の相手（保存した本人と印の所属）。 */
type Expected = { principal: string; team: string | null };

/**
 * 401 / 403 を受けたら本人のキャッシュを無効にして、投げる誤り（401 は AUTH・403 は DENIED。1 つの値に丸めない）を返す。
 * 無効化に失敗しても同じコードで断り、本文を返さない（決めること 4 の REVOKE_FAILED の扱い）。
 */
async function revoked(ctx: TurnContext, status: 401 | 403): Promise<IsacError> {
  try {
    await ctx.revoke(status);
  } catch (e) {
    if (e instanceof StoreCrash) throw e;
  }
  return authError(status);
}

/** 本体の通信の誤り。client が投げた 401（AUTH）・403（DENIED）なら無効化してから、投げる誤りを返す。ほかはそのまま返す。 */
async function bodyError(ctx: TurnContext, e: unknown): Promise<unknown> {
  if (e instanceof IsacError && (e.code === "AUTH" || e.code === "DENIED")) return revoked(ctx, e.code === "AUTH" ? 401 : 403);
  return e;
}

/**
 * 鍵を放した状態で本人を確かめ、保存の本人・印の所属と照らす（照合を省かない）。違えば DENIED、分からなければ UNAVAILABLE、
 * {auth} は無効化して AUTH / DENIED。照らした本人を返す。
 */
async function verifyIdentity(ctx: TurnContext, want: Expected, force: boolean): Promise<Identity> {
  const id = await ctx.identity({ force });
  if (id === "unknown") throw identityUnknown();
  if ("auth" in id) throw await revoked(ctx, id.auth);
  if (id.principal !== want.principal || id.teamId !== want.team) throw deniedBinding();
  return id;
}

/** 本体を送る直前と通信の後（鍵の外・取り直した後）に、設定と本人のキャッシュが本人を確かめたときと同じかを照らす。違えば送らず・本文を返さず DENIED。 */
function checkStillValid(ctx: TurnContext): void {
  if (!ctx.stillValid()) throw deniedBinding();
}

/**
 * HTTP 0 回の照合（report・none と、本人が分からなかった find の取り直し）: キャッシュ（fresh・expired）の本人か所属が保存した照合値と
 * 違えば DENIED。所属なし（null）も 1 つの値として比べる。キャッシュから分からなければ受ける（決めること 5）。
 */
function checkLocalIdentity(ctx: TurnContext, s: SessionState): void {
  const id = ctx.localIdentity();
  if (id === "unknown") return;
  if (id.principal !== s.binding.principal || id.teamId !== s.binding.teamId) throw deniedBinding();
}

type Issued = { createdAt: string; utterance: string };
const issuanceOf = (t: TurnRecord): Issued => ({ createdAt: t.createdAt, utterance: t.utterance });

/**
 * 通信の後の取り直しで、通信の前に控えた発行と同じ印で、期限切れでないかを確かめる（最新の印かどうかは問わない）。
 * 別の発行（同じ 8 桁で作り直された）は REISSUED_MESSAGE、期限切れは開始時と同じ「期限切れ」の CONFLICT。
 */
function checkIssuance(t: TurnRecord, issued: Issued, now: number): void {
  if (t.createdAt !== issued.createdAt || t.utterance !== issued.utterance) throw conflict(REISSUED_MESSAGE);
  if (turnExpired(t, now)) throw conflict("この印は期限切れです");
}

function save(ctx: TurnContext, s: SessionState): void {
  writeSession(ctx.paths, ctx.sessionRef, s);
}

type FindReq = Extract<TurnRequest, { op: "find" }>;
type Found = { ok: true; scene: Hit[]; extra: Hit[] } | { ok: false; error: IsacError };

async function doFind(ctx: TurnContext, req: FindReq): Promise<TurnResult> {
  const { turn, scenes, extra } = req.input;
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  // 1. 鍵の中で印と照合値を照らす（通信しない）。免除済みの印はここで CONFLICT（通信 0 回）。
  //    通信の後に同じ発行かを確かめるため、発行の識別（発行時刻・発言）を控える。
  //    表示用の世代も控え、通信中に clear・compact をまたいだ結果では seen を更新しない（IF-02）。
  const { sessionId, issued, gen, want } = await underLock(ctx, budget, "find", "before-request", () => {
    const s = loadVerified(ctx);
    const t = checkTurn(s, turn, ctx.now());
    return { sessionId: s.httpSessionId, issued: issuanceOf(t), gen: s.displayGen, want: { principal: s.binding.principal, team: turnTeam(s, t) } };
  });
  // 2. 鍵を放して本人を確かめ（違えば通信 0 回で断る）、マスクと検索。
  //    本人が分からない（/me がつながらない等）ときは、検索の通信失敗と同じ UNAVAILABLE として、下の検索失敗の扱い（免除と
  //    report_required）に回す（IF-01「検索失敗時」。3B の検索失敗と同じく、サービスが落ちている間に Stop が find を求めない）。
  //    違う本人・401 / 403 は FIND_FAILURES に無いので、そのまま断る（状態を変えない）。
  let me: Identity | null = null;
  let found: Found;
  try {
    me = await verifyIdentity(ctx, want, false);
    const query = await ctx.mask(req.input.query);
    const n = pyLen(query);
    if (n < 1 || n > LIMITS.query || pyStrip(query) === "") throw new IsacError("INVALID_INPUT", "マスク後の query が範囲外です");
    // /me とマスクの間に変わっていれば送らない
    checkStillValid(ctx);
    let res;
    try {
      res = await ctx.client.find(ctx.projectId, { scenes, query, extra, session_id: sessionId });
    } catch (e) {
      if (e instanceof IsacError && e.code === "NOT_FOUND") throw new IsacError("UNSUPPORTED", "接続先の Memory Service が find に対応していません");
      throw await bodyError(ctx, e);
    }
    found = { ok: true, scene: res.scene.map(toHit), extra: res.extra.map(toHit) };
  } catch (e) {
    if (!(e instanceof IsacError) || !FIND_FAILURES.has(e.code)) throw e;
    // 期限切れは IF-01 の例どおりの文にする（client の文は "deadline exceeded…"）
    const timedOut = e.code === "UNAVAILABLE" && e.message.startsWith("deadline exceeded");
    found = { ok: false, error: timedOut ? new IsacError("UNAVAILABLE", "検索が時間切れになりました") : e };
  }
  // 通信の間に設定・本人のキャッシュが変わっていれば、成功も失敗も当てない（見出しを返さず、免除も残さない）。
  // 本人を確かめられなかった失敗には照らす相手が無いので、report・none と同じくキャッシュの本人と所属だけを鍵の中で照らす（決めること 5）。
  // 設定は、どちらの場合も loadVerified の binding() が鍵の中で照らす（変わっていれば免除も残さない）
  if (me !== null) checkStillValid(ctx);
  // 3. 同じ予算で取り直し、照らし直してから最新の状態に当てて保存する
  return underLock(ctx, budget, "find", "reacquire", (): TurnResult => {
    const s = loadVerified(ctx);
    if (me !== null) checkStillValid(ctx);
    else checkLocalIdentity(ctx, s);
    const now = ctx.now();
    // 通信の前に照らした印と同じ発行でなければ（消えた・期限切れ・同じ 8 桁で作り直された）、成功も失敗も当てない
    if (!s.turns[turn]) throw conflict("この印は発行されていません");
    checkTeam(s, s.turns[turn]);
    checkIssuance(s.turns[turn], issued, now);
    if (!found.ok) {
      // 失敗は免除済みでも CONFLICT にせず、読み直した状態から要否を決める（IF-01「検索失敗時」。
      // 並行した失敗の片方が先に免除を保存していれば report_required:false）
      const r = applyFindFailure(s, turn, now);
      if (r.reportRequired === null) throw conflict(s.turns[turn] ? "この印は確定済みです" : "この印は発行されていません");
      // 初回の失敗で免除を保存できなければ INTERNAL（要否を推測しない）
      if (r.state !== s) save(ctx, r.state);
      throw new FindFailed(found.error.code, found.error.message, r.reportRequired);
    }
    // 入口を通った後に、並行した find の失敗だけで免除になった印は、同じ発行で未確定なら成功で置き換え、
    // 候補を残して report_required:true を返す（IF-02「通信失敗時も既に提示した ID の報告は残す」・判断 1）。
    // 確定済みだけを断る。免除の後に新しく始めた操作は入口の checkTurn で断っている。
    // この確認は、applyFind が確定済みの印で状態を変えないとき（下の r.state === s）の CONFLICT と重なる防御。
    if (CLOSED_STATUS.has(s.turns[turn].status)) throw conflict("この印は確定済みです");
    const r = applyFind(s, turn, { scene: found.scene, extra: found.extra }, scenes, now);
    if (r.state === s) throw conflict("この印は確定済みです");
    save(ctx, r.state);
    const sceneIds = new Set(found.scene.map((h) => h.id));
    const data = {
      scene: r.shown.filter((h) => sceneIds.has(h.id)),
      extra: r.shown.filter((h) => !sceneIds.has(h.id)),
      truncated: r.truncated,
      seen_count: r.seenCount,
      report_required: r.reportRequired,
    };
    const result: TurnResult = { response: { v: 1, ok: true, op: "find", data }, exit: 0 };
    // 世代は開始時の値。通信中に世代が進んでいれば commitShown は何もしない（新しい世代の seen に古い結果を足さない）
    if (r.shown.length > 0) result.shown = { turn, ids: r.shown.map((h) => h.id), gen };
    return result;
  });
}

type ReadReq = Extract<TurnRequest, { op: "read" }>;

/** 読んだ記憶をこのセッションに返してよいか（鍵の中で、照合済みの状態に照らす）。 */
function readableTurn(s: SessionState, row: MemoryRow & { session_id: string | null }, me: Identity | null): boolean {
  if (row.provisional && (row.session_id === null || row.session_id !== s.httpSessionId)) return false;
  switch (row.scope) {
    case "project":
      return row.scope_id === s.binding.projectId;
    case "global":
      return true;
    case "team":
      return me !== null && row.scope_id !== null && me.principal === s.binding.principal
        && me.teamId !== null && me.teamId === row.scope_id && s.binding.teamId === me.teamId;
    default:
      return false;
  }
}

async function doRead(ctx: TurnContext, req: ReadReq): Promise<TurnResult> {
  const { id, turn } = req.input;
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  // 通信の後に同じ発行かを確かめるため、発行の識別（発行時刻・発言）を控える（find と同じ。IF-02「状態を更新するときの順序」）
  const { issued, want } = await underLock(ctx, budget, "read", "before-request", () => {
    const s = loadVerified(ctx);
    const t = checkTurn(s, turn, ctx.now());
    return { issued: issuanceOf(t), want: { principal: s.binding.principal, team: turnTeam(s, t) } };
  });
  // 鍵を放して本人を確かめてから本文を取る（違えば通信 0 回）
  await verifyIdentity(ctx, want, false);
  checkStillValid(ctx);
  let row;
  try {
    row = await ctx.client.readTurn(id, turn);
  } catch (e) {
    throw await bodyError(ctx, e);
  }
  if (row.id !== id) throw new IsacError("INVALID_RESPONSE", "invalid response from memory service");
  checkStillValid(ctx);
  // team の記憶は、本文を取った後に必ず /me で本人と今の所属を確かめ直す（キャッシュも通信失敗の記録も使わない）
  const me = row.scope === "team" ? await verifyIdentity(ctx, want, true) : null;
  return underLock(ctx, budget, "read", "reacquire", (): TurnResult => {
    const s = loadVerified(ctx);
    checkStillValid(ctx);
    const now = ctx.now();
    // 同じ発行で期限内、かつ使える状態（確定済み・失敗による免除は不可。並行 find の例外は read に広げない）のときだけ返す。
    // 最新の印でなくなっただけ（後の発言が来た）なら返す
    const t = checkTurn(s, turn, now);
    checkIssuance(t, issued, now);
    if (!readableTurn(s, row, me)) {
      throw new IsacError("DENIED", row.provisional ? "このセッションの記憶ではありません" : "この操作は許可されていません");
    }
    return { response: { v: 1, ok: true, op: "read", data: toReadData(row) }, exit: 0 };
  });
}

const REPORT_ERRORS = {
  UNKNOWN_ID: () => new IsacError("INVALID_INPUT", "この印で提示していない記憶があります"),
  OVERLAP: () => new IsacError("INVALID_INPUT", "同じ記憶が複数の区分にあります"),
  UNCOVERED: () => new IsacError("INVALID_INPUT", "どの区分にも入っていない候補があります"),
  CLOSED: () => conflict("この印には報告できません"),
  NOT_SEARCHED: () => conflict("この印はまだ検索していません"),
} as const;

async function doReport(ctx: TurnContext, req: Extract<TurnRequest, { op: "report" }>): Promise<TurnResult> {
  const { turn, use, skip, unread } = req.input;
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  return underLock(ctx, budget, "report", "write", (): TurnResult => {
    const s = loadVerified(ctx);
    const now = ctx.now();
    checkTurn(s, turn, now, () => checkLocalIdentity(ctx, s));
    const r = applyReport(s, turn, { use, skip, unread }, now);
    if ("error" in r) throw REPORT_ERRORS[r.error]();
    save(ctx, r.state);
    return { response: { v: 1, ok: true, op: "report", data: { turn, recorded: true } }, exit: 0 };
  });
}

async function doNone(ctx: TurnContext, req: Extract<TurnRequest, { op: "none" }>): Promise<TurnResult> {
  const { turn } = req.input;
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  return underLock(ctx, budget, "none", "write", (): TurnResult => {
    const s = loadVerified(ctx);
    const now = ctx.now();
    checkTurn(s, turn, now, () => checkLocalIdentity(ctx, s));
    const r = applyNone(s, turn, now);
    if ("error" in r) throw conflict("この印は確定済みです");
    if (r.state !== s) save(ctx, r.state);
    return { response: { v: 1, ok: true, op: "none", data: { turn, recorded: r.recorded, report_required: r.reportRequired } }, exit: 0 };
  });
}

/** ターン付きの要求を 1 件検証して実行する。例外は投げない（試験用の異常終了の模擬 StoreCrash だけは通す）。 */
export async function executeTurn(ctx: TurnContext, raw: unknown): Promise<TurnResult> {
  const v = validateTurnRequest(raw);
  if (!v.ok) return { response: v.response, exit: v.exit };
  const req = v.request;
  try {
    switch (req.op) {
      case "find":
        return await doFind(ctx, req);
      case "read":
        return await doRead(ctx, req);
      case "report":
        return await doReport(ctx, req);
      case "none":
        return await doNone(ctx, req);
    }
  } catch (e) {
    if (e instanceof StoreCrash) throw e;
    if (e instanceof LockTimeout) {
      return {
        response: { v: 1, ok: false, error: { code: "CONFLICT", reason: "LOCK_TIMEOUT", message: "印の状態を確認できませんでした", retryable: false } },
        exit: 5,
      };
    }
    if (e instanceof FindFailed) {
      const retryable = e.code === "UNAVAILABLE" || e.code === "RATE_LIMITED";
      return {
        response: { v: 1, ok: false, error: { code: e.code, message: e.message, retryable, report_required: e.reportRequired } },
        exit: exitCodeOf(e.code),
      };
    }
    if (e instanceof IsacError) {
      return { response: { v: 1, ok: false, error: { code: e.code, message: e.message, retryable: e.retryable } }, exit: exitCodeOf(e.code) };
    }
    return { response: { v: 1, ok: false, error: { code: "INTERNAL", message: "内部エラーが発生しました", retryable: false } }, exit: 5 };
  }
}

/** 見出しの出力に成功した後に呼び、表示した ID を seen に足す。世代が違う・照合が合わない・鍵や保存の失敗では何もしない。 */
export async function commitShown(ctx: TurnContext, shown: NonNullable<TurnResult["shown"]>): Promise<void> {
  const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: ctx.maxWaitMs });
  try {
    await underLock(ctx, budget, "commit-shown", "write", () => {
      const s = loadVerified(ctx);
      const next = commitShownState(s, shown.turn, shown.ids, shown.gen);
      if (next !== s) save(ctx, next);
    });
  } catch (e) {
    // 表示履歴を残せなくても、次の find で同じ見出しがもう一度出るだけ（IF-02）
    if (e instanceof StoreCrash) throw e;
  }
}
