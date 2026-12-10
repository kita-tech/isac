// 記憶 1 件への操作: PATCH /memory/{id}・DELETE /memory/{id}・PATCH /memory/{id}/deprecate・
// GET /memory/{id}/revisions・POST /memory/{id}/feedback（Python 版だった頃の main.py の同名の処理の移植）。
import { type Ctx, currentUser, readBody } from "../context";
import type { CurrentUser } from "../core/auth";
import { actorOf, contentNotEmpty } from "../core/classify";
import { MAX_TAGS } from "../core/constants";
import { HttpError } from "../core/errors";
import { HEADLINE_REQUIRED, type MemoryRow, contentTooLong, derivedColumns, generateId, metadataTooLarge, normalizeHeadline, normalizeScenes, parseScenes, tagsTooLong, utf8Bytes } from "../core/memory";
import { pyPrefix, pyStrip } from "../core/py";
import { nowIso } from "../core/time";
import { DeprecateRequestModel, FeedbackRequestModel, MemoryUpdateModel } from "../core/validate";
import { DbError, type Statement, guard } from "../db/types";
import { fetchReadableMemory } from "./memory";
import { auditStatement, defaultExpiresAt, saveRevisionStatement, writeWithRetry } from "./store";

const IMMUTABLE_FIELDS = ["scope", "scope_id", "type", "source", "session_id"];
/** PATCH で更新できる metadata のキー（owner などの上書きを防ぐ） */
const PATCH_METADATA_KEYS = ["completed_at", "due_date", "priority", "status"];
/** type 別の、metadata の値の制限 */
const TYPE_METADATA_ENUM: Record<string, Record<string, string[]>> = { todo: { status: ["pending", "done"] } };
const REVIEW_FLAG_NEEDS_REVIEW = "needs_review";

interface MemoryUpdate {
  content: string | null;
  category: string | null;
  tags: string[] | null;
  add_tags: string[] | null;
  remove_tags: string[] | null;
  importance: number | null;
  summary: string | null;
  metadata: Record<string, unknown> | null;
  provisional: boolean | null;
  source_ref: string | null;
  review_flag: string | null;
  review_reason: string | null;
  headline: string | null;
  scenes: string[] | null;
}

/**
 * Python の repr と同じ表記（エラーの文面用）。文字列は、' を含み " を含まなければ " で囲む。
 * 小数の指数表記（1e-07 と 1e-7）と、JSON で 1.0 と書いた値（Python は 1.0、こちらは 1）は合わない（§13）。
 */
export function pyRepr(value: unknown): string {
  if (typeof value === "string") {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    let out = "";
    for (const ch of value) {
      const code = ch.codePointAt(0)!;
      if (ch === "\\") out += "\\\\";
      else if (ch === quote) out += `\\${ch}`;
      else if (ch === "\n") out += "\\n";
      else if (ch === "\r") out += "\\r";
      else if (ch === "\t") out += "\\t";
      else if (code < 0x20 || (code >= 0x7f && code <= 0xa0) || code === 0xad) out += `\\x${code.toString(16).padStart(2, "0")}`;
      else out += ch;
    }
    return `${quote}${out}${quote}`;
  }
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (typeof value === "object") return `{${Object.entries(value as object).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(", ")}}`;
  return String(value);
}

/** タグを小文字にして前後の空白を除き、空を除く */
const cleanTags = (tags: string[]): string[] => tags.filter((t) => pyStrip(t) !== "").map((t) => pyStrip(t.toLowerCase()));
/** 重複を除く（最初に出た順を保つ。Python 版は順が不定だった。§13 の 7） */
const unique = (tags: string[]): string[] => [...new Set(tags)];

/** 作成者か管理者だけが変えられる。読めない記憶は 404（fetchReadableMemory） */
function requireOwner(user: CurrentUser, row: MemoryRow, detail: string): void {
  if (!user.isAdmin && row.created_by !== user.userId) throw new HttpError(403, detail);
}

