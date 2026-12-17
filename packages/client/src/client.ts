import { IsacError } from "./errors";

export type Hit = { id: string; headline: string; review_flag: string | null; scenes: string[] };
export type MemoryRow = {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  headline: string | null;
  revision: number;
  review_flag: string | null;
  deprecated: boolean;
  provisional: boolean;
};
/** POST /store に送る本文。metadata は Runtime が生成する isac_origin だけ（IF-03）。 */
export type StoreBody = {
  type: string;
  content: string;
  headline: string;
  category: string;
  tags: string[];
  scenes: string[];
  scope: "project";
  scope_id: string;
  source: string;
  metadata: { isac_origin: { v: 1; agent: string; method: "explicit" } };
};
/** 編集の記録（POST /store）。Runtime の buildEditRecord だけが作る。公開の save の入力にはしない。 */
export type EditStoreBody = {
  content: string;
  headline: string;
  type: "work";
  importance: 0.3;
  scope: "project";
  scope_id: string;
  category: string;
  tags: [string, ...string[]];
  scenes: ["build"];
  source: "hook:post-edit";
  session_id: string;
  metadata: {
    file: string;
    filename: string;
    extension: string;
    directory: string;
    action: "edit";
    user: string;
    team_id: string;
  };
};
export type StoreResult = { id: string; created: boolean; revision: number; warnings: string[] };
/** POST /usage/report に送る 1 発言。Runtime の buildUsageRequests だけが作る。 */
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
export type UsageResult = { turn: string; session_id: string; result: "accepted" | "rejected" };

export type Client = {
  /** session_id はターン付きの find だけが付ける（照合済みの値）。 */
  find(projectId: string, body: { scenes: string[]; query: string; extra: number; session_id?: string }): Promise<{ scene: Hit[]; extra: Hit[] }>;
  /** 単発の read。session_id は返さない。 */
  read(id: string): Promise<MemoryRow>;
  /** ターン付きの read。?turn= を付け、応答の session_id を残す（欠けていれば null）。 */
  readTurn(id: string, turn: string): Promise<MemoryRow & { session_id: string | null }>;
  store(body: StoreBody): Promise<StoreResult>;
  /** 編集の記録を保存する。応答と失敗の扱いは store と同じ。 */
  storeEdit(body: EditStoreBody): Promise<StoreResult>;
  /** 利用報告を送る。422（大きすぎる要求など）だけを unprocessable にし、ほかの失敗は IsacError。 */
  reportUsage(body: { turns: UsageTurnBody[] }): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" }>;
  /** is_shared_admin_key が無い版は null（不明。Phase 3C 決めること 11）。 */
  me(): Promise<{ user_id: string; team_id: string | null; is_shared_admin_key: boolean | null }>;
};

export type ClientOptions = {
  baseUrl: string;
  apiKey: string | null;
  fetch: typeof fetch;
  /** 期限（epoch ms） */
  deadline: number;
  now: () => number;
  actor: string;
};

const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

/** 通信の失敗が「リクエストを送る前」のものかを cause.code / code で見分ける。 */
function notSent(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const c = e?.cause?.code ?? e?.code;
  return typeof c === "string" && NOT_SENT.has(c);
}

