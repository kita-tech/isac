// GET /me: リクエストのキーの持ち主を返す（管理画面のログインと表示の出し分け用）。
import { type Ctx, currentUser } from "../context";

/** GET /me（キーの持ち主・役割・管理者か・共有の管理者キーか・メンバーのプロジェクト。認証は currentUser が見る） */
export async function getMe(c: Ctx): Promise<Response> {
  const user = await currentUser(c);
  const projects = (await user.projectIds()).map(async (project_id) => ({ project_id, role: (await user.projectRole(project_id))! }));
  return c.json({
    user_id: user.userId, team_id: user.teamId, role: user.role, is_admin: user.isAdmin,
    is_shared_admin_key: user.isSharedAdminKey, projects: await Promise.all(projects),
  });
}
