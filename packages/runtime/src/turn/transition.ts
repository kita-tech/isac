// 印の状態遷移。すべて純粋関数で、入力を書き換えず新しい値を返す。
// 変わらないとき（エラー・何もしない Stop など）は同じオブジェクトを返す。
import type { Hit, Scene } from "../types";
import { SCENES } from "../limits";
import {
  DELAY_MS,
  DISPLAY_BUDGET,
  EXPIRE_MS,
  type IssuedRef,
  type MatchScene,
  type PrincipalTurns,
  type SessionBinding,
  type SessionState,
  type TurnRecord,
  type TurnReport,
} from "./model";

export { DELAY_MS, DISPLAY_BUDGET, EXPIRE_MS };

const iso = (ms: number): string => new Date(ms).toISOString();
const CLOSED_STATUS = new Set(["reported", "forced", "missing", "interrupted"]);

/**
 * 印が保管期間を過ぎたか（最後の更新から 8 日以上。ちょうど 8 日で期限切れ）。巡回の破棄と、
 * find・read・report・none・Stop・区切りの受け付けが同じこの 1 つの規則を使う（PR #207 再レビュー A1）。
 * 期限切れの印は巡回の前でも使えず、更新日時も延ばさない。実際の破棄と件数の記録は巡回だけが行う。
 * 24 時間（DELAY_MS）は巡回で確定するための別の基準。
 */
export function turnExpired(t: TurnRecord, now: number): boolean {
  return now - Date.parse(t.updatedAt) >= EXPIRE_MS;
}

/**
 * 8 日の破棄で消すと、利用報告が未送信のまま失われる印か: 案内を出せて（shown）送信禁止でない、
 * 未確定の送信対象（open と空報告の exempt）か送信待ち（queued）。
 */
export function isUnsentLoss(t: TurnRecord): boolean {
  return t.shown === true && !t.skipUsage && (t.status === "open" || emptyReported(t) || t.send === "queued");
}

/** 見出し 1 行の UTF-8 バイト数。連続する CR・LF は空白 1 つにし、要確認の印と末尾 LF を含める。 */
export function headlineLineBytes(h: Hit): number {
  const head = h.headline.replace(/[\r\n]+/g, " ");
  const line = `- ${head} (id: ${h.id})${h.review_flag === "needs_review" ? " ⚠️要確認" : ""}\n`;
  return Buffer.byteLength(line, "utf8");
}

function withTurn(s: SessionState, t: TurnRecord, extra: Partial<SessionState>): SessionState {
  return { ...s, ...extra, turns: { ...s.turns, [t.turn]: t } };
}

/** 空報告（空の find・none）を記録した未確定の印か。失敗による免除（emptyReport:false）は含めない。 */
function emptyReported(t: TurnRecord): boolean {
  return t.status === "exempt" && t.emptyReport;
}

/** 報告ありとして確定できる印か（use/skip の報告がある未確定の印と、空報告の印。events.md「find が空」「turn_ended、報告あり」）。 */
export function hasReport(t: TurnRecord): boolean {
  return (t.status === "open" && t.report !== null) || emptyReported(t);
}

/** 報告のある（または無い）印を確定する。use/skip は発行時の世代が今と同じときだけ injected に足す。 */
function finalize(s: SessionState, t: TurnRecord, now: number, kind: "report" | "missing" | "interrupted"): SessionState {
  const status = kind === "report" ? (t.blocked ? "forced" : "reported") : kind;
  const next: TurnRecord = {
    ...t,
    status,
    finalizedAt: iso(now),
    send: t.skipUsage ? "skip" : "queued",
  };
  let injected = s.injected;
  if (kind === "report" && t.report && t.displayGen === s.displayGen) {
    const add = [...t.report.use, ...t.report.skip].filter((id) => !injected.includes(id));
    if (add.length) injected = [...injected, ...add];
  }
  return withTurn(s, next, { injected });
}

/** 最新の印に報告があれば確定し、latest を外す。報告が無い・期限切れなら確定せず latest だけ外す。 */
function detachLatest(s: SessionState, now: number): SessionState {
  if (s.latest === null) return s;
  const t = s.turns[s.latest];
  let r = s;
  // 期限切れの印は確定・送信予約せず、破棄を巡回に任せる
  if (t && !turnExpired(t, now) && hasReport(t)) r = finalize(s, t, now, "report");
  return { ...r, latest: null };
}

