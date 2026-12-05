/**
 * 経路の入口での確認: 書き込みの Origin の確認、クッキーからのセッションの取り出し、セッションのクッキーの組み立て。
 */
import { openSession, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS, type Session } from './session';

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const COOKIE_ATTRS = 'HttpOnly; Secure; SameSite=Strict; Path=/';

/** 書き込み（POST・PATCH・PUT・DELETE）なら、Origin ヘッダが自分自身と一致するときだけ true。読み込みは常に true。 */
export function checkOrigin(request: Request): boolean {
  if (!WRITE_METHODS.has(request.method.toUpperCase())) return true;
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin === new URL(request.url).origin;
}

/** Cookie ヘッダから名前の一致する値を読む。 */
export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** リクエストのクッキーからセッションを開く。無い・壊れている・期限切れなら null。SESSION_SECRET が無い・短いと例外。 */
export async function readSession(request: Request, secret: string, now: number = Date.now()): Promise<Session | null> {
  const token = readCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (token === undefined) {
    // クッキーが無くても、SESSION_SECRET の誤りは同じように知らせる
    return openSession('', secret, now);
  }
  return openSession(token, secret, now);
}

/** セッションを入れる Set-Cookie の値（有効期限 12 時間）。 */
export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${token}; ${COOKIE_ATTRS}; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

/** セッションを消す Set-Cookie の値。 */
export function clearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; ${COOKIE_ATTRS}; Max-Age=0`;
}
