import { afterEach, describe, expect, test, vi } from 'vitest';
import { callMemory, fetchMemory, type WebEnv } from './memory';

const SECRET = 's'.repeat(32);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('callMemory', () => {
  test('callMemory: MEMORY_SERVICE があればそれを使い、無ければ MEMORY_SERVICE_URL に X-API-Key を付けて fetch', async () => {
    // Service Binding がある → それを使い、グローバルの fetch は呼ばない
    const globalFetch = vi.fn(async (_req: Request) => new Response("{}"));
    vi.stubGlobal('fetch', globalFetch);
    const binding = { fetch: vi.fn(async (_req: Request) => new Response('{"ok":1}', { status: 200 })) };
    const env1: WebEnv = { SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://ignored.test', MEMORY_SERVICE: binding };
    const res1 = await callMemory(env1, 'key-1', 'GET', '/me');
    expect(await res1.json()).toEqual({ ok: 1 });
    expect(binding.fetch).toHaveBeenCalledTimes(1);
    const req1 = binding.fetch.mock.calls[0][0];
    expect(new URL(req1.url).pathname).toBe('/me');
    expect(req1.headers.get('X-API-Key')).toBe('key-1');
    expect(globalFetch).not.toHaveBeenCalled();

    // Service Binding が無い → MEMORY_SERVICE_URL に fetch
    const env2: WebEnv = { SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://memory.test:8212' };
    await callMemory(env2, 'key-2', 'POST', '/store', { content: 'こんにちは', tags: ['a'] });
    expect(globalFetch).toHaveBeenCalledTimes(1);
    const req2 = globalFetch.mock.calls[0][0];
    expect(req2.url).toBe('http://memory.test:8212/store');
    expect(req2.method).toBe('POST');
    expect(req2.headers.get('X-API-Key')).toBe('key-2');
    expect(req2.headers.get('Content-Type')).toBe('application/json');
    expect(await req2.json()).toEqual({ content: 'こんにちは', tags: ['a'] });
  });

  test('MEMORY_SERVICE_URL の末尾の / やパスの前置きを保ち、クエリはそのまま付く', async () => {
    const globalFetch = vi.fn(async (_req: Request) => new Response("{}"));
    vi.stubGlobal('fetch', globalFetch);
    await callMemory({ SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://memory.test/base/' }, 'k', 'GET', '/memories?q=a%26b&limit=5');
    const req = globalFetch.mock.calls[0][0];
    expect(req.url).toBe('http://memory.test/base/memories?q=a%26b&limit=5');
  });

  test('本文が無ければ Content-Type も本文も付けない', async () => {
    const globalFetch = vi.fn(async (_req: Request) => new Response("{}"));
    vi.stubGlobal('fetch', globalFetch);
    await callMemory({ SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://memory.test' }, 'k', 'DELETE', '/memory/abc');
    const req = globalFetch.mock.calls[0][0];
    expect(req.method).toBe('DELETE');
    expect(req.headers.get('Content-Type')).toBeNull();
    expect(req.body).toBeNull();
  });

  test('MEMORY_SERVICE も MEMORY_SERVICE_URL も無ければ例外', async () => {
    await expect(callMemory({ SESSION_SECRET: SECRET }, 'k', 'GET', '/me')).rejects.toThrow(/MEMORY_SERVICE/);
  });

  test('path が / で始まらなければ例外', async () => {
    await expect(callMemory({ SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://m.test' }, 'k', 'GET', 'me')).rejects.toThrow();
  });

  test('fetchMemory: 本文をそのまま送り、指定した Content-Type だけを付ける', async () => {
    const globalFetch = vi.fn(async (_req: Request) => new Response("{}"));
    vi.stubGlobal('fetch', globalFetch);
    const raw = new TextEncoder().encode('{"a":"\\n改行"}');
    await fetchMemory({ SESSION_SECRET: SECRET, MEMORY_SERVICE_URL: 'http://m.test' }, 'k', 'PATCH', '/memory/x', {
      body: raw,
      contentType: 'application/json; charset=utf-8',
    });
    const req = globalFetch.mock.calls[0][0];
    expect(req.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(await req.text()).toBe('{"a":"\\n改行"}');
  });
});

describe('キーなしの呼び出し', () => {
  test('apiKey が空なら X-API-Key を付けない', async () => {
    const binding = { fetch: vi.fn(async (_req: Request) => new Response('{}')) };
    await fetchMemory({ SESSION_SECRET: SECRET, MEMORY_SERVICE: binding }, '', 'GET', '/health');
    expect(binding.fetch.mock.calls[0][0].headers.has('X-API-Key')).toBe(false);
  });
});
