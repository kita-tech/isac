// 送信役の手順（Phase 3D）。全部のセッションの 24 時間の確定と 8 日の破棄を行って送信の候補を集め、利用報告を送って結果を反映する。
// セッションは 1 つずつ鍵を取り、鍵の中で readForDrain で読み直す。使えないファイルは変えない・動かさない。
// 1 件の失敗はその 1 件に閉じ込め、次の 1 件を始める前ごとに期限を見る。通信中は鍵を持たない。
// 通信・本人・保留印は DrainPorts（Adapter）が受け持ち、ここは順序と、送る直前の照合・422 の切り分け・反映だけを行う。
import { pruneReservations, type HandleContext } from "./handle";
import { drainVersion } from "./marker";
import { join } from "node:path";
import { principalKey } from "./ids";
import { newLockBudget, withLocks, type LockDiag } from "./lock";
import {
  StoreCrash, listPrincipalKeys, listSessionRefs, lockFile, readForDrain, sessionHasUnknownFormat, writeSession,
  type StatePaths, type StoreFaults,
} from "./store";
import { isUnsentLoss, sameIssue, sweep, turnExpired } from "./transition";
import type { Identity } from "./turnops";
import {
  applyUsageResult, buildUsageRequests, matchUsageResults, type UsageRequest, type UsageResult, type UsageSource, type UsageTurnBody,
} from "./usage";

/** 巡回と掃除が 1 セッションの鍵を待つ上限。取れなければ飛ばす。 */
export const SWEEP_LOCK_WAIT_MS = 50;
/** 送った結果の反映が 1 セッションの鍵を待つ上限。取れなければ queued のまま次の回に回す。 */
export const APPLY_LOCK_WAIT_MS = 200;

export type DrainContext = {
  paths: StatePaths;
  owns?(ref: string): "own" | "expire-only" | "skip";
  allowed?(): boolean;
  /** 状態に残す時刻（試験の時計） */
  now(): number;
  lock: HandleContext["lock"];
  /** 呼び出しの絶対の期限。lock.now と同じ時計で見る */
  deadline: number;
  diag: LockDiag;
  /** 送信の時点の送信禁止（巡回と掃除はこれによらず行う） */
  skipUsage: boolean;
  faults?: StoreFaults;
  /** 未送信のまま失った件数が正の回に、手元の処理の直後（通信の前）に 1 回呼ぶ */
  onLost?(count: number): void;
};

export type SweepResult = {
  /** 鍵を取って読み書きできたセッションの、送信の候補（queued かつ shown） */
  sources: UsageSource[];
  /** 確定した印の件数 */
  finalized: number;
  /** 8 日で消した印の件数 */
  expired: number;
  /** expired のうち、利用報告が未送信のまま失われた件数 */
  lost: number;
  /** 鍵を取れない・使えない・書けないために飛ばしたセッションの数 */
  skipped: number;
};

/** 一覧を読めなければ空にする（もう一方の処理は続ける）。 */
function listed(list: (p: StatePaths) => string[], p: StatePaths): string[] {
  try {
    return list(p);
  } catch {
    return [];
  }
}

/** すべてのセッションを巡回し（本人を問わない）、送信の候補と件数を返す。件数と候補は書き戻しに成功した分だけ。 */
export async function sweepSessions(ctx: DrainContext): Promise<SweepResult> {
  const out: SweepResult = { sources: [], finalized: 0, expired: 0, lost: 0, skipped: 0 };
  for (const ref of listed(listSessionRefs, ctx.paths)) {
    if (ctx.allowed?.() === false || ctx.lock.now() >= ctx.deadline) break;
    try {
      const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: SWEEP_LOCK_WAIT_MS });
      await withLocks(
        { session: lockFile(ctx.paths, "session", ref) }, budget, { ...ctx.lock, op: "sweep", stage: "sweep", diag: ctx.diag },
        () => sweepOne(ctx, ref, out),
      );
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      // 鍵の時間切れ・書き戻しの失敗など。件数と候補は足していない
      out.skipped++;
    }
  }
  return out;
}

