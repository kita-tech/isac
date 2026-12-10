// 管理: チーム・利用者・監査ログ・期限切れの掃除・書き出しと取り込み（Python 版だった頃の main.py の同名の処理の移植）。
import { type Ctx, currentUser, readBody, readQuery } from "../context";
import { requireAdmin, requireProjectAccess } from "../core/auth";
import { hashApiKey } from "../core/auth-hash";
import { MAX_DATETIME_LENGTH, MAX_ID_LENGTH, MAX_SUMMARY_LENGTH, MAX_TAGS, MEMORY_CATEGORIES, MEMORY_SCOPES, MEMORY_TYPES } from "../core/constants";
import { HttpError, validationError } from "../core/errors";
import { type MemoryRow, contentTooLong, derivedColumns, generateId, metadataTooLarge, normalizeHeadline, normalizeScenes, parseScenes, tagsTooLong } from "../core/memory";
import { pyLen } from "../core/py";
import { isEmailUserId, normalizeUserId } from "../core/user_id";
import { nowIso } from "../core/time";
import type { Model } from "../core/validate";
import { DbError, type Statement } from "../db/types";
import { auditIfExists, auditStatement, defaultExpiresAt } from "./store";

const USER_ROLES = ["admin", "member", "viewer"] as const;
const requiredStr = { field: { kind: "str" }, required: true } as const;
const optionalStr = { field: { kind: "str" }, nullable: true } as const;

const idStr = { field: { kind: "str", max: MAX_ID_LENGTH }, required: true } as const;
const TeamCreateModel: Model = { id: idStr, name: idStr };
const UserCreateModel: Model = { id: idStr, team_id: { field: { kind: "str", max: MAX_ID_LENGTH }, nullable: true }, role: { field: { kind: "enum", values: USER_ROLES }, default: () => "member" } };
const UserUpdateModel: Model = { team_id: { field: { kind: "str", max: MAX_ID_LENGTH }, nullable: true }, role: { field: { kind: "enum", values: USER_ROLES } } };
const AuditLogsQueryModel: Model = { limit: { field: { kind: "int", ge: 0, le: 1000 }, default: () => 100 }, user_id: optionalStr, action: optionalStr };