/** セッション開始。startup/clear は表示の集合をリセットし、compact は latest を保って集合だけ、resume は何も外さない。 */
export function startSession(s: SessionState, reason: "startup" | "clear" | "compact" | "resume", now: number): SessionState {
  if (reason === "resume") return s;
  if (reason === "compact") return { ...s, seen: [], injected: [], displayGen: s.displayGen + 1, updatedAt: iso(now) };
  const r = detachLatest(s, now);
  return { ...r, seen: [], injected: [], displayGen: r.displayGen + 1, updatedAt: iso(now) };
}

/**
 * startup/clear の 1 段目で経路に記録したリセット（id）を、このセッションにまだ当てていなければ当てる（startup/clear と同じ:
 * 直前の印を確定または切り離し、seen・injected を空にして表示用の世代を 1 つ進める）。当て済みなら同じオブジェクトを返す。
 * 当てるのは、そのリセットの後の印の発行より前（発行がこれを先に当てる）なので、latest はいつもリセットより前の印。
 */
export function applyPendingReset(s: SessionState, id: string, now: number): SessionState {
  if (s.resetApplied === id) return s;
  return { ...startSession(s, "clear", now), resetApplied: id };
}

/**
 * 発言の世代の記録にある表示のリセット（resetGen）を、まだ当てていなければ当てる（compact と同じ: 印はそのままで、
 * seen・injected を空にして表示用の世代を 1 つ進める）。同じ処理で先に表示の履歴を消していれば（cleared）、値だけを記録する。
 * 当て済みなら同じオブジェクトを返す。
 */
export function applyBoundaryReset(s: SessionState, resetGen: string, now: number, cleared = false): SessionState {
  if (s.boundaryResetApplied === resetGen) return s;
  return { ...(cleared ? s : startSession(s, "compact", now)), boundaryResetApplied: resetGen };
}

/** 人の発言が届いたとき、直前の印を確定または切り離す。 */
export function beginHumanUtterance(s: SessionState, now: number): SessionState {
  if (s.latest === null) return s;
  return { ...detachLatest(s, now), updatedAt: iso(now) };
}

/**
 * 新しい印を発行し、latest にする。同じ印が既にあれば何もしない。o.combo・o.team は発行時の組と所属（決めること 2・8）で、
 * 省いた（undefined の）項目は書かない（3B の形の「欠落」と、所属なし・組なしの null を区別する。Ruling P1）。
 * o.promptGen は発行した発言の世代（Phase 3F。記録できなかった発言では省き、その印では Stop を止めない）。
 */
export function issueTurn(
  s: SessionState, turn: string, utterance: string, skipUsage: boolean, now: number,
  o?: { combo?: string | null; team?: string | null; promptGen?: string },
): SessionState {
  if (s.turns[turn]) return s;
  const t: TurnRecord = {
    turn,
    createdAt: iso(now),
    updatedAt: iso(now),
    utterance,
    displayGen: s.displayGen,
    scenes: [],
    candidates: [],
    matched: {},
    overflow: [],
    searched: false,
    report: null,
    emptyReport: false,
    blocked: false,
    status: "open",
    finalizedAt: null,
    send: "none",
    skipUsage,
    ...(o?.combo !== undefined ? { combo: o.combo } : {}),
    ...(o?.team !== undefined ? { team: o.team } : {}),
    ...(o?.promptGen !== undefined ? { promptGen: o.promptGen } : {}),
  };
  return withTurn(s, t, { latest: turn, updatedAt: iso(now) });
}

/** 付け替えずに一致を求める照合値の項目（決めること 2「付け替えない場合」）。 */
const FIXED_BINDING_KEYS = ["url", "originHash", "agent", "projectId", "principal"] as const;

/**
 * 保存した照合値と今の照合値を比べる（決めること 2）。接続先・起点・agent・project・本人のどれかが違えば mismatch。
 * 所属（teamId）が違えば、先に team が欠けている印（3B の形。送信待ちを含む）すべてに旧い所属を書いてから、所属と鍵の指紋を
 * 付け替え、新しい表示の世代を始める（seen・injected を空にし、displayGen を進める）。明示の team:null は「所属なし」なので変えない。
 * 鍵の指紋だけが違えば、指紋だけを付け替えて表示の履歴を保つ。同じなら同じオブジェクトを返す。結果は 1 回の書き込みで保存する。
 */
