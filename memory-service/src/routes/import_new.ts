// 書き出した記憶を、新しい記憶として別のプロジェクトに取り込む（管理画面用）。
import { type Ctx, currentUser, readBody } from "../context";
import { requireAdmin } from "../core/auth";
import { MAX_ID_LENGTH } from "../core/constants";
import { HttpError } from "../core/errors";
import { derivedColumns, generateId } from "../core/memory";
import { pyLen } from "../core/py";
import { type Statement, chunks } from "../db/types";
import { IMPORT_CHUNK, type ImportItem, importTooLong, isPlainObject, parseImportItem } from "./admin";
import { auditStatement, defaultExpiresAt } from "./store";

/** 取り込む 1 件を、新しい id・取り込み先のプロジェクト・出どころ（import と元の id）を付けて書く文にする */
function newMemoryStatement(item: ImportItem, projectId: string): Statement {
  const derived = derivedColumns(item.content, item.tags);
  return {
    sql: `INSERT INTO memories
          (id, scope, scope_id, type, content, summary, importance, metadata, category, tags, created_by, created_at, expires_at,
           source, source_ref, tokens, content_norm, tags_norm)
          VALUES (?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?, ?)`,
    params: [generateId(), projectId, item.type, item.content, item.summary, item.importance, JSON.stringify(item.metadata), item.category,
      JSON.stringify(item.tags), item.created_by, item.created_at, defaultExpiresAt(item.type, item.metadata), item.id,
      derived.tokens, derived.content_norm, derived.tags_norm],
  };
}

/**
 * POST /projects/{project_id}/import（全体の管理者だけ）。本文 { memories: [...] } は GET /export の memories の形。
 * 元の記憶は変えず、project の記憶だけを新しい id で取り込む。同じ元の id（source_ref）が取り込み先に有効な記憶としてあれば重複として飛ばす。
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
    if (!isPlainObject(m)) { skippedInvalid++; continue; }
    if (importTooLong(m)) { skippedTooLong.push(typeof m.id === "string" ? m.id : null); continue; }
    const item = parseImportItem(m, user.userId);
    if (!item) { skippedInvalid++; continue; }
    if (item.scope !== "project") { skippedScope++; continue; }
    candidates.push(item);
  }

  // すでに取り込み済み（同じ元の id で、有効な記憶がある）ものを調べる
  const db = c.get("db");
  const existing = new Set<string>();
  for (const part of chunks([...new Set(candidates.map((i) => i.id))])) {
    const rows = await db.all<{ source_ref: string }>(
      `SELECT source_ref FROM memories WHERE scope = 'project' AND scope_id = ? AND source = 'import'
       AND (deprecated IS NULL OR deprecated = FALSE) AND source_ref IN (${part.map(() => "?").join(", ")})`, [projectId, ...part]);
    for (const row of rows) existing.add(row.source_ref);
  }
  let skippedDuplicate = 0;
  const statements: Statement[] = [];
  for (const item of candidates) {
    if (existing.has(item.id)) { skippedDuplicate++; continue; }
    existing.add(item.id); // 同じ本文の中で同じ元の id が先に出ていれば、後のものは重複
    statements.push(newMemoryStatement(item, projectId));
  }

  for (const part of chunks(statements, IMPORT_CHUNK)) await db.batch(part);
  const imported = statements.length;
  await db.batch([auditStatement(user.userId, "import_memories_as_new", "project", projectId,
    { project_id: projectId, imported, skipped_duplicate: skippedDuplicate, skipped_scope: skippedScope, skipped_invalid: skippedInvalid,
      skipped_too_long: skippedTooLong.length }, null)]);
  return c.json({ imported, skipped_duplicate: skippedDuplicate, skipped_scope: skippedScope, skipped_invalid: skippedInvalid, skipped_too_long: skippedTooLong });
}