/** PATCH /memory/{id} */
export async function updateMemory(c: Ctx): Promise<Response> {
  const { value: update, fieldsSet, raw } = await readBody<MemoryUpdate>(c, MemoryUpdateModel);
  const user = await currentUser(c);
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const actor = actorOf(c.req.header("X-ISAC-Actor"));

  const response = await writeWithRetry(db, async () => {
    const warnings: string[] = [];
    if (raw !== null && typeof raw === "object" && IMMUTABLE_FIELDS.some((f) => f in (raw as object))) {
      warnings.push("scope, scope_id, type, source, session_id は変更できません（送信されたフィールドは無視されました）");
    }
    const row = await fetchReadableMemory(db, user, memoryId);
    requireOwner(user, row, "Cannot edit others' memories");

    // 監査ログに残す「何を変えたか」（Python 版と同じ並び・書き方）と、実際の SET 句
    const updates: string[] = [];
    const sets: string[] = [];
    const params: unknown[] = [];
    const set = (clause: string, ...values: unknown[]) => {
      updates.push(clause);
      sets.push(clause);
      params.push(...values);
    };

    let content = row.content;
    if (update.content !== null) {
      if (!contentNotEmpty(update.content)) throw new HttpError(422, "コンテンツは空にできません");
      const tooLong = contentTooLong(update.content);
      if (tooLong) throw new HttpError(422, tooLong);
      // 本文の値が実際に変わるとき、todo 以外は見出しも必須（古い本文の見出しを残さない）。
      // 比べるのは保存する値どうし（PATCH の本文は readBody が NUL を除いた値をそのまま書く）
      if (update.content !== row.content && row.type !== "todo" && update.headline === null) {
        throw new HttpError(422, HEADLINE_REQUIRED);
      }
      content = update.content;
      set("content = ?", content);
    }
    if (update.headline !== null) {
      const headline = normalizeHeadline(update.headline);
      if (!headline.ok) throw new HttpError(422, headline.reason);
      set("headline = ?", headline.value);
    }
    if (update.scenes !== null) {
      const scenes = normalizeScenes(update.scenes);
      if (!scenes.ok) throw new HttpError(422, scenes.reason);
      set("scenes = ?", scenes.value && JSON.stringify(scenes.value)); // 空の配列なら外す（NULL）
    }
    if (update.category !== null) set("category = ?", update.category);
    if (update.importance !== null) set("importance = ?", update.importance);
    if (update.summary !== null) {
      updates.push("summary_source = 'writer'");
      sets.push("summary_source = 'writer'");
      set("summary = ?", update.summary);
    }

    // タグ: tags は置き換え。無ければ add_tags / remove_tags を今のタグに当てる
    const currentTags: string[] = row.tags ? JSON.parse(row.tags) : [];
    let newTags: string[] | null = null;
    if (update.tags !== null) {
      newTags = unique(cleanTags(update.tags));
    } else {
      if (update.add_tags && update.add_tags.length) newTags = unique([...currentTags, ...cleanTags(update.add_tags)]);
      if (update.remove_tags && update.remove_tags.length) {
        const remove = new Set(update.remove_tags.map((t) => pyStrip(t.toLowerCase())));
        newTags = (newTags ?? currentTags).filter((t) => !remove.has(t));
      }
    }
    if (newTags !== null) {
      // 長さは、今回送られて実際に使うタグだけを見る（tags があれば add_tags は使わない。以前の上限で付いた長いタグが残っていても、ほかのタグの追加・削除は通す）
      const longTag = tagsTooLong(cleanTags(update.tags ?? update.add_tags ?? []));
      if (longTag) throw new HttpError(422, longTag);
      newTags = newTags.slice(0, MAX_TAGS);
      set("tags = ?", JSON.stringify(newTags));
    }

    // metadata: 既存にマージする。更新できるキー以外は反映せず、ignored_fields と warnings で知らせる
    let ignoredFields: string[] = [];
    if (update.metadata !== null) {
      const current: Record<string, unknown> = JSON.parse(row.metadata || "{}");
      const accepted = Object.fromEntries(Object.entries(update.metadata).filter(([k]) => PATCH_METADATA_KEYS.includes(k)));
      ignoredFields = Object.keys(update.metadata).filter((k) => !PATCH_METADATA_KEYS.includes(k)).map((k) => `metadata.${k}`).sort();
      for (const [key, allowed] of Object.entries(TYPE_METADATA_ENUM[row.type] ?? {})) {
        if (key in accepted && !allowed.includes(accepted[key] as string)) {
          throw new HttpError(422, `metadata.${key} は ${allowed.join(", ")} のどれか（受け取った値: ${pyRepr(accepted[key])}）`);
        }
      }
      if (Object.keys(accepted).length) {
        const bytesBefore = utf8Bytes(JSON.stringify(current));
        Object.assign(current, accepted);
        // 上限を超えていて、かつ更新で大きくなるときだけ断る（以前の上限で保存された大きな metadata でも、todo を完了にできるように）
        const bigMetadata = metadataTooLarge(current);
        if (bigMetadata && utf8Bytes(JSON.stringify(current)) > bytesBefore) throw new HttpError(422, bigMetadata);
        set("metadata = ?", JSON.stringify(current));
      }
      if (ignoredFields.length) {
        warnings.push(`更新できない metadata のキーは反映していない: ${ignoredFields.join(", ")}` +
          `（PATCH で更新できるのは ${PATCH_METADATA_KEYS.join(", ")} だけ。owner は保存時に決まり、変えられない）`);
      }
      // todo の期限は状態に合わせる: 完了にしたらその時点から数え、未完了に戻したら外す
      if (row.type === "todo" && "status" in accepted) set("expires_at = ?", defaultExpiresAt("todo", current));
    }

    if (update.provisional !== null) set("provisional = ?", update.provisional ? 1 : 0);
    if (update.source_ref !== null) set("source_ref = ?", update.source_ref);
    // 「要確認」の印: null を明示して送ると外す。値を送ると付ける
    if (fieldsSet.has("review_flag")) {
      if (update.review_flag) {
        set("review_flag = ?", update.review_flag);
        set("review_reason = ?", update.review_reason);
        set("review_flagged_at = ?", nowIso());
      } else {
        // 確認して問題なかった。確認した時刻を残し、1 年たつまでは経過年数による印を付け直さない
        for (const clause of ["review_flag = NULL", "review_reason = NULL", "review_flagged_at = NULL"]) {
          updates.push(clause);
          sets.push(clause);
        }
        set("review_checked_at = ?", nowIso());
      }
    }

    if (updates.length === 0) {
      if (ignoredFields.length) {
        // 送られたものが全部反映できないキーだった。成功を装わない
        throw new HttpError(400, {
          message: "No updates provided（送られた metadata のキーはどれも更新できない）",
          ignored_fields: ignoredFields,
          updatable_metadata_keys: PATCH_METADATA_KEYS,
        });
      }
      throw new HttpError(400, "No updates provided");
    }

    // 変える前の版を履歴に残し、版の番号を 1 増やす。読んだときの版のままであることを確かめてから書く
    const readRevision = row.revision || 1;
    const revision = readRevision + 1;
    set("revision = ?", revision);
    // 本文かタグが変わったら、検索用の列も一緒に書き直す（監査ログの「何を変えたか」には入れない）
    if (update.content !== null || newTags !== null) {
      const derived = derivedColumns(content, newTags ?? currentTags);
      sets.push("tokens = ?", "content_norm = ?", "tags_norm = ?");
      params.push(derived.tokens, derived.content_norm, derived.tags_norm);
    }
    const statements: Statement[] = [
      guard("id = ? AND COALESCE(revision, 1) = ?", [memoryId, readRevision]),
      saveRevisionStatement(row, user.userId),
      { sql: `UPDATE memories SET ${sets.join(", ")} WHERE id = ?`, params: [...params, memoryId] },
      auditStatement(user.userId, "update_memory", "memory", memoryId, { actor, updates }, null),
    ];

    const result: Record<string, unknown> = {
      id: memoryId,
      message: "Memory updated",
      category: update.category !== null ? update.category : row.category,
      tags: newTags ?? currentTags,
      importance: update.importance !== null ? update.importance : row.importance,
      revision,
      provisional: update.provisional !== null ? update.provisional : !!row.provisional,
    };
    if (ignoredFields.length) result.ignored_fields = ignoredFields;
    if (warnings.length) result.warnings = warnings;
    return { statements, result };
  });
  return c.json(response);
}

