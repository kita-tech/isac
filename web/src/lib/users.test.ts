import { describe, expect, test } from 'vitest';
import { isEmailUserId, isSelfRow, normalizeUserId } from './users';

describe('isSelfRow（ユーザーの一覧で「自分」の行か）', () => {
  test('自分の利用者のキーで入っていれば、同じ ID の行が自分', () => {
    const s = { userId: 'boss', isAdmin: true, isSharedAdminKey: false, noAuth: false };
    expect(isSelfRow(s, 'boss')).toBe(true);
    expect(isSelfRow(s, 'alice')).toBe(false);
  });

  test('共有の管理者キーで入っていると、ID が admin の利用者の行も自分ではない（ボタンを隠さない）', () => {
    const s = { userId: 'admin', isAdmin: true, isSharedAdminKey: true, noAuth: false };
    expect(isSelfRow(s, 'admin')).toBe(false);
    expect(isSelfRow(s, 'boss')).toBe(false);
  });
});

describe('isEmailUserId・normalizeUserId（新しく作るユーザーの ID。Memory Service の src/core/user_id.ts と同じ検査）', () => {
  const check = (raw: string) => isEmailUserId(normalizeUserId(raw));

  test('前後の空白を除き、小文字にそろえる', () => {
    expect(normalizeUserId(' Alice@Example.COM ')).toBe('alice@example.com');
  });

  test('メールアドレスの形なら通す（+ やサブドメインを含む）', () => {
    expect(check('alice@example.com')).toBe(true);
    expect(check('a.b+tag@sub.example.co.jp')).toBe(true);
  });

  test.each(['alice', 'alice@', '@example.com', 'alice@example', 'alice@.com', 'alice@example.', 'alice@ex..com',
    'a@b@example.com', 'bob @example.com', '', '   ', 'admin', 'anonymous',
    'a/b@example.com', 'a\\b@example.com', 'alice@exa/mple.com', 'alice\u200b@example.com', 'a\u0001b@example.com'])('形が違うものは断る: %j', (bad) => {
    expect(check(bad)).toBe(false);
  });

  test('長さは小文字にした後で 128 文字まで', () => {
    const local = (n: number) => 'a'.repeat(n - '@example.com'.length) + '@example.com';
    expect(check(local(128))).toBe(true);
    expect(check(local(129))).toBe(false);
    expect(check('İ' + local(127))).toBe(false);
  });
});
