// 試験用の偽の Memory Service（fetch と同じ形。本物のサービスには接続しない）。
// 現行の形（POST /context・/me・/health）と旧版 00cc84f の形（/me が無い = 404、POST /context が無い = 405、GET /context は
// global_knowledge・team_knowledge・project_decisions・project_recent・total_tokens だけで行に headline・review_flag が無い）を返す。
// my_todos は Memory Service の myTodosFilter と同じ規則（個人の鍵は本人が作ったか本人が持ち主、特定できなければ送った owner。
// owner を送らなければ my_todos は空）。要求の method・path・URL・ヘッダー・本文を記録する。
// 送り口の失敗（接続できない・応答しない）は transport.ts と同じ TransportError の形で投げる。

/** 鍵の持ち主。shared は共有の管理者キー。 */
export type StubUser = { userId: string; teamId: string | null; shared: boolean };
export type StubTodo = { id: string; content: string; createdBy: string | null; owner: string | null; reviewFlag?: string | null };
export type StubRow = { id: string; content: string; headline?: unknown; review_flag?: unknown; [k: string]: unknown };
export type StubRequest = {
  method: string; path: string; url: string; headers: Record<string, string>; body: unknown; at: number;
};
/**
 * 要求ごとの振る舞い。
 * - Response を返せばそのまま返す
 * - connect-fail: 接続の確立に失敗（phase:connect）
 * - hang: 接続はしたが応答しない（signal の中断で phase:response）
 * - hang-connect: 接続が確立しない（signal の中断で phase:connect）
 * - delay: ms 待ってから既定の応答（待つ間の中断は phase:response）
 * - gate: 渡した Promise が解けてから then の応答（無ければ既定の応答。並行の試験で順序を決める）
 */
export type StubAction =
  | Response
  | { kind: "connect-fail" }
  | { kind: "hang" }
  | { kind: "hang-connect" }
  | { kind: "delay"; ms: number }
  | { kind: "gate"; wait: Promise<unknown>; then?: () => Response };

export type StubOptions = {
  version?: "current" | "old";
  authRequired?: boolean;
  keys?: Record<string, StubUser>;
  todos?: StubTodo[];
  layers?: Partial<Record<"global_knowledge" | "team_knowledge" | "project_decisions" | "project_recent", StubRow[]>>;
  /** 既定の応答の前に呼ぶ。undefined なら既定の応答 */
  on?: (req: StubRequest) => StubAction | undefined;
  clock?: () => number;
};

export type Stub = {
  fetch: typeof fetch;
  requests: StubRequest[];
  /** "GET /me" のような列 */
  log(): string[];
  /** 応答しないで待っている要求の数 */
  pending(): number;
};

function tErr(phase: "connect" | "response", reason: "timeout" | "aborted" | "error", code?: string): Error {
  const e = new Error(`transport ${phase} ${reason}`, code ? { cause: Object.assign(new Error(code), { code }) } : undefined) as Error & {
    phase: string; reason: string;
  };
  e.name = reason === "aborted" ? "AbortError" : "TransportError";
  e.phase = phase;
  e.reason = reason;
  return e;
}

export const json = (b: unknown, status = 200): Response =>
  new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

/** Memory Service の myTodosFilter と同じ規則（memory-service/src/core/auth.ts）。owner が無ければ my_todos の層は無い（空）。 */
export function stubMyTodos(user: StubUser | "anonymous", sentOwner: string | null, todos: StubTodo[]): StubTodo[] {
  if (sentOwner === null || sentOwner === undefined || sentOwner === "") return [];
  const id = user === "anonymous" || user.shared || user.userId === "anonymous" ? null : user.userId;
  if (id === null) return todos.filter((t) => t.owner === sentOwner);
  return todos.filter((t) => t.createdBy === id || t.owner === id);
}