/** DELETE /memory/{id} */
export async function deleteMemory(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const row = await fetchReadableMemory(db, user, memoryId);
  requireOwner(user, row, "Cannot delete others' memories");
  await db.batch([
    { sql: "DELETE FROM memories WHERE id = ?", params: [memoryId] },
    { sql: "DELETE FROM memory_revisions WHERE memory_id = ?", params: [memoryId] },
    auditStatement(user.userId, "delete_memory", "memory", memoryId, null, null),
  ]);
  return c.json({ message: "Memory deleted", id: memoryId });
}

/** PATCH /memory/{id}/deprecate（廃止・復元） */
export async function deprecateMemory(c: Ctx): Promise<Response> {
  const { value: request } = await readBody<{ deprecated: boolean; superseded_by: string | null }>(c, DeprecateRequestModel);
  const user = await currentUser(c);
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const actor = actorOf(c.req.header("X-ISAC-Actor"));
  const row = await fetchReadableMemory(db, user, memoryId);
  requireOwner(user, row, "Cannot modify others' memories");

  if (request.deprecated) {
    if (request.superseded_by) {
      const successor = await db.all("SELECT id FROM memories WHERE id = ?", [request.superseded_by]);
      if (successor.length === 0) throw new HttpError(400, "Superseding memory not found");
    }
    await db.batch([
      { sql: "UPDATE memories SET deprecated = TRUE, superseded_by = ? WHERE id = ?", params: [request.superseded_by, memoryId] },
      auditStatement(user.userId, "deprecate_memory", "memory", memoryId, { actor, superseded_by: request.superseded_by }, null),
    ]);
    return c.json({ id: memoryId, message: "Memory deprecated", deprecated: true, superseded_by: request.superseded_by });
  }
  try {
    await db.batch([
      { sql: "UPDATE memories SET deprecated = FALSE, superseded_by = NULL WHERE id = ?", params: [memoryId] },
      auditStatement(user.userId, "restore_memory", "memory", memoryId, null, null),
    ]);
  } catch (e) {
    // 同じ key の有効な記憶がすでにある（key は有効な記憶の間で一意）
    if (e instanceof DbError && e.kind === "unique") throw new HttpError(409, "同じ key の有効な記憶があるため復元できない。先にそちらを廃止すること");
    throw e;
  }
  return c.json({ id: memoryId, message: "Memory restored", deprecated: false, superseded_by: null });
}

