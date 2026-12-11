// POST /context/{project_id}/find: 場面と作業内容から、記憶の見出し（と ID）を返す（設計は
// docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md の §2）。
//
// 対象（読める global・自分の team・その project の、有効な決定・知見・作業）を 1 つの SELECT で新しい順に読み、
// 選んだ場面のどれかに合う記憶と場面の無い記憶を `scene` に全件、残りを作業内容の言葉との一致で並べた上位を `extra` に入れる。
// 言葉の珍しさは、対象のすべてで数える（scoreMasks を全行に 1 回）。アクセスの記録（access_count）は増やさない。
import { type Ctx, currentUser, readBody } from "../context";
import { CONTEXT_MAX_CANDIDATES, CONTEXT_MIN_WEIGHT, MEMORY_SCENES } from "../core/constants";
import { HttpError, validationError } from "../core/errors";
import { parseScenes } from "../core/memory";
import { noteCandidates } from "../core/state";
import { extractTerms, maskSql, scoreMasks } from "../core/text_match";
import { nowIso } from "../core/time";
import { type FindRequest, FindRequestModel } from "../core/validate";
import { EDIT_LOG_SQL } from "./context";
import { Params } from "./search";

/** 見出しが無い記憶に、要約（無ければ本文）から作る見出しの長さ（文字数） */
const FALLBACK_HEADLINE_LENGTH = 80;

interface FindRow {
  id: string;
  headline: string | null;
  summary: string | null;
  content_head: string | null;
  scenes: string | null;
  review_flag: string | null;
  m: string;
}

interface FindItem {
  id: string;
  headline: string;
  review_flag: string | null;
  scenes: string[];
}

/** 見出しを決める。無ければ、要約（無ければ本文）の改行を空白にして先頭 80 文字を取り、「（見出しなし）」を付ける */
function headlineOf(row: FindRow): string {
  if (row.headline) return row.headline;
  const source = (row.summary || row.content_head || "").replace(/[\r\n\u0085\u2028\u2029]+/g, " ").trim();
  return `${[...source].slice(0, FALLBACK_HEADLINE_LENGTH).join("")}（見出しなし）`;
}

/** POST /context/{project_id}/find */
export async function postFind(c: Ctx): Promise<Response> {
  const { value: req } = await readBody<FindRequest>(c, FindRequestModel);
  const user = await currentUser(c);
  const db = c.get("db");
  const projectId = c.req.param("project_id")!;
  if (!(await user.canAccessProject(projectId))) throw new HttpError(403, "No access to this project");

  const known: readonly string[] = MEMORY_SCENES;
  const bad = req.scenes.findIndex((scene) => !known.includes(scene));
  if (req.scenes.length === 0) {
    throw validationError("body", [{ type: "too_short", loc: ["scenes"], msg: "List should have at least 1 item after validation, not 0", input: req.scenes }]);
  }
  if (bad >= 0) {
    throw validationError("body", [{ type: "enum", loc: ["scenes", bad], msg: `Input should be ${MEMORY_SCENES.join(", ")}`, input: req.scenes[bad] }]);
  }
  const selected = new Set(req.scenes);

  const terms = extractTerms(req.query);
  const p = new Params(terms);
  const visible = [
    "scope = 'global'",
    ...(user.teamId ? [`(scope = 'team' AND scope_id = ${p.add(user.teamId)})`] : []),
    `(scope = 'project' AND scope_id = ${p.add(projectId)})`,
  ].join(" OR ");
  // 暫定の記憶は、書いたセッション自身にだけ見せる
  const sql =
    `SELECT id, headline, summary, substr(content, 1, ${FALLBACK_HEADLINE_LENGTH * 2}) AS content_head, scenes, review_flag, ${maskSql(terms.length)} AS m FROM memories ` +
    `WHERE (${visible}) AND type IN ('decision', 'knowledge', 'work')` +
    ` AND (COALESCE(provisional, 0) = 0 OR session_id = ${p.add(req.session_id)})` +
    ` AND (expires_at IS NULL OR expires_at > ${p.add(nowIso())}) AND (deprecated IS NULL OR deprecated = FALSE)${EDIT_LOG_SQL}` +
    ` ORDER BY created_at DESC, rowid DESC LIMIT ${p.add(CONTEXT_MAX_CANDIDATES)}`;
  const rows = (await db.all(sql, p.values)) as unknown as FindRow[];
  noteCandidates("context:find", rows.length, CONTEXT_MAX_CANDIDATES, c.get("config").candidateWarnRatio, projectId);

  const toItem = (row: FindRow): FindItem => ({ id: row.id, headline: headlineOf(row), review_flag: row.review_flag, scenes: parseScenes(row.scenes) });
  const scene: FindItem[] = [];
  const rest: { row: FindRow; index: number }[] = [];
  rows.forEach((row, index) => {
    const scenes = parseScenes(row.scenes);
    // 場面の無い記憶は、どの場面でも出す
    if (scenes.length === 0 || scenes.some((s) => selected.has(s))) scene.push(toItem(row));
    else rest.push({ row, index });
  });

  // 場面の外の記憶を、言葉との一致で並べる（点数は全行で 1 回。珍しさを対象のすべてで数えるため）
  const scores = scoreMasks(terms, rows.map((row) => row.m));
  const extra = req.extra === 0 ? [] : rest
    .filter(({ index }) => scores[index].score > 0 && scores[index].weight >= (CONTEXT_MIN_WEIGHT ?? 0))
    .sort((a, b) => scores[b.index].score - scores[a.index].score || a.index - b.index)
    .slice(0, req.extra)
    .map(({ row }) => toItem(row));
  return c.json({ scene, extra });
}
