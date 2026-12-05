import { describe, expect, it, vi } from 'vitest';

vi.mock('void/env', () => ({ env: { MEMORY_SERVICE_URL: 'http://example.test', SESSION_SECRET: 'x' } }));

import { readCookie } from '../server/session';
import { fetchHealth } from '../server/upstream';

describe('server/ の関数', () => {
  it('Cookie を読む', () => {
    expect(readCookie('a=1; isac_session=v%201', 'isac_session')).toBe('v 1');
    expect(readCookie(null, 'x')).toBeUndefined();
  });
  it('fetch を差し替えて health を読む', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 })));
    expect(await fetchHealth('http://example.test')).toEqual({ status: 200, body: { ok: 1 } });
  });
});
