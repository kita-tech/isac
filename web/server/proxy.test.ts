import { describe, expect, test, vi } from 'vitest';
import type { WebEnv } from './memory';
import { matchAllowlist, proxyToMemory } from './proxy';
import { sealSession, type Session } from './session';

const SECRET = 'p'.repeat(32);
const ORIGIN = 'https://admin.example.com';

type Upstream = { fetch: ReturnType<typeof vi.fn<(req: Request) => Promise<Response>>> };

function upstream(res: () => Response = () => Response.json({ ok: true })): Upstream {
  return { fetch: vi.fn(async (_req: Request) => res()) };
}

function envWith(u: Upstream, secret = SECRET): WebEnv {
  return { SESSION_SECRET: secret, MEMORY_SERVICE: u };
}

async function cookieFor(s: Partial<Session> = {}): Promise<string> {
  const token = await sealSession(
    { apiKey: 'session-key', userId: 'alice', isAdmin: true, isSharedAdminKey: false, noAuth: false, expiresAt: Date.now() + 60_000, ...s },
    SECRET,
  );
  return `isac_session=${token}`;
}

async function call(
  u: Upstream,
  method: string,
  path: string,
  opts: { cookie?: string | null; headers?: Record<string, string>; body?: string; secret?: string; origin?: string } = {},
): Promise<Response> {
  const origin = opts.origin ?? ORIGIN;
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const cookie = opts.cookie === undefined ? await cookieFor() : opts.cookie;
  if (cookie) headers.Cookie = cookie;
  if (method !== 'GET' && !('Origin' in headers)) headers.Origin = origin;
  const req = new Request(`${origin}/api/m${path}`, { method, headers, body: opts.body });
  return proxyToMemory(req, envWith(u, opts.secret));
}

function clearsCookie(res: Response): boolean {
  const c = res.headers.get('Set-Cookie') ?? '';
  return c.startsWith('isac_session=;') && c.includes('Max-Age=0');
}

