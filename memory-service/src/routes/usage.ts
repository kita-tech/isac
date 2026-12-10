// 記憶の使われ方（見せた・読んだ・使った）の記録。
// 設計: docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md
import { type Ctx, currentUser, readBody } from "../context";
import type { CurrentUser } from "../core/auth";
import { USAGE_CLEANUP_ROWS, USAGE_KEEP_DAYS, USAGE_MAX_REPORT_BYTES } from "../core/constants";
import { HttpError } from "../core/errors";
import { daysFromNow, nowIso, toIso } from "../core/time";
import { USAGE_TURN_PATTERN, type UsageReport, UsageReportModel } from "../core/validate";
import type { Db, Statement } from "../db/types";

const DAY_MS = 86400000;
const TURN_RE = new RegExp(USAGE_TURN_PATTERN);

/**
 * 全文の読み取りを記録する（GET /memory/{id}?turn=<印>）。印の形でなければ何もしない。
 * どの発言のものかは、まだ報告が届いていないので見ない（集計のときに突き合わせる）。失敗しても読み取りを止めない。
 */
export async function recordUsageRead(db: Db, user: CurrentUser, turn: string | undefined, memoryId: string): Promise<void> {
  if (turn === undefined || !TURN_RE.test(turn)) return;
  try {
    await db.run("INSERT OR IGNORE INTO usage_reads (turn, user_id, memory_id, read_at) VALUES (?, ?, ?, ?)", [turn, user.userId, memoryId, nowIso()]);
  } catch (e) {
    console.error("読み取りの記録に失敗した", e);
  }
}

/** 見せた日時を DB の時刻の形に直す。日時でない・保存する期間の外なら null */
function shownAt(text: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/.exec(text);
  const ms = m ? Date.parse(m[1] + (m[2] ?? "Z")) : NaN; // タイムゾーンが無ければ UTC
  if (Number.isNaN(ms) || ms < Date.now() - USAGE_KEEP_DAYS * DAY_MS || ms > Date.now() + DAY_MS) return null;
  return toIso(ms);
}

/** 保存する期間を過ぎた記録を、表ごとに少しずつ消す文（発言の行は、その記憶の行が無くなってから） */
function cleanupStatements(): Statement[] {
  const params = [daysFromNow(-USAGE_KEEP_DAYS), USAGE_CLEANUP_ROWS];
  const sameTurn = "i.user_id = t.user_id AND i.session_id = t.session_id AND i.turn = t.turn";
  return [
    { sql: `DELETE FROM usage_items WHERE rowid IN (SELECT i.rowid FROM usage_turns t JOIN usage_items i ON ${sameTurn} WHERE t.shown_at < ? LIMIT ?)`, params },
    { sql: `DELETE FROM usage_turns WHERE rowid IN (SELECT t.rowid FROM usage_turns t WHERE t.shown_at < ? AND NOT EXISTS (SELECT 1 FROM usage_items i WHERE ${sameTurn}) LIMIT ?)`, params },
    { sql: "DELETE FROM usage_reads WHERE rowid IN (SELECT rowid FROM usage_reads WHERE read_at < ? LIMIT ?)", params },
  ];
}

/** POST /usage/report（フックが、発言ごとの「見せた記憶とその結果」をまとめて送る。すでにある発言は変えない） */
export async function postUsageReport(c: Ctx): Promise<Response> {
  const { value } = await readBody<UsageReport>(c, UsageReportModel);
  const user = await currentUser(c);
  const seen = new Set<string>();
  const accepted: unknown[] = [];
  const results: { turn: string; session_id: string; result: "accepted" | "rejected"; reason?: string }[] = [];
  for (const turn of value.turns) {
    const at = shownAt(turn.shown_at);
    let reason: string | undefined;
    if (!(await user.canAccessProject(turn.project_id))) reason = "No access to this project";
    else if (at === null) reason = "shown_at is invalid or out of range";
    results.push({ turn: turn.turn, session_id: turn.session_id, result: reason ? "rejected" : "accepted", ...(reason ? { reason } : {}) });
    const key = JSON.stringify([turn.session_id, turn.turn]);
    if (reason || seen.has(key)) continue; // 同じ要求の中の同じ発言は、最初のものだけ
    seen.add(key);
    accepted.push({ ...turn, shown_at: at });
  }
  // 発言ごとに文を分けず、JSON の 1 つの値を SQL の中で広げる（D1 は 1 回の呼び出しで流せる文の数に上限があるため）
  const json = JSON.stringify(accepted);
  if (new TextEncoder().encode(json).length > USAGE_MAX_REPORT_BYTES) throw new HttpError(422, `報告が大きすぎる（${USAGE_MAX_REPORT_BYTES} バイトまで）`);
  await c.get("db").batch([
    // 記憶の行を先に入れる（発言の行がまだ無いときだけ）。後に入れると、すでにある発言に別の記憶の行が足される
    {
      sql: `INSERT OR IGNORE INTO usage_items (user_id, session_id, turn, memory_id, outcome, layer, score, weight, terms)
            SELECT ?1, json_extract(t.value, '$.session_id'), json_extract(t.value, '$.turn'), json_extract(i.value, '$.memory_id'),
              json_extract(i.value, '$.outcome'), json_extract(i.value, '$.layer'), json_extract(i.value, '$.score'),
              json_extract(i.value, '$.weight'), json_extract(i.value, '$.terms')
            FROM json_each(?2) t, json_each(t.value, '$.items') i
            WHERE NOT EXISTS (SELECT 1 FROM usage_turns u WHERE u.user_id = ?1
              AND u.session_id = json_extract(t.value, '$.session_id') AND u.turn = json_extract(t.value, '$.turn'))`,
      params: [user.userId, json],
    },
    {
      sql: `INSERT OR IGNORE INTO usage_turns (user_id, session_id, turn, project_id, status, shown_at, received_at)
            SELECT ?1, json_extract(value, '$.session_id'), json_extract(value, '$.turn'), json_extract(value, '$.project_id'),
              json_extract(value, '$.status'), json_extract(value, '$.shown_at'), ?3
            FROM json_each(?2)`,
      params: [user.userId, json, nowIso()],
    },
    ...cleanupStatements(),
  ]);
  return c.json({ results });
}
