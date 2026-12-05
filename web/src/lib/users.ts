/** ユーザーの管理の画面で使う関数。 */
import type { SessionInfo } from './types';

/**
 * ユーザーの一覧の行が、ログインしている人自身か（自分の行には、キーの再発行・削除のボタンを出さない）。
 * 共有の管理者キー（ADMIN_API_KEY）で入っているときは、利用者の行はどれも自分ではない（GET /me の user_id は admin になるが、
 * ID が admin の利用者がいても、その人のキーで入っているわけではないため）。
 */
export function isSelfRow(session: SessionInfo, userId: string): boolean {
  return !session.isSharedAdminKey && userId === session.userId;
}
