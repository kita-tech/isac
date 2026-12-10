// 認証と権限（Python 版だった頃の main.py の CurrentUser / get_current_user / readable_scope_filter などの移植）。
import type { Db } from "../db/types";
import { hashApiKey } from "./auth-hash";
import { HttpError } from "./errors";
import { nowIso, toIso } from "./time";

export interface AuthConfig {
  requireAuth: boolean;
  adminApiKey: string;
}

export class CurrentUser {
  private projectRoles: Map<string, string> | null = null;

  constructor(private db: Db, public userId: string, public teamId: string | null, public role: string, public isAdmin = false, public isSharedAdminKey = false) {}

  private async roles(): Promise<Map<string, string>> {
    if (this.projectRoles === null) {
      const rows = await this.db.all<{ project_id: string; role: string }>(
        "SELECT project_id, role FROM project_members WHERE user_id = ?", [this.userId]);
      this.projectRoles = new Map(rows.map((r) => [r.project_id, r.role]));
    }
    return this.projectRoles;
  }

  /** メンバーになっているプロジェクトの ID */
  async projectIds(): Promise<string[]> {
    return [...(await this.roles()).keys()].sort();
  }

  /** このプロジェクトでの役割（メンバーでなければ null） */
  async projectRole(projectId: string): Promise<string | null> {
    return (await this.roles()).get(projectId) ?? null;
  }

  async canAccessProject(projectId: string): Promise<boolean> {
    return this.isAdmin || (await this.roles()).has(projectId);
  }

  async canWriteProject(projectId: string): Promise<boolean> {
    if (this.isAdmin) return true;
    const role = (await this.roles()).get(projectId);
    return role === "admin" || role === "member";
  }
}

/** 最終アクセスの時刻を書き直す間隔。リクエストのたびに書くと、読むだけの呼び出しでも毎回 DB に書き込むことになる */
const LAST_ACCESS_INTERVAL_MS = 3600 * 1000;

/**
 * リクエストの利用者を決める。API キーは Authorization: Bearer か X-API-Key で受け取る。
 * 認証が不要（requireAuth=false）でキーが無ければ、管理者として扱う（anonymous）。
 */
/**
 * 秘密の値の比較。かかる時間が、何文字目まで合っていたかに依らないようにする
 * （インターネットに出る Cloudflare 版で、応答時間から管理者キーを 1 文字ずつ当てられないように）。
 * 両方を SHA-256 にしてから、全バイトを見て比べる（長さの違いも時間に出ない）。
 */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map(async (v) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(v)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function getCurrentUser(db: Db, config: AuthConfig, headers: { authorization?: string; apiKey?: string }): Promise<CurrentUser> {
  let apiKey: string | null = null;
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? "");
  if (bearer) apiKey = bearer[1];
  else if (headers.apiKey) apiKey = headers.apiKey;

  if (!apiKey) {
    if (config.requireAuth) throw new HttpError(401, "API key required");
    return new CurrentUser(db, "anonymous", null, "member", true);
  }
  if (config.adminApiKey && (await sameSecret(apiKey, config.adminApiKey))) return new CurrentUser(db, "admin", null, "admin", true, true);

  const rows = await db.all<{ id: string; team_id: string | null; role: string; last_accessed_at: string | null }>(
    "SELECT id, team_id, role, last_accessed_at FROM users WHERE api_key_hash = ?", [await hashApiKey(apiKey)]);
  const row = rows[0];
  if (!row) throw new HttpError(401, "Invalid API key");
  if (!row.last_accessed_at || row.last_accessed_at < toIso(Date.now() - LAST_ACCESS_INTERVAL_MS)) {
    await db.run("UPDATE users SET last_accessed_at = ? WHERE id = ?", [nowIso(), row.id]);
  }
  return new CurrentUser(db, row.id, row.team_id, row.role, row.role === "admin");
}

/**
 * この利用者が読める記憶に絞る SQL の条件（" AND (...)" の形）と引数。管理者（認証なしの既定を含む）は絞らない。
 * 読める記憶: global（全員）／自分のチームの team ／メンバーになっているプロジェクトの project。
 * プロジェクトは副問い合わせで絞る（id を並べると、メンバーのプロジェクトが多い利用者で bind の上限を超える）。
 */
export function readableScopeFilter(user: CurrentUser): { sql: string; params: unknown[] } {
  if (user.isAdmin) return { sql: "", params: [] };
  const clauses = ["scope = 'global'"];
  const params: unknown[] = [];
  if (user.teamId) {
    clauses.push("(scope = 'team' AND scope_id = ?)");
    params.push(user.teamId);
  }
  clauses.push("(scope = 'project' AND scope_id IN (SELECT project_id FROM project_members WHERE user_id = ?))");
  params.push(user.userId);
  return { sql: ` AND (${clauses.join(" OR ")})`, params };
}

/** 管理者（認証なしの既定を含む）でなければ 403 */
export function requireAdmin(user: CurrentUser): void {
  if (!user.isAdmin) throw new HttpError(403, "Admin access required");
}

/** プロジェクトのメンバー（管理者を含む）でなければ 403 */
export async function requireProjectAccess(user: CurrentUser, projectId: string): Promise<void> {
  if (!(await user.canAccessProject(projectId))) throw new HttpError(403, "No access to this project");
}

/** この利用者がこの記憶を読めるか（条件は readableScopeFilter と同じ） */
export async function canReadMemory(user: CurrentUser, row: { scope: string; scope_id: string | null }): Promise<boolean> {
  if (user.isAdmin) return true;
  if (row.scope === "global") return true;
  if (row.scope === "team") return !!user.teamId && row.scope_id === user.teamId;
  if (row.scope === "project") return row.scope_id !== null && (await user.canAccessProject(row.scope_id));
  return false;
}

/** API キーから特定できた個人の ID。キーなし（anonymous）と、全員が同じ利用者になる共有の管理者キーは null */
export function identifiedUserId(user: CurrentUser): string | null {
  return user.userId === "anonymous" || user.isSharedAdminKey ? null : user.userId;
}

/**
 * 「自分の todo」に絞る SQL の条件（"(...)" の形）と引数、絞り込みに使った持ち主。
 * 個人を特定できれば、本人が作ったか本人が持ち主の todo（送られた owner は使わない。git のメールアドレスは環境ごとに違いうるため）。
 * 特定できなければ、送られた owner が持ち主の todo。
 */
export function myTodosFilter(user: CurrentUser, sentOwner: string): { sql: string; params: string[]; owner: string } {
  const id = identifiedUserId(user);
  if (id === null) return { sql: "(json_extract(metadata, '$.owner') = ?)", params: [sentOwner], owner: sentOwner };
  return { sql: "(created_by = ? OR json_extract(metadata, '$.owner') = ?)", params: [id, id], owner: id };
}
