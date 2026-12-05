import { describe, expect, test } from 'vitest';
import { isSelfRow } from './users';

describe('isSelfRow（ユーザーの一覧で「自分」の行か）', () => {
  test('自分の利用者のキーで入っていれば、同じ ID の行が自分', () => {
    const s = { userId: 'boss', isAdmin: true, isSharedAdminKey: false };
    expect(isSelfRow(s, 'boss')).toBe(true);
    expect(isSelfRow(s, 'alice')).toBe(false);
  });

  test('共有の管理者キーで入っていると、ID が admin の利用者の行も自分ではない（ボタンを隠さない）', () => {
    const s = { userId: 'admin', isAdmin: true, isSharedAdminKey: true };
    expect(isSelfRow(s, 'admin')).toBe(false);
    expect(isSelfRow(s, 'boss')).toBe(false);
  });
});