/** API キーを作る（isac_ + 32 バイトの乱数の URL 用 Base64。Python 版の secrets.token_urlsafe(32) と同じ形） */
function generateApiKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `isac_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * 書き込みと監査ログを 1 つの batch で行う。同じ id が既にあれば 409。
 * 一意の違反は、監査ログの id（乱数の 8 桁）が重なったときにも起きるので、対象の行が実在するかを確かめてから 409 にする
 * （無ければ、監査ログの id を作り直してやり直す）。
 */
async function insertOr409(c: Ctx, insert: Statement, audit: () => Statement, exists: Statement, conflict: string): Promise<void> {
  const db = c.get("db");
  for (let attempt = 1; ; attempt++) {
    try {
      await db.batch([insert, audit()]);
      return;
    } catch (e) {
      if (!(e instanceof DbError) || e.kind !== "unique") throw e;
      if ((await db.all(exists.sql, exists.params)).length) throw new HttpError(409, conflict);
      if (attempt >= 3) throw e;
    }
  }
}

/** POST /admin/teams */
export async function createTeam(c: Ctx): Promise<Response> {
  const { value: team } = await readBody<{ id: string; name: string }>(c, TeamCreateModel);
  const user = await currentUser(c);
  requireAdmin(user);
  await insertOr409(c, { sql: "INSERT INTO teams (id, name, created_at) VALUES (?, ?, ?)", params: [team.id, team.name, nowIso()] },
    () => auditStatement(user.userId, "create_team", "team", team.id, null, null),
    { sql: "SELECT 1 AS ok FROM teams WHERE id = ?", params: [team.id] }, "Team already exists");
  return c.json({ message: "Team created", team_id: team.id });
}

/** GET /admin/teams */
export async function listTeams(c: Ctx): Promise<Response> {
  requireAdmin(await currentUser(c));
  return c.json({ teams: await c.get("db").all("SELECT id, name, created_at FROM teams ORDER BY created_at DESC") });
}

/** POST /admin/users（ID はメールアドレスの形で、小文字にそろえる。API キーは、この応答でだけ返す。DB にはハッシュだけを置く） */
export async function createUser(c: Ctx): Promise<Response> {
  const { value: body } = await readBody<{ id: string; team_id: string | null; role: string }>(c, UserCreateModel);
  const user = await currentUser(c);
  requireAdmin(user);
  // 新しく作る ID だけを見る（既存の、メールアドレスの形でない ID の利用者は、ほかの経路でそのまま使える）
  const id = normalizeUserId(body.id);
  if (!isEmailUserId(id)) {
    throw validationError("body", [{ type: "value_error", loc: ["id"], msg: "ID はメールアドレスの形（例: alice@example.com）で指定する", input: body.id }]);
  }
  const apiKey = generateApiKey();
  await insertOr409(c, {
    sql: "INSERT INTO users (id, team_id, api_key_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
    params: [id, body.team_id, await hashApiKey(apiKey), body.role, nowIso()],
  }, () => auditStatement(user.userId, "create_user", "user", id, null, null),
  { sql: "SELECT 1 AS ok FROM users WHERE id = ?", params: [id] }, "User already exists");
  return c.json({ message: "User created", user_id: id, api_key: apiKey, warning: "Save this API key - it cannot be retrieved later" });
}

/** GET /admin/users */
export async function listUsers(c: Ctx): Promise<Response> {
  requireAdmin(await currentUser(c));
  return c.json({ users: await c.get("db").all("SELECT id, team_id, role, created_at, last_accessed_at FROM users ORDER BY created_at DESC") });
}

/** POST /admin/users/{user_id}/regenerate-key */
export async function regenerateApiKey(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  requireAdmin(user);
  const userId = c.req.param("user_id")!;
  const apiKey = generateApiKey();
  // 鍵の書き換えと監査ログを 1 つの batch で行う（鍵だけ替わって、新しい鍵を返せずに終わることが無いように）。
  // 利用者が無ければ、UPDATE は 0 行で、監査ログも入らない
  const audit = auditStatement(user.userId, "regenerate_api_key", "user", userId, null, null);
  const [updated] = await c.get("db").batch([
    { sql: "UPDATE users SET api_key_hash = ? WHERE id = ?", params: [await hashApiKey(apiKey), userId] },
    auditIfUserExists(audit, userId),
  ]);
  if (updated.changes === 0) throw new HttpError(404, "User not found");
  return c.json({ message: "API key regenerated", user_id: userId, api_key: apiKey, warning: "Save this API key - it cannot be retrieved later" });
}

/** 監査ログの INSERT を、対象の利用者が users にあるときだけ入る形（INSERT ... SELECT ... WHERE EXISTS）にする */
function auditIfUserExists(audit: Statement, userId: string): Statement {
  return auditIfExists(audit, "SELECT 1 FROM users WHERE id = ?", [userId]);
}

/** PATCH /admin/users/{user_id}（team_id と role を変える。管理者だけ。自分の管理者の権限は外せない） */
export async function updateUser(c: Ctx): Promise<Response> {
  const { value: body, fieldsSet } = await readBody<{ team_id: string | null; role: string }>(c, UserUpdateModel);
  const user = await currentUser(c);
  requireAdmin(user);
  const userId = c.req.param("user_id")!;
  if (!fieldsSet.has("team_id") && !fieldsSet.has("role")) {
    throw new HttpError(422, [{ type: "value_error", loc: ["body"], msg: "team_id か role のどちらかが要る", input: null }]);
  }
  // 共有の管理者キーは users に行が無いので、自分の権限を外す話にならない
  if (!user.isSharedAdminKey && userId === user.userId && fieldsSet.has("role") && body.role !== "admin") {
    throw new HttpError(400, "自分の管理者の権限は外せない");
  }
  const db = c.get("db");
  const [current] = await db.all<{ team_id: string | null; role: string }>("SELECT team_id, role FROM users WHERE id = ?", [userId]);
  if (!current) throw new HttpError(404, "User not found");
  const sets: string[] = [];
  const params: unknown[] = [];
  const changes: Record<string, [unknown, unknown]> = {};
  if (fieldsSet.has("team_id")) {
    sets.push("team_id = ?"); params.push(body.team_id);
    if (body.team_id !== current.team_id) changes.team_id = [current.team_id, body.team_id];
  }
  if (fieldsSet.has("role")) {
    sets.push("role = ?"); params.push(body.role);
    if (body.role !== current.role) changes.role = [current.role, body.role];
  }
  // 書き込みと監査ログは 1 つの batch。読んでから書くまでに利用者が消えていたら、UPDATE は 0 行で監査ログも入らない
  const [updated] = await db.batch([
    { sql: `UPDATE users SET ${sets.join(", ")} WHERE id = ?`, params: [...params, userId] },
    auditIfUserExists(auditStatement(user.userId, "update_user", "user", userId, changes, null), userId),
  ]);
  if (updated.changes === 0) throw new HttpError(404, "User not found");
  const [row] = await db.all("SELECT id, team_id, role, created_at, last_accessed_at FROM users WHERE id = ?", [userId]);
  return c.json({ message: "User updated", user: row });
}

/** DELETE /admin/users/{user_id}（利用者とプロジェクトのメンバー情報を消す。書いた記憶は残す。自分自身は消せない） */
export async function deleteUser(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  requireAdmin(user);
  const userId = c.req.param("user_id")!;
  if (!user.isSharedAdminKey && userId === user.userId) throw new HttpError(400, "自分自身は削除できない");
  // 監査ログは、利用者を消す前の users に行があるときだけ入れたいので、消す文より先に置く（同じ batch の中で順に実行される）
  const [, members, removed] = await c.get("db").batch([
    auditIfUserExists(auditStatement(user.userId, "delete_user", "user", userId, null, null), userId),
    { sql: "DELETE FROM project_members WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ?)", params: [userId, userId] },
    { sql: "DELETE FROM users WHERE id = ?", params: [userId] },
  ]);
  if (removed.changes === 0) throw new HttpError(404, "User not found");
  return c.json({ message: "User deleted", user_id: userId, removed_memberships: members.changes });
}

/** GET /admin/audit-logs */
export async function getAuditLogs(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  // クエリの検証（422）は、管理者かどうかの確認（403）より先（Python 版と同じ順）
  const q = readQuery<{ limit: number; user_id: string | null; action: string | null }>(c, AuditLogsQueryModel);
  requireAdmin(user);
  let sql = "SELECT id, user_id, action, resource_type, resource_id, details, ip_address, created_at FROM audit_logs WHERE 1=1";
  const params: unknown[] = [];
  if (q.user_id) {
    sql += " AND user_id = ?";
    params.push(q.user_id);
  }
  if (q.action) {
    sql += " AND action = ?";
    params.push(q.action);
  }
  const rows = await c.get("db").all<Record<string, unknown>>(`${sql} ORDER BY created_at DESC LIMIT ?`, [...params, q.limit]);
  const logs = rows.map((r) => (r.details ? { ...r, details: JSON.parse(r.details as string) } : r));
  return c.json({ logs, count: logs.length });
}

/** POST /cleanup（期限切れの記憶を消す。全プロジェクトの記憶を消すので管理者だけ） */
export async function cleanupExpired(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  requireAdmin(user);
  const db = c.get("db");
  const { changes } = await db.run("DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at < ?", [nowIso()]);
  // 削除は済んでいるので、監査ログが書けなくても結果は返す（失敗はログに出す）
  try {
    await db.batch([auditStatement(user.userId, "cleanup_expired", null, null, { deleted_count: changes }, null)]);
  } catch (e) {
    console.error("cleanup_expired の監査ログを書けなかった", e);
  }
  return c.json({ deleted: changes });
}

/**
 * GET /export/{project_id}（このプロジェクトの記憶と、全体共有の記憶）。廃止済み・期限切れ・暫定（provisional）の記憶は含めない
 * （取り込むと、置き換え済みの記憶が戻る・期限切れが今日から生き返る・暫定の記憶が確定の記憶として全員の /context に入るため）。
 */
export async function exportMemories(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const projectId = c.req.param("project_id")!;
  await requireProjectAccess(user, projectId);
  const rows = await c.get("db").all<MemoryRow>(
    `SELECT id, scope, scope_id, type, content, summary, headline, scenes, importance, metadata, category, tags, created_by, created_at
     FROM memories WHERE (scope_id = ? OR scope = 'global') AND (deprecated IS NULL OR deprecated = FALSE)
       AND (expires_at IS NULL OR expires_at > ?) AND COALESCE(provisional, 0) = 0`, [projectId, nowIso()]);
  const memories = rows.map((row) => ({
    id: row.id,
    scope: row.scope,
    scope_id: row.scope_id,
    type: row.type,
    content: row.content,
    summary: row.summary,
    headline: row.headline ?? null,
    scenes: parseScenes(row.scenes),
    importance: row.importance,
    metadata: JSON.parse(row.metadata || "{}"),
    category: row.category,
    tags: JSON.parse(row.tags || "[]"),
    created_by: row.created_by,
    created_at: row.created_at,
  }));
  return c.json({ project_id: projectId, memories, count: memories.length });
}

/** 1 回の batch に入れる取り込みの件数（D1 は 1 回の batch の大きさに限りがある） */
export const IMPORT_CHUNK = 50;
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
/** v が null でも配列でもないオブジェクト（JSON の {...}）か */
export const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** 取り込む 1 件を検査して値にしたもの（GET /export の memories の 1 件と同じ形） */
export interface ImportItem {
  id: string;
  scope: string;
  scope_id: string | null;
  type: string;
  content: string;
  summary: string | null;
  /** 見出し（無い・不正なら null） */
  headline: string | null;
  /** 送られた見出しが不正で、見出しだけを無しにした（記憶は入れる。応答の headline_dropped で知らせる） */
  headline_dropped: boolean;
  /** 要る場面（無い・不正なら null） */
  scenes: string[] | null;
  importance: number;
  metadata: Record<string, unknown>;
  category: string | null;
  tags: string[];
  created_by: string | null;
  created_at: string;
}

/**
 * 取り込む 1 件を検査して値にする。形の合わない項目は null を返して飛ばす（Python 版は、型の合わない値もそのまま
 * 書き込んでいた。読むときに 500 になる記憶ができるので、ここで断る。§13）。長さの上限を超える項目も null
 * （超えたことは importTooLong で別に数える）。
 */
export function parseImportItem(m: unknown, userId: string): ImportItem | null {
  if (!isPlainObject(m)) return null;
  const get = (key: string, fallback: unknown) => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : fallback);
  const id = get("id", generateId());
  const scope = get("scope", "project");
  const scopeId = get("scope_id", null);
  const type = get("type", "work");
  const content = get("content", "");
  const summary = get("summary", null);
  const importance = get("importance", 0.5);
  const metadata = get("metadata", {});
  const category = get("category", null);
  const createdBy = get("created_by", userId);
  const createdAt = get("created_at", nowIso());
  let tags = get("tags", []);
  if (typeof tags === "string") {
    try {
      tags = JSON.parse(tags);
    } catch {
      return null;
    }
  }
  if (typeof id !== "string" || id === "" || typeof content !== "string" || typeof createdAt !== "string") return null;
  // 本文の上限は、保存（/store・/batch・PATCH）と同じ。超える項目は入れない（入れると、D1 の書き出しを戻せなくなる）
  if (importTooLong(m)) return null;
  if (!MEMORY_SCOPES.includes(scope as never) || !MEMORY_TYPES.includes(type as never)) return null;
  if (!isStringOrNull(scopeId) || !isStringOrNull(summary) || !isStringOrNull(createdBy)) return null;
  if (category !== null && !MEMORY_CATEGORIES.includes(category as never)) return null;
  if (typeof importance !== "number" || !Number.isFinite(importance)) return null;
  if (!isPlainObject(metadata)) return null;
  if (!Array.isArray(tags) || !tags.every((t) => typeof t === "string")) return null;
  // タグは先頭の 10 個まで（/store・PATCH と同じ。11 個以上あっても、記憶ごと飛ばさない）
  tags = tags.slice(0, MAX_TAGS);
  // 見出しは任意（以前の書き出しには無い）。あれば保存と同じ検査をし、不正なら見出しだけを無しにする（見出しのせいで記憶を落とさない）
  const rawHeadline = get("headline", null);
  const checked = rawHeadline === null ? null : normalizeHeadline(rawHeadline);
  const headline = checked?.ok ? checked.value : null;
  const headlineDropped = checked !== null && !checked.ok;
  // 場面も同じ（不正なら場面だけを無しにする）
  const checkedScenes = normalizeScenes(get("scenes", null));
  const scenes = checkedScenes.ok ? checkedScenes.value : null;
  return { id, scope: scope as string, scope_id: scopeId, type: type as string, content, summary, headline, headline_dropped: headlineDropped, scenes, importance, metadata,
    category: category as string | null, tags: tags as string[], created_by: createdBy, created_at: createdAt };
}

/** 取り込む 1 件を、同じ id を置き換える書き込みの文にする */
function importStatement(item: ImportItem): Statement {
  const derived = derivedColumns(item.content, item.tags);
  return {
    sql: `INSERT OR REPLACE INTO memories
          (id, scope, scope_id, type, content, summary, headline, scenes, importance, metadata, category, tags, created_by, created_at, expires_at, tokens, content_norm, tags_norm)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [item.id, item.scope, item.scope_id, item.type, item.content, item.summary, item.headline, item.scenes && JSON.stringify(item.scenes), item.importance, JSON.stringify(item.metadata), item.category,
      JSON.stringify(item.tags), item.created_by, item.created_at, defaultExpiresAt(item.type, item.metadata), derived.tokens, derived.content_norm, derived.tags_norm],
  };
}

