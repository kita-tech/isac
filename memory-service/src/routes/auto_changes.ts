// AI が自動で行った変更の一覧と、抜き取りの監査（Python 版だった頃の main.py の auto_changes 系の移植）。
// 監査ログ（audit_logs）のうち、X-ISAC-Actor つきで行われた操作を、変更 1 件ずつに分けて見せる。
import { type Ctx, currentUser, readBody, readQuery } from "../context";
import { type CurrentUser, canReadMemory, readableScopeFilter } from "../core/auth";
import { HttpError } from "../core/errors";
import { type MemoryRow, rowToMemory } from "../core/memory";
import { pyFalsy, pyRound, pyStrip } from "../core/py";
import { isIsoDatetime, nowIso } from "../core/time";
import { AuditRequestModel, type Model } from "../core/validate";
import { type Db, chunks } from "../db/types";

const REVIEW_FLAG_NEEDS_REVIEW = "needs_review";
const requiredStr = { field: { kind: "str" }, required: true } as const;
const actorField = { field: { kind: "str" }, default: () => "auto-summary" } as const;
const SummaryQueryModel: Model = { since: requiredStr, actor: actorField };
const ListQueryModel: Model = {
  since: requiredStr,
  actor: actorField,
  kind: { field: { kind: "str" }, nullable: true },
  limit: { field: { kind: "int", ge: 1, le: 500 }, default: () => 50 },
};
const SampleQueryModel: Model = {
  since: requiredStr,
  actor: actorField,
  kind: { field: { kind: "str" }, default: () => "superseded,flagged,global_stored" },
  n: { field: { kind: "int", ge: 1, le: 50 }, default: () => 5 },
};
const ActorQueryModel: Model = { actor: actorField };
const StatsQueryModel: Model = { since: { field: { kind: "str" }, default: () => "0000" } };

function requireIsoDatetime(value: string): void {
  if (!isIsoDatetime(value)) throw new HttpError(422, "expires_at は ISO 8601 形式で指定してください（例: 2025-12-31T23:59:59）");
}

const kindSet = (kind: string): Set<string> => new Set(kind.split(",").map(pyStrip));

interface AuditLogRow {
  id: string;
  action: string;
  resource_id: string | null;
  details: string | null;
  created_at: string;
}

type Details = { superseded?: unknown; flagged?: unknown; operations?: unknown };
const parseDetails = (text: string | null): Details => JSON.parse(text || "{}") ?? {};
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const BATCH_OP_KINDS: Record<string, string> = { store: "stored", update: "updated", deprecate: "deprecated" };

export interface AutoChange {
  change_id: string;
  kind: string;
  audit_kind: string;
  scope: string | null;
  memory_id: string | null;
  related_id: string | null;
  at: string;
  audit?: { verdict: string; note: string | null } | null;
  memory?: unknown;
  related?: unknown;
}

/** id から、記憶の scope・scope_id・後継の id を引く（1 文に並べる id の数を分けて読む） */
async function memoryScopes(db: Db, ids: string[]): Promise<Map<string, { scope: string; scope_id: string | null; superseded_by: string | null }>> {
  const found = new Map<string, { scope: string; scope_id: string | null; superseded_by: string | null }>();
  for (const part of chunks([...new Set(ids)])) {
    const rows = await db.all<{ id: string; scope: string; scope_id: string | null; superseded_by: string | null }>(
      `SELECT id, scope, scope_id, superseded_by FROM memories WHERE id IN (${part.map(() => "?").join(", ")})`, part);
    for (const row of rows) found.set(row.id, row);
  }
  return found;
}

/**
 * 監査ログから、自動で行われた変更を 1 件ずつに分けて返す（新しい順）。
 * kind: stored（保存）/ updated（key での上書き）/ superseded（置き換えで廃止。memory_id が古い記憶、related_id が新しい記憶）/
 * deprecated（廃止）/ flagged（要確認の印）。change_id は「監査ログの ID:番号」で、監査の結果の記録に使う。
 */
