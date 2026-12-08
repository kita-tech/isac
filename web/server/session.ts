/**
 * 管理画面のセッション。API キーを含むセッションを AES-GCM（Web Crypto）で暗号化して、クッキーの値にする。
 * 鍵は SESSION_SECRET から HKDF-SHA-256 で作る。改ざん・期限切れ・形の誤りは openSession が null を返す。
 */

/**
 * クッキーに入れるセッションの中身。expiresAt はミリ秒の UNIX 時刻。
 * noAuth は、認証なしの Memory Service にキーなしで入ったセッション（apiKey は空）。apiKey が空でよいのはこのときだけ。
 */
export type Session = {
  apiKey: string;
  userId: string;
  isAdmin: boolean;
  isSharedAdminKey: boolean;
  noAuth: boolean;
  expiresAt: number;
};

/** セッションのクッキーの名前。 */
export const SESSION_COOKIE_NAME = 'isac_session';
/** セッションの有効期限（12 時間）。 */
export const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
/** SESSION_SECRET に要る最低の長さ。 */
export const SESSION_SECRET_MIN_LENGTH = 32;

const IV_BYTES = 12;
const TAG_BYTES = 16;
// クッキーの値の上限（ブラウザのクッキー 1 つは 4KB 程度）。これより長いものは開かない
const MAX_TOKEN_LENGTH = 4096;
const HKDF_SALT = new TextEncoder().encode('isac-web-session');
const HKDF_INFO = new TextEncoder().encode('isac_session aes-256-gcm v1');
const AAD = new TextEncoder().encode('isac_session v1');

/** SESSION_SECRET が無い・短いときに投げる。呼ぶ側（経路）はこれを 500 にする。 */
export class SessionSecretError extends Error {
  constructor() {
    super(`SESSION_SECRET が設定されていないか、${SESSION_SECRET_MIN_LENGTH} 文字未満です`);
    this.name = 'SessionSecretError';
  }
}

function assertSecret(secret: string | undefined): asserts secret is string {
  if (typeof secret !== 'string' || secret.length < SESSION_SECRET_MIN_LENGTH) {
    throw new SessionSecretError();
  }
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: HKDF_INFO },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function isSession(v: unknown): v is Session {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  // noAuth の無いクッキー（この項目を足す前に作ったもの）は noAuth: false として扱う
  if (s.noAuth !== undefined && typeof s.noAuth !== 'boolean') return false;
  const noAuth = s.noAuth === true;
  return (
    typeof s.apiKey === 'string' && (noAuth || s.apiKey.length > 0) &&
    typeof s.userId === 'string' && s.userId.length > 0 &&
    typeof s.isAdmin === 'boolean' &&
    typeof s.isSharedAdminKey === 'boolean' &&
    typeof s.expiresAt === 'number' && Number.isFinite(s.expiresAt)
  );
}

/** セッションを暗号化して、クッキーの値に使える文字列（base64url）にする。SESSION_SECRET が無い・短いと例外。 */
export async function sealSession(s: Session, secret: string): Promise<string> {
  assertSecret(secret);
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plain = new TextEncoder().encode(
    JSON.stringify({
      apiKey: s.apiKey,
      userId: s.userId,
      isAdmin: s.isAdmin,
      isSharedAdminKey: s.isSharedAdminKey,
      noAuth: s.noAuth,
      expiresAt: s.expiresAt,
    }),
  );
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plain));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv, 0);
  out.set(cipher, iv.length);
  return toBase64Url(out);
}

/**
 * クッキーの値を復号してセッションを返す。改ざん・別の鍵・期限切れ（now >= expiresAt）・形の誤りは null。
 * SESSION_SECRET が無い・短いと例外（null にはしない。設定の誤りを「ログインしていない」に見せないため）。
 */
export async function openSession(token: string, secret: string, now: number = Date.now()): Promise<Session | null> {
  assertSecret(secret);
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const bytes = fromBase64Url(token);
  if (!bytes || bytes.length < IV_BYTES + TAG_BYTES) return null;
  let plain: ArrayBuffer;
  try {
    const key = await deriveKey(secret);
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: AAD },
      key,
      bytes.slice(IV_BYTES),
    );
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
  if (!isSession(parsed)) return null;
  if (now >= parsed.expiresAt) return null;
  return {
    apiKey: parsed.apiKey,
    userId: parsed.userId,
    isAdmin: parsed.isAdmin,
    isSharedAdminKey: parsed.isSharedAdminKey,
    noAuth: (parsed as { noAuth?: boolean }).noAuth === true,
    expiresAt: parsed.expiresAt,
  };
}
