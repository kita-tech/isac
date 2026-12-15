// 確定した印から POST /usage/report の本文を組み立てる（送らない）。
// 変換後のバイト数の上限での分割と 422 の扱いは 3D の担当で、ここは件数と形の上限だけを守る。
import { USAGE_MAX_ITEMS, USAGE_MAX_MATCHED, USAGE_MAX_TURNS } from "../../../../memory-service/src/core/constants";
import type { SessionState, TurnRecord } from "./model";

export type UsageSource = { target: string; state: SessionState; turn: TurnRecord };

export type UsageTurnBody = {
  turn: string;
  session_id: string;
  project_id: string;
  shown_at: string;
  status: "reported" | "forced" | "missing" | "interrupted";
  scenes: string[];
  matched: { memory_id: string; scenes: string[] }[];
  items: { memory_id: string; outcome: "used" | "skipped" }[];
};

export type UsageRequest = { target: string; body: { turns: UsageTurnBody[] }; omitted: { items: number; matched: number } };

const SENDABLE = new Set(["reported", "forced", "missing", "interrupted"]);

/** 印 1 件を本文の 1 発言にする。上限を超えた分は切り、切った件数も返す。 */
function toBody(state: SessionState, t: TurnRecord): { body: UsageTurnBody; omittedItems: number; omittedMatched: number } {
  const all: UsageTurnBody["items"] = [
    ...(t.report?.use ?? []).map((memory_id) => ({ memory_id, outcome: "used" as const })),
    ...(t.report?.skip ?? []).map((memory_id) => ({ memory_id, outcome: "skipped" as const })),
  ];
  const matchedAll = Object.entries(t.matched).map(([memory_id, scenes]) => ({ memory_id, scenes: [...scenes] }));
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

/** 確定済みで送信待ちの印だけを、target ごと・20 発言ずつの要求にする。同じ印は分割しない。 */
export function buildUsageRequests(sources: UsageSource[]): UsageRequest[] {
  const sendable = sources
    .filter((s) => SENDABLE.has(s.turn.status) && s.turn.send === "queued")
    .sort((a, b) => (a.turn.createdAt < b.turn.createdAt ? -1 : a.turn.createdAt > b.turn.createdAt ? 1 : a.turn.turn < b.turn.turn ? -1 : a.turn.turn > b.turn.turn ? 1 : 0));
  const byTarget = new Map<string, UsageSource[]>();
  for (const s of sendable) {
    const list = byTarget.get(s.target);
    if (list) list.push(s);
    else byTarget.set(s.target, [s]);
  }
  const out: UsageRequest[] = [];
  for (const [target, list] of byTarget) {
    for (let i = 0; i < list.length; i += USAGE_MAX_TURNS) {
      const turns: UsageTurnBody[] = [];
      const omitted = { items: 0, matched: 0 };
      for (const s of list.slice(i, i + USAGE_MAX_TURNS)) {
        const r = toBody(s.state, s.turn);
        turns.push(r.body);
        omitted.items += r.omittedItems;
        omitted.matched += r.omittedMatched;
      }
      out.push({ target, body: { turns }, omitted });
    }
  }
  return out;
}