/** 巡回と予約の掃除で、持ち主の鍵を取ってから元の版を確かめる。 */
function drainTarget(ctx: DrainContext, ref: string) {
  const mode = ctx.owns?.(ref) ?? "own";
  if (mode === "skip") return null;
  // 破損版の期限処理でも、状態の起点・会話と元の版の照合、目印の版を保つ。
  let paths = ctx.paths;
  if (mode === "expire-only" && paths.versionHash) {
    const versionHash = drainVersion(join(paths.root, "../../.."), ref);
    if (!versionHash || ctx.owns?.(ref) !== mode) return null;
    paths = { ...paths, versionHash };
  }
  return { mode, paths };
}

/** 鍵の中で 1 セッションを読み直して巡回する。 */
function sweepOne(ctx: DrainContext, ref: string, out: SweepResult): void {
  const now = ctx.now();
  if (ctx.allowed?.() === false) return;
  const targetState = drainTarget(ctx, ref);
  if (!targetState) return;
  const { mode, paths } = targetState;
  const r = readForDrain(paths, ref, now);
  if (r.kind !== "ok") {
    if (r.kind === "unusable") out.skipped++;
    return;
  }
  // 経路か本人の予約が読めない新しい形式の会話は、確定も破棄も送信もしない（D4）
  if (sessionHasUnknownFormat(ctx.paths, r.value)) {
    out.skipped++;
    return;
  }
  const before = r.value;
  const next = sweep(before, now, mode === "expire-only").state;
  if (ctx.allowed?.() === false) return;
  if (next !== before) writeSession(paths, ref, next, ctx.faults);
  for (const t of Object.values(before.turns)) {
    const after = next.turns[t.turn];
    if (!after) {
      out.expired++;
      if (isUnsentLoss(t)) out.lost++;
    } else if (t.finalizedAt === null && after.finalizedAt !== null) out.finalized++;
  }
  if (mode !== "own") return;
  const target = principalKey(next.binding);
  for (const turn of Object.values(next.turns)) {
    if (turn.send === "queued" && turn.shown === true) out.sources.push({ target, state: next, turn });
  }
}

/** 予約の一覧があるすべての本人の、持ち主のセッションに無い予約を外す（pruneReservations）。 */
export async function pruneAllReservations(ctx: DrainContext): Promise<{ removed: number }> {
  let removed = 0;
  for (const key of listed(listPrincipalKeys, ctx.paths)) {
    if (ctx.allowed?.() === false || ctx.lock.now() >= ctx.deadline) break;
    try {
      removed += (await pruneReservations({
        ...ctx, maxWaitMs: SWEEP_LOCK_WAIT_MS,
        ownerPaths: ref => drainTarget(ctx, ref)?.paths ?? null,
      }, key)).removed;
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
    }
  }
  return { removed };
}

/** 1 要求分の保留印。names は自分の印の名前（照合で自分の印に止められないように除く）。 */
export type HoldSet = {
  names: ReadonlySet<string>;
  /** 挙げたプロジェクトと起動元のほかの自分の印を消す */
  keep(projects: string[]): void;
  release(): void;
};

/**
 * 送信役の外との境目。url は今の接続先。identity と send のほかは HTTP 0 回。
 * originGen・targetGen は、キャッシュが fresh か expired で、own のほかに保留印が無いときだけ無効化の世代を返す。
 */
export type DrainPorts = {
  url: string;
  originGen(own?: HoldSet): string | null;
  targetGen(projectId: string, own?: HoldSet): string | null;
  /** 起動元の保留印の下で本人を 1 回確かめる。印の後始末と 401・403 の無効化も中で行う。分からなければ null */
  identity(expectGen: string): Promise<Identity | null>;
  offline(): boolean;
  configUnchanged(): boolean;
  originMatches(i: Identity): boolean;
  targetMatches(projectId: string, i: Identity): boolean;
  /** 起動元と projects の印を 1 件ずつ取る。1 件でも取れなければ、取った分を消して null */
  hold(projects: string[]): Promise<HoldSet | null>;
  /** 呼ばれた直後（await を挟まず）に HTTP を始める。印の後始末と 401・403 の無効化も中で行う */
  send(body: UsageRequest["body"], holds: HoldSet): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" } | { kind: "stop" }>;
};

