// 確定した印から POST /usage/report の本文を組み立て（送らない）、応答の結果を印に照らして反映する。
// 変換後のバイト数の上限での分割と 422 の扱いは送信役（drain）の担当で、ここは件数と形の上限だけを守る。
import { USAGE_MAX_ITEMS, USAGE_MAX_MATCHED, USAGE_MAX_TURNS } from "../../../../memory-service/src/core/constants";
import type { UsageResult, UsageTurnBody } from "../../../client/src/client";
import type { IssuedRef, SessionState, TurnRecord } from "./model";
import { sameIssue } from "./transition";

export type { UsageResult, UsageTurnBody };

export type UsageSource = { target: string; state: SessionState; turn: TurnRecord };

export type UsageRequest = {
  target: string;
  body: { turns: UsageTurnBody[] };
  omitted: { items: number; matched: number };
  /** body.turns と同じ順の、同一の発行の参照。結果の反映にだけ使い、送らない。 */
  refs: (IssuedRef & { projectId: string })[];
};

const SENDABLE = new Set(["reported", "forced", "missing", "interrupted"]);
const pairKey = (sessionId: string, turn: string): string => JSON.stringify([sessionId, turn]);

/** 印 1 件を本文の 1 発言にする。上限を超えた分は切り、切った件数も返す。 */
function toBody(state: SessionState, t: TurnRecord): { body: UsageTurnBody; omittedItems: number; omittedMatched: number } {
  // items は同じ ID の最初の 1 つだけ（used が先）
  const items = new Map<string, "used" | "skipped">();
  for (const id of t.report?.use ?? []) if (!items.has(id)) items.set(id, "used");
  for (const id of t.report?.skip ?? []) if (!items.has(id)) items.set(id, "skipped");
  const all: UsageTurnBody["items"] = [...items].map(([memory_id, outcome]) => ({ memory_id, outcome }));
  // matched は候補の順。オブジェクトのキーの順は数字だけの ID が先に来るので使わず、候補に無いキーだけを後ろに足す
  const order = new Set([...t.candidates.filter((id) => Object.hasOwn(t.matched, id)), ...Object.keys(t.matched)]);
  const matchedAll = [...order].map((memory_id) => ({ memory_id, scenes: [...t.matched[memory_id]] }));
  return {
    body: {
      turn: t.turn,
      session_id: state.httpSessionId,
      project_id: state.binding.projectId,
      shown_at: t.createdAt,
      status: t.status as UsageTurnBody["status"],
      scenes: [...t.scenes],
      matched: matchedAll.slice(0, USAGE_MAX_MATCHED),
      items: all.slice(0, USAGE_MAX_ITEMS),
    },
    omittedItems: Math.max(0, all.length - USAGE_MAX_ITEMS),
    omittedMatched: Math.max(0, matchedAll.length - USAGE_MAX_MATCHED),
  };
}

/**
 * 確定済み・送信待ち・案内を出せた（shown）印だけを、target ごと・古い順に 20 発言ずつの要求にする。同じ印は分割しない。
 * 1 要求に同じ（session_id, turn）は 2 つ入れず、後の方は次の要求に残す。
 */
export function buildUsageRequests(sources: UsageSource[]): UsageRequest[] {
  const sendable = sources
    .filter((s) => SENDABLE.has(s.turn.status) && s.turn.send === "queued" && s.turn.shown === true)
    .sort((a, b) => (a.turn.createdAt < b.turn.createdAt ? -1 : a.turn.createdAt > b.turn.createdAt ? 1 : a.turn.turn < b.turn.turn ? -1 : a.turn.turn > b.turn.turn ? 1 : 0));
  const byTarget = new Map<string, UsageSource[]>();
  for (const s of sendable) {
    const list = byTarget.get(s.target);
    if (list) list.push(s);
    else byTarget.set(s.target, [s]);
  }
  const out: UsageRequest[] = [];
  for (const [target, list] of byTarget) {
    let rest = list;
    while (rest.length > 0) {
      const chunk: UsageSource[] = [];
      const later: UsageSource[] = [];
      const keys = new Set<string>();
      for (const s of rest) {
        const key = pairKey(s.state.httpSessionId, s.turn.turn);
        if (chunk.length < USAGE_MAX_TURNS && !keys.has(key)) {
          keys.add(key);
          chunk.push(s);
        } else later.push(s);
      }
      const turns: UsageTurnBody[] = [];
      const refs: UsageRequest["refs"] = [];
      const omitted = { items: 0, matched: 0 };
      for (const s of chunk) {
        const r = toBody(s.state, s.turn);
        turns.push(r.body);
        refs.push({
          sessionRef: s.state.sessionRef, turn: s.turn.turn, createdAt: s.turn.createdAt, utterance: s.turn.utterance,
          projectId: s.state.binding.projectId,
        });
        omitted.items += r.omittedItems;
        omitted.matched += r.omittedMatched;
      }
      out.push({ target, body: { turns }, omitted, refs });
      rest = later;
    }
  }
  return out;
}

/**
 * 応答の results を session_id と turn の組で要求の発言に照らす。欠けた発言と、同じ組に accepted と rejected の両方がある発言は
 * held（保留）。送っていない組は無視する。返す順は要求の順。
 */
export function matchUsageResults(
  req: UsageRequest, results: UsageResult[],
): { ref: UsageRequest["refs"][number]; result: "accepted" | "rejected" | "held" }[] {
  const byKey = new Map<string, Set<UsageResult["result"]>>();
  for (const r of results) {
    const key = pairKey(r.session_id, r.turn);
    const set = byKey.get(key);
    if (set) set.add(r.result);
    else byKey.set(key, new Set([r.result]));
  }
  return req.body.turns.map((t, i) => {
    const set = byKey.get(pairKey(t.session_id, t.turn));
    return { ref: req.refs[i], result: set?.size === 1 ? [...set][0] : "held" as const };
  });
}

/**
 * 受理・拒否を同一の発行の印に反映する。queued のときだけ sent・rejected にし、終端の状態は上書きしない。
 * updatedAt（印・セッション）は変えない（保管期限を延ばさない）。変えないときは同じオブジェクトを返す。
 */
export function applyUsageResult(s: SessionState, r: { ref: IssuedRef; result: "accepted" | "rejected" }): SessionState {
  const t = sameIssue(s, r.ref);
  if (!t || t.send !== "queued") return s;
  const send = r.result === "accepted" ? "sent" : "rejected";
  return { ...s, turns: { ...s.turns, [t.turn]: { ...t, send } } };
}
