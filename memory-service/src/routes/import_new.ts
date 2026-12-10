// 書き出した記憶を、新しい記憶として別のプロジェクトに取り込む（管理画面用）。
import { type Ctx, currentUser, readBody } from "../context";
import { requireAdmin } from "../core/auth";
import { MAX_ID_LENGTH } from "../core/constants";
import { HttpError } from "../core/errors";
import { derivedColumns, generateId } from "../core/memory";
import { pyLen } from "../core/py";
import { nowIso } from "../core/time";
import { type Statement, chunks } from "../db/types";
import { IMPORT_CHUNK, type ImportItem, importTooLong, isPlainObject, parseImportItem } from "./admin";
import { defaultExpiresAt } from "./store";

/**
 * 取り込む 1 件を、新しい id・取り込み先のプロジェクト・出どころ（import と元の id）を付けて書く文にする。
 * 取り込み先に、同じ元の id（source_ref）の有効な記憶がすでにあれば入れない（INSERT ... SELECT ... WHERE NOT EXISTS）。
 * 先に読んでから書くと、同時に取り込んだ・やり直したときに二重に入るため、確かめるのと書くのを 1 つの文にする。
 * 同じ batch の中では文が順に効くので、同じ本文の中で同じ元の id が 2 回あっても後のものは入らない。
 */
function newMemoryStatement(item: ImportItem, projectId: string, newId: string): Statement {
  const derived = derivedColumns(item.content, item.tags);
  return {
    sql: `INSERT INTO memories
          (id, scope, scope_id, type, content, summary, headline, scenes, importance, metadata, category, tags, created_by, created_at, expires_at,
           source, source_ref, tokens, content_norm, tags_norm)
          SELECT ?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM memories WHERE scope = 'project' AND scope_id = ? AND source = 'import' AND source_ref = ?
                            AND (deprecated IS NULL OR deprecated = FALSE))`,
    params: [newId, projectId, item.type, item.content, item.summary, item.headline, item.scenes && JSON.stringify(item.scenes), item.importance, JSON.stringify(item.metadata), item.category,
      JSON.stringify(item.tags), item.created_by, item.created_at, defaultExpiresAt(item.type, item.metadata), item.id,
      derived.tokens, derived.content_norm, derived.tags_norm, projectId, item.id],
  };
}

/** 飛ばした件数（形・スコープ・長さで飛ばしたもの。重複は塊ごとに数える） */
interface SkippedCounts { skipped_scope: number; skipped_invalid: number; skipped_too_long: number }

/**
 * 塊 1 つ分の監査ログの文。その塊で実際に入った件数（新しい id のうち memories にある数）を、同じ batch の中で数えて書く。
 * 塊ごとに書くので、途中の塊で失敗しても、それまでに入った分の記録は残る。skipped は最初の塊にだけ載せる（ほかは 0）。
 */
function chunkAuditStatement(userId: string, projectId: string, newIds: string[], skipped: SkippedCounts): Statement {
  const idList = newIds.length > 0 ? newIds.map(() => "?").join(", ") : "NULL";
  return {
    sql: `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, ip_address, created_at)
          SELECT ?, ?, ?, ?, ?, json_object('project_id', ?, 'imported', n, 'skipped_duplicate', ? - n,
                 'skipped_scope', ?, 'skipped_invalid', ?, 'skipped_too_long', ?), ?, ?
          FROM (SELECT count(*) AS n FROM memories WHERE id IN (${idList}))`,
    params: [generateId(), userId, "import_memories_as_new", "project", projectId, projectId, newIds.length,
      skipped.skipped_scope, skipped.skipped_invalid, skipped.skipped_too_long, null, nowIso(), ...newIds],
  };
}

/**
 * POST /projects/{project_id}/import（全体の管理者だけ）。本文 { memories: [...] } は GET /export の memories の形。
 * 元の記憶は変えず、project の記憶だけを新しい id で取り込む。同じ元の id（source_ref）が取り込み先に有効な記憶としてあれば重複として飛ばす。
 * 元の id が無い（空・文字列でない）項目は、重複を確かめられず取り込むたびに増えるので skipped_invalid にする（POST /import とは違う）。
 * 見出しが不正で見出しだけを無しにした項目があれば、その元の id を応答の headline_dropped に入れる（実際に入れたものだけ。重複で入らなかったものは含めない）。
 */
export async function importAsNew(c: Ctx): Promise<Response> {
  const { raw } = await readBody<Record<string, unknown>>(c, {});
  const user = await currentUser(c);
  requireAdmin(user);
  const projectId = c.req.param("project_id")!;
  if (pyLen(projectId) > MAX_ID_LENGTH) throw new HttpError(422, `project_id は ${MAX_ID_LENGTH} 文字まで`);
  // URL の中の値は readBody を通らないので、NUL 文字はここで断る（D1 の書き出しを壊すため）
  if (projectId.includes("\0")) throw new HttpError(422, "project_id に NUL 文字は使えない");
  const memories = (raw as Record<string, unknown>).memories;
  if (!Array.isArray(memories)) throw new HttpError(422, "memories は配列で指定してください");

  let skippedScope = 0;
  let skippedInvalid = 0;
  const skippedTooLong: (string | null)[] = [];
  const candidates: ImportItem[] = [];
  for (const m of memories) {
    if (!isPlainObject(m) || typeof m.id !== "string" || m.id === "") { skippedInvalid++; continue; }
    if (importTooLong(m)) { skippedTooLong.push(m.id); continue; }
    const item = parseImportItem(m, user.userId);
    if (!item) { skippedInvalid++; continue; }
    if (item.scope !== "project") { skippedScope++; continue; }
    candidates.push(item);
  }

  // 塊ごとに「重複でなければ入れる」文と、その塊の監査ログの文を 1 つの batch で書く。入った件数は各文の changes から数える
  const db = c.get("db");
  const skipped: SkippedCounts = { skipped_scope: skippedScope, skipped_invalid: skippedInvalid, skipped_too_long: skippedTooLong.length };
  const none: SkippedCounts = { skipped_scope: 0, skipped_invalid: 0, skipped_too_long: 0 };
  let imported = 0;
  const headlineDropped: string[] = [];
  const parts = chunks(candidates, IMPORT_CHUNK);
  if (parts.length === 0) await db.batch([chunkAuditStatement(user.userId, projectId, [], skipped)]);
  for (const [index, part] of parts.entries()) {
    const newIds = part.map(() => generateId());
    const statements = part.map((item, i) => newMemoryStatement(item, projectId, newIds[i]));
    const results = await db.batch([...statements, chunkAuditStatement(user.userId, projectId, newIds, index === 0 ? skipped : none)]);
    const changes = results.slice(0, statements.length).map((r) => r.changes);
    imported += changes.reduce((n, c) => n + c, 0);
    // 見出しを落として実際に入れた項目だけを挙げる（重複で入らなかったものは挙げない）
    for (const [i, item] of part.entries()) if (item.headline_dropped && changes[i] > 0) headlineDropped.push(item.id);
  }
  const skippedDuplicate = candidates.length - imported;
  return c.json({
    imported, skipped_duplicate: skippedDuplicate, skipped_scope: skippedScope, skipped_invalid: skippedInvalid, skipped_too_long: skippedTooLong,
    ...(headlineDropped.length > 0 ? { headline_dropped: headlineDropped } : {}),
  });
}
