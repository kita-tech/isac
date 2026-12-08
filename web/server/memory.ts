/**
 * Memory Service の呼び出し。Service Binding（MEMORY_SERVICE）があればそれを使い、無ければ MEMORY_SERVICE_URL に fetch する。
 * どちらでも、ログインした本人の API キーを X-API-Key に付ける（キーが空なら付けない。認証なしの Memory Service にキーなしで入ったとき）。
 */

/** Service Binding の形（Cloudflare の Fetcher のうち、ここで使う部分）。 */
export type Fetcher = { fetch(request: Request): Promise<Response> };

/** 管理画面のサーバー側が使う設定。 */
export type WebEnv = {
  SESSION_SECRET: string;
  MEMORY_SERVICE_URL?: string;
  MEMORY_SERVICE?: Fetcher;
};

// Service Binding に渡す URL のホスト（Binding はホストを見ないが、Request には完全な URL が要る）
const BINDING_ORIGIN = 'https://memory-service.internal';

/**
 * 本文をそのまま送る低い層の呼び出し（中継で使う）。path はクエリを含めてよい（/ で始まること）。
 * 付けるヘッダは X-API-Key と、指定があれば Content-Type だけ。
 */
export async function fetchMemory(
  env: WebEnv,
  apiKey: string,
  method: string,
  path: string,
  init: { body?: BodyInit | null; contentType?: string | null } = {},
): Promise<Response> {
  if (!path.startsWith('/')) throw new Error(`Memory Service の経路は / で始めてください: ${path}`);
  const headers = new Headers();
  if (apiKey !== '') headers.set('X-API-Key', apiKey);
  if (init.contentType) headers.set('Content-Type', init.contentType);
  const hasBody = init.body !== undefined && init.body !== null;
  const requestInit: RequestInit = { method, headers, body: hasBody ? init.body : undefined };
  if (env.MEMORY_SERVICE) {
    return env.MEMORY_SERVICE.fetch(new Request(BINDING_ORIGIN + path, requestInit));
  }
  if (env.MEMORY_SERVICE_URL) {
    const base = env.MEMORY_SERVICE_URL.replace(/\/+$/, '');
    return fetch(new Request(base + path, requestInit));
  }
  throw new Error('MEMORY_SERVICE（Service Binding）も MEMORY_SERVICE_URL も設定されていません');
}

/** Memory Service を呼ぶ。body を渡すと JSON にして送る（Content-Type: application/json）。 */
export async function callMemory(
  env: WebEnv,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  if (body === undefined) return fetchMemory(env, apiKey, method, path);
  return fetchMemory(env, apiKey, method, path, { body: JSON.stringify(body), contentType: 'application/json' });
}
