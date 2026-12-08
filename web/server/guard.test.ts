import { describe, expect, test } from 'vitest';
import { checkOrigin, clearSessionCookie, readCookie, readSession, sessionCookie } from './guard';
import { sealSession } from './session';

const SECRET = 'g'.repeat(32);
const NOW = 1_800_000_000_000;

function req(method: string, headers: Record<string, string> = {}) {
  return new Request('https://admin.example.com/api/m/memory/1', { method, headers });
}

describe('checkOrigin', () => {
  test('checkOrigin: 別の Origin・Origin なしの DELETE は false、GET は true', () => {
    expect(checkOrigin(req('DELETE', { Origin: 'https://evil.example.com' }))).toBe(false);
    expect(checkOrigin(req('DELETE'))).toBe(false);
    expect(checkOrigin(req('GET'))).toBe(true);
    expect(checkOrigin(req('GET', { Origin: 'https://evil.example.com' }))).toBe(true);
  });

  test('POST・PATCH・PUT・DELETE は自分自身の Origin なら true、ほかは false', () => {
    for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      expect(checkOrigin(req(m, { Origin: 'https://admin.example.com' }))).toBe(true);
      expect(checkOrigin(req(m, { Origin: 'http://admin.example.com' }))).toBe(false); // スキームが違う
      expect(checkOrigin(req(m, { Origin: 'https://admin.example.com:8443' }))).toBe(false); // ポートが違う
      expect(checkOrigin(req(m, { Origin: 'https://admin.example.com.evil.test' }))).toBe(false);
      expect(checkOrigin(req(m, { Origin: 'null' }))).toBe(false);
      expect(checkOrigin(req(m))).toBe(false);
    }
  });

  test('小文字のメソッドも書き込みとして扱う', () => {
    expect(checkOrigin(new Request('https://admin.example.com/x', { method: 'post' }))).toBe(false);
  });
});

describe('クッキー', () => {
  test('sessionCookie: HttpOnly; Secure; SameSite=Strict; Path=/ と 12 時間の Max-Age', () => {
    const c = sessionCookie('TOKEN');
    expect(c).toMatch(/^isac_session=TOKEN;/);
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=43200']) {
      expect(c).toContain(attr);
    }
  });

  test('clearSessionCookie: 同じ属性で Max-Age=0', () => {
    const c = clearSessionCookie();
    expect(c).toMatch(/^isac_session=;/);
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=0']) {
      expect(c).toContain(attr);
    }
  });

  test('readCookie: 名前が一致するものだけを読む', () => {
    expect(readCookie('a=1; isac_session=xyz; b=2', 'isac_session')).toBe('xyz');
    expect(readCookie('x_isac_session=no', 'isac_session')).toBeUndefined();
    expect(readCookie(null, 'isac_session')).toBeUndefined();
    expect(readCookie('', 'isac_session')).toBeUndefined();
  });

  test('readSession: クッキーのセッションを開く。無い・壊れていれば null', async () => {
    const s = { apiKey: 'k', userId: 'u', isAdmin: true, isSharedAdminKey: false, noAuth: false, expiresAt: NOW + 1000 };
    const token = await sealSession(s, SECRET);
    const ok = new Request('https://a.test/', { headers: { Cookie: `isac_session=${token}` } });
    expect(await readSession(ok, SECRET, NOW)).toEqual(s);
    expect(await readSession(new Request('https://a.test/'), SECRET, NOW)).toBeNull();
    const bad = new Request('https://a.test/', { headers: { Cookie: 'isac_session=garbage' } });
    expect(await readSession(bad, SECRET, NOW)).toBeNull();
  });
});
