import { describe, expect, test, vi } from 'vitest';
import { seedDev } from './seed-dev';

const BASE = 'http://127.0.0.1:8231';
const ADMIN = 'local-admin-key-0123456789';

type Call = { method: string; path: string; key: string | null; body: Record<string, unknown> | null };

/** 偽の Memory Service。/admin/users は api_key、/store は id を返す。fail(call 番号) が Response を返せばそれを使う */
function fakeService(fail: (c: Call, index: number) => Response | null = () => null) {
  const calls: Call[] = [];
  let stores = 0;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const text = await req.text();
    const c: Call = {
      method: req.method,
      path: new URL(req.url).pathname,
      key: req.headers.get('X-API-Key'),
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
    calls.push(c);
    const failed = fail(c, calls.length - 1);
    if (failed) return failed;
    if (c.path === '/admin/users') return Response.json({ user_id: c.body?.id, api_key: `k-${String(c.body?.id)}` });
    if (c.path === '/store') return Response.json({ id: `m${++stores}` });
    return Response.json({});
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const storesOf = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && c.path === '/store');

describe('seedDev', () => {
  test('4 人の利用者を作り、作った順に id・role・apiKey を返す', async () => {
    const { fetchImpl } = fakeService();
    expect(await seedDev(BASE, ADMIN, fetchImpl)).toEqual([
      { id: 'dev-admin@example.com', role: 'admin', apiKey: 'k-dev-admin@example.com' },
      { id: 'alice@example.com', role: 'member', apiKey: 'k-alice@example.com' },
      { id: 'carol@example.com', role: 'member', apiKey: 'k-carol@example.com' },
      { id: 'dave@example.com', role: 'member', apiKey: 'k-dave@example.com' },
    ]);
  });

  test('管理者キーで利用者とメンバーを作り、記憶は dev-admin のキーで書く', async () => {
    const { calls, fetchImpl } = fakeService();
    await seedDev(BASE, ADMIN, fetchImpl);
    for (const c of calls.filter((c) => c.path === '/admin/users' || c.path.endsWith('/members'))) expect(c.key).toBe(ADMIN);
    for (const c of storesOf(calls)) expect(c.key).toBe('k-dev-admin@example.com');
    const members = calls.filter((c) => c.path.endsWith('/members')).map((c) => [c.path, c.body?.user_id, c.body?.role]);
    expect(members).toEqual([
      ['/projects/dev-p1/members', 'alice@example.com', 'member'],
      ['/projects/dev-p1/members', 'carol@example.com', 'admin'],
      ['/projects/dev-p2/members', 'dave@example.com', 'member'],
    ]);
  });

  test('dev-p1 に 50 件より多い記憶を置き、dev-p2 と global にも置く', async () => {
    const { calls, fetchImpl } = fakeService();
    await seedDev(BASE, ADMIN, fetchImpl);
    const stores = storesOf(calls);
    expect(stores.filter((c) => c.body?.scope_id === 'dev-p1').length).toBeGreaterThan(50);
    expect(stores.some((c) => c.body?.scope === 'project' && c.body?.scope_id === 'dev-p2')).toBe(true);
    expect(stores.some((c) => c.body?.scope === 'global')).toBe(true);
    expect(stores.some((c) => c.body?.type === 'decision')).toBe(true);
    const todo = stores.find((c) => c.body?.type === 'todo');
    expect((todo?.body?.metadata as Record<string, unknown> | undefined)?.owner).toBe('dev-admin@example.com');
  });

  test('todo 以外の保存はどれも headline・category・tags を持ち、headline は 80 文字以内の 1 行', async () => {
    const { calls, fetchImpl } = fakeService();
    await seedDev(BASE, ADMIN, fetchImpl);
    for (const c of storesOf(calls)) {
      expect(typeof c.body?.category).toBe('string');
      expect(Array.isArray(c.body?.tags) && (c.body?.tags as unknown[]).length).toBeGreaterThan(0);
      if (c.body?.type === 'todo') continue;
      const h = c.body?.headline;
      expect(typeof h === 'string' && h.trim().length > 0 && [...h].length <= 80 && !/[\n\r]/.test(h)).toBe(true);
    }
  });

  test('特殊文字の本文と 9,000 文字の本文を送り、1 件を廃止する', async () => {
    const { calls, fetchImpl } = fakeService();
    await seedDev(BASE, ADMIN, fetchImpl);
    const contents = storesOf(calls).map((c) => String(c.body?.content));
    expect(contents.some((t) => t.includes('<b>"引用"</b> & \\ 😀') && t.includes('\n'))).toBe(true);
    expect(contents.some((t) => [...t].length === 9000)).toBe(true);
    const dep = calls.filter((c) => c.method === 'PATCH' && /^\/memory\/[^/]+\/deprecate$/.test(c.path));
    expect(dep).toHaveLength(1);
    expect(dep[0].body).toEqual({ deprecated: true });
    expect(dep[0].key).toBe('k-dev-admin@example.com');
  });

  test('途中で 4xx が返ったら、経路と状態コードを含むエラーで止まる', async () => {
    let storeCount = 0;
    const { calls, fetchImpl } = fakeService((c) =>
      c.path === '/store' && ++storeCount === 3 ? Response.json({ detail: 'headline is required' }, { status: 422 }) : null,
    );
    await expect(seedDev(BASE, ADMIN, fetchImpl)).rejects.toThrow(/POST \/store.*422.*headline is required/);
    expect(storesOf(calls)).toHaveLength(3);
  });

  test('利用者の作成の応答にキーが無ければエラーで止まる', async () => {
    const { fetchImpl } = fakeService((c) => (c.path === '/admin/users' ? Response.json({ user_id: 'x' }) : null));
    await expect(seedDev(BASE, ADMIN, fetchImpl)).rejects.toThrow(/api_key/);
  });

  test('Memory Service に届かなければ（fetch が投げる）エラーで止まる', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(seedDev(BASE, ADMIN, fetchImpl)).rejects.toThrow(/fetch failed/);
  });

  test('URL の末尾の / を除いてつなぐ', async () => {
    const { calls, fetchImpl } = fakeService();
    await seedDev(`${BASE}/`, ADMIN, fetchImpl);
    expect(calls[0].path).toBe('/admin/users');
  });
});
