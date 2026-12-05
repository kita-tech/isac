import { describe, expect, test } from 'vitest';
import {
  EMPTY_MEMORY_FORM,
  formFromMemory,
  type MemoryForm,
  parseTags,
  patchBody,
  storeBody,
  validateMemoryForm,
} from './memory-form';
import type { Memory } from './types';

const valid: MemoryForm = {
  ...EMPTY_MEMORY_FORM,
  scope: 'project',
  scopeId: 'p1',
  type: 'decision',
  content: '本文',
  category: 'backend',
  tags: 'api, auth',
  importance: '0.8',
};

const memory: Memory = {
  id: 'm1',
  scope: 'project',
  scope_id: 'p1',
  type: 'decision',
  content: '本文',
  summary: '要約',
  importance: 0.8,
  metadata: {},
  category: 'backend',
  tags: ['api', 'auth'],
  created_by: 'boss',
  created_at: '2026-12-05T00:00:00',
  expires_at: null,
  deprecated: false,
  superseded_by: null,
  source: null,
  session_id: null,
  source_ref: null,
  provisional: false,
  revision: 1,
  key: null,
  review_flag: null,
  review_reason: null,
};

describe('parseTags', () => {
  test('カンマ・読点・改行で区切り、前後の空白と空を除き、重複（大文字小文字を区別しない）を除く', () => {
    expect(parseTags(' api, auth ,,API、認証\nfoo ')).toEqual(['api', 'auth', '認証', 'foo']);
    expect(parseTags('')).toEqual([]);
    expect(parseTags(' , 、 ')).toEqual([]);
    expect(parseTags('a b')).toEqual(['a b']);
  });
});

describe('validateMemoryForm', () => {
  test('正しい入力はエラーなし', () => {
    expect(validateMemoryForm(valid, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, scope: 'global', scopeId: '' }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, importance: '0' }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, importance: '1' }, 'create')).toEqual([]);
  });

  test('本文・カテゴリ・タグは必須', () => {
    const errors = validateMemoryForm({ ...valid, content: '  ', category: '', tags: ' , ' }, 'create');
    expect(errors).toContain('本文を入力してください');
    expect(errors).toContain('カテゴリを選んでください');
    expect(errors).toContain('タグを 1 つ以上入力してください');
  });

  test('チーム・プロジェクトにはスコープの ID が要る（編集では見ない）', () => {
    expect(validateMemoryForm({ ...valid, scopeId: ' ' }, 'create')).toEqual(['スコープの ID を入力してください']);
    expect(validateMemoryForm({ ...valid, scope: 'team', scopeId: '' }, 'create')).toEqual(['スコープの ID を入力してください']);
    expect(validateMemoryForm({ ...valid, scopeId: '' }, 'edit')).toEqual([]);
  });

  test('長さの上限（本文 10,000・要約 500・タグ 10 個・1 個 50 文字・ID 128）の境界', () => {
    expect(validateMemoryForm({ ...valid, content: 'あ'.repeat(10000) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, content: 'あ'.repeat(10001) }, 'create')).toEqual(['本文は 10000 文字までです']);
    expect(validateMemoryForm({ ...valid, summary: 'a'.repeat(500) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, summary: 'a'.repeat(501) }, 'create')).toEqual(['要約は 500 文字までです']);
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`).join(',');
    expect(validateMemoryForm({ ...valid, tags: tags(10) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, tags: tags(11) }, 'create')).toEqual(['タグは 10 個までです']);
    expect(validateMemoryForm({ ...valid, tags: 'x'.repeat(50) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, tags: 'x'.repeat(51) }, 'create')).toEqual(['タグは 1 個 50 文字までです']);
    expect(validateMemoryForm({ ...valid, scopeId: 'p'.repeat(128) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, scopeId: 'p'.repeat(129) }, 'create')).toEqual(['スコープの ID は 128 文字までです']);
  });

  test('重要度は 0〜1 の数', () => {
    for (const v of ['-0.1', '1.01', 'abc', '', ' ', 'NaN', 'Infinity']) {
      expect(validateMemoryForm({ ...valid, importance: v }, 'create'), v).toEqual(['重要度は 0 から 1 の数で入力してください']);
    }
  });
});

describe('storeBody（POST /store）', () => {
  test('category と tags を必ず送る。空の要約は送らない。global には scope_id を送らない', () => {
    expect(storeBody(valid)).toEqual({
      content: '本文',
      type: 'decision',
      scope: 'project',
      scope_id: 'p1',
      importance: 0.8,
      category: 'backend',
      tags: ['api', 'auth'],
      source: 'manual',
    });
    expect(storeBody({ ...valid, scope: 'global', scopeId: 'x', summary: ' 要約 ' })).toEqual({
      content: '本文',
      type: 'decision',
      scope: 'global',
      importance: 0.8,
      summary: '要約',
      category: 'backend',
      tags: ['api', 'auth'],
      source: 'manual',
    });
  });

  test('本文の特殊文字・改行は変えない', () => {
    const content = '<b>"x"</b>\n\t& \\ 😀';
    expect(storeBody({ ...valid, content }).content).toBe(content);
  });
});

describe('formFromMemory / patchBody（PATCH /memory/{id}）', () => {
  test('記憶から入力欄を作る', () => {
    expect(formFromMemory(memory)).toEqual({
      scope: 'project',
      scopeId: 'p1',
      type: 'decision',
      content: '本文',
      summary: '要約',
      category: 'backend',
      tags: 'api, auth',
      importance: '0.8',
    });
  });

  test('変えた項目だけを送る。何も変えなければ null', () => {
    const f = formFromMemory(memory);
    expect(patchBody(memory, f)).toBeNull();
    expect(patchBody(memory, { ...f, content: '新しい本文' })).toEqual({ content: '新しい本文' });
    expect(patchBody(memory, { ...f, tags: 'auth, api' })).toEqual({ tags: ['auth', 'api'] });
    expect(patchBody(memory, { ...f, tags: 'API, auth' })).toBeNull(); // Memory Service は小文字にする
    expect(patchBody(memory, { ...f, category: 'infra', importance: '0.3', summary: '' })).toEqual({
      category: 'infra',
      importance: 0.3,
      summary: '',
    });
  });

  test('スコープ・種類は送らない（変えられない）', () => {
    const body = patchBody(memory, { ...formFromMemory(memory), scope: 'global', type: 'work', content: 'x' });
    expect(body).toEqual({ content: 'x' });
  });
});
