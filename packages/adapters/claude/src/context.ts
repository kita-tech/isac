// /context の要求と応答（Phase 3C 決めること 11・14、Global Constraints「通信の値」「応答の互換」）。
// POST /context/{project_id} を送り口（transport）で直接送り、parseContext で検証する。summary の POST が 405 のときだけ、
// 互換 GET を 1 回送る（全項目込みの URL が 2,048 バイト以下のときだけ。owner は入れない）。
// 要求のヘッダーは accept と（POST の）content-type、鍵があるときだけ X-API-Key。X-Team-Id は送らない。
import type { ContextResult } from "../../../runtime/src/turn/handle";
import type { ContextItem, SessionBinding, Todo } from "../../../runtime/src/turn/model";
import type { Identity } from "../../../runtime/src/turn/turnops";
import type { HookConfig } from "./config";
import {
  CONNECT_TIMEOUT_MS, health, ownerFor, resolveIdentity, toBinding, type IdentityStore, type ResolveResult,
} from "./identity";
import { isTransportError } from "./transport";

/** 検索語の上限（マスクした後のコードポイント数）。 */
export const QUERY_MAX_CODEPOINTS = 20_000;
/** exclude_ids に入れる件数の上限（injected の新しい方から）。 */
export const EXCLUDE_IDS_MAX = 500;
/** 互換 GET の URL の上限（UTF-8 のバイト数。ちょうどは送る）。 */
export const COMPAT_URL_MAX_BYTES = 2_048;
/** 時間の配分（決めること 10）: index の /context は min(3,000, 残り − 600)、summary は 残り − 600、互換 GET は 残り − 300。 */
export const INDEX_CONTEXT_MAX_MS = 3_000;
export const CONTEXT_RESERVE_MS = 600;
export const COMPAT_RESERVE_MS = 300;

const LAYERS = ["global_knowledge", "team_knowledge", "project_decisions", "project_recent"] as const;

/** マスクした後の検索語の先頭 20,000 コードポイント（サロゲートを分けない）。 */
function cutQuery(q: string): string {
  const cps = Array.from(q);
  return cps.length > QUERY_MAX_CODEPOINTS ? cps.slice(0, QUERY_MAX_CODEPOINTS).join("") : q;
}

/** injected（古い順）の新しい方から 500 件。 */
function excludeOf(injected: string[]): string[] {
  return injected.length > EXCLUDE_IDS_MAX ? injected.slice(injected.length - EXCLUDE_IDS_MAX) : [...injected];
}

/**
 * POST /context の本文。query はマスクした後の値を渡す（ここで先頭 20,000 コードポイントに切る）。
 * exclude_ids は空なら送らない。record_access:false は index だけ。owner は null なら送らない。
 */
