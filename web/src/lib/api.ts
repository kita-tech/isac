/**
 * 画面（ブラウザ）からの API の呼び出し。Memory Service へは必ず中継（/api/m/*）を通す。
 * 401（ログインしていない・期限切れ・キーの失効）なら、ログイン画面へ移る。403・404 などは、そのまま ApiError にして画面に出す
 * （読める範囲・権限は画面では判定しない）。
 */

/** API がエラーを返したときの例外。status 0 は「届かなかった」。 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

function detailText(body: unknown): string {
  if (typeof body !== 'object' || body === null) return '';
  const b = body as Record<string, unknown>;
  if (typeof b.error === 'string') return b.error;
  if (typeof b.detail === 'string') return b.detail;
  if (Array.isArray(b.detail)) {
    return b.detail
      .map((d) => (typeof d === 'object' && d !== null && typeof (d as { msg?: unknown }).msg === 'string' ? (d as { msg: string }).msg : ''))
      .filter(Boolean)
      .join('、');
  }
  return '';
}

/** エラーの応答を、画面に出す日本語の文にする。 */
export function apiErrorMessage(status: number, body: unknown): string {
  const detail = detailText(body);
  const withDetail = (base: string) => (detail ? `${base}（${detail}）` : base);
  switch (status) {
    case 401:
      return 'ログインしてください';
    case 403:
      return withDetail('この操作をする権限がありません');
    case 404:
      return '見つかりません（存在しないか、読む権限がありません）';
    case 409:
      return withDetail('すでにあるか、ほかの操作とぶつかりました');
    case 422:
      return withDetail('入力が正しくありません');
    default:
      return detail || `エラーが起きました（${status}）`;
  }
}

/** ログイン画面の URL。戻り先（今の経路）を next に入れる。 */
export function loginUrl(currentPath: string): string {
  if (!currentPath || currentPath === '/') return '/login';
  return `/login?next=${encodeURIComponent(currentPath)}`;
}

/** ログイン画面へ移る（今の経路を戻り先にする）。 */
export function goToLogin(): void {
  window.location.assign(loginUrl(window.location.pathname + window.location.search));
}

/** JSON の API を呼ぶ。2xx なら本文、401 なら onUnauthorized を呼んで ApiError、そのほかも ApiError。 */
export async function fetchJson<T = unknown>(
  url: string,
  init: RequestInit = {},
  onUnauthorized: () => void = goToLogin,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', ...init });
  } catch {
    throw new ApiError(0, '管理画面のサーバーに接続できません');
  }
  let body: unknown = null;
  const text = await res.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401, apiErrorMessage(401, body));
  }
  if (!res.ok) throw new ApiError(res.status, apiErrorMessage(res.status, body));
  return body as T;
}

/** Memory Service を中継（/api/m）ごしに GET する。path は /memories?... のような Memory Service の経路。 */
export function memoryGet<T = unknown>(path: string): Promise<T> {
  return fetchJson<T>(`/api/m${path}`);
}

/**
 * Memory Service を中継（/api/m）ごしに GET 以外で呼ぶ。body があれば JSON にして送る。
 * 401 のときは onUnauthorized を呼ぶ（既定はログイン画面へ移る。画面に残したい結果がある呼び出し元は、移らない関数を渡す）。
 */
export function memorySend<T = unknown>(
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  onUnauthorized: () => void = goToLogin,
): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  return fetchJson<T>(`/api/m${path}`, init, onUnauthorized);
}
