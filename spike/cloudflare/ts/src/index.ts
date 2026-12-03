// 検証用: Memory Service の /store・/context 相当を Cloudflare Workers + D1 で動かす（TypeScript 版）。
// 本番の実装ではない。予算内の選択は切り詰め・要約への置き換えを省いた簡略版。
import { getEncoding } from "js-tiktoken";
import { extractTerms, normalize, rankDetailed } from "./text_match";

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
    `INSERT INTO memories (id, scope, scope_id, type, content, importance, metadata, category, tags, created_at, tokens,
                           content_norm, tags_norm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const batch = entries.map((e) =>
    stmt.bind(
      e.id ?? crypto.randomUUID().slice(0, 8), e.scope, e.scope_id ?? null, e.type, e.content, e.importance ?? 0.5,
      JSON.stringify(e.metadata ?? {}), e.category ?? null, JSON.stringify(e.tags ?? []), e.created_at ?? now,
      countTokens(e.content), normalize(e.content), normalize((e.tags ?? []).join(" ")),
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

const COMMON_RATIO = 0.2;
const COMMON_MIN_DOCS = 20;
function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const DEFAULT_TOP_K = 50; // SQL で照合するとき、各層で Worker に返す上位の件数（予算内の選択はこの中から行う）。top_k で変えられる
const COMPARE_TOP = 50;   // 突き合わせ（debug）で返す各層の上位の件数
const ID_CHUNK = 90;      // 1 文に並べる id の数（D1 は 1 文の bind が 100 個まで）

interface Layer {
  name: string;
  where: string;
  params: unknown[];
  order: string; // 同じスコアのときの並び（照合なしのときの並びでもある）
  ratio: number;
}

function layersOf(projectId: string, now: string, sessionId: string | null): Layer[] {
  const cond = `AND (expires_at IS NULL OR expires_at > ?) AND (deprecated IS NULL OR deprecated = FALSE)
                AND (COALESCE(provisional, 0) = 0 OR session_id = ?)`;
  return [
    { name: "global_knowledge", where: `scope = 'global' ${cond}`, params: [now, sessionId],
      order: "importance DESC, created_at DESC, rowid", ratio: 0.15 },
    { name: "project_decisions", where: `scope = 'project' AND scope_id = ? AND type = 'decision' ${cond}`,
      params: [projectId, now, sessionId], order: "importance DESC, created_at DESC, rowid", ratio: 0.3 },
    { name: "project_recent",
      where: `scope = 'project' AND scope_id = ? AND type IN ('work', 'knowledge') ${cond}
              AND NOT (COALESCE(source, '') = 'hook:post-edit'
                       OR (type = 'work' AND COALESCE(json_extract(metadata, '$.action'), '') = 'edit'))`,
      params: [projectId, now, sessionId], order: "created_at DESC, rowid", ratio: 0.4 },
  ];
}

const sumMeta = (results: D1Result[], key: "rows_read" | "rows_written") =>
  results.reduce((a, r) => a + ((r.meta as any)[key] ?? 0), 0);

// 今の方式: 候補を全件読み、Worker の中で照合する
async function rankInApp(env: Env, layers: Layer[], query: string, stage: string, tokenMode: TokenMode) {
  const results = await env.DB.batch<Row>(
    layers.map((l) => env.DB.prepare(`SELECT * FROM memories WHERE ${l.where} ORDER BY ${l.order} LIMIT ?`)
      .bind(...l.params, CONTEXT_MAX_CANDIDATES)),
  );
  const ordered: Row[][] = [];
  const candidates: Row = {};
  layers.forEach((l, i) => {
    const rows = results[i].results;
    candidates[l.name] = rows.length;
    for (const r of rows) {
      r.tags = r.tags ? JSON.parse(r.tags) : [];
      r.metadata = JSON.parse(r.metadata || "{}");
      if (stage !== "db") {
        r._tokens = tokenMode === "stored" ? r.tokens : tokenMode === "tiktoken" ? countTokens(r.content) : r.content.length >> 2;
      }
    }
    if (stage === "db") return ordered.push([]);
    const ranked = rankDetailed(rows, query, (r) => r.content, (r) => r.tags);
    ordered.push(ranked.length ? ranked.map(([score, r]) => ({ ...r, score })) : rows.slice(0, 5));
  });
  return { ordered, candidates, rowsRead: sumMeta(results, "rows_read") };
}

// 候補を SQL で絞る方式: 語を含むかの判定とスコアの計算を D1 の中で行い、上位 topK 件だけを Worker に返す。
// 順位の付け方は text_match.rank_detailed と同じ（語の重み × IDF、タグは 2 倍、ありふれた語は使わない、同点は層の並び順）。
// 語は式に直接並べる（json_each との結合にすると、D1 が読んだ行が「候補 × 語の数」で数えられる）。
// D1 の bind は 1 文 100 個までなので、語（最大 40 個）は番号付きの ?N で 1 回だけ渡し、重みは数値として SQL に書く。
async function rankInSql(env: Env, layers: Layer[], query: string, topK: number) {
  const terms = extractTerms(query);
  // 層の条件の ? を ?1.. に振り直し、続きの番号を返す
  const numbered = (l: Layer) => {
    let k = 0;
    const where = l.where.replace(/\?/g, () => `?${++k}`);
    return { where, limit: `?${k + 1}`, base: k + 2 };
  };
  // 候補（層の並び順で上限まで）。CTE にして実体化すると読んだ行が増えるので、FROM の副問い合わせにする
  const cand = (l: Layer) => {
    const { where, limit } = numbered(l);
    return `(SELECT rowid AS rid, * FROM memories WHERE ${where} ORDER BY ${l.order} LIMIT ${limit})`;
  };
  const hit = (p: string) => `(instr(tags_norm, ${p}) > 0 OR instr(content_norm, ${p}) > 0)`;
  const candidates: Row = {};
  let rowsRead = 0;
  let weighted: [number, number][][] = layers.map(() => []); // 層ごとの [語の番号, 重み × IDF]
  if (terms.length) {
    // 1 往復目: 各層の候補の数と、語ごとの「その語を含む記憶の数」（各層 1 行）
    const dfResults = await env.DB.batch<Row>(
      layers.map((l) => {
        const { base } = numbered(l);
        const cols = terms.map((_, i) => `COALESCE(SUM(${hit(`?${base + i}`)}), 0) AS d${i}`).join(", ");
        return env.DB.prepare(`SELECT COUNT(*) AS n, ${cols} FROM ${cand(l)}`)
          .bind(...l.params, CONTEXT_MAX_CANDIDATES, ...terms.map(([t]) => t));
      }),
    );
    rowsRead += sumMeta(dfResults, "rows_read");
    weighted = layers.map((l, li) => {
      const row = dfResults[li].results[0];
      const n: number = row.n;
      candidates[l.name] = n;
      const out: [number, number][] = [];
      terms.forEach(([, weight], i) => {
        let d: number = row[`d${i}`];
        if (n >= COMMON_MIN_DOCS && d > n * COMMON_RATIO) d = 0;
        if (d > 0) out.push([i, weight * Math.log(1.0 + n / d)]);
      });
      return out;
    });
  }
  // 2 往復目: スコアを計算して上位だけ返す。一致が無い層は、並び順の先頭 5 件（今の方式と同じ）
  const scoreResults = await env.DB.batch<Row>(
    layers.map((l, li) => {
      if (!weighted[li].length) {
        return env.DB.prepare(`SELECT id, content, tokens FROM memories WHERE ${l.where} ORDER BY ${l.order} LIMIT 5`).bind(...l.params);
      }
      const { base } = numbered(l);
      // 使う語だけを詰めて渡す（語の番号 → bind の番号）
      const used = weighted[li];
      const expr = used.map(([, w], j) => {
        const p = `?${base + 1 + j}`;
        return `(CASE WHEN instr(tags_norm, ${p}) > 0 THEN ${w} * 2.0 WHEN instr(content_norm, ${p}) > 0 THEN ${w} ELSE 0.0 END)`;
      }).join(" + ");
      return env.DB.prepare(
        `SELECT id, content, tokens, score FROM (SELECT *, 0.0 + ${expr} AS score FROM ${cand(l)})
         WHERE score > 0 ORDER BY score DESC, ${l.order.replace("rowid", "rid")} LIMIT ?${base}`,
      ).bind(...l.params, CONTEXT_MAX_CANDIDATES, topK, ...used.map(([i]) => terms[i][0]));
    }),
  );
  rowsRead += sumMeta(scoreResults, "rows_read");
  if (!terms.length) layers.forEach((l) => (candidates[l.name] = null));
  const ordered = scoreResults.map((r) => r.results.map((row) => ({ ...row, _tokens: row.tokens })));
  return { ordered, candidates, rowsRead };
}

// 印だけ読む方式: D1 には「各候補がどの語を含むか」だけを 1 回の走査で判定させ、本文の代わりに語ごとの印
// （'2' = タグに含む / '1' = 本文に含む / '0' = 含まない）を並べた短い文字列を返させる。
// 順位付けと予算内の選択は Worker で行い（text_match.rank_detailed と同じ計算順）、選ばれた記憶の本文だけを後から読む。
async function rankByMask(env: Env, layers: Layer[], query: string) {
  const terms = extractTerms(query);
  const mask = terms.length
    ? terms.map((_, i) => `(CASE WHEN instr(tags_norm, ?${i + 1}) > 0 THEN '2' WHEN instr(content_norm, ?${i + 1}) > 0 THEN '1' ELSE '0' END)`).join(" || ")
    : "''";
  const results = await env.DB.batch<{ id: string; tokens: number; m: string }>(
    layers.map((l) => {
      let k = terms.length;
      const where = l.where.replace(/\?/g, () => `?${++k}`);
      return env.DB.prepare(`SELECT id, tokens, ${mask} AS m FROM memories WHERE ${where} ORDER BY ${l.order} LIMIT ?${k + 1}`)
        .bind(...terms.map(([t]) => t), ...l.params, CONTEXT_MAX_CANDIDATES);
    }),
  );
  const candidates: Row = {};
  const ordered = layers.map((l, li) => {
    const rows = results[li].results;
    const n = rows.length;
    candidates[l.name] = n;
    const df = terms.map((_, i) => {
      let c = 0;
      for (const r of rows) if (r.m.charCodeAt(i) !== 48) c++;
      return n >= COMMON_MIN_DOCS && c > n * COMMON_RATIO ? 0 : c;
    });
    const idf = df.map((d) => (d === 0 ? 0 : Math.log(1.0 + n / d)));
    const scored: [number, number][] = [];
    rows.forEach((r, idx) => {
      let score = 0;
      for (let i = 0; i < terms.length; i++) {
        if (df[i] === 0) continue;
        const c = r.m.charCodeAt(i);
        if (c === 50) score += terms[i][1] * idf[i] * 2.0;
        else if (c === 49) score += terms[i][1] * idf[i];
      }
      if (score > 0) scored.push([score, idx]);
    });
    scored.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    return scored.length
      ? scored.map(([score, idx]) => ({ id: rows[idx].id, _tokens: rows[idx].tokens, score } as Row))
      : rows.slice(0, 5).map((r) => ({ id: r.id, _tokens: r.tokens } as Row));
  });
  return { ordered, candidates, rowsRead: sumMeta(results, "rows_read") };
}

async function context(env: Env, projectId: string, body: Row): Promise<Row> {
  const query: string = body.query;
  const maxTokens: number = body.max_tokens ?? 2000;
  const tokenMode: TokenMode = body.token_mode ?? "stored";
  const stage: string = body.stage ?? "full"; // db | rank | full（どこまで実行するか。段階ごとの時間の差を測る。mode=app だけ）
  // app = 候補を全件読んで Worker で照合 / sql = D1 の中で照合して上位だけ読む / mask = D1 は語を含むかの印だけ返す
  const mode: string = body.mode ?? "app";
  const now = new Date().toISOString();
  const layers = layersOf(projectId, now, body.session_id ?? null);
  const { ordered, candidates, rowsRead: read } =
    mode === "mask" ? await rankByMask(env, layers, query) :
    mode === "sql" ? await rankInSql(env, layers, query, body.top_k ?? DEFAULT_TOP_K) : await rankInApp(env, layers, query, stage, tokenMode);
  let rowsRead = read;
  let rowsWritten = 0;
  const out: Row = {};
  const ranked: Row = {};
  const selectedIds: string[] = [];
  if (mode !== "app" || stage === "full") {
    layers.forEach((l, i) => {
      // 突き合わせ用: 各層の上位（照合に一致したものだけ）
      if (body.debug) ranked[l.name] = ordered[i].filter((r) => r.score !== undefined).slice(0, COMPARE_TOP).map((r) => [r.id, r.score]);
      const picked = selectWithinBudget(ordered[i], Math.floor(maxTokens * l.ratio));
      out[l.name] = picked.map((r) => ({ id: r.id, score: r.score ?? 0, tokens: r._tokens, content: r.content }));
      selectedIds.push(...picked.map((r) => r.id));
    });
    if (mode === "mask" && selectedIds.length) {
      // 選ばれた記憶の本文だけを読む
      const content = new Map<string, string>();
      const results = await env.DB.batch<{ id: string; content: string }>(chunks(selectedIds, ID_CHUNK).map((ids) =>
        env.DB.prepare(`SELECT id, content FROM memories WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids)));
      for (const res of results) {
        rowsRead += res.meta.rows_read ?? 0;
        for (const r of res.results) content.set(r.id, r.content);
      }
      for (const l of layers) for (const m of out[l.name]) m.content = content.get(m.id);
    }
    if (selectedIds.length && !body.no_update) {
      const results = await env.DB.batch(chunks(selectedIds, ID_CHUNK).map((ids) =>
        env.DB.prepare(`UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`)
          .bind(now, ...ids)));
      for (const upd of results) {
        rowsRead += upd.meta.rows_read ?? 0;
        rowsWritten += upd.meta.rows_written ?? 0;
      }
    }
  }
  return {
    ...out,
    ...(body.debug ? { _ranked: ranked } : {}),
    _meta: { mode, candidates, rows_read: rowsRead, rows_written: rowsWritten, selected: selectedIds.length },
  };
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
      if (path === "/guard-test" && request.method === "POST") {
        // 検証用: batch の中の「条件を確かめる文」が失敗したら、同じ batch の他の書き込みも取り消されるか。
        // body: {id, expect_revision}。id の記憶の access_count が expect_revision と同じときだけ、+1 して印の記憶を足す
        const body = (await request.json()) as Row;
        // 入力の誤りで batch が失敗しても「取り消された」と同じ応答になるので、先に断る
        if (typeof body.id !== "string" || !Number.isInteger(body.expect_revision)) return json({ error: "id と expect_revision が要る" }, 400);
        const marker = `guard-${crypto.randomUUID().slice(0, 8)}`;
        let error: string | null = null;
        try {
          await env.DB.batch([
            env.DB.prepare(`INSERT INTO memories (id, scope, type, content, created_at) VALUES (?, 'global', 'work', 'guard test', ?)`)
              .bind(marker, new Date().toISOString()),
            env.DB.prepare(`INSERT INTO _guard (ok) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM memories WHERE id = ? AND access_count = ?)`)
              .bind(body.id, body.expect_revision),
            env.DB.prepare(`UPDATE memories SET access_count = access_count + 1 WHERE id = ?`).bind(body.id),
            env.DB.prepare(`DELETE FROM _guard`),
          ]);
        } catch (e: any) {
          error = String(e?.message ?? e).slice(0, 200);
        }
        const after = await env.DB.prepare(
          `SELECT (SELECT access_count FROM memories WHERE id = ?) AS access_count, (SELECT COUNT(*) FROM memories WHERE id = ?) AS marker_rows`,
        ).bind(body.id, marker).all();
        if (!error) await env.DB.prepare(`DELETE FROM memories WHERE id = ?`).bind(marker).run();
        return json({ error, guard_failed: !!error && error.includes("CHECK constraint failed"), ...after.results[0] });
      }
      if (path === "/time-test") {
        // 検証用: 1 つのリクエストの中で、CPU を使っている間に時計が進むか（Workers は進まない。Node は進む）
        const t0 = Date.now();
        const p0 = performance.now();
        let x = 0;
        for (let i = 0; i < 3e7; i++) x += Math.sqrt(i);
        const stamps = [new Date().toISOString(), new Date().toISOString()];
        return json({ date_now_advanced_ms: Date.now() - t0, performance_now_advanced_ms: performance.now() - p0, stamps, x: x > 0 });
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
