// 記憶の使われ方（見せた・読んだ・使った）の記録と集計。
// 設計: docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md
import { type Ctx, currentUser, readBody, readQuery } from "../context";
import { type CurrentUser, readableScopeFilter, requireProjectAccess } from "../core/auth";
import { USAGE_CLEANUP_ROWS, USAGE_KEEP_DAYS, USAGE_MAX_REPORT_BYTES } from "../core/constants";
import { HttpError, validationError } from "../core/errors";
import { daysFromNow, nowIso, toIso } from "../core/time";
import {
  USAGE_SCENES, USAGE_TURN_PATTERN, UsageDailyQueryModel, UsageMemoriesQueryModel, type UsageReport, UsageReportModel, UsageScenesQueryModel,
} from "../core/validate";
import type { Db, Statement } from "../db/types";

const DAY_MS = 86400000;
const TURN_RE = new RegExp(USAGE_TURN_PATTERN);
/** usage_items（i）と usage_turns（t）が同じ発言のものである条件 */
const sameTurn = "i.user_id = t.user_id AND i.session_id = t.session_id AND i.turn = t.turn";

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
  return [
    { sql: `DELETE FROM usage_items WHERE rowid IN (SELECT i.rowid FROM usage_turns t JOIN usage_items i ON ${sameTurn} WHERE t.shown_at < ? LIMIT ?)`, params },
    { sql: `DELETE FROM usage_turns WHERE rowid IN (SELECT t.rowid FROM usage_turns t WHERE t.shown_at < ? AND NOT EXISTS (SELECT 1 FROM usage_items i WHERE ${sameTurn}) LIMIT ?)`, params },
    { sql: "DELETE FROM usage_reads WHERE rowid IN (SELECT rowid FROM usage_reads WHERE read_at < ? LIMIT ?)", params },
    // 場面ごとの回数は日（日本時間）で持つので、保存する期間の始まりの日より前を消す
    {
      sql: "DELETE FROM usage_scene_counts WHERE rowid IN (SELECT rowid FROM usage_scene_counts WHERE day < ? LIMIT ?)",
      params: [jstDate(Date.now(), USAGE_KEEP_DAYS), USAGE_CLEANUP_ROWS],
    },
  ];
}

/** 場面の並びから、知らない値と重複を落とす（決まった順に並べない。送られた順の最初のものを残す） */
function knownScenes(list: string[]): string[] {
  return [...new Set(list.filter((scene) => USAGE_SCENES.includes(scene)))];
}

/**
 * 受けた発言に、場面ごとの回数を数えるための値を付ける。
 * matched が無い（古い形の）発言は shown・scenes を NULL のままにし、場面の回数は数えない。
 * matched の同じ記憶は 1 つにまとめ（場面は足し合わせる）、場面が 1 つも残らない記憶は数えない。
 * shown は matched と items を合わせた記憶の数（matched の外を使った報告があっても、見せた ≧ 読んだ を保つ）。
 */
function withSceneCounts(turn: UsageReport["turns"][number], shownAt: string): Record<string, unknown> {
  const scenes = turn.scenes === null ? null : knownScenes(turn.scenes);
  if (turn.matched === null) return { ...turn, shown_at: shownAt, scenes: scenes && JSON.stringify(scenes), shown: null, matched: [] };
  const scenesOf = new Map<string, string[]>();
  for (const m of turn.matched) scenesOf.set(m.memory_id, knownScenes([...(scenesOf.get(m.memory_id) ?? []), ...m.scenes]));
  const outcomeOf = new Map(turn.items.map((item) => [item.memory_id, item.outcome]));
  const matched = [...scenesOf].filter(([, list]) => list.length > 0).map(([memory_id, list]) => {
    const outcome = outcomeOf.get(memory_id);
    return { memory_id, scenes: list, read: outcome === "used" || outcome === "skipped" ? 1 : 0, used: outcome === "used" ? 1 : 0 };
  });
  const shown = new Set([...scenesOf.keys(), ...outcomeOf.keys()]).size;
  return { ...turn, shown_at: shownAt, scenes: scenes && JSON.stringify(scenes), shown, matched, day: jstDate(Date.parse(shownAt), 0) };
}

