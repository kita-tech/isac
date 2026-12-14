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

// ---- IF-02（interfaces/events.md）のイベントと Effect ----

/** ホストの機能。未確認の項目は false。 */
export type Capabilities = {
  sessionStart: boolean;
  userMessage: boolean;
  toolEvents: boolean;
  transcript: boolean;
  turnEnd: boolean;
  turnCommands: boolean;
  blockCompletion: boolean;
  contextInjection: boolean;
};

export type EventBody =
  | { kind: "session_started"; reason: "startup" | "clear" | "compact" | "resume" }
  | { kind: "user_message"; text: string; origin: "human" | "notification"; statusRequested?: true }
  | { kind: "file_changed"; tool: "Edit" | "Write"; path: string }
  | { kind: "turn_ended"; stopHookActive: boolean }
  | { kind: "context_compacting" }
  | { kind: "session_ended" };

export type EventV1 = {
  v: 1;
  agent: string;
  sessionId: string;
  projectId: string;
  occurredAt: string;
  eventId?: string;
  transcriptRef?: string;
  body: EventBody;
};

/** 本人の todo の 1 行（表示を許した本文）。 */
export type Todo = { id: string; content: string };
/** 表示を許した記憶の本文（summary の注入）。要確認は review_flag で表示に添える。 */
export type ContextItem = { id: string; content: string; headline: string | null; review_flag: string | null };

export type Guidance =
  | { mode: "index"; sessionRef: string; turn: string; todos: Todo[]; reviewCount: number | null }
  | { mode: "todos"; todos: Todo[] }
  | { mode: "summary"; memories: ContextItem[]; todos: Todo[] };

/** このイベントで確定して送信待ちに入った印（送信禁止の印は含めない）。 */
export type EnqueuedTurn = { sessionRef: string; turn: string };

/**
 * イベント全体の結果。IF-02 の enqueue は起動する裏の処理の種類（"usage" など）だが、3B の handle は
 * 送信待ちに入った印そのものを返す（空でなければ Adapter が送信役を起こす）。要約・バックアップは Phase 3 の既存登録が担う。
 */
export type Effect = {
  guidance?: Guidance;
  block?: { turn: string; reason: "find" | "report" };
  enqueue: EnqueuedTurn[];
};
