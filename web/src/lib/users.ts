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

/**
 * 新しく作るユーザーの ID（メールアドレスの形）。Memory Service の src/core/user_id.ts と同じ検査で、変えるときは両方を合わせる。
 * 緩い検査にとどめる（ローカル部に空白と @ なし、ドメインは . で区切った 2 つ以上の空でないラベル。どちらにも / と \（URL のパスで ID を指すときに中継が断る）、制御文字・ゼロ幅文字などの見えない文字（\p{Cc}・\p{Cf}。見た目が同じ別のユーザーになる）を入れない）。
 */
export const EMAIL_ID_RE = /^[^\s@/\\\p{Cc}\p{Cf}]+@[^\s@./\\\p{Cc}\p{Cf}]+(\.[^\s@./\\\p{Cc}\p{Cf}]+)+$/u;

/** ID の長さの上限（Memory Service の MAX_ID_LENGTH） */
export const MAX_USER_ID_LENGTH = 128;

/** 前後の空白を除き、小文字にそろえる（サーバーも同じことをする） */
export function normalizeUserId(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 正規化した ID が、メールアドレスの形で長さの上限に収まるか（長さはコードポイントで数える） */
export function isEmailUserId(id: string): boolean {
  return [...id].length <= MAX_USER_ID_LENGTH && EMAIL_ID_RE.test(id);
}