export async function listAutoChanges(db: Db, since: string, actor: string, user: CurrentUser): Promise<AutoChange[]> {
  const rows = await db.all<AuditLogRow>(`
    SELECT id, action, resource_id, details, created_at FROM audit_logs
    WHERE created_at >= ? AND json_extract(details, '$.actor') = ?
    ORDER BY created_at DESC`, [since, actor]);

  // 1 回目: 監査ログを変更に分ける（まとめて保存での置き換えは、後継の id を後で記憶から引く）
  type Item = { kind: string; memoryId: string | null; related: string | null; lookupRelated: boolean };
  const perRow: { row: AuditLogRow; items: Item[] }[] = [];
  for (const row of rows) {
    const d = parseDetails(row.details);
    const items: Item[] = [];
    const item = (kind: string, memoryId: unknown, related: string | null = null, lookupRelated = false) =>
      items.push({ kind, memoryId: typeof memoryId === "string" ? memoryId : null, related, lookupRelated });
    if (row.action === "store_memory" || row.action === "upsert_memory") {
      item(row.action === "store_memory" ? "stored" : "updated", row.resource_id);
      for (const old of listOf(d.superseded)) item("superseded", old, row.resource_id);
    } else if (row.action === "update_memory") item("updated", row.resource_id);
    else if (row.action === "deprecate_memory") item("deprecated", row.resource_id);
    else if (row.action === "memory_feedback" && !pyFalsy(d.flagged)) item("flagged", row.resource_id);
    else if (row.action === "batch") {
      for (const op of listOf(d.operations)) {
        const kind = BATCH_OP_KINDS[String((op as { op?: unknown })?.op)];
        if (kind) item(kind, (op as { id?: unknown }).id);
      }
      for (const old of listOf(d.superseded)) item("superseded", old, null, true);
    }
    perRow.push({ row, items });
  }

  const scopes = await memoryScopes(db, perRow.flatMap((r) => r.items.map((i) => i.memoryId)).filter((id): id is string => !!id));
  const changes: AutoChange[] = [];
  for (const { row, items } of perRow) {
    for (const [n, it] of items.entries()) {
      const memory = it.memoryId ? scopes.get(it.memoryId) : undefined;
      // 読めない記憶（他のプロジェクトなど）の変更は出さない。消えた記憶の変更は管理者にだけ出す
      if (!(memory ? await canReadMemory(user, memory) : user.isAdmin)) continue;
      const scope = memory?.scope ?? null;
      // 全体共有（global）への保存・上書きは、監査では global_stored として分ける（全プロジェクトに注入され、誤りの影響が最も大きい）
      const auditKind = (it.kind === "stored" || it.kind === "updated") && scope === "global" ? "global_stored" : it.kind;
      changes.push({
        change_id: `${row.id}:${n}`, kind: it.kind, audit_kind: auditKind, scope, memory_id: it.memoryId,
        related_id: it.lookupRelated ? (memory?.superseded_by ?? null) : it.related, at: row.created_at,
      });
    }
  }
  return changes;
}

/** 今「要確認」の印が付いている、読める記憶の数 */
async function needsReviewTotal(db: Db, user: CurrentUser): Promise<number> {
  const readable = readableScopeFilter(user);
  const rows = await db.all<{ n: number }>(
    `SELECT COUNT(*) AS n FROM memories WHERE review_flag = ? AND (deprecated IS NULL OR deprecated = FALSE) ${readable.sql}`,
    [REVIEW_FLAG_NEEDS_REVIEW, ...readable.params]);
  return rows[0]?.n ?? 0;
}

/** GET /auto-changes/summary（自動で行われた操作の件数。1 日 1 行のまとめ用） */
export async function autoChangesSummary(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<{ since: string; actor: string }>(c, SummaryQueryModel);
  requireIsoDatetime(q.since);
  const db = c.get("db");
  const counts: Record<string, number> = { stored: 0, updated: 0, deprecated: 0, flagged: 0 };
  if (!user.isAdmin) {
    // 管理者でなければ、読める記憶の変更だけを数える
    for (const change of await listAutoChanges(db, q.since, q.actor, user)) counts[change.kind === "superseded" ? "deprecated" : change.kind]++;
  } else {
    // 管理者は、監査ログをそのまま数える（消えた記憶の変更も数に入る）
    const rows = await db.all<{ action: string; details: string | null }>(
      "SELECT action, details FROM audit_logs WHERE created_at >= ? AND json_extract(details, '$.actor') = ?", [q.since, q.actor]);
    for (const row of rows) {
      const d = parseDetails(row.details);
      if (row.action === "store_memory") counts.stored++;
      else if (row.action === "upsert_memory" || row.action === "update_memory") counts.updated++;
      else if (row.action === "deprecate_memory") counts.deprecated++;
      else if (row.action === "memory_feedback" && !pyFalsy(d.flagged)) counts.flagged++;
      else if (row.action === "batch") {
        for (const op of listOf(d.operations)) {
          const key = BATCH_OP_KINDS[String((op as { op?: unknown })?.op)];
          if (key) counts[key]++;
        }
      }
      counts.deprecated += listOf(d.superseded).length;
    }
  }
  return c.json({ since: q.since, actor: q.actor, counts, needs_review_total: await needsReviewTotal(db, user) });
}

