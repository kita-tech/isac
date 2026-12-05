/**
 * ログイン・ログアウト・今のセッションの確認（/api/login・/api/logout・/api/session の本体）。
 * ログインは、入力された API キーで Memory Service の GET /me を呼び、200 ならキーを暗号化したセッションをクッキーに入れる。
 * 応答の本文には API キーを入れない（ブラウザの JavaScript から読める所にキーを置かない）。
 */
import { checkOrigin, clearSessionCookie, readSession, sessionCookie } from './guard';
import { callMemory, type WebEnv } from './memory';
import { sealSession, SESSION_MAX_AGE_SECONDS, SESSION_SECRET_MIN_LENGTH, SessionSecretError } from './session';

/** ログインで受け付ける API キーの長さの上限（クッキーの大きさを抑えるため）。 */
export const MAX_API_KEY_LENGTH = 512;

/** 画面に返す、ログインしている人の情報（API キーは含めない）。 */
export type SessionInfo = { userId: string; isAdmin: boolean; isSharedAdminKey: boolean };

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE, ...extraHeaders },
  });
}

function secretError(): Response {
  console.error(new SessionSecretError().message);
  return json(500, { error: '管理画面の設定が正しくありません（SESSION_SECRET）' });
}

// ヘッダ（X-API-Key）に入れられる文字だけ（表示できる ASCII と空白）
const API_KEY_PATTERN = /^[\x20-\x7E]+$/;

async function readApiKey(request: Request): Promise<string | null> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return null;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const raw = (body as Record<string, unknown>).apiKey;
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (key.length === 0 || key.length > MAX_API_KEY_LENGTH || !API_KEY_PATTERN.test(key)) return null;
  return key;
}

function readMe(v: unknown): SessionInfo | null {
  if (typeof v !== 'object' || v === null) return null;
  const me = v as Record<string, unknown>;
  if (typeof me.user_id !== 'string' || me.user_id.length === 0) return null;
  if (typeof me.is_admin !== 'boolean' || typeof me.is_shared_admin_key !== 'boolean') return null;
  return { userId: me.user_id, isAdmin: me.is_admin, isSharedAdminKey: me.is_shared_admin_key };
}

/** POST /api/login（本文 { apiKey }）。成功でセッションのクッキーと SessionInfo、キーの誤りは 401。 */
export async function login(request: Request, env: WebEnv, now: number = Date.now()): Promise<Response> {
  if (!checkOrigin(request)) return json(403, { error: '別のサイトからの書き込みは受け付けません' });
  const apiKey = await readApiKey(request);
  if (apiKey === null) return json(400, { error: 'API キーを入力してください' });
  if (typeof env.SESSION_SECRET !== 'string' || env.SESSION_SECRET.length < SESSION_SECRET_MIN_LENGTH) {
    return secretError();
  }

  let res: Response;
  try {
    res = await callMemory(env, apiKey, 'GET', '/me');
  } catch (e) {
    console.error('Memory Service に届きませんでした', e);
    return json(502, { error: 'Memory Service に接続できません' });
  }
  if (res.status === 401) return json(401, { error: 'API キーが正しくありません' });
  if (res.status !== 200) {
    console.error(`GET /me が ${res.status} を返しました`);
    return json(502, { error: 'Memory Service から想定外の応答がありました' });
  }
  let info: SessionInfo | null;
  try {
    info = readMe(await res.json());
  } catch {
    info = null;
  }
  if (!info) {
    console.error('GET /me の応答の形が想定と違います');
    return json(502, { error: 'Memory Service から想定外の応答がありました' });
  }

  let token: string;
  try {
    token = await sealSession(
      { apiKey, ...info, expiresAt: now + SESSION_MAX_AGE_SECONDS * 1000 },
      env.SESSION_SECRET,
    );
  } catch (e) {
    if (e instanceof SessionSecretError) return secretError();
    throw e;
  }
  return json(200, info, { 'Set-Cookie': sessionCookie(token) });
}

/** POST /api/logout。クッキーを消す（サーバーにセッションの記録は無いので、消すだけ）。 */
export function logout(request: Request): Response {
  if (!checkOrigin(request)) return json(403, { error: '別のサイトからの書き込みは受け付けません' });
  return json(200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
}

/** GET /api/session。セッションがあれば SessionInfo、無い・期限切れ・壊れていれば 401（クッキーも消す）。 */
export async function getSessionInfo(
  request: Request,
  env: Pick<WebEnv, 'SESSION_SECRET'>,
  now: number = Date.now(),
): Promise<Response> {
  let session;
  try {
    session = await readSession(request, env.SESSION_SECRET, now);
  } catch (e) {
    if (e instanceof SessionSecretError) return secretError();
    throw e;
  }
  if (!session) return json(401, { error: 'ログインしてください' }, { 'Set-Cookie': clearSessionCookie() });
  const info: SessionInfo = {
    userId: session.userId,
    isAdmin: session.isAdmin,
    isSharedAdminKey: session.isSharedAdminKey,
  };
  return json(200, info);
}