/** POST /usage/report（フックが、発言ごとの「見せた記憶とその結果」をまとめて送る。すでにある発言は変えない） */
export async function postUsageReport(c: Ctx): Promise<Response> {
  const { value } = await readBody<UsageReport>(c, UsageReportModel);
  const user = await currentUser(c);
  const seen = new Set<string>();
  const accepted: unknown[] = [];
  const results: { turn: string; session_id: string; result: "accepted" | "rejected"; reason?: string }[] = [];
  value.turns.forEach((turn, i) => {
    // items が空でよいのは matched があるときだけ
    if (turn.items.length === 0 && turn.matched === null) {
      throw validationError("body", [{ type: "too_short", loc: ["turns", i, "items"], msg: "List should have at least 1 item after validation, not 0", input: turn.items }]);
    }
  });
  for (const turn of value.turns) {
    const at = shownAt(turn.shown_at);
    let reason: string | undefined;
    if (!(await user.canAccessProject(turn.project_id))) reason = "No access to this project";
    else if (at === null) reason = "shown_at is invalid or out of range";
    results.push({ turn: turn.turn, session_id: turn.session_id, result: reason ? "rejected" : "accepted", ...(reason ? { reason } : {}) });
    const key = JSON.stringify([turn.session_id, turn.turn]);
    if (reason || seen.has(key)) continue; // 同じ要求の中の同じ発言は、最初のものだけ
    seen.add(key);
    accepted.push(withSceneCounts(turn, at!));
  }
  // 発言ごとに文を分けず、JSON の 1 つの値を SQL の中で広げる（D1 は 1 回の呼び出しで流せる文の数に上限があるため）
  const json = JSON.stringify(accepted);
  if (new TextEncoder().encode(json).length > USAGE_MAX_REPORT_BYTES) throw new HttpError(422, `報告が大きすぎる（${USAGE_MAX_REPORT_BYTES} バイトまで）`);
  await c.get("db").batch([
    // 場面ごとの回数を先に足す（発言の行がまだ無いときだけ。後にすると、送り直しの発言も数えてしまう）。
    // 報告のある発言（reported・forced）だけを数える。同じ記憶・場面・日は 1 つの行にまとめて足す
    {
      sql: `INSERT INTO usage_scene_counts (project_id, memory_id, scene, day, shown, read, used)
            SELECT json_extract(t.value, '$.project_id'), json_extract(m.value, '$.memory_id'), s.value, json_extract(t.value, '$.day'),
              COUNT(*), SUM(json_extract(m.value, '$.read')), SUM(json_extract(m.value, '$.used'))
            FROM json_each(?2) t, json_each(t.value, '$.matched') m, json_each(m.value, '$.scenes') s
            WHERE json_extract(t.value, '$.status') IN ('reported', 'forced')
              AND NOT EXISTS (SELECT 1 FROM usage_turns u WHERE u.user_id = ?1
                AND u.session_id = json_extract(t.value, '$.session_id') AND u.turn = json_extract(t.value, '$.turn'))
            GROUP BY 1, 2, 3, 4
            ON CONFLICT (project_id, memory_id, scene, day)
            DO UPDATE SET shown = shown + excluded.shown, read = read + excluded.read, used = used + excluded.used`,
      params: [user.userId, json],
    },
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
      sql: `INSERT OR IGNORE INTO usage_turns (user_id, session_id, turn, project_id, status, shown_at, received_at, shown, scenes)
            SELECT ?1, json_extract(value, '$.session_id'), json_extract(value, '$.turn'), json_extract(value, '$.project_id'),
              json_extract(value, '$.status'), json_extract(value, '$.shown_at'), ?3, json_extract(value, '$.shown'), json_extract(value, '$.scenes')
            FROM json_each(?2)`,
      params: [user.userId, json, nowIso()],
    },
    ...cleanupStatements(),
  ]);
  return c.json({ results });
}

/** 日ごとの集計は日本時間で区切る */
const JST_MS = 9 * 3600000;
const JST_DATE = "date(t.shown_at, '+9 hours')";

/** 日本時間の日付（今日から daysAgo 日前） */
function jstDate(nowMs: number, daysAgo: number): string {
  return new Date(nowMs + JST_MS - daysAgo * DAY_MS).toISOString().slice(0, 10);
}

