// GET / POST /context/{project_id}（Python 版だった頃の main.py の build_context の移植）。
//
// 層ごとの候補は、id・トークン数・カテゴリ・「語ごとの一致の印」だけを DB から受け取る（本文は読まない）。
// クエリに一致した記憶（カテゴリ指定のときはそのカテゴリの記憶も）だけを入れ、一致が無い層は空にする（埋め合わせはしない）。
// 順位を付けた後、しきい値（min_score・min_ratio・min_weight。自分の todo の層とカテゴリが一致した記憶には当てない）で弱い一致を落とし、
// exclude_ids の記憶を外し、予算内の選択をアプリの中で行い、選ばれた記憶と、短くするために中身が要る記憶だけ本文を読む（§5）。
import { type Ctx, currentUser, readBody, readQuery } from "../context";
import { myTodosFilter } from "../core/auth";
import { type BudgetPick, perItemLimit, planWithinBudget } from "../core/budget";
import { CONTEXT_CATEGORY_BONUS, CONTEXT_MAX_CANDIDATES, CONTEXT_MIN_RATIO, CONTEXT_MIN_SCORE, CONTEXT_MIN_WEIGHT } from "../core/constants";
import { HttpError, validationError } from "../core/errors";
import { type MemoryResponse, type MemoryRow, rowToMemory } from "../core/memory";
import { pyRound } from "../core/py";
import { noteCandidates } from "../core/state";
import { extractTerms, maskSql, scoreMasks } from "../core/text_match";
import { daysFromNow, nowIso } from "../core/time";
import { countTokens } from "../core/tokens";
import { ContextQueryModel, type ContextRequest, ContextRequestModel, parseExcludeIdsQuery } from "../core/validate";
import { type Db, type Statement, chunks } from "../db/types";
import { Params, fetchMemories } from "./search";

interface Candidate {
  id: string;
  tokens: number | null;
  category: string | null;
  m: string;
}

interface Ranked {
  id: string;
  tokens: number | null;
  score: number;
  matched: string[];
  weight: number;
}

interface Layer {
  name: "global_knowledge" | "team_knowledge" | "project_decisions" | "project_recent" | "my_todos";
  kind: string;
  detail: string;
  budget: number;
  statement: Statement;
}

/**
 * 編集の自動記録（post-edit の「X を編集」）を外す条件（" AND NOT (...)"）。中身が薄く、注入の枠を占めていたため（検索では引ける）。
 * source が付く前の記録は metadata.action = 'edit' で見分ける。/context と /context/{project_id}/find が共有する
 */
export const EDIT_LOG_SQL =
  " AND NOT (COALESCE(source, '') = 'hook:post-edit' OR (type = 'work' AND COALESCE(json_extract(metadata, '$.action'), '') = 'edit'))";

/** 短くする候補を先に読んでおく件数（順位の上から） */
const PREFETCH_ABRIDGE = 20;

/** 保存からこの日数がたった決定・知見に「要確認」の印を付ける（期限切れで消す代わり。docs/DESIGN_auto_summary.md §5） */
const REVIEW_AFTER_DAYS = 365;
const AGED_REVIEW_REASON = "保存から1年が経過した（まだ有効か確認する）";
const AGED_CHECK_INTERVAL_MS = 3600 * 1000;
const AGED_CHECK_KEY = "aged_check_at";
let lastAgedCheckMs = 0;

/**
 * 1 年たった有効な決定・知見に「要確認」の印を付ける（Python 版だった頃の main.py が /context のついでに 1 時間に 1 回行っている処理）。
 * まずメモリ上の時刻で間引き、次に service_state の時刻で確かめる（実行環境がいくつあっても、DB への書き込みは 1 時間に 1 回）。
 */
