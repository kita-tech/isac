// プロジェクト・タグ・統計・todo の一覧（Python 版だった頃の main.py の同名の処理の移植）。
import { type Ctx, currentUser, readBody, readQuery } from "../context";
import { readableScopeFilter, requireProjectAccess } from "../core/auth";
import { MAX_ID_LENGTH, MEMORY_CATEGORIES } from "../core/constants";
import { HttpError } from "../core/errors";
import { type MemoryRow, rowToMemory } from "../core/memory";
import { pyLen, pyRound } from "../core/py";
import { nowIso } from "../core/time";
import type { Model } from "../core/validate";
import { DbError } from "../db/types";
import { auditStatement } from "./store";

const requiredStr = { field: { kind: "str" }, required: true } as const;
const ProjectMemberAddModel: Model = {
  user_id: { field: { kind: "str", max: MAX_ID_LENGTH }, required: true },
  role: { field: { kind: "enum", values: ["admin", "member", "viewer"] }, default: () => "member" },
};
const TodosQueryModel: Model = { project_id: requiredStr, owner: requiredStr, status: { field: { kind: "str" }, default: () => "pending" } };
const SuggestQueryModel: Model = { name: requiredStr };
const StatsQueryModel: Model = { include_deprecated: { field: { kind: "bool" }, default: () => false } };

/** POST /projects/{project_id}/members（管理者か、そのプロジェクトの管理者だけ） */
export async function addProjectMember(c: Ctx): Promise<Response> {
  const { value: member } = await readBody<{ user_id: string; role: string }>(c, ProjectMemberAddModel);
  const user = await currentUser(c);
  const projectId = c.req.param("project_id")!;
  if (!user.isAdmin && (await user.projectRole(projectId)) !== "admin") throw new HttpError(403, "Project admin access required");
  if (pyLen(projectId) > MAX_ID_LENGTH) throw new HttpError(422, `project_id は ${MAX_ID_LENGTH} 文字まで`);
  // URL の中の値は readBody を通らないので、NUL 文字はここで断る（D1 の書き出しを壊すため）
  if (projectId.includes("\0")) throw new HttpError(422, "project_id に NUL 文字は使えない");
  try {
    await c.get("db").run("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)",
      [projectId, member.user_id, member.role, nowIso()]);
  } catch (e) {
    if (e instanceof DbError && e.kind === "unique") throw new HttpError(409, "Member already exists");
    throw e;
  }
  return c.json({ message: "Member added", project_id: projectId, user_id: member.user_id });
}

/** DELETE /projects/{project_id}/members/{user_id}（管理者か、そのプロジェクトの管理者だけ。メンバーでなければ 404） */
export async function removeProjectMember(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const projectId = c.req.param("project_id")!;
  const userId = c.req.param("user_id")!;
  if (!user.isAdmin && (await user.projectRole(projectId)) !== "admin") throw new HttpError(403, "Project admin access required");
  if (pyLen(projectId) > MAX_ID_LENGTH) throw new HttpError(422, `project_id は ${MAX_ID_LENGTH} 文字まで`);
  // URL の中の値は readBody を通らないので、NUL 文字はここで断る（D1 の書き出しを壊すため）
  if (projectId.includes("\0")) throw new HttpError(422, "project_id に NUL 文字は使えない");
  if (userId.includes("\0")) throw new HttpError(422, "user_id に NUL 文字は使えない");
  // 監査ログは、メンバーがいるときだけ入れたいので、消す文より先に置く（同じ batch の中で順に実行される）
  const audit = auditStatement(user.userId, "remove_project_member", "project", projectId, { user_id: userId }, null);
  const [, removed] = await c.get("db").batch([
    { sql: audit.sql.replace(/VALUES \((.*)\)$/, "SELECT $1 WHERE EXISTS (SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?)"), params: [...(audit.params ?? []), projectId, userId] },
    { sql: "DELETE FROM project_members WHERE project_id = ? AND user_id = ?", params: [projectId, userId] },
  ]);
  if (removed.changes === 0) throw new HttpError(404, "Member not found");
  return c.json({ message: "Member removed", project_id: projectId, user_id: userId });
}

/** GET /projects/{project_id}/members */
export async function listProjectMembers(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const projectId = c.req.param("project_id")!;
  await requireProjectAccess(user, projectId);
  const members = await c.get("db").all(`
    SELECT pm.user_id, pm.role, pm.created_at, u.team_id
    FROM project_members pm JOIN users u ON pm.user_id = u.id
    WHERE pm.project_id = ?`, [projectId]);
  return c.json({ project_id: projectId, members });
}

/** GET /categories（認証なしで読める。Python 版と同じ） */
export function listCategories(c: Ctx): Response {
  return c.json({
    categories: MEMORY_CATEGORIES,
    descriptions: {
      backend: "サーバーサイド開発",
      frontend: "クライアントサイド開発",
      infra: "インフラ・DevOps",
      security: "セキュリティ",
      database: "データベース",
      api: "API設計",
      ui: "UI/UX",
      test: "テスト",
      docs: "ドキュメント",
      architecture: "アーキテクチャ設計",
      github: "GitHub運用（Issue、PR、ラベル等）",
      other: "その他",
    },
  });
}