export type DrainResult = {
  finalized: number; expired: number; lost: number; pruned: number;
  /** 受理・拒否を手元の印に反映できた件数 */
  sent: number; rejected: number;
  /** 候補のうち、この回で sent・rejected にならなかった件数 */
  held: number;
  /** POST の回数 */
  requests: number;
};

/** 送る 1 発言（同一の発行の参照と本文）。 */
type Entry = { ref: UsageRequest["refs"][number]; body: UsageTurnBody };
type Outcome = { ref: UsageRequest["refs"][number]; result: "accepted" | "rejected" };
/** 1 回の送信の間だけの値。 */
type Run = {
  ctx: DrainContext;
  ports: DrainPorts;
  originGen: string;
  targetGens: ReadonlyMap<string, string>;
  identity: Identity;
  out: DrainResult;
};

/**
 * 送信役の 1 回分。手元の巡回と予約の掃除をし、ports があって送信禁止でなければ利用報告を送る（ports: null は巡回だけ）。
 * 本人の確認は最大 1 回。同じ発行は 422 の切り分けを除いて 1 回しか試さない。
 */
export async function drainUsage(ctx: DrainContext, ports: DrainPorts | null): Promise<DrainResult> {
  const swept = await sweepSessions(ctx);
  const pruned = await pruneAllReservations(ctx);
  if (swept.lost > 0) {
    try { ctx.onLost?.(swept.lost); } catch { /* 記録の失敗で送信を止めない */ }
  }
  const out: DrainResult = {
    finalized: swept.finalized, expired: swept.expired, lost: swept.lost, pruned: pruned.removed,
    sent: 0, rejected: 0, held: 0, requests: 0,
  };
  if (ctx.allowed?.() !== false && ports !== null && !ctx.skipUsage) await sendQueued(ctx, ports, swept.sources, out);
  out.held = swept.sources.length - out.sent - out.rejected;
  return out;
}

async function sendQueued(ctx: DrainContext, ports: DrainPorts, sources: UsageSource[], out: DrainResult): Promise<void> {
  const originGen = ports.originGen();
  if (originGen === null) return;
  // 接続先と対象のキャッシュで絞り、対象の世代を控える（HTTP 0 回）
  const targetGens = new Map<string, string>();
  const looked = new Set<string>();
  const candidates = sources.filter((s) => {
    const { url, projectId } = s.state.binding;
    if (url !== ports.url) return false;
    if (!looked.has(projectId)) {
      looked.add(projectId);
      const gen = ports.targetGen(projectId);
      if (gen !== null) targetGens.set(projectId, gen);
    }
    return targetGens.has(projectId);
  });
  if (candidates.length === 0 || ports.offline()) return;
  const identity = await ports.identity(originGen);
  if (identity === null) return;
  // 本人と所属（印の team。項目の無い印だけセッションの teamId）
  const mine = candidates.filter((s) =>
    s.state.binding.principal === identity.principal &&
    (s.turn.team !== undefined ? s.turn.team : s.state.binding.teamId) === identity.teamId);
  const run: Run = { ctx, ports, originGen, targetGens, identity, out };
  // 本人で絞った後は 1 つの接続先・本人なので、まとめて古い順に区切る
  for (const req of buildUsageRequests(mine.map((s) => ({ ...s, target: "" })))) {
    if (!(await post(run, req.body.turns.map((body, i) => ({ ref: req.refs[i], body }))))) return;
  }
}

const projectsOf = (entries: Entry[]): string[] => [...new Set(entries.map((e) => e.ref.projectId))];

/** 残り時間・設定・通信失敗の記録・起動元の世代と本人・所属・ほかの保留印。 */
function originUsable(run: Run, own?: HoldSet): boolean {
  const { ctx, ports } = run;
  return ctx.deadline - ctx.lock.now() > 0 && ports.configUnchanged() && !ports.offline() &&
    ports.originGen(own) === run.originGen && ports.originMatches(run.identity);
}

/** 対象の世代と本人・所属・ほかの保留印。 */
function targetUsable(run: Run, projectId: string, own?: HoldSet): boolean {
  return run.ports.targetGen(projectId, own) === run.targetGens.get(projectId) && run.ports.targetMatches(projectId, run.identity);
}