export function memoryStub(o: StubOptions = {}): Stub {
  const requests: StubRequest[] = [];
  const version = o.version ?? "current";
  const keys = o.keys ?? {};
  const clock = o.clock ?? Date.now;
  let waiting = 0;

  function who(h: Record<string, string>): StubUser | "anonymous" | null {
    const k = h["x-api-key"];
    if (k === undefined) return o.authRequired ? null : "anonymous";
    return keys[k] ?? null;
  }

  function defaultResponse(req: StubRequest): Response {
    const user = who(req.headers);
    const path = req.path;
    if (path === "/health" && req.method === "GET") {
      return json({ status: "healthy", auth_required: o.authRequired ?? false });
    }
    if (user === null) return json({ detail: "Invalid API key" }, 401);
    if (path === "/me" && req.method === "GET") {
      if (version === "old") return json({ detail: "Not Found" }, 404);
      const u = user === "anonymous" ? { userId: "anonymous", teamId: null, shared: false } : user;
      return json({ user_id: u.userId, team_id: u.teamId, role: "member", is_admin: false, is_shared_admin_key: u.shared, projects: [] });
    }
    const m = /^\/context\/([^/]+)$/.exec(path);
    if (m) {
      if (req.method === "POST" && version === "old") return json({ detail: "Method Not Allowed" }, 405);
      const layers = o.layers ?? {};
      const strip = (rows: StubRow[] | undefined) => (rows ?? []).map((r) => {
        if (version !== "old") return { headline: null, review_flag: null, ...r };
        const { headline: _h, review_flag: _r, ...rest } = r;
        return rest;
      });
      const body: Record<string, unknown> = {
        global_knowledge: strip(layers.global_knowledge), team_knowledge: strip(layers.team_knowledge),
        project_decisions: strip(layers.project_decisions), project_recent: strip(layers.project_recent),
      };
      if (version !== "old") {
        let owner: string | null = null;
        if (req.method === "POST") {
          const b = req.body as Record<string, unknown> | null;
          owner = b && typeof b.owner === "string" ? b.owner : null;
        } else {
          owner = new URL(req.url).searchParams.get("owner");
        }
        body.my_todos = stubMyTodos(user, owner, o.todos ?? []).map((t) => ({
          id: t.id, content: t.content, type: "todo", headline: null, review_flag: t.reviewFlag ?? null,
        }));
      }
      body.total_tokens = 0;
      return json(body);
    }
    return json({ detail: "Not Found" }, 404);
  }

  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const u = new URL(url);
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((v, k) => { headers[k] = v; });
    let body: unknown = null;
    if (typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const req: StubRequest = { method: init.method ?? "GET", path: u.pathname, url, headers, body, at: clock() };
    requests.push(req);
    const signal = init.signal ?? undefined;
    const action = o.on?.(req);
    const abortable = <T>(phase: "connect" | "response", p: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(tErr(phase, "aborted")); return; }
      waiting++;
      const onAbort = () => { waiting--; reject(tErr(phase, "aborted")); };
      signal?.addEventListener("abort", onAbort, { once: true });
      p.then((v) => {
        if (signal?.aborted) return;
        signal?.removeEventListener("abort", onAbort);
        waiting--;
        resolve(v);
      }, (e) => {
        signal?.removeEventListener("abort", onAbort);
        waiting--;
        reject(e);
      });
    });
    if (action instanceof Response) return action;
    if (action === undefined) return defaultResponse(req);
    switch (action.kind) {
      case "connect-fail": throw tErr("connect", "error", "ECONNREFUSED");
      case "hang": return abortable("response", new Promise<Response>(() => { /* 応答しない */ }));
      case "hang-connect": return abortable("connect", new Promise<Response>(() => { /* 接続しない */ }));
      case "delay": return abortable("response", new Promise<void>((r) => setTimeout(r, action.ms)).then(() => defaultResponse(req)));
      case "gate": return abortable("response", action.wait.then(() => (action.then ? action.then() : defaultResponse(req))));
    }
  }) as typeof fetch;

  return {
    fetch: fetchFn,
    requests,
    log: () => requests.map((r) => `${r.method} ${r.path}`),
    pending: () => waiting,
  };
}