export function reconcileBinding(
  s: SessionState, current: SessionBinding, now: number,
):
  | { kind: "same"; state: SessionState }
  | { kind: "key-rotated"; state: SessionState }
  | { kind: "team-changed"; state: SessionState }
  | { kind: "mismatch" } {
  const b = s.binding;
  if (FIXED_BINDING_KEYS.some((k) => b[k] !== current[k])) return { kind: "mismatch" };
  if (b.teamId !== current.teamId) {
    const turns: Record<string, TurnRecord> = {};
    // 欠落（undefined）と null を ?? でまとめない（null は所属なしの意味で、上書きしない）
    for (const [id, t] of Object.entries(s.turns)) turns[id] = t.team === undefined ? { ...t, team: b.teamId } : t;
    return {
      kind: "team-changed",
      state: {
        ...s, binding: { ...b, teamId: current.teamId, keyFingerprint: current.keyFingerprint }, turns,
        seen: [], injected: [], displayGen: s.displayGen + 1, updatedAt: iso(now),
      },
    };
  }
  if (b.keyFingerprint !== current.keyFingerprint) {
    return { kind: "key-rotated", state: { ...s, binding: { ...b, keyFingerprint: current.keyFingerprint }, updatedAt: iso(now) } };
  }
  return { kind: "same", state: s };
}

type FindResult = { state: SessionState; shown: Hit[]; seenCount: number; truncated: boolean; reportRequired: boolean; gen: number };

/** find の成功を反映する。表示する見出し（予算内の未表示分）と報告の要否を返す。 */
export function applyFind(
  s: SessionState,
  turn: string,
  hits: { scene: Hit[]; extra: Hit[] },
  selected: Scene[],
  now: number,
): FindResult {
  const t = s.turns[turn];
  const gen = s.displayGen;
  if (!t || CLOSED_STATUS.has(t.status)) return { state: s, shown: [], seenCount: 0, truncated: false, reportRequired: false, gen };

  // scene → extra の順で ID の重複を除く
  const entries: { hit: Hit; viaScene: boolean }[] = [];
  const have = new Set<string>();
  for (const [list, viaScene] of [[hits.scene, true], [hits.extra, false]] as const) {
    for (const hit of list) {
      if (have.has(hit.id)) continue;
      have.add(hit.id);
      entries.push({ hit, viaScene });
    }
  }
  const seenSet = new Set(s.seen);
  const seenCount = entries.filter((e) => seenSet.has(e.hit.id)).length;

  // 既出は表示せず matched にだけ足す。新規は予算内を表示し、最初の超過以降はすべて overflow。
  const shown: Hit[] = [];
  const overflow: string[] = [];
  const matchedIds: { hit: Hit; viaScene: boolean }[] = [];
  let used = 0;
  let over = false;
  for (const e of entries) {
    if (seenSet.has(e.hit.id)) {
      matchedIds.push(e);
      continue;
    }
    if (!over) {
      const b = headlineLineBytes(e.hit);
      if (used + b <= DISPLAY_BUDGET) {
        used += b;
        shown.push(e.hit);
        matchedIds.push(e);
        continue;
      }
      over = true;
    }
    overflow.push(e.hit.id);
  }

  const matched: Record<string, MatchScene[]> = { ...t.matched };
  const candidates = [...t.candidates];
  for (const { hit, viaScene } of matchedIds) {
    let add: MatchScene[];
    if (!viaScene) add = ["extra"];
    else if (hit.scenes.length === 0) add = ["none"];
    else {
      const inter = hit.scenes.filter((x) => selected.includes(x));
      add = inter.length ? inter : ["extra"];
    }
    const merged = [...(matched[hit.id] ?? [])];
    for (const m of add) if (!merged.includes(m)) merged.push(m);
    // 通常の場面（none・extra 以外）に一致したときだけ extra を除く（events.md の matched の規則）
    matched[hit.id] = merged.some((m) => m !== "extra" && m !== "none") ? merged.filter((m) => m !== "extra") : merged;
    if (!candidates.includes(hit.id)) candidates.push(hit.id);
  }

  const scenes = SCENES.filter((x) => t.scenes.includes(x) || selected.includes(x)) as Scene[];
  const hasCandidates = candidates.length > 0;
  const next: TurnRecord = {
    ...t,
    updatedAt: iso(now),
    scenes,
    candidates,
    matched,
    overflow,
    searched: true,
    report: hasCandidates ? null : t.report,
    emptyReport: !hasCandidates,
    status: hasCandidates ? "open" : "exempt",
  };
  return {
    state: withTurn(s, next, { updatedAt: iso(now) }),
    shown,
    seenCount,
    truncated: overflow.length > 0,
    reportRequired: hasCandidates,
    gen,
  };
}