/** 読み直して、同一の発行・queued・shown・8 日未満か。 */
function stillSendable(ctx: DrainContext, ref: UsageRequest["refs"][number]): boolean {
  const now = ctx.now();
  if (ctx.owns && ctx.owns(ref.sessionRef) !== "own") return false;
  const r = readForDrain(ctx.paths, ref.sessionRef, now);
  if (r.kind !== "ok" || sessionHasUnknownFormat(ctx.paths, r.value)) return false;
  const t = sameIssue(r.value, ref);
  return t !== null && t.send === "queued" && t.shown === true && !turnExpired(t, now);
}

/** 1 要求を送る（422 なら 1 発言ずつ送り直す）。この回の送信を打ち切るときは false。 */
async function post(run: Run, entries: Entry[]): Promise<boolean> {
  const { ctx, ports, out } = run;
  if (!originUsable(run)) return false;
  let live = entries.filter((e) => targetUsable(run, e.ref.projectId));
  if (live.length === 0) return true;
  const holds = await ports.hold(projectsOf(live));
  if (holds === null) return false;
  // すべての印を取った後に照らし直す。ここから send の呼び出しまで await を挟まない
  let pending: ReturnType<DrainPorts["send"]>;
  try {
    if (!originUsable(run, holds)) {
      holds.release();
      return false;
    }
    live = live.filter((e) => targetUsable(run, e.ref.projectId, holds) && stillSendable(ctx, e.ref));
    if (live.length === 0) {
      holds.release();
      return true;
    }
    holds.keep(projectsOf(live));
    out.requests++;
    pending = ports.send({ turns: live.map((e) => e.body) }, holds);
  } catch (e) {
    holds.release();
    throw e;
  }
  const r = await pending;
  if (r.kind === "stop") return false;
  if (r.kind === "unprocessable") {
    // 1 発言の要求が 422 なら拒否。複数なら 1 発言ずつ（印は分割しない）
    if (live.length === 1) {
      await applyOutcomes(ctx, [{ ref: live[0].ref, result: "rejected" }], out);
      return true;
    }
    for (const e of live) if (!(await post(run, [e]))) return false;
    return true;
  }
  const matched = matchUsageResults(
    { target: "", body: { turns: live.map((e) => e.body) }, omitted: { items: 0, matched: 0 }, refs: live.map((e) => e.ref) },
    r.results,
  );
  await applyOutcomes(ctx, matched.filter((m): m is Outcome => m.result !== "held"), out);
  return true;
}

/** 受理・拒否を 1 セッションずつ鍵を取り、読み直して反映する。1 件の失敗でほかを止めない。 */
async function applyOutcomes(ctx: DrainContext, outcomes: Outcome[], out: DrainResult): Promise<void> {
  const bySession = new Map<string, Outcome[]>();
  for (const o of outcomes) {
    const list = bySession.get(o.ref.sessionRef);
    if (list) list.push(o);
    else bySession.set(o.ref.sessionRef, [o]);
  }
  for (const [ref, list] of bySession) {
    if (ctx.allowed?.() === false) break;
    try {
      const budget = newLockBudget({ deadline: ctx.deadline, maxWaitMs: APPLY_LOCK_WAIT_MS });
      await withLocks(
        { session: lockFile(ctx.paths, "session", ref) }, budget, { ...ctx.lock, op: "apply", stage: "write", diag: ctx.diag },
        () => {
          if (ctx.allowed?.() === false) return;
          if (ctx.owns && ctx.owns(ref) !== "own") return;
          const r = readForDrain(ctx.paths, ref, ctx.now());
          if (r.kind !== "ok" || sessionHasUnknownFormat(ctx.paths, r.value)) return;
          let state = r.value;
          let sent = 0;
          let rejected = 0;
          for (const o of list) {
            const next = applyUsageResult(state, o);
            if (next === state) continue;
            state = next;
            if (o.result === "accepted") sent++;
            else rejected++;
          }
          if (ctx.allowed?.() === false || state === r.value) return;
          writeSession(ctx.paths, ref, state, ctx.faults);
          out.sent += sent;
          out.rejected += rejected;
        },
      );
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
      // 鍵の時間切れ・書き込みの失敗: queued のままにし、次の回に同じ内容を送る
    }
  }
}