/** 今日を含む days 日間の始まり（日本時間の 0 時）を、DB の時刻の形（UTC）にする */
function periodStart(nowMs: number, days: number): string {
  return toIso(Date.parse(`${jstDate(nowMs, days - 1)}T00:00:00Z`) - JST_MS);
}

/**
 * 記憶の件数（発言×記憶で数える）。「読んだ」は、全文の読み取りの記録があるものと、読んだと報告したもの（used・skipped）。
 * こうすると、見せた ≧ 読んだ ≧ 使った がいつも成り立つ。
 */
const COUNTS = `COUNT(*) AS shown,
  SUM(CASE WHEN i.outcome IN ('used', 'skipped')
    OR EXISTS (SELECT 1 FROM usage_reads r WHERE r.turn = i.turn AND r.user_id = i.user_id AND r.memory_id = i.memory_id) THEN 1 ELSE 0 END) AS read,
  SUM(CASE WHEN i.outcome = 'used' THEN 1 ELSE 0 END) AS used,
  SUM(CASE WHEN i.outcome = 'skipped' THEN 1 ELSE 0 END) AS skipped,
  SUM(CASE WHEN i.outcome = 'unread' THEN 1 ELSE 0 END) AS unread,
  SUM(CASE WHEN i.outcome IS NULL THEN 1 ELSE 0 END) AS unknown`;

interface Counts {
  shown: number;
  read: number;
  used: number;
  skipped: number;
  unread: number;
  unknown: number;
}

/**
 * GET /usage/daily（プロジェクトの日ごとの合計。利用者ごとの内訳は出さない）
 *
 * 発言ごとに数えてから日ごとに足す。shown（合った記憶の件数）のある発言は、見せた＝shown。
 * 報告のある発言（reported・forced）では shown − 使った − 読んで使わなかった が「読まなかった」、
 * 報告の無い発言（missing・interrupted）では同じ数が「分からない」。shown の無い古い発言は、記憶の行から数える。
 */
export async function getUsageDaily(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const { project_id: projectId, days } = readQuery<{ project_id: string; days: number }>(c, UsageDailyQueryModel);
  await requireProjectAccess(user, projectId);
  const now = Date.now();
  const where = "t.project_id = ? AND t.shown_at >= ?";
  const params = [projectId, periodStart(now, days)];
  const [counts, outside, turns] = await c.get("db").batch([
    {
      sql: `SELECT date, SUM(COALESCE(ts, n)) AS shown, SUM(read_n) AS read, SUM(used_n) AS used, SUM(skipped_n) AS skipped,
              SUM(CASE WHEN ts IS NULL THEN unread_n WHEN status IN ('reported', 'forced') THEN ts - used_n - skipped_n ELSE 0 END) AS unread,
              SUM(CASE WHEN ts IS NULL THEN unknown_n WHEN status IN ('reported', 'forced') THEN 0 ELSE ts - used_n - skipped_n END) AS unknown
            FROM (
              SELECT ${JST_DATE} AS date, t.status AS status, t.shown AS ts, COUNT(i.memory_id) AS n,
                COALESCE(SUM(CASE WHEN i.outcome IN ('used', 'skipped')
                  OR EXISTS (SELECT 1 FROM usage_reads r WHERE r.turn = i.turn AND r.user_id = i.user_id AND r.memory_id = i.memory_id) THEN 1 ELSE 0 END), 0) AS read_n,
                COALESCE(SUM(CASE WHEN i.outcome = 'used' THEN 1 ELSE 0 END), 0) AS used_n,
                COALESCE(SUM(CASE WHEN i.outcome = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped_n,
                COALESCE(SUM(CASE WHEN i.outcome = 'unread' THEN 1 ELSE 0 END), 0) AS unread_n,
                COALESCE(SUM(CASE WHEN i.outcome IS NULL AND i.memory_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS unknown_n
              FROM usage_turns t LEFT JOIN usage_items i ON ${sameTurn} WHERE ${where} GROUP BY t.user_id, t.session_id, t.turn
            ) GROUP BY date`,
      params,
    },
    // 索引の外を読んだもの（その発言で見せていない記憶の読み取り）。shown のある発言は、見せた記憶（matched）の記録を持たないので数えない
    {
      sql: `SELECT ${JST_DATE} AS date, COUNT(*) AS n FROM usage_turns t JOIN usage_reads r ON r.turn = t.turn AND r.user_id = t.user_id
            WHERE ${where} AND t.shown IS NULL AND NOT EXISTS (SELECT 1 FROM usage_items i WHERE ${sameTurn} AND i.memory_id = r.memory_id) GROUP BY 1`,
      params,
    },
    { sql: `SELECT ${JST_DATE} AS date, t.status, COUNT(*) AS n FROM usage_turns t WHERE ${where} GROUP BY 1, 2`, params },
  ]);
  const byDate = new Map(Array.from({ length: days }, (_, i) => {
    const date = jstDate(now, days - 1 - i);
    return [date, {
      date, shown: 0, read: 0, used: 0, skipped: 0, unread: 0, unknown: 0, read_outside: 0,
      turns: { reported: 0, forced: 0, missing: 0, interrupted: 0 } as Record<string, number>,
    }];
  }));
  // 期間に無い日付（時計の進んだ PC からの、明日の日付の発言）は捨てる
  for (const row of counts.rows as unknown as (Counts & { date: string })[]) {
    const day = byDate.get(row.date);
    if (day) Object.assign(day, row);
  }
  for (const row of outside.rows as unknown as { date: string; n: number }[]) {
    const day = byDate.get(row.date);
    if (day) day.read_outside = row.n;
  }
  for (const row of turns.rows as unknown as { date: string; status: string; n: number }[]) {
    const day = byDate.get(row.date);
    if (day) day.turns[row.status] = row.n;
  }
  return c.json({ project_id: projectId, timezone: "Asia/Tokyo", days: [...byDate.values()] });
}

