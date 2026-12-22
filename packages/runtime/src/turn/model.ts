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
  /** sent・rejected は送った結果の終端（Phase 3D）。終端の状態は上書きしない。 */
  send: "none" | "queued" | "skip" | "sent" | "rejected";
  skipUsage: boolean;
  /** 発行時の組（Hook・CLI の組み合わせ）の識別子（Phase 3C 決めること 8）。無ければ undefined（3B の形）。 */
  combo?: string | null;
  /** 発行時の所属（null は所属なし。Phase 3C 決めること 2）。無ければ undefined（3B の形）で、null とは区別する。 */
  team?: string | null;
  /**
   * index の案内を標準出力に書けた（Phase 3D）。付けるのは出力の完了後の記録だけで、無い印は利用報告を送らない。
   * Claude が読んだことは表さない。無いか true。
   */
  shown?: true;
  /** 発行した発言の世代（Phase 3F。boundary.ts）。無い印は Stop で止めない。 */
  promptGen?: string;
};

/** 同一の発行を表す内部の参照（本文・引数・診断に出さない）。4 項目すべてが一致する印だけが同じ発行。 */
export type IssuedRef = { sessionRef: string; turn: string; createdAt: string; utterance: string };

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
  /** 最後に当てた startup/clear のリセットの値（経路の resetAll か、3B の pendingReset.id）。同じリセットを 2 回当てないため。 */
  resetApplied?: string;
  /** 起点の実体パス（Phase 3C 決めること 9。ターン付き CLI の解決に使う）。無ければ undefined（3B の形）。 */
  origin?: string;
  /** 最後に当てた、発言の世代の記録の表示のリセットの値（resetGen。Phase 3F）。同じリセットを 2 回当てないため。 */
  boundaryResetApplied?: string;
};

/**
 * 3B の形の、表示の履歴のリセットの予定（読むだけ。Phase 3C では書かない）。sessionRef のセッションにだけ、
 * id がそのセッションの resetApplied と違う間だけ 1 回当てる（PR #207 再レビュー B）。次の startup/clear で resetAll に置き換わる。
 */
export type PendingReset = { sessionRef: string; id: string };

export type RouteState = {
  v: 1; utterance: string; sessionRef: string | null; stopTurn: string | null; updatedAt: string;
  /** 3B の形のリセットの予定（読むだけ）。resetAll と同時にあれば壊れた経路として隔離する。 */
  pendingReset?: PendingReset | null;
  /**
   * 最後の startup/clear の値（その前半の発言の値。Phase 3C 決めること 1）。同じ会話のすべての参照に、各セッションの
   * resetApplied と違う間だけ、次の照合済みの処理で 1 回当てる。人の発言の区切りでは引き継ぐ。
   */
  resetAll?: string;
  /** 経路に固定した起点（HookConfig.originHash。決めること 1）。確定した後は変えない（仮の間は別の起点が書き直せる）。無ければ 3B の形。 */
  originHash?: string;
  /**
   * 仮の経路（PR #210 レビュー B）。前半が起点を新しく決めたが、残っているセッションの起点をまだ確かめていない。後半が確かめたら外す。
   * 仮の間は発行も summary の記録もせず、Stop の対象を持たない。別の起点の前半は無いものとして書き直してよい。true か無しだけ。
   */
  provisional?: true;
  /** Stop の対象（stopTurn）を発行したときの無効化の世代（決めること 4。Task 3 が書く）。 */
  stopGen?: string;
};

/**
 * 会話（routeIndex）の起点の記録（PR #210 再レビュー R1）。経路（routes/）とは別の場所に置き、経路が失われ、元のセッションも読めないときに、
 * その会話がどの起点のものかを確かめる。起点を確かめ終えたときに 1 回だけ書き、後から変えない。起点の照合値と日時だけを持つ。
 */
export type OriginRecord = { v: 1; originHash: string; confirmedAt: string };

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

/**
 * 本人の todo の 1 行（/context の my_todos の行のうち、表示に使う項目）。要確認は review_flag で該当する行に添える
 * （記憶の要確認の件数には数えない。events.md「発言時の案内」4）。旧版の応答で無ければ null（互換 GET だけ）。
 */
export type Todo = { id: string; content: string; review_flag: string | null };
/**
 * 表示を許した記憶の本文（summary の注入。/context の 4 層の行のうち、表示に使う項目）。要確認は review_flag で表示に添える。
 * headline・review_flag は旧版の応答で無ければ null（互換 GET だけ）。
 */
export type ContextItem = { id: string; content: string; headline: string | null; review_flag: string | null };

export type Guidance =
  | { mode: "index"; sessionRef: string; turn: string; todos: Todo[]; reviewCount: number | null }
  | { mode: "todos"; todos: Todo[] }
  | { mode: "summary"; memories: ContextItem[]; todos: Todo[] };

/** このイベントで確定して送信待ちに入った印（送信禁止の印は含めない）。 */
export type EnqueuedTurn = { sessionRef: string; turn: string };

/** イベント全体の結果（IF-02）。enqueue は Adapter が裏で起動する処理の種類。Phase 3 の handle が返すのは "usage" だけ。 */
export type Effect = {
  guidance?: Guidance;
  block?: { turn: string; reason: "find" | "report" };
  enqueue: ("usage" | "summary" | "backup")[];
};