export function contextBody(o: {
  query: string; maxTokens: number; sessionId: string; owner: string | null; injected: string[]; mode: "index" | "summary";
}): Record<string, unknown> {
  const body: Record<string, unknown> = { query: cutQuery(o.query), max_tokens: o.maxTokens, session_id: o.sessionId };
  const ex = excludeOf(o.injected);
  if (ex.length > 0) body.exclude_ids = ex;
  if (o.mode === "index") body.record_access = false;
  if (o.owner !== null) body.owner = o.owner;
  return body;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

/** compat のときだけ、項目の欠落を null で補う（型が違えば undefined = 不正）。 */
function optField(r: Record<string, unknown>, k: string, compat: boolean): string | null | undefined {
  if (!(k in r)) return compat ? null : undefined;
  const v = r[k];
  return isStrOrNull(v) ? v : undefined;
}

/**
 * /context の応答を検証する。4 層と my_todos は配列、行は id・content（文字列）・headline・review_flag（文字列か null）。
 * 互換 GET（compat）だけ、旧版（00cc84f）の省略を補う: my_todos が無ければ空、行の headline・review_flag が無ければ null。
 * 要確認の ID は 4 層の review_flag:"needs_review" を重複なく数える（my_todos は数えない）。memories は 4 層の順で、同じ ID は最初の 1 件。
 */
export function parseContext(j: unknown, o: { compat: boolean }): ContextResult {
  const invalid: ContextResult = { kind: "invalid" };
  if (!isRec(j) || typeof j.total_tokens !== "number") return invalid;
  const memories: ContextItem[] = [];
  const seen = new Set<string>();
  const review = new Set<string>();
  for (const name of LAYERS) {
    const rows = j[name];
    if (!Array.isArray(rows)) return invalid;
    for (const r of rows) {
      if (!isRec(r) || typeof r.id !== "string" || typeof r.content !== "string") return invalid;
      const headline = optField(r, "headline", o.compat);
      const flag = optField(r, "review_flag", o.compat);
      if (headline === undefined || flag === undefined) return invalid;
      if (flag === "needs_review") review.add(r.id);
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      memories.push({ id: r.id, content: r.content, headline, review_flag: flag });
    }
  }
  let todoRows: unknown = j.my_todos;
  if (todoRows === undefined && o.compat) todoRows = [];
  if (!Array.isArray(todoRows)) return invalid;
  const todos: Todo[] = [];
  for (const r of todoRows) {
    if (!isRec(r) || typeof r.id !== "string" || typeof r.content !== "string") return invalid;
    const flag = optField(r, "review_flag", o.compat);
    if (flag === undefined) return invalid;
    todos.push({ id: r.id, content: r.content, review_flag: flag });
  }
  return { kind: "ok", todos, reviewIds: [...review], memories };
}

/**
 * 互換 GET の絶対 URL。引数は query（マスク後、先頭 20,000 コードポイント）・max_tokens・session_id・exclude_ids（カンマ区切り。空なら無し）。
 * owner は入れない。全項目込みで UTF-8 が 2,048 バイトを超えれば null（送らない）。
 */
export function compatUrl(
  baseUrl: string, projectId: string, q: { query: string; maxTokens: number; sessionId: string; exclude: string[] },
): string | null {
  const parts = [
    `query=${encodeURIComponent(cutQuery(q.query))}`,
    `max_tokens=${encodeURIComponent(String(q.maxTokens))}`,
    `session_id=${encodeURIComponent(q.sessionId)}`,
  ];
  const ex = excludeOf(q.exclude);
  if (ex.length > 0) parts.push(`exclude_ids=${encodeURIComponent(ex.join(","))}`);
  const url = `${baseUrl}/context/${encodeURIComponent(projectId)}?${parts.join("&")}`;
  return Buffer.byteLength(url, "utf8") <= COMPAT_URL_MAX_BYTES ? url : null;
}

/** 1 回の /context の要求の結果（connected: 接続を確立した、responded: HTTP の応答を得た）。 */
type Sent = { result: ContextResult; connected: boolean; responded: boolean; connectFailed: boolean };

async function sendContext(
  fetchFn: typeof fetch, url: string, init: { method: "GET" | "POST"; apiKey: string | null; body?: unknown },
  deadline: number, clock: () => number, compat: boolean,
): Promise<Sent> {
  const ms = deadline - clock();
  // 接続の確立に 1,000 ms 以上を割り当てた要求で、接続の前に中断されたら接続の失敗に数える（identity.ts の connectFailed と同じ）
  const full = ms >= CONNECT_TIMEOUT_MS;
  if (ms <= 0) return { result: { kind: "timeout", reachable: false }, connected: false, responded: false, connectFailed: false };
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.apiKey !== null) headers["X-API-Key"] = init.apiKey;
  const req: RequestInit = { method: init.method, headers, signal: AbortSignal.timeout(ms), redirect: "error" };
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    req.body = JSON.stringify(init.body);
  }
  let res: Response;
  let text = "";
  try {
    res = await fetchFn(url, req);
    if (res.status === 200) text = await res.text();
  } catch (e) {
    if (isTransportError(e)) {
      if (e.phase === "connect") {
        return { result: { kind: "unreachable" }, connected: false, responded: false, connectFailed: e.reason !== "aborted" || full };
      }
      if (e.reason === "redirect" || e.reason === "INVALID_RESPONSE") return { result: { kind: "invalid" }, connected: true, responded: true, connectFailed: false };
      // 接続した後の時間切れ・切断。到達したかは呼び出し元が決める
      return { result: { kind: "timeout", reachable: false }, connected: true, responded: false, connectFailed: false };
    }
    return { result: { kind: "unreachable" }, connected: false, responded: false, connectFailed: false };
  }
  if (res.status !== 200) return { result: { kind: "http", status: res.status }, connected: true, responded: true, connectFailed: false };
  let j: unknown;
  try { j = JSON.parse(text); } catch { return { result: { kind: "invalid" }, connected: true, responded: true, connectFailed: false }; }
  return { result: parseContext(j, { compat }), connected: true, responded: true, connectFailed: false };
}

