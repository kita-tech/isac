import { describe, expect, test } from 'vitest';
import { openSession, sealSession, SESSION_MAX_AGE_SECONDS, type Session } from './session';

const SECRET = 'a'.repeat(32);
const NOW = 1_800_000_000_000;

function session(overrides: Partial<Session> = {}): Session {
  return {
    apiKey: 'isac_key_ä/+=&;"',
    userId: 'alice',
    isAdmin: false,
    isSharedAdminKey: false,
    noAuth: false,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

function flipByte(token: string, index: number): string {
  const b64 = token.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
  bytes[index] ^= 0x01;
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('sealSession / openSession', () => {
  test('sealSession → openSession で同じ値が戻る', async () => {
    const s = session({ isAdmin: true, isSharedAdminKey: true });
    const token = await sealSession(s, SECRET);
    expect(await openSession(token, SECRET, NOW)).toEqual(s);
  });

  test('トークンは API キーを平文で含まず、クッキーにそのまま入る文字だけ', async () => {
    const token = await sealSession(session({ apiKey: 'isac_plain_key_123' }), SECRET);
    expect(token).not.toContain('isac_plain_key_123');
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('同じ値でも毎回違うトークンになる（IV が毎回変わる）', async () => {
    const s = session();
    expect(await sealSession(s, SECRET)).not.toBe(await sealSession(s, SECRET));
  });

  test('1 バイトでも改ざんすると null', async () => {
    const token = await sealSession(session(), SECRET);
    const len = atob(token.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (token.length % 4)) % 4)).length;
    for (const i of [0, 11, 12, 20, len - 1]) {
      expect(await openSession(flipByte(token, i), SECRET, NOW)).toBeNull();
    }
  });

  test('別の SESSION_SECRET では null', async () => {
    const token = await sealSession(session(), SECRET);
    expect(await openSession(token, 'b'.repeat(32), NOW)).toBeNull();
  });

  test('expiresAt を過ぎたら null（ちょうどの時刻も null、1 ms 前は有効）', async () => {
    const s = session({ expiresAt: NOW });
    const token = await sealSession(s, SECRET);
    expect(await openSession(token, SECRET, NOW + 1)).toBeNull();
    expect(await openSession(token, SECRET, NOW)).toBeNull();
    expect(await openSession(token, SECRET, NOW - 1)).toEqual(s);
  });

  test('形の誤り（空・base64 でない・短すぎる・ドットつき）は null', async () => {
    for (const bad of ['', '!!!', 'abc', 'a.b.c', '%00', 'A'.repeat(5000)]) {
      expect(await openSession(bad, SECRET, NOW)).toBeNull();
    }
  });

  test('復号できても中身の形が違えば null', async () => {
    // userId が数値・apiKey が空のセッションは封をする側で作れないので、型を無視して作る
    const broken = { ...session(), userId: 123 } as unknown as Session;
    expect(await openSession(await sealSession(broken, SECRET), SECRET, NOW)).toBeNull();
    const emptyKey = session({ apiKey: '' });
    expect(await openSession(await sealSession(emptyKey, SECRET), SECRET, NOW)).toBeNull();
  });

  test('SESSION_SECRET が無い・32 文字未満なら例外（既定の値に戻さない）', async () => {
    for (const secret of [undefined, '', 'x'.repeat(31)]) {
      await expect(sealSession(session(), secret as unknown as string)).rejects.toThrow(/SESSION_SECRET/);
      await expect(openSession('abc', secret as unknown as string, NOW)).rejects.toThrow(/SESSION_SECRET/);
    }
    // ちょうど 32 文字は使える
    const token = await sealSession(session(), 'x'.repeat(32));
    expect(await openSession(token, 'x'.repeat(32), NOW)).not.toBeNull();
  });

  test('有効期限は 12 時間', () => {
    expect(SESSION_MAX_AGE_SECONDS).toBe(12 * 60 * 60);
  });
});

describe('キーなしのセッション（認証なしの Memory Service）', () => {
  test('noAuth のセッションは apiKey が空でも開ける', async () => {
    const s = session({ apiKey: '', userId: 'anonymous', isAdmin: true, noAuth: true });
    expect(await openSession(await sealSession(s, SECRET), SECRET, NOW)).toEqual(s);
  });

  test('noAuth でないセッションの apiKey が空なら開かない', async () => {
    const token = await sealSession(session({ apiKey: '', noAuth: false }), SECRET);
    expect(await openSession(token, SECRET, NOW)).toBeNull();
  });

  test('noAuth の項目が無い古いクッキーは noAuth: false として開ける', async () => {
    const { noAuth: _drop, ...old } = session();
    const token = await sealSession(old as Session, SECRET);
    expect(await openSession(token, SECRET, NOW)).toEqual(session({ noAuth: false }));
  });

  test('noAuth が真偽値でないセッションは開かない', async () => {
    const token = await sealSession({ ...session(), noAuth: 'true' } as unknown as Session, SECRET);
    expect(await openSession(token, SECRET, NOW)).toBeNull();
  });
});