/** GET /tags/{scope_id}（読める記憶のタグを、使われている数の多い順に） */
export async function listTags(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const scopeId = c.req.param("scope_id")!;
  const readable = readableScopeFilter(user);
  const rows = await c.get("db").all<{ tags: string | null }>(
    `SELECT tags FROM memories WHERE scope_id = ? AND tags IS NOT NULL ${readable.sql}`, [scopeId, ...readable.params]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    for (const tag of JSON.parse(row.tags || "[]") as string[]) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  // 数が同じタグは、最初に出た順（Map は入れた順を保ち、sort は安定）
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  return c.json({ scope_id: scopeId, tags: sorted.map(([tag, count]) => ({ tag, count })), total: sorted.length });
}

/** GET /my/todos（/isac-todo が使う。プロジェクトと owner で絞る） */
export async function getMyTodos(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<{ project_id: string; owner: string; status: string }>(c, TodosQueryModel);
  await requireProjectAccess(user, q.project_id);
  let sql = `SELECT * FROM memories
    WHERE scope = 'project' AND scope_id = ? AND type = 'todo'
    AND json_extract(metadata, '$.owner') = ?
    AND (expires_at IS NULL OR expires_at > ?)
    AND (deprecated IS NULL OR deprecated = FALSE)`;
  const params: unknown[] = [q.project_id, q.owner, nowIso()];
  if (q.status !== "all") {
    sql += " AND json_extract(metadata, '$.status') = ?";
    params.push(q.status);
  }
  const rows = await c.get("db").all<MemoryRow>(`${sql} ORDER BY created_at DESC`, params);
  const todos = rows.map(rowToMemory);
  return c.json({ project_id: q.project_id, owner: q.owner, todos, count: todos.length });
}

/** GET /projects（記憶のあるプロジェクトの一覧。メンバーのプロジェクトだけ） */
export async function listProjects(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const rows = await c.get("db").all<{ project_id: string; memory_count: number; decision_count: number; last_activity: string | null }>(`
    SELECT scope_id AS project_id, COUNT(*) AS memory_count,
           SUM(CASE WHEN type = 'decision' THEN 1 ELSE 0 END) AS decision_count, MAX(created_at) AS last_activity
    FROM memories WHERE scope = 'project' AND scope_id IS NOT NULL
    GROUP BY scope_id ORDER BY last_activity DESC`);
  const projects = [];
  for (const row of rows) {
    if (await user.canAccessProject(row.project_id)) projects.push(row);
  }
  return c.json(projects);
}

/** 名前の近さ（Python 版と同じ簡易な計算。文字は Unicode の符号位置で数える） */
function similarity(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) return 1.0;
  if (a.startsWith(b) || b.startsWith(a)) return 0.8;
  if (b.includes(a) || a.includes(b)) return 0.6;
  const charsA = Array.from(a);
  const charsB = new Set(Array.from(b));
  const longer = Math.max(charsA.length, Array.from(b).length);
  if (Math.abs(charsA.length - Array.from(b).length) > longer * 0.5) return 0.0;
  return charsA.filter((ch) => charsB.has(ch)).length / longer;
}

/** GET /projects/suggest（プロジェクト名の打ち間違いの確認用） */
export async function suggestProject(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const { name } = readQuery<{ name: string }>(c, SuggestQueryModel);
  const rows = await c.get("db").all<{ project_id: string }>(
    "SELECT DISTINCT scope_id AS project_id FROM memories WHERE scope = 'project' AND scope_id IS NOT NULL");
  let existing = rows.map((r) => r.project_id);
  // 管理者でなければ、メンバーのプロジェクトの名前だけを比べる（他のプロジェクトの名前を知らせない）
  if (!user.isAdmin) {
    const memberOf = new Set(await user.projectIds());
    existing = existing.filter((p) => memberOf.has(p));
  }
  if (existing.includes(name)) return c.json({ exact_match: true, project_id: name, suggestions: [] });
  const suggestions = existing
    .map((project) => ({ project, score: similarity(name, project) }))
    .filter((s) => s.score >= 0.4)
    .map((s) => ({ project_id: s.project, similarity: pyRound(s.score, 2) }))
    .sort((x, y) => y.similarity - x.similarity);
  return c.json({ exact_match: false, input: name, suggestions: suggestions.slice(0, 5) });
}

/** GET /stats/{project_id}（このプロジェクトの記憶と全体共有の記憶の件数） */
export async function getStats(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const q = readQuery<{ include_deprecated: boolean }>(c, StatsQueryModel);
  const projectId = c.req.param("project_id")!;
  await requireProjectAccess(user, projectId);
  const rows = await c.get("db").all<{ scope: string; type: string; count: number; avg_importance: number | null }>(`
    SELECT scope, type, COUNT(*) AS count, AVG(importance) AS avg_importance
    FROM memories WHERE (scope_id = ? OR scope = 'global')
    ${q.include_deprecated ? "" : "AND (deprecated IS NULL OR deprecated = FALSE)"}
    GROUP BY scope, type`, [projectId]);
  const stats: Record<string, { count: number; avg_importance: number }> = {};
  const byType: Record<string, number> = {};
  const byScope: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    stats[`${row.scope}/${row.type}`] = { count: row.count, avg_importance: row.avg_importance ? pyRound(row.avg_importance, 2) : 0 };
    byType[row.type] = (byType[row.type] ?? 0) + row.count;
    byScope[row.scope] = (byScope[row.scope] ?? 0) + row.count;
    total += row.count;
  }
  return c.json({ project_id: projectId, stats, total_memories: total, by_type: byType, by_scope: byScope });
}
