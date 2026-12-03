// 検証用: Memory Service の /store・/context 相当を Cloudflare Workers + D1 で動かす（TypeScript 版）。
// 本番の実装ではない。予算内の選択は切り詰め・要約への置き換えを省いた簡略版。
import { getEncoding } from "js-tiktoken";
import { rankDetailed } from "./text_match";

interface Env {
  DB: D1Database;
}
type Row = Record<string, any>;
type TokenMode = "stored" | "tiktoken" | "approx";

const CONTEXT_MAX_CANDIDATES = 2000;
let encoder: ReturnType<typeof getEncoding> | null = null;
const countTokens = (text: string): number => {
  encoder ??= getEncoding("cl100k_base");
  return encoder.encode(text).length;
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function store(env: Env, entries: Row[]): Promise<Row> {
  const now = new Date().toISOString();
  const stmt = env.DB.prepare(
    `INSERT INTO memories (id, scope, scope_id, type, content, importance, metadata, category, tags, created_at, tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const batch = entries.map((e) =>
    stmt.bind(
      e.id ?? crypto.randomUUID().slice(0, 8), e.scope, e.scope_id ?? null, e.type, e.content, e.importance ?? 0.5,
      JSON.stringify(e.metadata ?? {}), e.category ?? null, JSON.stringify(e.tags ?? []), e.created_at ?? now,
      countTokens(e.content),
    ),
  );
  const res = await env.DB.batch(batch);
  return { stored: entries.length, rows_written: res.reduce((a, r) => a + (r.meta.rows_written ?? 0), 0) };
}

function selectWithinBudget(rows: Row[], maxTokens: number): Row[] {
  const out: Row[] = [];
  let total = 0;
  for (const r of rows) {
    if (total + r._tokens > maxTokens) continue;
    out.push(r);
    total += r._tokens;
  }
  return out;
}

async function context(env: Env, projectId: string, body: Row): Promise<Row> {
  const query: string = body.query;
  const maxTokens: number = body.max_tokens ?? 2000;
  const tokenMode: TokenMode = body.token_mode ?? "stored";
  const stage: string = body.stage ?? "full"; // db | rank | full（どこまで実行するか。段階ごとの時間の差を測る）
  const now = new Date().toISOString();
  const sessionId = body.session_id ?? null;
  const cond = `AND (expires_at IS NULL OR expires_at > ?) AND (deprecated IS NULL OR deprecated = FALSE)
                AND (COALESCE(provisional, 0) = 0 OR session_id = ?)`;
  const layers: [string, D1PreparedStatement, number][] = [
    ["global_knowledge",
      env.DB.prepare(`SELECT * FROM memories WHERE scope = 'global' ${cond} ORDER BY importance DESC, created_at DESC LIMIT ?`)
        .bind(now, sessionId, CONTEXT_MAX_CANDIDATES), 0.15],
    ["project_decisions",
      env.DB.prepare(`SELECT * FROM memories WHERE scope = 'project' AND scope_id = ? AND type = 'decision' ${cond}
                      ORDER BY importance DESC, created_at DESC LIMIT ?`).bind(projectId, now, sessionId, CONTEXT_MAX_CANDIDATES), 0.3],
    ["project_recent",
      env.DB.prepare(`SELECT * FROM memories WHERE scope = 'project' AND scope_id = ? AND type IN ('work', 'knowledge') ${cond}
                      AND NOT (COALESCE(source, '') = 'hook:post-edit'
                               OR (type = 'work' AND COALESCE(json_extract(metadata, '$.action'), '') = 'edit'))
                      ORDER BY created_at DESC LIMIT ?`).bind(projectId, now, sessionId, CONTEXT_MAX_CANDIDATES), 0.4],
  ];
  // 3 つの層を 1 往復で読む（D1 の batch）
  const results = await env.DB.batch<Row>(layers.map((l) => l[1]));
  let rowsRead = results.reduce((a, r) => a + (r.meta.rows_read ?? 0), 0);
  let rowsWritten = 0;
  const out: Row = {};
  const candidates: Row = {};
  const selectedIds: string[] = [];
  layers.forEach(([name, , ratio], i) => {
    const rows = results[i].results;
    candidates[name] = rows.length;
    for (const r of rows) {
      r.tags = r.tags ? JSON.parse(r.tags) : [];
      r.metadata = JSON.parse(r.metadata || "{}");
      if (stage !== "db") {
        r._tokens = tokenMode === "stored" ? r.tokens : tokenMode === "tiktoken" ? countTokens(r.content) : r.content.length >> 2;
      }
    }
    if (stage === "db") return;
    const ranked = rankDetailed(rows, query, (r) => r.content, (r) => r.tags);
    const ordered = ranked.length ? ranked.map(([score, r, matched]) => ({ ...r, score, matched_terms: matched })) : rows.slice(0, 5);
    if (stage === "rank") return;
    const picked = selectWithinBudget(ordered, Math.floor(maxTokens * ratio));
    out[name] = picked.map((r) => ({ id: r.id, score: r.score ?? 0, tokens: r._tokens, content: r.content }));
    selectedIds.push(...picked.map((r) => r.id));
  });
  if (stage === "full" && selectedIds.length) {
    const upd = await env.DB.prepare(
      `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN (${selectedIds.map(() => "?").join(",")})`,
    ).bind(now, ...selectedIds).run();
    rowsRead += upd.meta.rows_read ?? 0;
    rowsWritten += upd.meta.rows_written ?? 0;
  }
  return { ...out, _meta: { candidates, rows_read: rowsRead, rows_written: rowsWritten, selected: selectedIds.length } };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (path === "/noop") return json({ ok: true });
      if (path === "/health") return json({ status: "healthy", impl: "ts" });
      if (path === "/store" && request.method === "POST") {
        const body = (await request.json()) as Row;
        return json(await store(env, Array.isArray(body) ? body : [body]));
      }
      if (path === "/rank" && request.method === "POST") {
        // 照合だけ（Python 版との突き合わせ用）
        const body = (await request.json()) as { items: Row[]; query: string };
        const ranked = rankDetailed(body.items, body.query, (r) => r.content, (r) => r.tags);
        return json(ranked.map(([score, it, matched]) => ({ id: it.id, score, matched })));
      }
      if (path === "/tokens" && request.method === "POST") {
        const body = (await request.json()) as { texts: string[] };
        return json(body.texts.map(countTokens));
      }
      if (path === "/count") {
        const r = await env.DB.prepare("SELECT scope, scope_id, type, COUNT(*) AS n FROM memories GROUP BY 1, 2, 3").all();
        return json(r.results);
      }
      const m = path.match(/^\/context\/([^/]+)$/);
      if (m && request.method === "POST") return json(await context(env, decodeURIComponent(m[1]), (await request.json()) as Row));
      return json({ detail: "Not Found" }, 404);
    } catch (e: any) {
      return json({ detail: String(e?.stack ?? e) }, 500);
    }
  },
};