/** GET /usage/memories（記憶ごとの合計。見せたのに使わなかった回数の多い順。今も有効で、その人が読める記憶だけ） */
export async function getUsageMemories(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const { project_id: projectId, days, limit } = readQuery<{ project_id: string; days: number; limit: number }>(c, UsageMemoriesQueryModel);
  await requireProjectAccess(user, projectId);
  const readable = readableScopeFilter(user);
  const rows = await c.get("db").all<Counts & { id: string; headline: string | null; type: string; scope: string }>(
    `SELECT m.id, m.headline, m.type, m.scope, ${COUNTS}
     FROM usage_turns t JOIN usage_items i ON ${sameTurn}
     JOIN (SELECT id, headline, type, scope FROM memories
       WHERE (deprecated IS NULL OR deprecated = FALSE) AND (expires_at IS NULL OR expires_at > ?)${readable.sql}) m ON m.id = i.memory_id
     WHERE t.project_id = ? AND t.shown_at >= ?
     GROUP BY m.id ORDER BY SUM(CASE WHEN i.outcome IN ('skipped', 'unread') THEN 1 ELSE 0 END) DESC, used ASC, shown DESC, m.id LIMIT ?`,
    [nowIso(), ...readable.params, projectId, periodStart(Date.now(), days), limit]);
  return c.json({ project_id: projectId, memories: rows });
}

/** GET /usage/scenes（記憶 × 場面ごとの合計。見せた回数の多い順。今も有効で、その人が読める記憶だけ。利用者は出さない） */
export async function getUsageScenes(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const { project_id: projectId, days } = readQuery<{ project_id: string; days: number }>(c, UsageScenesQueryModel);
  await requireProjectAccess(user, projectId);
  const readable = readableScopeFilter(user);
  const rows = await c.get("db").all<{ id: string; headline: string | null; scene: string; shown: number; read: number; used: number }>(
    `SELECT m.id, m.headline, c.scene, SUM(c.shown) AS shown, SUM(c.read) AS read, SUM(c.used) AS used
     FROM usage_scene_counts c
     JOIN (SELECT id, headline FROM memories
       WHERE (deprecated IS NULL OR deprecated = FALSE) AND (expires_at IS NULL OR expires_at > ?)${readable.sql}) m ON m.id = c.memory_id
     WHERE c.project_id = ? AND c.day >= ?
     GROUP BY m.id, c.scene ORDER BY shown DESC, m.id, c.scene`,
    [nowIso(), ...readable.params, projectId, jstDate(Date.now(), days - 1)]);
  return c.json({ project_id: projectId, scenes: rows });
}