/** find の失敗を反映する。初回で候補も報告も無ければ免除。それ以外は状態を保ち、残る報告の要否を返す。null は不明。 */
export function applyFindFailure(s: SessionState, turn: string, now: number): { state: SessionState; reportRequired: boolean | null } {
  const t = s.turns[turn];
  if (!t || CLOSED_STATUS.has(t.status)) return { state: s, reportRequired: null };
  if (t.status === "exempt") return { state: s, reportRequired: false };
  if (t.candidates.length > 0) return { state: s, reportRequired: t.report === null };
  if (t.report) return { state: s, reportRequired: false };
  return { state: withTurn(s, { ...t, status: "exempt", updatedAt: iso(now) }, { updatedAt: iso(now) }), reportRequired: false };
}

type ReportError = "UNKNOWN_ID" | "OVERLAP" | "UNCOVERED" | "CLOSED" | "NOT_SEARCHED";

/**
 * 利用報告を検査して記録する。確定前なら再提出で置き換える。
 * 空報告の印（検索後で候補なし）も未確定なので受け、報告ありの未確定の印（open）にする。
 * none だけの印は検索前（NOT_SEARCHED）、失敗による免除は CLOSED のまま。
 */
export function applyReport(
  s: SessionState,
  turn: string,
  r: Omit<TurnReport, "at">,
  now: number,
): { state: SessionState } | { error: ReportError } {
  const t = s.turns[turn];
  if (!t || (t.status !== "open" && !emptyReported(t))) return { error: "CLOSED" };
  if (!t.searched) return { error: "NOT_SEARCHED" };
  const cand = new Set(t.candidates);
  const seen = new Set(s.seen);
  const unread = r.unread === "rest" ? [] : r.unread;
  // use/skip は過去の発言で提示済みの ID も使える。unread は今回の候補だけ。
  if ([...r.use, ...r.skip].some((id) => !cand.has(id) && !seen.has(id)) || unread.some((id) => !cand.has(id))) return { error: "UNKNOWN_ID" };
  const listed = [...r.use, ...r.skip, ...unread];
  if (new Set(listed).size !== listed.length) return { error: "OVERLAP" };
  if (r.unread !== "rest" && t.candidates.some((id) => !listed.includes(id))) return { error: "UNCOVERED" };
  const report: TurnReport = { use: [...r.use], skip: [...r.skip], unread: r.unread === "rest" ? "rest" : [...r.unread], at: iso(now) };
  const next: TurnRecord = { ...t, status: "open", emptyReport: false, report, updatedAt: iso(now) };
  return { state: withTurn(s, next, { updatedAt: iso(now) }) };
}

/** 検索のない発言の明示（none）。候補が無ければ空報告を記録して免除にする。 */
export function applyNone(
  s: SessionState,
  turn: string,
  now: number,
): { state: SessionState; recorded: boolean; reportRequired: boolean } | { error: "CLOSED" } {
  const t = s.turns[turn];
  if (!t || CLOSED_STATUS.has(t.status)) return { error: "CLOSED" };
  if (t.candidates.length > 0) return { state: s, recorded: false, reportRequired: t.report === null };
  if (emptyReported(t)) return { state: s, recorded: false, reportRequired: false };
  // 空報告の印に受けた use/skip の報告は保つ（空報告に戻すと、今回は何も記録していないのに recorded:true を返してしまう）
  if (t.report) return { state: s, recorded: false, reportRequired: false };
  const next: TurnRecord = { ...t, emptyReport: true, status: "exempt", updatedAt: iso(now) };
  return { state: withTurn(s, next, { updatedAt: iso(now) }), recorded: true, reportRequired: false };
}

/** 見出しの出力が成功したことを反映する。表示時の世代が今と違えば何もしない。 */
export function commitShown(s: SessionState, turn: string, ids: string[], gen: number): SessionState {
  void turn;
  if (gen !== s.displayGen) return s;
  const add = ids.filter((id, i) => !s.seen.includes(id) && ids.indexOf(id) === i);
  if (add.length === 0) return s;
  return { ...s, seen: [...s.seen, ...add] };
}

/**
 * Stop。経路の最終の印と latest が一致するときだけ、確定または一度だけの block を行う。失敗による免除の印は latest から外すだけ。
 * block するのは、Claude が見た印（案内を出せた shown か、検索した searched）で、発行した発言の世代が今の世代（a.promptGen）と
 * 同じときだけ。どちらかを確かめられなければ block せず missing で確定する。どちらでもない印は利用報告も送らない（send:"none"）。
 */
