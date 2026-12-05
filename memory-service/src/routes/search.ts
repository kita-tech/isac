// GET /search と、検索・注入で共有する読み方。
//
// 照合は「候補を本文ごと全部読んで、アプリの中で照合する」のではなく、DB に「語ごとの一致の印」だけを返させる（§5）。
// 候補が数千件あっても、DB から受け取るのは 1 件あたり id と短い文字列だけで、本文を読むのは返す記憶だけになる。
import { type Ctx, currentUser } from "../context";
import { type CurrentUser, readableScopeFilter } from "../core/auth";
import { SEARCH_MAX_CANDIDATES } from "../core/constants";
import { type MemoryResponse, type MemoryRow, rowToMemory } from "../core/memory";
import { pyStrip } from "../core/py";
import { noteCandidates } from "../core/state";
import { extractTerms, maskSql, scoreMasks } from "../core/text_match";
import { nowIso } from "../core/time";
import { type SearchQuery, SearchQueryModel } from "../core/validate";
import { type Db, chunks } from "../db/types";
import { readQuery } from "../context";

/** 番号付きの bind（?1, ?2, ...）を組み立てる。検索語を先頭に置き、印の式から何度も参照する */
export class Params {
  readonly values: unknown[];

  constructor(terms: [string, number][]) {
    this.values = terms.map(([t]) => t);
  }

  /** 値を足して、その番号（?N）を返す */
  add(value: unknown): string {
    this.values.push(value);
    return `?${this.values.length}`;
  }
}

/** 読める記憶だけに絞る条件（" AND ..."）を、番号付きの bind で組み立てる。/search と /memories で共有する */
export function readableWhere(p: Params, user: CurrentUser): string {
  const readable = readableScopeFilter(user);
  // 「?」を番号付き（?N）に置き換える。1 つずつ順に replace すると、2 つ目が、置き換えた後の「?N」の「?」に当たる
  let nth = 0;
  return readable.sql.replace(/\?/g, () => p.add(readable.params[nth++]));
}

/** id の一覧の記憶を読む（渡した順で返す。無い id は飛ばす） */
export async function fetchMemories(db: Db, ids: string[]): Promise<MemoryRow[]> {
  if (ids.length === 0) return [];
  const results = await db.batch(chunks(ids).map((part) => ({
    sql: `SELECT * FROM memories WHERE id IN (${part.map(() => "?").join(",")})`,
    params: part,
  })));
  const byId = new Map<string, MemoryRow>();
  for (const result of results) for (const row of result.rows as unknown as MemoryRow[]) byId.set(row.id, row);
  return ids.map((id) => byId.get(id)).filter((row): row is MemoryRow => row !== undefined);
}

/** GET /search */
export async function searchMemories(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<SearchQuery>(c, SearchQueryModel);
  const db = c.get("db");

  const terms = extractTerms(q.query);
  const p = new Params(terms);
  let where = `(expires_at IS NULL OR expires_at > ${p.add(nowIso())})`;
  if (!q.include_deprecated) where += " AND (deprecated IS NULL OR deprecated = FALSE)";
  // 読める記憶だけ（global・自分のチーム・メンバーのプロジェクト）
  where += readableWhere(p, user);
  if (q.scope) where += ` AND scope = ${p.add(q.scope)}`;
  if (q.scope_id) where += ` AND scope_id = ${p.add(q.scope_id)}`;
  if (q.type) where += ` AND type = ${p.add(q.type)}`;
  if (q.category) where += ` AND category = ${p.add(q.category)}`;
  if (q.source) where += ` AND source = ${p.add(q.source)}`;
  if (q.session_id) where += ` AND session_id = ${p.add(q.session_id)}`;
  if (q.provisional !== null) where += ` AND COALESCE(provisional, 0) = ${p.add(q.provisional ? 1 : 0)}`;
  if (q.review_flag) where += ` AND review_flag = ${p.add(q.review_flag)}`;

  // 照合は候補すべてに対して行う。件数の上限は応答時間の歯止め
  let candidates = await db.all<{ id: string; tags: string | null; m: string }>(
    `SELECT id, ${q.tags ? "tags" : "NULL AS tags"}, ${maskSql(terms.length)} AS m FROM memories WHERE ${where}
     ORDER BY importance DESC, created_at DESC, rowid DESC LIMIT ${p.add(SEARCH_MAX_CANDIDATES)}`, p.values);
  noteCandidates("search", candidates.length, SEARCH_MAX_CANDIDATES, c.get("config").candidateWarnRatio, q.scope_id ?? "");

  if (q.tags) {
    const wanted = new Set(q.tags.split(",").map((t) => pyStrip(t).toLowerCase()));
    candidates = candidates.filter((row) => {
      const tags: unknown = row.tags ? JSON.parse(row.tags) : [];
      return Array.isArray(tags) && tags.some((t) => typeof t === "string" && wanted.has(t.toLowerCase()));
    });
  }

  // クエリとの照合。同点は重要度順（候補の並び）を保つ
  const scores = scoreMasks(terms, candidates.map((row) => row.m));
  let ranked = candidates
    .map((row, i) => ({ id: row.id, score: scores[i].score, order: i }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((r) => r.id);
  // 一致が無ければ重要度順の一覧を返す（query=* での一覧もこの経路）。fallback=false なら空を返す
  if (ranked.length === 0 && q.fallback) ranked = candidates.map((row) => row.id);

  const ids = ranked.slice(q.offset, q.offset + q.limit);
  const memories: MemoryResponse[] = (await fetchMemories(db, ids)).map(rowToMemory);
  return c.json({ memories, count: memories.length });
}
