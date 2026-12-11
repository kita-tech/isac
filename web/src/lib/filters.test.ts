import { describe, expect, test } from 'vitest';
import {
  EMPTY_FILTERS,
  filtersFromSearch,
  filtersToSearch,
  memoriesPath,
  PAGE_SIZE,
  safeNext,
} from './filters';

describe('絞り込みと URL', () => {
  test('空の絞り込みは空のクエリ、一覧の API は limit と offset=0 だけ', () => {
    expect(filtersToSearch(EMPTY_FILTERS)).toBe('');
    expect(memoriesPath(EMPTY_FILTERS)).toBe(`/memories?limit=${PAGE_SIZE}&offset=0`);
  });

  test('全部の項目を API の引数に写す（project は scope_id、廃止済みは include_deprecated=true、キーワードは query）', () => {
    const f = {
      project: 'my-proj',
      scope: 'project',
      type: 'decision',
      scene: 'design',
      includeDeprecated: true,
      q: '認証 キー',
      offset: 50,
    };
    const params = new URLSearchParams(memoriesPath(f).split('?')[1]);
    expect(Object.fromEntries(params)).toEqual({
      scope_id: 'my-proj',
      scope: 'project',
      type: 'decision',
      scene: 'design',
      include_deprecated: 'true',
      query: '認証 キー',
      limit: String(PAGE_SIZE),
      offset: '50',
    });
  });

  test('画面の URL との往復で同じ絞り込みに戻る（特殊文字を含む）', () => {
    const f = {
      ...EMPTY_FILTERS,
      project: 'a&b=c',
      scene: 'none',
      q: '"引用" & <x> 100%',
      includeDeprecated: true,
      offset: 100,
    };
    expect(filtersFromSearch(filtersToSearch(f))).toEqual(f);
  });

  test('前後の空白だけの値は送らない', () => {
    const f = { ...EMPTY_FILTERS, project: '  ', q: ' \t' };
    expect(memoriesPath(f)).toBe(`/memories?limit=${PAGE_SIZE}&offset=0`);
    expect(filtersToSearch(f)).toBe('');
  });

  test('URL の offset が数でない・負・小数なら 0、廃止済みは true のときだけ', () => {
    for (const bad of ['abc', '-1', '1.5', '', '1e3']) {
      expect(filtersFromSearch(`?offset=${bad}`).offset).toBe(0);
    }
    expect(filtersFromSearch('?offset=40').offset).toBe(40);
    expect(filtersFromSearch('?deprecated=1').includeDeprecated).toBe(false);
    expect(filtersFromSearch('?deprecated=true').includeDeprecated).toBe(true);
  });

  test('知らない引数は無視する', () => {
    expect(filtersFromSearch('?foo=bar&apiKey=x')).toEqual(EMPTY_FILTERS);
    // 以前の絞り込み（カテゴリ・タグ）の URL を開いても、絞らない一覧になる
    expect(filtersFromSearch('?category=api&tag=x')).toEqual(EMPTY_FILTERS);
  });
});

describe('ログイン後の戻り先', () => {
  test('同じサイトの経路だけ通す', () => {
    expect(safeNext('/memories/abc?x=1')).toBe('/memories/abc?x=1');
    expect(safeNext('/')).toBe('/');
    expect(safeNext('/?project=a%26b#x')).toBe('/?project=a%26b#x');
    expect(safeNext('/memories/%E8%A8%98')).toBe('/memories/%E8%A8%98');
  });

  test('外のサイト・経路でないもの・ログイン画面は / にする', () => {
    for (const bad of [
      null,
      '',
      'https://evil.example.com/',
      '//evil.example.com',
      '/\\evil.example.com',
      'javascript:alert(1)',
      'memories',
      '/login',
      '/login?next=/',
      // URL の解釈ではタブ・改行が取り除かれるので、/<TAB>/evil は //evil（外のサイト）になる
      '/\t/evil.example.com',
      '/\n/evil.example.com',
      '/\r/evil.example.com',
      '/\t\\evil.example.com',
      '\\/evil.example.com',
      '/\u0000/x',
      '/\u007f',
      '/%2e%2e/login',
      // . や .. を畳んだ後に // で始まる（ブラウザはスキームなしの外のサイトとして扱う）
      '/.//evil.com',
      '/a/..//evil.com',
      '/..//evil.com',
      '/./\\evil.com',
      '/%2e//evil.com',
      '/x/%2e%2e//evil.com',
      // エンコードしたログイン画面
      '/%6cogin',
      '/%4C%4FGIN',
      '/%6cogin?next=/',
      '/%zz',
    ]) {
      expect(safeNext(bad)).toBe('/');
    }
  });
});
