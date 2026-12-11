import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  actionableWarnings,
  EMPTY_MEMORY_FORM,
  formFromMemory,
  headlineFieldNote,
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
  headline: '見出し',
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
  headline: '見出し',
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
  scenes: [],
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

  test('本文の文字数は絵文字（サロゲートペア）も 1 文字と数える。10,000 個は通り、10,001 個は上限超え', () => {
    expect(validateMemoryForm({ ...valid, content: '😀'.repeat(10000) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, content: '😀'.repeat(10001) }, 'create')).toEqual(['本文は 10000 文字までです']);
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

describe('見出し（headline）の検査', () => {
  test('作成（knowledge）で空ならエラー。todo なら不要', () => {
    expect(validateMemoryForm({ ...valid, type: 'knowledge', headline: ' ' }, 'create')).toEqual(['見出しを入力してください']);
    expect(validateMemoryForm({ ...valid, type: 'todo', headline: '' }, 'create')).toEqual([]);
  });
  test('80 文字（コードポイント）まで。改行は不可', () => {
    expect(validateMemoryForm({ ...valid, headline: '😀'.repeat(80) }, 'create')).toEqual([]);
    expect(validateMemoryForm({ ...valid, headline: '😀'.repeat(81) }, 'create')).toEqual(['見出しは 80 文字までです']);
    expect(validateMemoryForm({ ...valid, headline: 'a\nb' }, 'create')).toEqual(['見出しに改行は使えません']);
    expect(validateMemoryForm({ ...valid, headline: 'a\rb' }, 'create')).toEqual(['見出しに改行は使えません']);
    // 行を分ける U+0085（NEL）・U+2028・U+2029 も改行（Memory Service と同じ）
    for (const h of ['a\u0085b', 'a\u2028b', 'a\u2029b']) {
      expect(validateMemoryForm({ ...valid, headline: h }, 'create')).toEqual(['見出しに改行は使えません']);
    }
  });
  test('前後の空白は Memory Service（Python の strip）と同じ文字で除く: U+0085 だけの見出しは空', () => {
    expect(validateMemoryForm({ ...valid, type: 'knowledge', headline: '\u0085' }, 'create')).toEqual(['見出しを入力してください']);
    expect(validateMemoryForm({ ...valid, type: 'knowledge', headline: '\x1c\u0085 ' }, 'create')).toEqual(['見出しを入力してください']);
    expect(validateMemoryForm({ ...valid, type: 'todo', headline: '\u0085' }, 'create')).toEqual([]);
    // JavaScript の trim() が除く U+FEFF は、Python の strip() では除かない（文字として残る）
    expect(validateMemoryForm({ ...valid, headline: '\ufeff' }, 'create')).toEqual([]);
  });
  test('編集: 本文を変えずに見出しだけを 81 文字にするとエラー（80 文字は通る）', () => {
    const f = formFromMemory(memory);
    expect(validateMemoryForm({ ...f, headline: 'あ'.repeat(81) }, 'edit', memory)).toEqual(['見出しは 80 文字までです']);
    expect(validateMemoryForm({ ...f, headline: 'あ'.repeat(80) }, 'edit', memory)).toEqual([]);
  });
  test('編集: 見出しのある記憶の見出しを空にするとエラー（本文を変えなくても。todo でも）', () => {
    const f = formFromMemory(memory);
    expect(validateMemoryForm({ ...f, headline: ' ' }, 'edit', memory)).toEqual(['見出しは空にできません']);
    expect(validateMemoryForm({ ...f, type: 'todo', headline: '' }, 'edit', { ...memory, type: 'todo' })).toEqual(['見出しは空にできません']);
  });
  test('編集: 本文を変えて見出しを消すとエラー。本文を変えなければ空でもよい', () => {
    const f = formFromMemory(memory);
    expect(validateMemoryForm({ ...f, content: '新', headline: '' }, 'edit', { ...memory, headline: null })).toEqual(['見出しを入力してください']);
    expect(validateMemoryForm({ ...f, headline: '' }, 'edit', { ...memory, headline: null })).toEqual([]);
    expect(validateMemoryForm({ ...f, type: 'todo', content: '新', headline: '' }, 'edit', { ...memory, type: 'todo', headline: null })).toEqual([]);
  });
});

describe('storeBody（POST /store）', () => {
  test('category と tags を必ず送る。空の要約は送らない。global には scope_id を送らない', () => {
    expect(storeBody(valid)).toEqual({
      content: '本文',
      headline: '見出し',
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
      headline: '見出し',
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
      headline: '見出し',
      summary: '要約',
      category: 'backend',
      tags: 'api, auth',
      importance: '0.8',
    });
  });

  test('元の要約の前後に空白があっても、ほかの項目だけを変えたときは要約を送らない（気づかない書き換えをしない）', () => {
    const spaced = { ...memory, summary: ' 要約 ' };
    const f = formFromMemory(spaced);
    expect(validateMemoryForm(f, 'edit', spaced)).toEqual([]);
    expect(patchBody(spaced, { ...f, tags: 'api, auth, ui' })).toEqual({ tags: ['api', 'auth', 'ui'] });
  });

  test('変えた項目だけを送る。何も変えなければ null', () => {
    const f = formFromMemory(memory);
    expect(patchBody(memory, f)).toBeNull();
    expect(patchBody(memory, { ...f, content: '新しい本文' })).toEqual({ content: '新しい本文', headline: '見出し' });
    expect(patchBody(memory, { ...f, tags: 'auth, api' })).toEqual({ tags: ['auth', 'api'] });
    expect(patchBody(memory, { ...f, tags: 'API, auth' })).toBeNull(); // Memory Service は小文字にする
    expect(patchBody(memory, { ...f, category: 'infra', importance: '0.3', summary: '新しい要約' })).toEqual({
      category: 'infra',
      importance: 0.3,
      summary: '新しい要約',
    });
  });

  test('スコープ・種類は送らない（変えられない）', () => {
    const body = patchBody(memory, { ...formFromMemory(memory), scope: 'global', type: 'work', content: 'x' });
    expect(body).toEqual({ content: 'x', headline: '見出し' });
  });
});

describe('validateMemoryForm（編集。元の記憶と比べる）', () => {
  const long: Memory = { ...memory, content: 'あ'.repeat(10001), summary: 'a'.repeat(501), tags: ['x'.repeat(51)] };

  test('変えていない項目は、今の上限を超えていても検査しない（以前の上限で保存された長い記憶のタグだけを変えられる）', () => {
    const f = formFromMemory(long);
    expect(validateMemoryForm(f, 'edit', long)).toEqual([]);
    expect(validateMemoryForm({ ...f, tags: 'new-tag' }, 'edit', long)).toEqual([]);
  });

  test('変えた項目は今の上限で検査する', () => {
    const f = formFromMemory(long);
    expect(validateMemoryForm({ ...f, content: 'い'.repeat(10001) }, 'edit', long)).toEqual(['本文は 10000 文字までです']);
    expect(validateMemoryForm({ ...f, summary: 'b'.repeat(501) }, 'edit', long)).toEqual(['要約は 500 文字までです']);
    expect(validateMemoryForm({ ...f, tags: 'y'.repeat(51) }, 'edit', long)).toEqual(['タグは 1 個 50 文字までです']);
    expect(validateMemoryForm({ ...f, content: 'い'.repeat(10000), summary: 'b'.repeat(500) }, 'edit', long)).toEqual([]);
  });

  test('要約を空にして保存しようとしたら止める（空のまま残り、作り直されないため）', () => {
    const f = formFromMemory(memory);
    expect(validateMemoryForm({ ...f, summary: '' }, 'edit', memory)).toEqual(['要約は空にできません']);
    expect(validateMemoryForm({ ...f, summary: '  ' }, 'edit', memory)).toEqual(['要約は空にできません']);
    // もともと要約の無い記憶は、空のままでよい
    expect(validateMemoryForm({ ...formFromMemory({ ...memory, summary: null }) }, 'edit', { ...memory, summary: null })).toEqual([]);
    // 作成では、空なら Memory Service が作る
    expect(validateMemoryForm({ ...valid, summary: '' }, 'create')).toEqual([]);
  });

  test('patchBody は空の要約を送らない', () => {
    expect(patchBody(memory, { ...formFromMemory(memory), summary: '' })).toBeNull();
  });
});

describe('patchBody の見出し', () => {
  test('タグだけ変えたら headline を送らない', () => {
    expect(patchBody(memory, { ...formFromMemory(memory), tags: 'x' })).toEqual({ tags: ['x'] });
  });
  test('見出しを変えたら送る（前後の空白は除く）', () => {
    expect(patchBody(memory, { ...formFromMemory(memory), headline: ' 新見出し ' })).toEqual({ headline: '新見出し' });
  });
  test('前後の U+0085 は除いて比べる（変えていなければ送らない）', () => {
    expect(patchBody(memory, { ...formFromMemory(memory), headline: '\u0085見出し\u0085' })).toBeNull();
    expect(patchBody(memory, { ...formFromMemory(memory), headline: '\u0085新見出し' })).toEqual({ headline: '新見出し' });
  });
  test('本文を変えたら、見出しが同じでも送る', () => {
    expect(patchBody(memory, { ...formFromMemory(memory), content: '新' })).toEqual({ content: '新', headline: '見出し' });
  });
});

describe('storeBody の見出し', () => {
  test('空の見出し（todo）は送らない', () => {
    expect(storeBody({ ...valid, type: 'todo', headline: '' })).not.toHaveProperty('headline');
  });
  test('U+0085 だけの見出しは空として送らない。前後の U+0085 は除いて送る', () => {
    expect(storeBody({ ...valid, type: 'todo', headline: '\u0085' })).not.toHaveProperty('headline');
    expect(storeBody({ ...valid, headline: '\u0085見出し\x1f' })).toMatchObject({ headline: '見出し' });
  });
});

describe('見出しの欄の説明（headlineFieldNote）', () => {
  test('作成: todo 以外は必須、todo は省略できる', () => {
    expect(headlineFieldNote('knowledge', 'create')).toBe('必須');
    expect(headlineFieldNote('todo', 'create')).toBe('省略できる');
  });
  test('編集: 見出しのある記憶は空にできない（todo でも）', () => {
    expect(headlineFieldNote('decision', 'edit', memory)).toBe('空にできない');
    expect(headlineFieldNote('todo', 'edit', { ...memory, type: 'todo' })).toBe('空にできない');
  });
  test('編集: 見出しの無い記憶は、todo 以外は本文を変えるときに必須、todo は省略できる', () => {
    expect(headlineFieldNote('decision', 'edit', { ...memory, headline: null })).toBe('本文を変えるときは必須');
    expect(headlineFieldNote('decision', 'edit', { ...memory, headline: '\u0085 ' })).toBe('本文を変えるときは必須');
    expect(headlineFieldNote('todo', 'edit', { ...memory, type: 'todo', headline: null })).toBe('省略できる');
  });
});

describe('actionableWarnings', () => {
  // 実物の文（memory-service/src/core/memory.ts の SCENES_MISSING）の始まり
  const scenes = '場面（scenes）が未指定です。この記憶が要る場面を design・build から選んで指定することを推奨します';

  test('画面で指定できない場面の警告だけを除き、ほかは残す', () => {
    expect(actionableWarnings([scenes])).toEqual([]);
    expect(actionableWarnings(['前の注意', scenes, '後の注意'])).toEqual(['前の注意', '後の注意']);
    expect(actionableWarnings([])).toEqual([]);
    expect(actionableWarnings(undefined)).toEqual([]);
  });

  test('Memory Service の警告の文の始まりと合っている', () => {
    const src = readFileSync(new URL('../../../memory-service/src/core/memory.ts', import.meta.url), 'utf8');
    const text = /SCENES_MISSING = `([^`]*)`/.exec(src)?.[1] ?? '';
    expect(text).not.toBe('');
    expect(actionableWarnings([text])).toEqual([]);
  });
});
