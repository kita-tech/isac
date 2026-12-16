// 手元の巡回と予約の掃除（Phase 3D）。全部のセッションの 24 時間の確定と 8 日の破棄を行い、送信の候補と件数を返す。
// 通信はしない。セッションは 1 つずつ鍵を取り、鍵の中で readForDrain で読み直す。使えないファイルは変えない・動かさない。
// 1 件の失敗はその 1 件に閉じ込め、次の 1 件を始める前ごとに期限を見る。
import { pruneReservations, type HandleContext } from "./handle";
import { principalKey } from "./ids";
import { newLockBudget, withLocks, type LockDiag } from "./lock";
import {
  StoreCrash, listPrincipalKeys, listSessionRefs, lockFile, readForDrain, writeSession, type StatePaths, type StoreFaults,
} from "./store";
import { isUnsentLoss, sweep } from "./transition";
import type { UsageSource } from "./usage";

/** 巡回と掃除が 1 セッションの鍵を待つ上限。取れなければ飛ばす。 */
export const SWEEP_LOCK_WAIT_MS = 50;

export type DrainContext = {
  paths: StatePaths;
  /** 状態に残す時刻（試験の時計） */
  now(): number;
  lock: HandleContext["lock"];
  /** 呼び出しの絶対の期限。lock.now と同じ時計で見る */
  deadline: number;
  diag: LockDiag;
  /** 送信の時点の送信禁止（巡回と掃除はこれによらず行う） */
  skipUsage: boolean;
  faults?: StoreFaults;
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
    if (ctx.lock.now() >= ctx.deadline) break;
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

/** 鍵の中で 1 セッションを読み直して巡回する。 */
function sweepOne(ctx: DrainContext, ref: string, out: SweepResult): void {
  const now = ctx.now();
  const r = readForDrain(ctx.paths, ref, now);
  if (r.kind === "unusable") out.skipped++;
  if (r.kind !== "ok") return;
  const before = r.value;
  const next = sweep(before, now).state;
  if (next !== before) writeSession(ctx.paths, ref, next, ctx.faults);
  for (const t of Object.values(before.turns)) {
    const after = next.turns[t.turn];
    if (!after) {
      out.expired++;
      if (isUnsentLoss(t)) out.lost++;
    } else if (t.finalizedAt === null && after.finalizedAt !== null) out.finalized++;
  }
  const target = principalKey(next.binding);
  for (const turn of Object.values(next.turns)) {
    if (turn.send === "queued" && turn.shown === true) out.sources.push({ target, state: next, turn });
  }
}

/** 予約の一覧があるすべての本人の、持ち主のセッションに無い予約を外す（pruneReservations）。 */
export async function pruneAllReservations(ctx: DrainContext): Promise<{ removed: number }> {
  let removed = 0;
  for (const key of listed(listPrincipalKeys, ctx.paths)) {
    if (ctx.lock.now() >= ctx.deadline) break;
    try {
      removed += (await pruneReservations({ ...ctx, maxWaitMs: SWEEP_LOCK_WAIT_MS }, key)).removed;
    } catch (e) {
      if (e instanceof StoreCrash) throw e;
    }
  }
  return { removed };
}