export function onStop(
  s: SessionState,
  a: { canBlock: boolean; turnCommands: boolean; utteranceOk: boolean; routeStopTurn: string | null; promptGen: string | null },
  now: number,
): { state: SessionState; block?: { turn: string; reason: "find" | "report" } } {
  if (!a.utteranceOk || s.latest === null || a.routeStopTurn !== s.latest) return { state: s };
  const t = s.turns[s.latest];
  // 期限切れの印（巡回の前）では止めず、確定・送信予約もしない。破棄と件数の記録は巡回が行う
  if (!t || turnExpired(t, now)) return { state: s };
  if (hasReport(t)) return { state: { ...finalize(s, t, now, "report"), latest: null } };
  // 失敗による免除は確定も block もしないが、最新の印からは外す。通信中だった find の成功で後から開き直っても、
  // 終わった発言の印を次の Stop の対象に戻さない（Astra 指摘 7・判断 1）
  if (t.status === "exempt") return { state: { ...s, latest: null } };
  if (t.status !== "open") return { state: s };
  const seen = t.shown === true || t.searched;
  const current = t.promptGen !== undefined && t.promptGen === a.promptGen;
  if (a.canBlock && a.turnCommands && seen && current && !t.blocked) {
    const blocked: TurnRecord = { ...t, blocked: true };
    return { state: withTurn(s, blocked, {}), block: { turn: t.turn, reason: t.searched ? "report" : "find" } };
  }
  const closed = finalize(s, t, now, "missing");
  const state = seen || t.skipUsage ? closed : withTurn(closed, { ...closed.turns[t.turn], send: "none" }, {});
  return { state: { ...state, latest: null } };
}

/** 巡回。8 日以上の印を消し、24 時間を超えて未確定の印を確定する。更新日時は延ばさない。 */
export function sweep(s: SessionState, now: number, expireOnly = false): { state: SessionState; interrupted: number; expired: number } {
  let st = s;
  let interrupted = 0;
  let expired = 0;
  for (const t of Object.values(s.turns)) {
    const age = now - Date.parse(t.updatedAt);
    if (turnExpired(t, now)) {
      const { [t.turn]: _drop, ...rest } = st.turns;
      st = { ...st, turns: rest, latest: st.latest === t.turn ? null : st.latest };
      expired++;
    } else if (!expireOnly && (t.status === "open" || emptyReported(t)) && age > DELAY_MS) {
      const reported = hasReport(t);
      st = finalize(st, t, now, reported ? "report" : "interrupted");
      if (st.latest === t.turn) st = { ...st, latest: null };
      if (!reported) interrupted++;
    }
  }
  return { state: st, interrupted, expired };
}

/** 同一の発行（sessionRef・turn・createdAt・utterance がすべて一致する印）。無ければ null。 */
export function sameIssue(s: SessionState, r: IssuedRef): TurnRecord | null {
  if (s.sessionRef !== r.sessionRef) return null;
  const t = s.turns[r.turn];
  return t && t.turn === r.turn && t.createdAt === r.createdAt && t.utterance === r.utterance ? t : null;
}

/**
 * 案内を出力できた発行に shown を付ける。違う発行・付いている印なら同じオブジェクトを返す。
 * 確定済みの印にも付け、状態も updatedAt（印・セッション）も変えない（保管期限を延ばさない）。
 */
export function confirmGuidance(s: SessionState, r: IssuedRef): SessionState {
  const t = sameIssue(s, r);
  if (!t || t.shown) return s;
  return withTurn(s, { ...t, shown: true }, {});
}

/** 印の予約を足す。 */
export function reserveTurn(p: PrincipalTurns, turn: string, sessionRef: string, now: number): PrincipalTurns {
  return { ...p, reserved: { ...p.reserved, [turn]: { sessionRef, at: iso(now) } } };
}

/** 予約 1 件を外してよいときだけ外す（持ち主が同じで、セッションが無いか印が無い。読めないときは外さない）。 */
export function pruneReservation(
  p: PrincipalTurns,
  turn: string,
  owner: { ref: string; state: "absent" | "unreadable" | { turns: ReadonlySet<string> } },
): PrincipalTurns {
  const r = p.reserved[turn];
  if (!r || r.sessionRef !== owner.ref || owner.state === "unreadable") return p;
  if (owner.state !== "absent" && owner.state.turns.has(turn)) return p;
  const { [turn]: _drop, ...rest } = p.reserved;
  return { ...p, reserved: rest };
}