/**
 * 取り込む項目のどれかが、保存（/store・PATCH）と同じ長さの上限を超えているか。超えた項目は入れない
 * （入れると、その記憶の行が D1 の SQL 文の大きさの上限を超えて、書き出しを戻せなくなる）。
 */
export function importTooLong(m: Record<string, unknown>): boolean {
  const longer = (value: unknown, max: number) => typeof value === "string" && pyLen(value) > max;
  if (typeof m.content === "string" && contentTooLong(m.content)) return true;
  if (longer(m.id, MAX_ID_LENGTH) || longer(m.scope_id, MAX_ID_LENGTH) || longer(m.created_by, MAX_ID_LENGTH)) return true;
  if (longer(m.summary, MAX_SUMMARY_LENGTH) || longer(m.created_at, MAX_DATETIME_LENGTH)) return true;
  let tags = m.tags;
  if (typeof tags === "string") {
    try {
      tags = JSON.parse(tags);
    } catch {
      return false;
    }
  }
  if (Array.isArray(tags) && tags.every((t) => typeof t === "string") && tagsTooLong(tags.slice(0, MAX_TAGS)) !== null) return true;
  return isPlainObject(m.metadata) && metadataTooLarge(m.metadata) !== null;
}

/**
 * POST /import（管理者だけ。id・作成者・スコープを指定して書き込め、既存の記憶を上書きできるため）。
 * 同じ id の記憶は置き換える（版・廃止の印・key は初めの値に戻る。Python 版と同じ）。
 * 本文などが長さの上限を超えて飛ばした項目があれば、その id を応答の skipped_too_long に入れる（id の無い項目は null）。
 * 上限を下げる前に保存された長い記憶が、移すときに黙って消えないようにするため。
 * 見出しが不正で見出しだけを無しにして入れた項目があれば、その id を応答の headline_dropped に入れる。
 */