interface RevisionRow {
  revision: number;
  content: string;
  summary: string | null;
  headline: string | null;
  scenes: string | null;
  category: string | null;
  tags: string | null;
  importance: number | null;
  metadata: string | null;
  expires_at: string | null;
  provisional: number | null;
  source_ref: string | null;
  changed_by: string | null;
  changed_at: string;
}

/** GET /memory/{id}/revisions（以前の版を古い順に。今の版は含めない） */
export async function getMemoryRevisions(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const row = await fetchReadableMemory(db, user, memoryId);
  const rows = await db.all<RevisionRow>("SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY revision", [memoryId]);
  return c.json({
    memory_id: memoryId,
    current_revision: row.revision || 1,
    revisions: rows.map((r) => ({
      revision: r.revision,
      content: r.content,
      summary: r.summary,
      headline: r.headline ?? null,
      scenes: parseScenes(r.scenes),
      category: r.category,
      tags: r.tags ? JSON.parse(r.tags) : [],
      importance: r.importance,
      metadata: JSON.parse(r.metadata || "{}"),
      expires_at: r.expires_at,
      provisional: !!r.provisional,
      source_ref: r.source_ref,
      changed_by: r.changed_by,
      changed_at: r.changed_at,
    })),
  });
}

/** POST /memory/{id}/feedback（stale / wrong は「要確認」の印を付ける。廃止はしない。useful は記録だけ） */
export async function memoryFeedback(c: Ctx): Promise<Response> {
  const { value: body } = await readBody<{ verdict: string; reason: string | null; session_id: string | null }>(c, FeedbackRequestModel);
  const user = await currentUser(c);
  const flagged = body.verdict === "stale" || body.verdict === "wrong";
  const reason = body.reason ? pyStrip(body.reason) : "";
  if (flagged && !reason) throw new HttpError(422, "stale / wrong には reason（なぜ古い・誤りと思ったか）が必要");
  const db = c.get("db");
  const memoryId = c.req.param("id")!;
  const actor = actorOf(c.req.header("X-ISAC-Actor"));
  const now = nowIso();
  await fetchReadableMemory(db, user, memoryId);

  const statements: Statement[] = [{
    sql: "INSERT INTO memory_feedback (id, memory_id, verdict, reason, session_id, actor, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    params: [generateId(), memoryId, body.verdict, body.reason, body.session_id, actor, user.userId, now],
  }];
  if (flagged) {
    const label = body.verdict === "stale" ? "古い可能性" : "誤りの可能性";
    statements.push({
      sql: "UPDATE memories SET review_flag = ?, review_reason = ?, review_flagged_at = ? WHERE id = ?",
      params: [REVIEW_FLAG_NEEDS_REVIEW, pyPrefix(`${label}: ${reason}`, 200), now, memoryId],
    });
  }
  statements.push(auditStatement(user.userId, "memory_feedback", "memory", memoryId, { actor, verdict: body.verdict, flagged }, null));
  await db.batch(statements);
  return c.json({ memory_id: memoryId, verdict: body.verdict, review_flag: flagged ? REVIEW_FLAG_NEEDS_REVIEW : null });
}