describe('中継 /api/m/*', () => {
  test('中継: 許していない経路（POST /import、POST /cleanup、GET /admin/audit-logs）は 404 で Memory Service を呼ばない', async () => {
    const u = upstream();
    for (const [m, p] of [
      ['POST', '/import'],
      ['POST', '/cleanup'],
      ['GET', '/admin/audit-logs'],
      ['POST', '/batch'],
      ['GET', '/search?query=x'],
      ['PUT', '/memory/abc'],
      ['POST', '/memory/abc'],
      ['POST', '/memory/abc/feedback'],
      ['GET', '/projects/suggest'],
      ['GET', '/memory/abc/revisions/extra'],
      ['GET', '/memory/'],
      ['GET', '/memory//revisions'],
      ['GET', '/memory/a%2Fb'],
      ['GET', '/memory/a%2fb'],
      ['GET', '/memory/a%5Cb'],
      ['GET', '/memory/a%00b'],
      ['GET', '/me/'],
      ['GET', ''],
      ['GET', '/'],
      ['DELETE', '/admin/teams'],
    ]) {
      const res = await call(u, m, p);
      expect(res.status, `${m} ${p}`).toBe(404);
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('中継: 許した経路はすべて Memory Service の同じ経路に届く', async () => {
    const cases: [string, string][] = [
      ['GET', '/memories'],
      ['GET', '/memory/m1'],
      ['PATCH', '/memory/m1'],
      ['DELETE', '/memory/m1'],
      ['PATCH', '/memory/m1/deprecate'],
      ['GET', '/memory/m1/revisions'],
      ['POST', '/store'],
      ['GET', '/categories'],
      ['GET', '/projects'],
      ['GET', '/projects/p1/members'],
      ['POST', '/projects/p1/members'],
      ['DELETE', '/projects/p1/members/u1'],
      ['GET', '/admin/users'],
      ['POST', '/admin/users'],
      ['PATCH', '/admin/users/u1'],
      ['DELETE', '/admin/users/u1'],
      ['POST', '/admin/users/u1/regenerate-key'],
      ['GET', '/admin/teams'],
      ['GET', '/export/p1'],
      ['POST', '/projects/p1/import'],
      ['GET', '/me'],
    ];
    for (const [m, p] of cases) {
      const u = upstream();
      const res = await call(u, m, p);
      expect(res.status, `${m} ${p}`).toBe(200);
      expect(u.fetch).toHaveBeenCalledTimes(1);
      const sent = u.fetch.mock.calls[0][0];
      expect(sent.method).toBe(m);
      expect(new URL(sent.url).pathname).toBe(p);
    }
  });

  test('中継: GET のクエリはそのまま渡し、セッションのキーを X-API-Key に付ける。ブラウザの X-API-Key・Authorization・Cookie は渡さない', async () => {
    const u = upstream();
    await call(u, 'GET', '/memories?project_id=p%201&tags=a,b&q=%E6%97%A5%E6%9C%AC&offset=50', {
      headers: { 'X-API-Key': 'browser-key', Authorization: 'Bearer x', 'X-Other': '1' },
    });
    const sent = u.fetch.mock.calls[0][0];
    expect(new URL(sent.url).search).toBe('?project_id=p%201&tags=a,b&q=%E6%97%A5%E6%9C%AC&offset=50');
    expect(sent.headers.get('X-API-Key')).toBe('session-key');
    expect(sent.headers.get('Authorization')).toBeNull();
    expect(sent.headers.get('Cookie')).toBeNull();
    expect(sent.headers.get('X-Other')).toBeNull();
  });

  test('中継: 本文と Content-Type だけを渡す（GET 以外のクエリは渡さない）', async () => {
    const u = upstream();
    const body = JSON.stringify({ content: '改行\n"引用"<tag>&', tags: ['a'], category: 'other' });
    await call(u, 'POST', '/store?x=1', { body, headers: { 'Content-Type': 'application/json' } });
    const sent = u.fetch.mock.calls[0][0];
    expect(new URL(sent.url).search).toBe('');
    expect(sent.headers.get('Content-Type')).toBe('application/json');
    expect(await sent.text()).toBe(body);
  });

  test('中継: Memory Service の 401 でクッキーを消して 401 を返す', async () => {
    const u = upstream(() => Response.json({ detail: 'Invalid API key' }, { status: 401 }));
    const res = await call(u, 'GET', '/me');
    expect(res.status).toBe(401);
    expect(clearsCookie(res)).toBe(true);
    expect(u.fetch).toHaveBeenCalledTimes(1);
  });

  test('中継: セッションが無ければ 401 で Memory Service を呼ばない', async () => {
    const u = upstream();
    for (const cookie of [null, 'isac_session=garbage', 'other=1']) {
      const res = await call(u, 'GET', '/me', { cookie });
      expect(res.status).toBe(401);
      expect(clearsCookie(res)).toBe(true);
    }
    // 期限切れのセッションも同じ
    const expired = await cookieFor({ expiresAt: Date.now() - 1 });
    expect((await call(u, 'GET', '/me', { cookie: expired })).status).toBe(401);
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('中継: 書き込みで Origin が違う・無ければ 403 で Memory Service を呼ばない', async () => {
    const u = upstream();
    expect((await call(u, 'DELETE', '/memory/m1', { headers: { Origin: 'https://evil.test' } })).status).toBe(403);
    const noOrigin = new Request(`${ORIGIN}/api/m/memory/m1`, { method: 'DELETE', headers: { Cookie: await cookieFor() } });
    expect((await proxyToMemory(noOrigin, envWith(u))).status).toBe(403);
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('中継: SESSION_SECRET が無い・短いと 500 で Memory Service を呼ばない', async () => {
    const u = upstream();
    for (const secret of ['', 'x'.repeat(31)]) {
      const res = await call(u, 'GET', '/me', { secret });
      expect(res.status).toBe(500);
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('中継: 403・404 などはそのまま返し、クッキーは消さない。Memory Service の Set-Cookie は渡さない', async () => {
    for (const status of [400, 403, 404, 409, 413, 500]) {
      const u = upstream(
        () => new Response(JSON.stringify({ detail: `e${status}` }), {
          status,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'evil=1' },
        }),
      );
      const res = await call(u, 'GET', '/memory/m1');
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ detail: `e${status}` });
      expect(res.headers.get('Content-Type')).toBe('application/json');
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });

  test('中継: 応答には Cache-Control: no-store を付ける（記憶・キーをブラウザや途中の経路に残さない）。Memory Service の Cache-Control は使わない', async () => {
    const u = upstream(() => Response.json({ api_key: 'isac_x' }, { headers: { 'Cache-Control': 'public, max-age=3600' } }));
    for (const res of [
      await call(u, 'GET', '/memories'),
      await call(u, 'POST', '/admin/users', { body: '{}', headers: { 'Content-Type': 'application/json' } }),
      await call(u, 'GET', '/memories', { cookie: null }),
      await call(u, 'GET', '/cleanup'),
    ]) {
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  test('中継: Memory Service に届かなければ 502', async () => {
    const u: Upstream = { fetch: vi.fn(async () => { throw new TypeError('network'); }) };
    const res = await call(u, 'GET', '/me');
    expect(res.status).toBe(502);
  });

  test('中継: MEMORY_SERVICE も MEMORY_SERVICE_URL も無ければ 500', async () => {
    const req = new Request(`${ORIGIN}/api/m/me`, { headers: { Cookie: await cookieFor() } });
    const res = await proxyToMemory(req, { SESSION_SECRET: SECRET });
    expect(res.status).toBe(500);
  });
});

describe('matchAllowlist', () => {
  test('経路の引数は / を含まない空でない 1 区切りにだけ当たる', () => {
    expect(matchAllowlist('GET', '/memory/abc')).toBe(true);
    expect(matchAllowlist('GET', '/memory/abc-123_X.y')).toBe(true);
    expect(matchAllowlist('GET', '/memory/')).toBe(false);
    expect(matchAllowlist('GET', '/memory/a/b')).toBe(false);
    expect(matchAllowlist('GET', '/memory')).toBe(false);
  });

  test('.. や . の区切り、エンコードした / や \\ を含む経路は当たらない', () => {
    for (const p of [
      '/memory/..',
      '/memory/.',
      '/memory/%2e%2e',
      '/memory/%2E.',
      '/projects/../members',
      '/projects/p1/members/..',
      '/memory/a%2Fb',
      '/memory/a%5cb',
      '/memory/a\\b',
      '/memory/%',
      '/memory/%zz',
    ]) {
      expect(matchAllowlist('GET', p), p).toBe(false);
      expect(matchAllowlist('DELETE', p), p).toBe(false);
    }
  });

  test('メソッドが違えば当たらない（小文字は大文字として扱う）', () => {
    expect(matchAllowlist('POST', '/me')).toBe(false);
    expect(matchAllowlist('get', '/me')).toBe(true);
    expect(matchAllowlist('HEAD', '/me')).toBe(false);
  });
});

describe('キーなしのセッションの中継', () => {
  test('キーなしのセッションでは X-API-Key を付けずに中継する', async () => {
    const u = upstream();
    const res = await call(u, 'GET', '/memories', { origin: 'http://localhost:5299', cookie: await cookieFor({ apiKey: '', userId: 'anonymous', noAuth: true }) });
    expect(res.status).toBe(200);
    expect(u.fetch.mock.calls[0][0].headers.has('X-API-Key')).toBe(false);
  });

  test('キーなしのセッションで上流が 401 ならクッキーを消す', async () => {
    const u = upstream(() => Response.json({ detail: 'API key required' }, { status: 401 }));
    const res = await call(u, 'GET', '/memories', { origin: 'http://127.0.0.1:5299', cookie: await cookieFor({ apiKey: '', userId: 'anonymous', noAuth: true }) });
    expect(res.status).toBe(401);
    expect(clearsCookie(res)).toBe(true);
  });

  test('キーなしのセッションを、ループバックでないホストで使うと 401 でクッキーを消し、Memory Service を呼ばない', async () => {
    const u = upstream();
    for (const method of ['GET', 'POST']) {
      const res = await call(u, method, method === 'GET' ? '/memories' : '/store', {
        cookie: await cookieFor({ apiKey: '', userId: 'anonymous', noAuth: true }),
        body: method === 'POST' ? '{}' : undefined,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
      });
      expect(res.status, method).toBe(401);
      expect(clearsCookie(res)).toBe(true);
    }
    expect(u.fetch).not.toHaveBeenCalled();
  });

  test('キーのあるセッションは、ループバックでないホストでもそのまま中継する', async () => {
    const u = upstream();
    const res = await call(u, 'GET', '/memories');
    expect(res.status).toBe(200);
    expect(u.fetch).toHaveBeenCalledTimes(1);
  });
});
