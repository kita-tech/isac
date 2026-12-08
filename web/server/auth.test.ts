import { describe, expect, test, vi } from 'vitest';
import { getSessionInfo, login, logout, MAX_API_KEY_LENGTH } from './auth';
import type { WebEnv } from './memory';
import { openSession, sealSession, SESSION_MAX_AGE_SECONDS } from './session';

const SECRET = 's'.repeat(32);
const ORIGIN = 'https://admin.example.com';
const NOW = 1_800_000_000_000;

type Upstream = { fetch: ReturnType<typeof vi.fn<(req: Request) => Promise<Response>>> };

function meResponse(over: Record<string, unknown> = {}): Response {
  return Response.json({
    user_id: 'alice',
    team_id: 't1',
    role: 'member',
    is_admin: false,
    is_shared_admin_key: false,
    projects: [],
    ...over,
  });
}

function upstream(res: () => Response | Promise<Response> = () => meResponse()): Upstream {
  return { fetch: vi.fn(async (_req: Request) => res()) };
}

function envWith(u: Upstream, secret = SECRET): WebEnv {
  return { SESSION_SECRET: secret, MEMORY_SERVICE: u };
}

function loginRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/api/login`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function cookieValue(res: Response): string | undefined {
  const c = res.headers.get('Set-Cookie');
  if (!c) return undefined;
  const m = /^isac_session=([^;]*)/.exec(c);
  return m ? m[1] : undefined;
}

describe('POST /api/login', () => {
  test('ログイン成功: GET /me をそのキーで呼び、HttpOnly・SameSite=Strict のクッキーと利用者の情報を返す', async () => {
    const u = upstream(() => meResponse({ user_id: 'alice', is_admin: true, is_shared_admin_key: false }));
    const res = await login(loginRequest({ apiKey: 'secret-key-123' }), envWith(u), NOW);

    expect(res.status).toBe(200);
    const sent = u.fetch.mock.calls[0][0];
    expect(sent.method).toBe('GET');
    expect(new URL(sent.url).pathname).toBe('/me');
    expect(sent.headers.get('X-API-Key')).toBe('secret-key-123');

    const setCookie = res.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toMatch(/^isac_session=[A-Za-z0-9_-]+;/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain(`Max-Age=${SESSION_MAX_AGE_SECONDS}`);

    expect(await res.json()).toEqual({ userId: 'alice', isAdmin: true, isSharedAdminKey: false, noAuth: false });
  });

  test('ログイン成功: 応答の本文とクッキーの値に API キーが含まれない', async () => {
    const res = await login(loginRequest({ apiKey: 'secret-key-123' }), envWith(upstream()), NOW);
    const text = await res.text();
    expect(text).not.toContain('secret-key-123');
    expect(text).not.toContain('apiKey');
    expect(res.headers.get('Set-Cookie')).not.toContain('secret-key-123');
  });

  test('ログイン成功: クッキーのセッションの期限は now + SESSION_MAX_AGE_SECONDS*1000（クッキーの Max-Age と同じ）', async () => {
    const u = upstream(() => meResponse({ user_id: 'admin', is_admin: true, is_shared_admin_key: true }));
    const res = await login(loginRequest({ apiKey: 'k' }), envWith(u), NOW);
    const token = cookieValue(res)!;
    const s = await openSession(token, SECRET, NOW);
    expect(s).toEqual({
      apiKey: 'k',
      userId: 'admin',
      isAdmin: true,
      isSharedAdminKey: true,
      noAuth: false,
      expiresAt: NOW + SESSION_MAX_AGE_SECONDS * 1000,
    });
    // 期限ちょうどで開けなくなる
    expect(await openSession(token, SECRET, NOW + SESSION_MAX_AGE_SECONDS * 1000)).toBeNull();
  });

  test('共有の管理者キー: isSharedAdminKey が true で返る', async () => {
    const u = upstream(() => meResponse({ user_id: 'admin', is_admin: true, is_shared_admin_key: true }));
    const res = await login(loginRequest({ apiKey: 'k' }), envWith(u), NOW);
    expect(await res.json()).toEqual({ userId: 'admin', isAdmin: true, isSharedAdminKey: true, noAuth: false });
  });

  test('ログイン失敗: GET /me が 401 なら 401 と「API キーが正しくありません」、クッキーを付けない', async () => {
    const u = upstream(() => Response.json({ detail: 'Invalid API key' }, { status: 401 }));
    const res = await login(loginRequest({ apiKey: 'wrong' }), envWith(u), NOW);
    expect(res.status).toBe(401);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await res.json()).toEqual({ error: 'API キーが正しくありません' });
  });

  test('Origin が無い・違う POST は 403 で、Memory Service を呼ばない', async () => {
    const u = upstream();
    const noOrigin = new Request(`${ORIGIN}/api/login`, { method: 'POST', body: JSON.stringify({ apiKey: 'k' }) });
    const other = loginRequest({ apiKey: 'k' }, { Origin: 'https://evil.example.com' });
    for (const req of [noOrigin, other]) {
      const res = await login(req, envWith(u), NOW);
      expect(res.status).toBe(403);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('本文の形が違う（JSON でない・apiKey が無い・文字列でない・空・空白だけ・長すぎる）は 400 で、Memory Service を呼ばない', async () => {
    const u = upstream();
    for (const body of [
      'not json',
      '',
      'null',
      '[]',
      {},
      { apiKey: 123 },
      { apiKey: null },
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: 'x'.repeat(MAX_API_KEY_LENGTH + 1) },
    ]) {
      const res = await login(loginRequest(body), envWith(u), NOW);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('キーの長さの上限ちょうどは受け付ける', async () => {
    const u = upstream();
    const res = await login(loginRequest({ apiKey: 'x'.repeat(MAX_API_KEY_LENGTH) }), envWith(u), NOW);
    expect(res.status).toBe(200);
  });

  test('キーの前後の空白は落として送る', async () => {
    const u = upstream();
    await login(loginRequest({ apiKey: '  key-1\n' }), envWith(u), NOW);
    expect(u.fetch.mock.calls[0][0].headers.get('X-API-Key')).toBe('key-1');
  });

  test('SESSION_SECRET が無い・短いと 500 で、Memory Service を呼ばない（既定の値に戻さない）', async () => {
    const u = upstream();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const secret of ['', 'a'.repeat(31)]) {
      const res = await login(loginRequest({ apiKey: 'k' }), envWith(u, secret), NOW);
      expect(res.status).toBe(500);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('Memory Service の 401 以外の失敗（403・500）は 502、届かなければ 502。クッキーは付けない', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const make of [
      () => Response.json({ detail: 'x' }, { status: 403 }),
      () => Response.json({ detail: 'x' }, { status: 500 }),
      () => {
        throw new TypeError('fetch failed');
      },
    ]) {
      const res = await login(loginRequest({ apiKey: 'k' }), envWith(upstream(make)), NOW);
      expect(res.status).toBe(502);
      expect(res.headers.get('Set-Cookie')).toBeNull();
      expect(await res.text()).not.toContain('"k"');
    }
  });

  test('GET /me の応答の形が違う（user_id が無い・is_admin が真偽でない）は 502', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const body of [{ is_admin: true }, { user_id: 'a', is_admin: 'yes', is_shared_admin_key: false }, 'oops']) {
      const u = upstream(() =>
        typeof body === 'string' ? new Response(body, { status: 200 }) : Response.json(body),
      );
      const res = await login(loginRequest({ apiKey: 'k' }), envWith(u), NOW);
      expect(res.status).toBe(502);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });

  test('特殊文字のキー（日本語・記号・引用符）もそのまま送り、クッキーに平文で出ない', async () => {
    const key = 'キー"; <x>&\'=';
    const u = upstream();
    // X-API-Key はヘッダなので ASCII 以外は送れない。Memory Service に届く前に例外になる → 502 ではなく 400 にする
    const res = await login(loginRequest({ apiKey: key }), envWith(u), NOW);
    expect(res.status).toBe(400);
    expect(u.fetch).not.toHaveBeenCalled();

    const ascii = 'k"; <x>&\'=';
    const res2 = await login(loginRequest({ apiKey: ascii }), envWith(u), NOW);
    expect(res2.status).toBe(200);
    expect(u.fetch.mock.calls[0][0].headers.get('X-API-Key')).toBe(ascii);
    expect(res2.headers.get('Set-Cookie')).not.toContain(ascii);
  });
});

describe('POST /api/logout', () => {
  test('ログアウトでクッキーを消す（Max-Age=0）', async () => {
    const req = new Request(`${ORIGIN}/api/logout`, { method: 'POST', headers: { Origin: ORIGIN } });
    const res = logout(req);
    expect(res.status).toBe(200);
    const c = res.headers.get('Set-Cookie') ?? '';
    expect(c.startsWith('isac_session=;')).toBe(true);
    expect(c).toContain('Max-Age=0');
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
  });

  test('Origin が無い・違うログアウトは 403 で、クッキーを消さない', async () => {
    for (const headers of [{}, { Origin: 'https://evil.example.com' }] as Record<string, string>[]) {
      const res = logout(new Request(`${ORIGIN}/api/logout`, { method: 'POST', headers }));
      expect(res.status).toBe(403);
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });
});

describe('GET /api/session', () => {
  async function withCookie(expiresAt: number, secret = SECRET): Promise<Request> {
    const token = await sealSession(
      { apiKey: 'the-key', userId: 'bob', isAdmin: false, isSharedAdminKey: false, noAuth: false, expiresAt },
      secret,
    );
    return new Request(`${ORIGIN}/api/session`, { headers: { Cookie: `isac_session=${token}` } });
  }

  test('セッションがあれば利用者の情報を返し、キーは返さない', async () => {
    const res = await getSessionInfo(await withCookie(NOW + 1000), { SESSION_SECRET: SECRET }, NOW);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ userId: 'bob', isAdmin: false, isSharedAdminKey: false, noAuth: false });
    expect(text).not.toContain('the-key');
  });

  test('クッキーが無い・期限切れ・別の鍵・壊れているなら 401 とクッキーの消去', async () => {
    const reqs = [
      new Request(`${ORIGIN}/api/session`),
      await withCookie(NOW),
      await withCookie(NOW + 1000, 'o'.repeat(32)),
      new Request(`${ORIGIN}/api/session`, { headers: { Cookie: 'isac_session=garbage' } }),
    ];
    for (const req of reqs) {
      const res = await getSessionInfo(req, { SESSION_SECRET: SECRET }, NOW);
      expect(res.status).toBe(401);
      const c = res.headers.get('Set-Cookie') ?? '';
      expect(c.startsWith('isac_session=;')).toBe(true);
      expect(c).toContain('Max-Age=0');
    }
  });

  test('SESSION_SECRET が無い・短いと 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await getSessionInfo(await withCookie(NOW + 1000), { SESSION_SECRET: 'short' }, NOW);
    expect(res.status).toBe(500);
  });
});

describe('GET /api/session（認証なしの Memory Service）', () => {
  type Routes = Record<string, () => Response | Promise<Response>>;
  function routed(routes: Routes): Upstream {
    return {
      fetch: vi.fn(async (req: Request) => {
        const r = routes[new URL(req.url).pathname];
        return r ? r() : new Response('not found', { status: 404 });
      }),
    };
  }
  const health = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
  const anonymousMe = () => meResponse({ user_id: 'anonymous', team_id: null, is_admin: true, is_shared_admin_key: false });
  // キーなしで入れるのは、管理画面をループバックのホストで開いているときだけ
  const LOCAL = 'http://localhost:5299';
  const noCookie = (origin = LOCAL) => new Request(`${origin}/api/session`);
  const paths = (u: Upstream) => u.fetch.mock.calls.map(([r]) => new URL(r.url).pathname);
  function clears(res: Response): boolean {
    const c = res.headers.get('Set-Cookie') ?? '';
    return c.startsWith('isac_session=;') && c.includes('Max-Age=0');
  }

  test('セッションが無く /health が auth_required:false なら、キーなしで /me を呼んでセッションを作る', async () => {
    const u = routed({ '/health': health({ status: 'healthy', auth_required: false }), '/me': anonymousMe });
    const res = await getSessionInfo(noCookie(), envWith(u), NOW);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: 'anonymous', isAdmin: true, isSharedAdminKey: false, noAuth: true });
    expect(paths(u)).toEqual(['/health', '/me']);
    for (const [r] of u.fetch.mock.calls) expect(r.headers.has('X-API-Key')).toBe(false);
    const token = cookieValue(res);
    expect(token).toBeTruthy();
    const opened = await openSession(token!, SECRET, NOW);
    expect(opened).toMatchObject({ apiKey: '', userId: 'anonymous', isAdmin: true, noAuth: true });
    expect(opened!.expiresAt).toBe(NOW + SESSION_MAX_AGE_SECONDS * 1000);
  });

  test('auth_required:true なら 401 のままで /me を呼ばない', async () => {
    const u = routed({ '/health': health({ auth_required: true }), '/me': anonymousMe });
    const res = await getSessionInfo(noCookie(), envWith(u), NOW);
    expect(res.status).toBe(401);
    expect(clears(res)).toBe(true);
    expect(paths(u)).toEqual(['/health']);
  });

  test('auth_required が無い・文字列の "false"・null・0 なら 401', async () => {
    for (const body of [{ status: 'healthy' }, { auth_required: 'false' }, { auth_required: null }, { auth_required: 0 }, [false], 'false']) {
      const u = routed({ '/health': health(body), '/me': anonymousMe });
      const res = await getSessionInfo(noCookie(), envWith(u), NOW);
      expect(res.status, JSON.stringify(body)).toBe(401);
      expect(paths(u)).toEqual(['/health']);
    }
  });

  test('/health が 500・JSON でない・届かない（fetch が投げる）なら 401', async () => {
    const cases: Upstream[] = [
      routed({ '/health': health({ auth_required: false }, 500) }),
      routed({ '/health': () => new Response('<html>oops</html>') }),
      { fetch: vi.fn(async () => { throw new TypeError('fetch failed'); }) },
    ];
    for (const u of cases) {
      const res = await getSessionInfo(noCookie(), envWith(u), NOW);
      expect(res.status).toBe(401);
      expect(clears(res)).toBe(true);
    }
  });

  test('/health は false でも /me が 401・形が違うなら 401', async () => {
    for (const me of [() => new Response('{}', { status: 401 }), () => Response.json({ user_id: '' })]) {
      const u = routed({ '/health': health({ auth_required: false }), '/me': me });
      const res = await getSessionInfo(noCookie(), envWith(u), NOW);
      expect(res.status).toBe(401);
      expect(res.headers.get('Set-Cookie') ?? '').not.toMatch(/^isac_session=[A-Za-z0-9_-]+;/);
    }
  });

  test('localhost・127.0.0.1・[::1] で開いていれば、キーなしで入れる', async () => {
    for (const origin of ['http://localhost:5299', 'http://127.0.0.1:5299', 'http://[::1]:5299', 'http://LOCALHOST']) {
      const u = routed({ '/health': health({ auth_required: false }), '/me': anonymousMe });
      const res = await getSessionInfo(noCookie(origin), envWith(u), NOW);
      expect(res.status, origin).toBe(200);
    }
  });

  test('ループバックでないホストで開いていれば、認証なしでも /health を呼ばずに 401', async () => {
    for (const origin of [ORIGIN, 'http://localhost.evil.example', 'http://127.0.0.2:5299', 'http://192.168.1.10:5299', 'http://[::2]:5299', 'http://0.0.0.0:5299']) {
      const u = routed({ '/health': health({ auth_required: false }), '/me': anonymousMe });
      const res = await getSessionInfo(noCookie(origin), envWith(u), NOW);
      expect(res.status, origin).toBe(401);
      expect(u.fetch, origin).not.toHaveBeenCalled();
    }
  });

  test('有効なセッションがあれば /health を呼ばない', async () => {
    const u = routed({ '/health': health({ auth_required: false }), '/me': anonymousMe });
    const token = await sealSession(
      { apiKey: 'k', userId: 'bob', isAdmin: false, isSharedAdminKey: false, noAuth: false, expiresAt: NOW + 1000 },
      SECRET,
    );
    const res = await getSessionInfo(new Request(`${ORIGIN}/api/session`, { headers: { Cookie: `isac_session=${token}` } }), envWith(u), NOW);
    expect(res.status).toBe(200);
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('Memory Service の場所が設定されていなくても 401（例外にしない）', async () => {
    const res = await getSessionInfo(noCookie(), { SESSION_SECRET: SECRET }, NOW);
    expect(res.status).toBe(401);
  });

  test('ログインで作るセッションは noAuth: false', async () => {
    const u = upstream(() => meResponse({ user_id: 'alice' }));
    const res = await login(loginRequest({ apiKey: 'secret-key-123' }), envWith(u), NOW);
    expect(await res.json()).toMatchObject({ userId: 'alice', noAuth: false });
    expect(await openSession(cookieValue(res)!, SECRET, NOW)).toMatchObject({ apiKey: 'secret-key-123', noAuth: false });
  });
});
