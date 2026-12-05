import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError, apiErrorMessage, fetchJson, loginUrl } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('画面からの API の呼び出し', () => {
  test('200 なら JSON を返す。同じサイトのクッキーを送る', async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ok: 1 }));
    vi.stubGlobal('fetch', f);
    const onUnauthorized = vi.fn();
    expect(await fetchJson('/api/m/me', {}, onUnauthorized)).toEqual({ ok: 1 });
    expect(f.mock.calls[0][0]).toBe('/api/m/me');
    expect(f.mock.calls[0][1]?.credentials).toBe('same-origin');
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  test('401 ならログイン画面へ（onUnauthorized を呼ぶ）、ApiError を投げる', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'ログインしてください' }, { status: 401 })));
    const onUnauthorized = vi.fn();
    await expect(fetchJson('/api/session', {}, onUnauthorized)).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  test('403・404・500 は ApiError（ログイン画面へは行かない）。本文の error・detail を伝える', async () => {
    for (const [status, body, expected] of [
      [403, { detail: 'Admin access required' }, 'この操作をする権限がありません（Admin access required）'],
      [404, { detail: 'Memory not found' }, '見つかりません（存在しないか、読む権限がありません）'],
      [500, { error: '管理画面の設定が正しくありません（SESSION_SECRET）' }, '管理画面の設定が正しくありません（SESSION_SECRET）'],
      [502, 'not json', 'エラーが起きました（502）'],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => (typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }))),
      );
      const onUnauthorized = vi.fn();
      const err = await fetchJson('/api/m/x', {}, onUnauthorized).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(status);
      expect((err as ApiError).message).toBe(expected);
      expect(onUnauthorized).not.toHaveBeenCalled();
    }
  });

  test('届かなければ status 0 の ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const err = await fetchJson('/api/m/x', {}, vi.fn()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(0);
    expect((err as ApiError).message).toBe('管理画面のサーバーに接続できません');
  });

  test('detail が配列（422 の検証エラー）でも文字にする', () => {
    expect(apiErrorMessage(422, { detail: [{ msg: 'bad scope' }] })).toBe('入力が正しくありません（bad scope）');
  });

  test('ログイン画面の URL は戻り先を next に入れる', () => {
    expect(loginUrl('/memories/abc?x=1&y=2')).toBe('/login?next=%2Fmemories%2Fabc%3Fx%3D1%26y%3D2');
    expect(loginUrl('/')).toBe('/login');
  });
});