/** 通信の診断（理由と件数だけ）。 */
export type CommDiag = (d: { op: "context" | "identity"; reason: "REVOKE_FAILED" | "OFFLINE" | "IDENTITY_UNKNOWN"; count: 1 }) => void;

export type CommOptions = {
  cfg: HookConfig;
  store: IdentityStore;
  /** 送り口（createTransport）。試験では偽の fetch */
  fetch: typeof fetch;
  allowed?(): boolean;
  /** Hook の session_id（/context の session_id） */
  sessionId: string;
  /** 状態に残す時計 */
  now(): number;
  /** 期限の時計 */
  clock(): number;
  /** 呼び出しの全体の期限 */
  deadline: number;
  /** 起点を作業場所にした git config user.email（無ければ null） */
  gitEmail(): Promise<string | null>;
  /** 設定と、キャッシュの世代・本人・所属が、本人を決めたとき（start）のままか（HTTP 0 回。handle の ctx.stillValid と同じ判定） */
  stillValid(start: { gen: string; identity: Identity }): boolean;
  diag?: CommDiag;
};

/**
 * 1 回の Hook の呼び出しの通信（handle の ports の binding・context・compatGet）。
 * - binding: 1 回目は resolveIdentity（新しいキャッシュか /me・/health）。2 回目以降は HTTP 0 回で、設定とキャッシュの世代・本人・所属が
 *   1 回目と同じときだけ同じ照合値を返す（違う・分からなければ "unknown"）。
 * - context: POST /context。送る直前に 2 回目の照合値と同じ条件を見て、変わっていれば送らない。接続の確立に失敗 → unreachable（通信失敗を残す）。接続した後の時間切れは、同じ呼び出しで応答を
 *   得ていれば reachable:true、得ていなければ index に限り /health を 1 回（残り時間と 500 ms の短い方）呼んで決める。
 *   401 / 403 は本人のキャッシュを無効にし、以後の通信をしない（無効化を記録できなければ aborted）。
 * - compatGet: summary の POST が 405 だったときだけ 1 回。送る前に 2 回目の照合値と同じ条件を見て、変わっていれば送らない
 *   （新しい接続先にも送り直さない）。
 */
