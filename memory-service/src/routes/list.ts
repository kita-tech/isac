// GET /memories（記憶の一覧。管理画面の一覧・絞り込み・ページ送り用）。
// /search と違い、点数では並べず、新しい順に返す。読める範囲・期限・廃止の扱いは /search と同じ。
import { type Ctx, currentUser, readQuery } from "../context";
import { type MemoryResponse, type MemoryRow, rowToMemory } from "../core/memory";
import { extractTerms, maskSql } from "../core/text_match";
import { nowIso } from "../core/time";
import { type ListQuery, ListQueryModel } from "../core/validate";
import { Params, readableWhere } from "./search";

/** GET /memories */
export async function listMemories(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<ListQuery>(c, ListQueryModel);
  const db = c.get("db");

  // query の語は、検索の照合（本文・タグの正規化済みの列）と同じ印で見る。語が取れなければ絞らない
  const terms = q.query ? extractTerms(q.query) : [];
  const p = new Params(terms);
  let where = `(expires_at IS NULL OR expires_at > ${p.add(nowIso())})`;
  if (!q.include_deprecated) where += " AND (deprecated IS NULL OR deprecated = FALSE)";
  where += readableWhere(p, user);
  if (q.scope) where += ` AND scope = ${p.add(q.scope)}`;
  if (q.scope_id) where += ` AND scope_id = ${p.add(q.scope_id)}`;
  if (q.type) where += ` AND type = ${p.add(q.type)}`;
  if (q.category) where += ` AND category = ${p.add(q.category)}`;
  if (q.tag) where += ` AND EXISTS (SELECT 1 FROM json_each(memories.tags) WHERE lower(json_each.value) = ${p.add(q.tag.toLowerCase())})`;
  if (q.scene === "none") {
    // 付け忘れ: 場面が無く、暫定（確定するときに付く）でも todo（場面は要らない）でもないもの
    where += " AND (scenes IS NULL OR scenes = '[]') AND type != 'todo' AND (provisional IS NULL OR provisional = FALSE)";
  } else if (q.scene) {
    where += ` AND EXISTS (SELECT 1 FROM json_each(memories.scenes) WHERE json_each.value = ${p.add(q.scene)})`;
  }
  if (terms.length > 0) where += ` AND replace(${maskSql(terms.length)}, '0', '') != ''`;

  // 件数と行は同じ条件で 2 回問い合わせる。bind は共通なので、行の LIMIT・OFFSET は後ろに足す
  const countParams = [...p.values];
  const limit = p.add(q.limit);
  const offset = p.add(q.offset);
  const [counted, listed] = await db.batch([
    { sql: `SELECT COUNT(*) AS n FROM memories WHERE ${where}`, params: countParams },
    { sql: `SELECT * FROM memories WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ${limit} OFFSET ${offset}`, params: p.values },
  ]);
  const total = Number((counted.rows[0] as { n: number }).n);
  const memories: MemoryResponse[] = (listed.rows as unknown as MemoryRow[]).map(rowToMemory);
  const next = q.offset + memories.length;
  return c.json({ memories, count: memories.length, total, next_offset: next < total ? next : null });
}