export async function flagAgedMemories(db: Db, nowMs: number = Date.now()): Promise<void> {
  if (nowMs - lastAgedCheckMs < AGED_CHECK_INTERVAL_MS) return;
  lastAgedCheckMs = nowMs;
  const rows = await db.all<{ value: string | null }>("SELECT value FROM service_state WHERE key = ?", [AGED_CHECK_KEY]);
  if (rows[0]?.value && nowMs - Number(rows[0].value) < AGED_CHECK_INTERVAL_MS) return;
  const cutoff = daysFromNow(-REVIEW_AFTER_DAYS);
  await db.batch([
    { sql: "INSERT INTO service_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [AGED_CHECK_KEY, String(nowMs)] },
    {
      sql: `UPDATE memories SET review_flag = 'needs_review', review_reason = ?, review_flagged_at = ?
            WHERE type IN ('decision', 'knowledge') AND created_at <= ? AND review_flag IS NULL
            AND (review_checked_at IS NULL OR review_checked_at <= ?) AND (deprecated IS NULL OR deprecated = FALSE)`,
      params: [AGED_REVIEW_REASON, nowIso(), cutoff, cutoff],
    },
  ]);
}

/** テスト用: メモリ上の「最後に確かめた時刻」を消す */
export function resetAgedCheckForTest(): void {
  lastAgedCheckMs = 0;
}

/** GET /context/{project_id} */
export async function getContext(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const query = readQuery<Omit<ContextRequest, "exclude_ids"> & { exclude_ids: string | null }>(c, ContextQueryModel);
  const excluded = parseExcludeIdsQuery(query.exclude_ids);
  if (!excluded.ok) throw validationError("query", excluded.errors);
  return buildContext(c, { ...query, exclude_ids: excluded.value }, user);
}

/** POST /context/{project_id}（プロンプト全文を URL に載せないための、本文で受け取る版） */
export async function postContext(c: Ctx): Promise<Response> {
  const { value } = await readBody<ContextRequest>(c, ContextRequestModel);
  return buildContext(c, value, await currentUser(c));
}

async function buildContext(c: Ctx, req: ContextRequest, user: Awaited<ReturnType<typeof currentUser>>): Promise<Response> {
  const db = c.get("db");
  const projectId = c.req.param("project_id")!;
  if (!(await user.canAccessProject(projectId))) throw new HttpError(403, "No access to this project");

  await flagAgedMemories(db);

  // トークンの予算を層に分ける（owner があれば、最近の作業の 10% を自分の todo に回す）
  const budget = (ratio: number) => Math.trunc(req.max_tokens * ratio);
  const now = nowIso();
  const terms = extractTerms(req.query);
  const mask = maskSql(terms.length);
  const excluded = new Set(req.exclude_ids);
  // しきい値（要求 → サーバーの既定の順。要求が null・省略ならサーバーの既定。既定も null か、値が 0 なら当てない）
  const minScore = req.min_score ?? CONTEXT_MIN_SCORE ?? 0;
  const minRatio = req.min_ratio ?? CONTEXT_MIN_RATIO ?? 0;
  const minWeight = req.min_weight ?? CONTEXT_MIN_WEIGHT ?? 0;

  const layerStatement = (where: (p: Params) => string, order: string): Statement => {
    const p = new Params(terms);
    let sql = `SELECT id, tokens, category, ${mask} AS m FROM memories WHERE ${where(p)} AND (expires_at IS NULL OR expires_at > ${p.add(now)})`;
    if (!req.include_deprecated) sql += " AND (deprecated IS NULL OR deprecated = FALSE)";
    sql += ` ORDER BY ${order}, rowid DESC LIMIT ${p.add(CONTEXT_MAX_CANDIDATES)}`;
    return { sql, params: p.values };
  };
  // 暫定の記憶は、書いたセッション自身にだけ見せる
  const settled = (p: Params) => `(COALESCE(provisional, 0) = 0 OR session_id = ${p.add(req.session_id)})`;
  const byImportance = "importance DESC, created_at DESC";

  const layers: Layer[] = [{
    name: "global_knowledge", kind: "context:global", detail: "", budget: budget(0.15),
    statement: layerStatement((p) => `scope = 'global' AND ${settled(p)}`, byImportance),
  }];
  if (user.teamId) {
    layers.push({
      name: "team_knowledge", kind: "context:team", detail: user.teamId, budget: budget(0.15),
      statement: layerStatement((p) => `scope = 'team' AND scope_id = ${p.add(user.teamId)} AND ${settled(p)}`, byImportance),
    });
  }
  layers.push({
    name: "project_decisions", kind: "context:project_decisions", detail: projectId, budget: budget(0.3),
    statement: layerStatement((p) => `scope = 'project' AND scope_id = ${p.add(projectId)} AND type = 'decision' AND ${settled(p)}`, byImportance),
  });
  // 編集の自動記録は注入しない（EDIT_LOG_SQL）。include_edit_logs=true で含める
  const editLogs = req.include_edit_logs ? "" : EDIT_LOG_SQL;
  layers.push({
    name: "project_recent", kind: "context:project_recent", detail: projectId, budget: budget(req.owner ? 0.3 : 0.4),
    statement: layerStatement((p) =>
      `scope = 'project' AND scope_id = ${p.add(projectId)} AND type IN ('work', 'knowledge') AND ${settled(p)}${editLogs}`, "created_at DESC"),
  });
  if (req.owner) {
    // 自分の（持ち主の決め方は myTodosFilter）未完了の todo（クエリに一致したものだけ。一致が無ければ入れない）
    const mine = myTodosFilter(user, req.owner);
    // 条件の ? を、値を積みながら番号つきの印に置き換える（search.ts の readableWhere と同じ）
    const mineWhere = (p: Params) => {
      let nth = 0;
      return mine.sql.replace(/\?/g, () => p.add(mine.params[nth++]));
    };
    layers.push({
      name: "my_todos", kind: "context:my_todos", detail: projectId, budget: budget(0.1),
      statement: layerStatement((p) =>
        `scope = 'project' AND scope_id = ${p.add(projectId)} AND type = 'todo' AND ${mineWhere(p)}` +
        " AND COALESCE(json_extract(metadata, '$.status'), 'pending') = 'pending'", byImportance),
    });
  }

  const results = await db.batch(layers.map((l) => l.statement));
  const warnRatio = c.get("config").candidateWarnRatio;

  // 層ごとに、クエリとの関連の強い順に並べる
  const ranked: Ranked[][] = layers.map((layer, i) => {
    const candidates = results[i].rows as unknown as Candidate[];
    noteCandidates(layer.kind, candidates.length, CONTEXT_MAX_CANDIDATES, warnRatio, layer.detail);
    const scores = scoreMasks(terms, candidates.map((row) => row.m));
    // カテゴリが指定されていれば、そのカテゴリの記憶を優先する（一致の有無にかかわらず）
    const scored = candidates
      .map((row, order) => {
        const byCategory = !!req.category && row.category === req.category;
        return {
          row, order, matched: scores[order].matched, weight: scores[order].weight, byCategory,
          termScore: scores[order].score, // カテゴリの加点を除いた点数（しきい値の判定に使う）
          score: scores[order].score + (byCategory ? CONTEXT_CATEGORY_BONUS : 0),
          hit: scores[order].score > 0 || byCategory,
        };
      })
      .filter((s) => s.hit);
    // 弱い一致を落とす。基準の最上位は、語に一致した記憶の最高点（exclude_ids で外す前）。
    // 自分の todo の層と、カテゴリが一致した記憶には当てない（呼び出し側が明示した・自分の作業のため）
    const top = Math.max(0, ...scored.map((s) => s.termScore));
    const kept = layer.name === "my_todos" ? scored : scored.filter((s) =>
      s.byCategory || (s.termScore >= minScore && s.termScore >= top * minRatio && s.weight >= minWeight));
    // 一致が無い層は空（候補の先頭を埋め合わせに入れない）
    kept.sort((a, b) => b.score - a.score || a.order - b.order);
    // しきい値の次に、exclude_ids を外す（点数は外す前の候補で計算したまま。ID は SQL に入れない）
    return kept.filter((s) => !excluded.has(s.row.id)).map((s) => ({ id: s.row.id, tokens: s.row.tokens, score: s.score, matched: s.matched, weight: s.weight }));
  });

  // 予算内の選択。短くする記憶（1 件が層の予算の半分を超える・残りの予算を超える）は中身が要るので、要るものだけ読む
  const rows = new Map<string, MemoryRow>();
  const load = async (ids: string[]) => {
    for (const row of await fetchMemories(db, ids.filter((id) => !rows.has(id)))) rows.set(row.id, row);
  };
  const tokensOf = (r: Ranked): number | undefined => r.tokens ?? (rows.has(r.id) ? countTokens(rows.get(r.id)!.content) : undefined);
  // トークン数がまだ入っていない記憶（検索用の列を埋める前の行）と、短くする候補になりそうな大きい記憶を先に読む
  await load(layers.flatMap((layer, i) => [
    ...ranked[i].filter((r) => r.tokens === null).map((r) => r.id),
    ...ranked[i].filter((r) => r.tokens !== null && r.tokens > perItemLimit(layer.budget)).slice(0, PREFETCH_ABRIDGE).map((r) => r.id),
  ]));

  // 読んでもトークン数が分からない候補（候補を選んだ後に消された記憶）は外す。残すと予算の計算が壊れる
  for (let i = 0; i < layers.length; i++) ranked[i] = ranked[i].filter((r) => tokensOf(r) !== undefined);

  const picks: BudgetPick[][] = [];
  for (let i = 0; i < layers.length; i++) {
    for (;;) {
      const candidates = ranked[i].map((r) => ({ id: r.id, tokens: tokensOf(r)! }));
      const plan = planWithinBudget(candidates, layers[i].budget, (id) => rows.get(id));
      if ("picks" in plan) {
        picks.push(plan.picks);
        break;
      }
      // 中身が要る記憶がまだ読めていない。その記憶と、同じ層でこの後に要りそうな大きい記憶をまとめて読んで、やり直す
      const at = ranked[i].findIndex((r) => r.id === plan.need);
      const before = rows.size;
      await load([plan.need, ...ranked[i].slice(at + 1).filter((r) => (r.tokens ?? 0) > 40).slice(0, PREFETCH_ABRIDGE).map((r) => r.id)]);
      if (!rows.has(plan.need)) {
        // 候補を読んだ後に消された記憶。候補から外して続ける
        ranked[i] = ranked[i].filter((r) => r.id !== plan.need);
      } else if (rows.size === before) {
        throw new Error("予算内の選択が進まない");
      }
    }
  }

  // 選ばれた記憶の中身を読む
  await load(picks.flat().map((pick) => pick.id));
  const body: Record<string, MemoryResponse[] | number> = {
    global_knowledge: [], team_knowledge: [], project_decisions: [], project_recent: [], my_todos: [], total_tokens: 0,
  };
  const selectedIds: string[] = [];
  let totalTokens = 0;
  layers.forEach((layer, i) => {
    const info = new Map(ranked[i].map((r) => [r.id, r]));
    const memories: MemoryResponse[] = [];
    for (const pick of picks[i]) {
      const row = rows.get(pick.id);
      if (!row) continue; // 選んだ後に消された記憶
      const memory = rowToMemory(row);
      memory.tokens = pick.tokens;
      if (pick.abridged) {
        memory.content = pick.content!;
        memory.abridged = pick.abridged;
      }
      if (req.debug) {
        memory.score = pyRound(info.get(pick.id)!.score, 4);
        memory.matched_terms = info.get(pick.id)!.matched;
        memory.weight = pyRound(info.get(pick.id)!.weight, 4);
      }
      memories.push(memory);
      selectedIds.push(pick.id);
      totalTokens += pick.tokens;
    }
    body[layer.name] = memories;
  });
  body.total_tokens = totalTokens;

  // アクセスの記録（record_access が false なら記録しない）
  if (req.record_access && selectedIds.length) {
    await db.batch(chunks(selectedIds).map((ids) => ({
      sql: `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`,
      params: [now, ...ids],
    })));
  }
  return c.json(body);
}