/** 接続先・鍵・期限を束ねた HTTP クライアントを作る。メッセージに本文・鍵・クエリは入れない。 */
export function createClient(opts: ClientOptions): Client {
  async function call<T>(
    write: boolean,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    parse: (j: unknown) => T | null,
    /** 指定すると、422 は例外にせずこの値を返す。 */
    unprocessable?: T,
  ): Promise<T> {
    const badBody = () =>
      new IsacError(write ? "WRITE_UNKNOWN" : "INVALID_RESPONSE", "invalid response from memory service");
    const remaining = opts.deadline - opts.now();
    if (remaining <= 0) throw new IsacError("UNAVAILABLE", "deadline exceeded before sending");
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.apiKey) headers["X-API-Key"] = opts.apiKey;
    if (write) headers["X-ISAC-Actor"] = opts.actor;
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(remaining), redirect: "error" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    let text: string;
    try {
      res = await opts.fetch(opts.baseUrl + path, init);
      text = res.status >= 200 && res.status < 300 ? await res.text() : "";
    } catch (err) {
      if ((err as { reason?: string } | null)?.reason === "INVALID_RESPONSE") throw badBody();
      if (notSent(err)) throw new IsacError("UNAVAILABLE", "memory service unreachable");
      // redirect:"error" の fetch は 3xx を返さず TypeError（cause.message が "unexpected redirect"）を投げる。
      if ((err as { cause?: { message?: unknown } } | null)?.cause?.message === "unexpected redirect") throw badBody();
      const timeout = (err as { name?: string } | null)?.name === "TimeoutError" || (err as { name?: string } | null)?.name === "AbortError";
      throw new IsacError(write ? "WRITE_UNKNOWN" : "UNAVAILABLE", timeout ? "deadline exceeded" : "request failed");
    }
    const s = res.status;
    if (s >= 200 && s < 300) {
      let j: unknown;
      try {
        j = JSON.parse(text);
      } catch {
        throw badBody();
      }
      const out = parse(j);
      if (out === null) throw badBody();
      return out;
    }
    if (s === 422 && unprocessable !== undefined) return unprocessable;
    if (s === 401) throw new IsacError("AUTH", "authentication failed (401)");
    if (s === 403) throw new IsacError("DENIED", "access denied (403)");
    if (s === 404) throw new IsacError("NOT_FOUND", "not found (404)");
    if (s === 409) throw new IsacError("CONFLICT", "conflict (409)");
    if (s === 429) throw new IsacError("RATE_LIMITED", "rate limited (429)");
    if (s >= 400 && s < 500) throw new IsacError("INVALID_INPUT", `request rejected (${s})`);
    if (s >= 500) throw new IsacError(write ? "WRITE_UNKNOWN" : "UNAVAILABLE", `memory service error (${s})`);
    throw badBody();
  }

  function parseHit(v: unknown): Hit | null {
    if (!isRec(v) || !isStr(v.id) || !isStr(v.headline) || !isStrOrNull(v.review_flag) || !isStrArr(v.scenes)) return null;
    return { id: v.id, headline: v.headline, review_flag: v.review_flag, scenes: v.scenes };
  }
  function parseHits(v: unknown): Hit[] | null {
    if (!Array.isArray(v)) return null;
    const out: Hit[] = [];
    for (const x of v) {
      const h = parseHit(x);
      if (!h) return null;
      out.push(h);
    }
    return out;
  }

  function parseRow(j: unknown): MemoryRow | null {
    if (!isRec(j)) return null;
    if (
      !isStr(j.id) || !isStr(j.scope) || !isStrOrNull(j.scope_id) || !isStr(j.type) || !isStr(j.content) ||
      !isStrOrNull(j.headline) || !Number.isInteger(j.revision) || !isStrOrNull(j.review_flag) ||
      typeof j.deprecated !== "boolean" || typeof j.provisional !== "boolean"
    ) return null;
    return {
      id: j.id, scope: j.scope, scope_id: j.scope_id, type: j.type, content: j.content,
      headline: j.headline, revision: j.revision as number, review_flag: j.review_flag,
      deprecated: j.deprecated, provisional: j.provisional,
    };
  }

  function parseStore(j: unknown): StoreResult | null {
    if (!isRec(j) || !isStr(j.id) || typeof j.created !== "boolean") return null;
    if (!Number.isInteger(j.revision) || (j.revision as number) < 1) return null;
    if (!isStrArr(j.warnings)) return null;
    return { id: j.id, created: j.created, revision: j.revision as number, warnings: j.warnings };
  }

  function parseUsageResults(j: unknown): { kind: "ok"; results: UsageResult[] } | null {
    if (!isRec(j) || !Array.isArray(j.results)) return null;
    const results: UsageResult[] = [];
    for (const r of j.results) {
      if (!isRec(r) || !isStr(r.turn) || !isStr(r.session_id) || (r.result !== "accepted" && r.result !== "rejected")) return null;
      results.push({ turn: r.turn, session_id: r.session_id, result: r.result });
    }
    return { kind: "ok", results };
  }

  return {
    find: (projectId, body) =>
      call(false, "POST", `/context/${encodeURIComponent(projectId)}/find`, body, (j) => {
        if (!isRec(j)) return null;
        const scene = parseHits(j.scene);
        const extra = parseHits(j.extra);
        return scene && extra ? { scene, extra } : null;
      }),
    read: (id) => call(false, "GET", `/memory/${encodeURIComponent(id)}`, undefined, parseRow),
    readTurn: (id, turn) =>
      call(false, "GET", `/memory/${encodeURIComponent(id)}?turn=${encodeURIComponent(turn)}`, undefined, (j) => {
        const row = parseRow(j);
        if (row === null || !isRec(j)) return null;
        const sid = j.session_id ?? null;
        if (!isStrOrNull(sid)) return null;
        return { ...row, session_id: sid };
      }),
    store: (body) => call(true, "POST", "/store", body, parseStore),
    storeEdit: (body) => call(true, "POST", "/store", body, parseStore),
    reportUsage: (body) =>
      call<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" }>(
        true, "POST", "/usage/report", body, parseUsageResults, { kind: "unprocessable" },
      ),
    me: () =>
      call(false, "GET", "/me", undefined, (j) => {
        if (!isRec(j) || !isStr(j.user_id) || !isStrOrNull(j.team_id ?? null)) return null;
        // 共有の管理者キーか。無い版は null（false と決め打ちしない）。真偽値でも null でもなければ不正
        const shared = j.is_shared_admin_key ?? null;
        if (shared !== null && typeof shared !== "boolean") return null;
        return { user_id: j.user_id, team_id: (j.team_id ?? null) as string | null, is_shared_admin_key: shared };
      }),
  };
}