export async function importMemories(c: Ctx): Promise<Response> {
  const { raw } = await readBody<Record<string, unknown>>(c, {}).catch((e) => {
    // 本文は「辞書」として受ける（項目を持つモデルではない）ので、辞書でない本文の誤りの種類が違う
    if (e instanceof HttpError && e.status === 422 && Array.isArray(e.detail) && e.detail[0]?.type === "model_attributes_type") {
      throw new HttpError(422, [{ ...e.detail[0], type: "dict_type", msg: "Input should be a valid dictionary" }]);
    }
    throw e;
  });
  const user = await currentUser(c);
  requireAdmin(user);
  const data = raw as Record<string, unknown>;
  const memories = Object.prototype.hasOwnProperty.call(data, "memories") ? data.memories : [];
  if (!Array.isArray(memories)) throw new HttpError(422, "memories は配列で指定してください");
  const items = memories.map((m) => parseImportItem(m, user.userId)).filter((item): item is ImportItem => item !== null);
  const statements = items.map(importStatement);
  const headlineDropped = items.filter((item) => item.headline_dropped).map((item) => item.id);
  const tooLong = memories
    .filter((m): m is Record<string, unknown> => isPlainObject(m) && importTooLong(m))
    .map((m) => (typeof m.id === "string" ? m.id : null));
  const db = c.get("db");
  let imported = 0;
  for (let i = 0; i < statements.length; i += IMPORT_CHUNK) {
    const chunk = statements.slice(i, i + IMPORT_CHUNK);
    await db.batch(chunk);
    imported += chunk.length;
  }
  await db.batch([auditStatement(user.userId, "import_memories", null, null, { imported_count: imported }, null)]);
  return c.json({
    imported,
    ...(tooLong.length > 0 ? { skipped_too_long: tooLong } : {}),
    ...(headlineDropped.length > 0 ? { headline_dropped: headlineDropped } : {}),
  });
}
