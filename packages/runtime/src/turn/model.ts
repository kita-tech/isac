// 発言ごとの印（turn）の状態の型。永続化の形そのもの（JSON）。
import type { Scene } from "../types";

export type MatchScene = Scene | "extra" | "none";
export type TurnStatus = "open" | "reported" | "forced" | "missing" | "interrupted" | "exempt";
export type TurnReport = { use: string[]; skip: string[]; unread: "rest" | string[]; at: string };

export type SessionBinding = {
  url: string;
  keyFingerprint: string;
  originHash: string;
  agent: string;
  projectId: string;
  principal: string;
  teamId: string | null;
};

export type TurnRecord = {
  turn: string;
  createdAt: string;
  updatedAt: string;
  /** 経路の「現在の発言」を識別する値（発言の本文ではない）。 */
  utterance: string;
  displayGen: number;
  scenes: Scene[];
  candidates: string[];
  matched: Record<string, MatchScene[]>;
  overflow: string[];
  searched: boolean;
  report: TurnReport | null;
  emptyReport: boolean;
  blocked: boolean;
  status: TurnStatus;
  finalizedAt: string | null;
  send: "none" | "queued" | "skip";
  skipUsage: boolean;
};

export type SessionState = {
  v: 1;
  sessionRef: string;
  binding: SessionBinding;
  httpSessionId: string;
  latest: string | null;
  displayGen: number;
  seen: string[];
  injected: string[];
  turns: Record<string, TurnRecord>;
  updatedAt: string;
};

export type RouteState = { v: 1; utterance: string; sessionRef: string | null; stopTurn: string | null; updatedAt: string };

export type PrincipalTurns = { v: 1; reserved: Record<string, { sessionRef: string; at: string }> };

/** 一度の find で見せる見出しの UTF-8 合計バイト数の上限。 */
export const DISPLAY_BUDGET = 24_000;
/** 遅延報告を待つ時間（最後の更新から。ちょうどは未確定）。 */
export const DELAY_MS = 86_400_000;
/** 印の保管期間（ちょうどで期限切れ）。 */
export const EXPIRE_MS = 8 * 86_400_000;