export function createCommPorts(o: CommOptions): {
  binding(): Promise<SessionBinding | "unknown" | "denied">;
  context(mode: "index" | "summary", query: string, excludeIds?: string[]): Promise<ContextResult>;
  compatGet(query: string, excludeIds?: string[]): Promise<ContextResult>;
  /** 通信の状態（試験・Adapter の診断用）。aborted は無効化を記録できず利用を中止したとき */
  readonly state: { responded: boolean; stopped: boolean; aborted: boolean; first: ResolveResult | null };
} {
  const state = { responded: false, stopped: false, aborted: false, first: null as ResolveResult | null };
  let start: { gen: string; identity: Identity } | null = null;
  let lastPost: { mode: "index" | "summary"; status: number } | null = null;
  const note = (op: "context" | "identity", reason: "REVOKE_FAILED" | "OFFLINE" | "IDENTITY_UNKNOWN") => {
    try { o.diag?.({ op, reason, count: 1 }); } catch { /* 診断の失敗は無視 */ }
  };

  async function revoke(): Promise<void> {
    state.stopped = true;
    let r: "revoked" | "failed";
    try { r = await o.store.revoke(); } catch { r = "failed"; }
    if (r === "failed") {
      state.aborted = true;
      note("context", "REVOKE_FAILED");
    }
  }

  async function binding(): Promise<SessionBinding | "unknown" | "denied"> {
    if (state.stopped) return state.aborted ? "unknown" : "denied";
    if (start === null) {
      const r = await resolveIdentity(o.store, o.cfg, { now: o.now, clock: o.clock, deadline: o.deadline, fetch: o.fetch, allowed: o.allowed });
      state.first = r;
      if (r.kind === "auth") {
        state.stopped = true;
        return "denied";
      }
      if (r.kind === "unknown") {
        if (r.reason === "revoke-failed") {
          state.stopped = true;
          state.aborted = true;
          note("identity", "REVOKE_FAILED");
        } else if (r.reason === "offline") {
          note("identity", "OFFLINE");
        }
        return "unknown";
      }
      if (r.fetched) state.responded = true;
      start = { gen: r.gen, identity: r.identity };
      return toBinding(o.cfg, r.identity);
    }
    // 2 回目以降: HTTP 0 回
    return o.stillValid(start) ? toBinding(o.cfg, start.identity) : "unknown";
  }

  async function context(mode: "index" | "summary", query: string, excludeIds: string[] = []): Promise<ContextResult> {
    if (state.stopped || start === null) return { kind: "unreachable" };
    // 接続の失敗を残している間は、Hook の自動の通信をしない（新しいキャッシュで /me を省いた発言でも）
    if (o.store.offline(o.now())) {
      note("context", "OFFLINE");
      return { kind: "unreachable" };
    }
    const owner = await ownerFor(start.identity, o.gitEmail);
    const body = contextBody({ query, maxTokens: o.cfg.maxTokens, sessionId: o.sessionId, owner, injected: excludeIds, mode });
    const url = `${o.cfg.baseUrl}/context/${encodeURIComponent(o.cfg.projectId)}`;
    // 時間の配分（決めること 10）。index は短い /health を呼ぶ残りを残す
    const until = mode === "index"
      ? Math.min(o.clock() + INDEX_CONTEXT_MAX_MS, o.deadline - CONTEXT_RESERVE_MS)
      : o.deadline - CONTEXT_RESERVE_MS;
    // 状態表示・マスクなどの間に設定・本人・所属が変わっていれば送らない
    if (!o.stillValid(start)) return { kind: "unreachable" };
    const s = await sendContext(o.fetch, url, { method: "POST", apiKey: o.cfg.apiKey, body }, until, o.clock, false);
    lastPost = s.result.kind === "http" ? { mode, status: s.result.status } : { mode, status: 0 };
    if (o.allowed?.() === false) return { kind: "unreachable" };
    if (s.connectFailed) o.store.markOffline(o.now());
    if (s.responded) {
      state.responded = true;
      o.store.clearOffline();
    }
    const res = s.result;
    if (res.kind === "http" && (res.status === 401 || res.status === 403)) {
      await revoke();
      return { kind: "http", status: res.status };
    }
    if (res.kind === "timeout" && s.connected) {
      if (state.responded) return { kind: "timeout", reachable: true };
      if (mode !== "index") return { kind: "timeout", reachable: false };
      // キャッシュで /me を省き、まだ応答を得ていない: 短い /health を 1 回だけ
      const h = await health(o.fetch, o.cfg.baseUrl, o.deadline, o.clock);
      if (h.kind === "ok") {
        state.responded = true;
        return { kind: "timeout", reachable: true };
      }
      return { kind: "timeout", reachable: false };
    }
    return res;
  }

  async function compatGet(query: string, excludeIds: string[] = []): Promise<ContextResult> {
    // summary の POST が 405 のときだけ
    if (state.stopped || start === null || lastPost === null || lastPost.mode !== "summary" || lastPost.status !== 405) {
      return { kind: "unreachable" };
    }
    lastPost = null;
    if (!o.stillValid(start)) return { kind: "unreachable" };
    const url = compatUrl(o.cfg.baseUrl, o.cfg.projectId, { query, maxTokens: o.cfg.maxTokens, sessionId: o.sessionId, exclude: excludeIds });
    if (url === null) return { kind: "invalid" };
    const s = await sendContext(o.fetch, url, { method: "GET", apiKey: o.cfg.apiKey }, o.deadline - COMPAT_RESERVE_MS, o.clock, true);
    if (o.allowed?.() === false) return { kind: "unreachable" };
    if (s.connectFailed) o.store.markOffline(o.now());
    if (s.responded) {
      state.responded = true;
      o.store.clearOffline();
    }
    const res = s.result;
    if (res.kind === "http" && (res.status === 401 || res.status === 403)) {
      await revoke();
      return { kind: "http", status: res.status };
    }
    return res;
  }

  return { binding, context, compatGet, state };
}