/** GET /auto-changes（自動で行われた変更の一覧。監査の結果があれば audit に付ける） */
export async function autoChanges(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<{ since: string; actor: string; kind: string | null; limit: number }>(c, ListQueryModel);
  requireIsoDatetime(q.since);
  const kinds = q.kind ? kindSet(q.kind) : null;
  const db = c.get("db");
  const changes = (await listAutoChanges(db, q.since, q.actor, user))
    .filter((ch) => !kinds || kinds.has(ch.kind) || kinds.has(ch.audit_kind)).slice(0, q.limit);
  const audits = new Map<string, { verdict: string; note: string | null }>();
  for (const part of chunks(changes.map((ch) => ch.change_id))) {
    const rows = await db.all<{ change_id: string; verdict: string; note: string | null }>(
      `SELECT change_id, verdict, note FROM auto_change_audits WHERE change_id IN (${part.map(() => "?").join(", ")})`, part);
    for (const row of rows) audits.set(row.change_id, { verdict: row.verdict, note: row.note });
  }
  for (const change of changes) change.audit = audits.get(change.change_id) ?? null;
  return c.json({ changes, count: changes.length });
}

/** 配列から count 個を無作為に選ぶ（順も無作為） */
function sample<T>(items: T[], count: number): T[] {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

/** GET /auto-changes/sample（まだ監査していない変更を無作為に取り出し、関係する記憶の中身を付ける） */
export async function autoChangesSample(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<{ since: string; actor: string; kind: string; n: number }>(c, SampleQueryModel);
  requireIsoDatetime(q.since);
  const kinds = kindSet(q.kind);
  const db = c.get("db");
  const audited = new Set((await db.all<{ change_id: string }>("SELECT change_id FROM auto_change_audits")).map((r) => r.change_id));
  const pool = (await listAutoChanges(db, q.since, q.actor, user)).filter((ch) => kinds.has(ch.audit_kind) && !audited.has(ch.change_id));
  const picked = sample(pool, Math.min(q.n, pool.length));
  const ids = picked.flatMap((ch) => [ch.memory_id, ch.related_id]).filter((id): id is string => !!id);
  const memories = new Map<string, MemoryRow>();
  for (const part of chunks([...new Set(ids)])) {
    const rows = await db.all<MemoryRow>(`SELECT * FROM memories WHERE id IN (${part.map(() => "?").join(", ")})`, part);
    for (const row of rows) memories.set(row.id, row);
  }
  const readable = async (id: string) => {
    const row = memories.get(id);
    return row && (await canReadMemory(user, row)) ? rowToMemory(row) : null;
  };
  for (const change of picked) {
    if (change.memory_id) change.memory = await readable(change.memory_id);
    if (change.related_id) change.related = await readable(change.related_id);
  }
  return c.json({ changes: picked, count: picked.length, remaining_unaudited: pool.length - picked.length });
}

/** POST /auto-changes/audit（抜き取りの監査の結果を記録する。同じ変更をもう一度記録すると上書き） */
export async function auditAutoChange(c: Ctx): Promise<Response> {
  const { value: body } = await readBody<{ change_id: string; verdict: string; note: string | null }>(c, AuditRequestModel);
  const user = await currentUser(c);
  const { actor } = readQuery<{ actor: string }>(c, ActorQueryModel);
  const db = c.get("db");
  const auditId = body.change_id.split(":")[0];
  const exists = await db.all("SELECT 1 AS ok FROM audit_logs WHERE id = ?", [auditId]);
  const change = exists.length ? (await listAutoChanges(db, "0000", actor, user)).find((ch) => ch.change_id === body.change_id) : undefined;
  if (!change) throw new HttpError(404, "change not found");
  await db.run(
    "INSERT OR REPLACE INTO auto_change_audits (change_id, kind, verdict, note, audited_by, audited_at) VALUES (?, ?, ?, ?, ?, ?)",
    [body.change_id, change.audit_kind, body.verdict, body.note, user.userId, nowIso()]);
  return c.json({ change_id: body.change_id, kind: change.audit_kind, verdict: body.verdict });
}

/** GET /auto-changes/audit-stats（監査の集計。種類ごとの件数と誤りの率） */
export async function auditStats(c: Ctx): Promise<Response> {
  await currentUser(c);
  const { since } = readQuery<{ since: string }>(c, StatsQueryModel);
  const rows = await c.get("db").all<{ kind: string | null; verdict: string; n: number }>(
    "SELECT kind, verdict, COUNT(*) AS n FROM auto_change_audits WHERE audited_at >= ? GROUP BY kind, verdict", [since]);
  const byKind: Record<string, { correct: number; wrong: number; error_rate?: number | null }> = {};
  for (const row of rows) {
    const entry = (byKind[row.kind || "unknown"] ??= { correct: 0, wrong: 0 });
    (entry as Record<string, number>)[row.verdict] = row.n;
  }
  let correct = 0;
  let wrong = 0;
  for (const entry of Object.values(byKind)) {
    const total = entry.correct + entry.wrong;
    entry.error_rate = total ? pyRound(entry.wrong / total, 3) : null;
    correct += entry.correct;
    wrong += entry.wrong;
  }
  return c.json({ audited: correct + wrong, correct, wrong, error_rate: correct + wrong ? pyRound(wrong / (correct + wrong), 3) : null, by_kind: byKind });
}
