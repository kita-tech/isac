/**
 * Memory Service への中継（/api/m/*）。セッションの API キーで、Memory Service の同じ経路を呼ぶ。
 * 許す経路（PROXY_ALLOWLIST）だけを通し、ほかは 404。読める範囲・権限の判定はしない（Memory Service の応答をそのまま返す）。
 */
import { checkOrigin, clearSessionCookie, isLoopbackRequest, readSession } from './guard';
import { fetchMemory, type WebEnv } from './memory';
import { SessionSecretError } from './session';

/** 中継の経路の前置き。 */
export const PROXY_PREFIX = '/api/m';

/** 中継してよいメソッドと経路の組。:xxx は「/ を含まない空でない 1 区切り」に当たる。 */
export const PROXY_ALLOWLIST: ReadonlyArray<readonly [method: string, pattern: string]> = [
  ['GET', '/memories'],
  ['GET', '/memory/:id'],
  ['PATCH', '/memory/:id'],
  ['DELETE', '/memory/:id'],
  ['PATCH', '/memory/:id/deprecate'],
  ['GET', '/memory/:id/revisions'],
  ['POST', '/store'],
  ['GET', '/categories'],
  ['GET', '/projects'],
  ['GET', '/projects/:id/members'],
  ['POST', '/projects/:id/members'],
  ['DELETE', '/projects/:id/members/:uid'],
  ['GET', '/admin/users'],
  ['POST', '/admin/users'],
  ['PATCH', '/admin/users/:id'],
  ['DELETE', '/admin/users/:id'],
  ['POST', '/admin/users/:id/regenerate-key'],
  ['GET', '/admin/teams'],
  ['GET', '/export/:id'],
  ['POST', '/projects/:id/import'],
  ['GET', '/me'],
];

// 1 区切りとして安全か: 空でない・デコードできる・デコード後に / \ NUL を含まない・. や .. でない
function isSafeSegment(raw: string): boolean {
  if (raw.length === 0 || raw.includes('\\')) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  if (decoded === '.' || decoded === '..') return false;
  return !/[/\\\u0000]/.test(decoded);
}

/** method と path（/api/m を除いた部分。クエリは含めない）が PROXY_ALLOWLIST に当たるか。 */
export function matchAllowlist(method: string, path: string): boolean {
  if (!path.startsWith('/')) return false;
  const segments = path.slice(1).split('/');
  if (!segments.every(isSafeSegment)) return false;
  const m = method.toUpperCase();
  return PROXY_ALLOWLIST.some(([allowedMethod, pattern]) => {
    if (allowedMethod !== m) return false;
    const parts = pattern.slice(1).split('/');
    if (parts.length !== segments.length) return false;
    return parts.every((p, i) => p.startsWith(':') || p === segments[i]);
  });
}

function jsonError(status: number, message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

/** /api/m/* へのリクエストを Memory Service に中継して、応答を返す。 */
export async function proxyToMemory(request: Request, env: WebEnv, now: number = Date.now()): Promise<Response> {
  if (!checkOrigin(request)) return jsonError(403, '別のサイトからの書き込みは受け付けません');

  let session;
  try {
    session = await readSession(request, env.SESSION_SECRET, now);
  } catch (e) {
    if (e instanceof SessionSecretError) {
      console.error(e.message);
      return jsonError(500, '管理画面の設定が正しくありません（SESSION_SECRET）');
    }
    throw e;
  }
  if (!session) return jsonError(401, 'ログインしてください', { 'Set-Cookie': clearSessionCookie() });
  // キーなしのセッションは、ループバックのホストでだけ使える（クッキーを別のホストに持ち出しても使えない）
  if (session.noAuth && !isLoopbackRequest(request)) {
    return jsonError(401, 'ログインしてください', { 'Set-Cookie': clearSessionCookie() });
  }

  const url = new URL(request.url);
  if (!url.pathname.startsWith(PROXY_PREFIX + '/')) return jsonError(404, '見つかりません');
  const path = url.pathname.slice(PROXY_PREFIX.length);
  const method = request.method.toUpperCase();
  if (!matchAllowlist(method, path)) return jsonError(404, '見つかりません');

  if (!env.MEMORY_SERVICE && !env.MEMORY_SERVICE_URL) {
    console.error('MEMORY_SERVICE も MEMORY_SERVICE_URL も設定されていません');
    return jsonError(500, '管理画面の設定が正しくありません（Memory Service の場所）');
  }

  // GET はクエリをそのまま渡す。GET 以外は本文と Content-Type だけを渡す
  const target = method === 'GET' ? path + url.search : path;
  let body: ArrayBuffer | null = null;
  if (method !== 'GET') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 0) body = buf;
  }

  let upstream: Response;
  try {
    upstream = await fetchMemory(env, session.apiKey, method, target, {
      body,
      contentType: body ? request.headers.get('Content-Type') : null,
    });
  } catch (e) {
    console.error('Memory Service に届きませんでした', e);
    return jsonError(502, 'Memory Service に接続できません');
  }

  // 記憶の本文・新しいキーを含むので、ブラウザ・途中の経路に残さない
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  const contentType = upstream.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  // キーの再発行・ユーザーの削除でキーが無効になった。セッションを捨てる
  if (upstream.status === 401) headers.set('Set-Cookie', clearSessionCookie());
  return new Response(upstream.body, { status: upstream.status, headers });
}
