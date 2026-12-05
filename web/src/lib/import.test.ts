import { describe, expect, test, vi } from 'vitest';
import { ApiError } from './api';
import {
  EMPTY_IMPORT_RESULT,
  IMPORT_UNAUTHORIZED,
  exportFileName,
  type ImportResult,
  NOT_EXPORT_FILE,
  readExportFile,
  runImport,
  splitIntoChunks,
  sumImportResults,
} from './import';

const mem = (id: string, scope: string, extra: Record<string, unknown> = {}) => ({
  id,
  scope,
  scope_id: scope === 'global' ? null : 'p1',
  type: 'knowledge',
  content: `本文 ${id}`,
  ...extra,
});

describe('readExportFile', () => {
  test('readExportFile: GET /export の形を読み、プロジェクトとそれ以外のスコープの件数を数える', () => {
    const text = JSON.stringify({
      project_id: 'p1',
      memories: [mem('a', 'project'), mem('b', 'project'), mem('c', 'global'), mem('d', 'team'), mem('e', 'project')],
      count: 5,
    });
    const r = readExportFile(text);
    expect(r.memories).toHaveLength(5);
    expect(r.projectCount).toBe(3);
    expect(r.otherScopeCount).toBe(2);
    // 中身は手を加えずに返す（そのまま送る）
    expect(r.memories[0]).toEqual(mem('a', 'project'));
  });

  test('readExportFile: memories が空でも読める（0 件）', () => {
    expect(readExportFile('{"memories": []}')).toEqual({ memories: [], projectCount: 0, otherScopeCount: 0 });
  });

  test('readExportFile: 形の合わない項目はどちらにも数えない（件数には入る。送ると Memory Service が skipped_invalid にする）', () => {
    const r = readExportFile(JSON.stringify({ memories: [mem('a', 'project'), null, 'x', 1, [], { id: 'n' }, { scope: 5 }] }));
    expect(r.memories).toHaveLength(7);
    expect(r.projectCount).toBe(1);
    expect(r.otherScopeCount).toBe(0);
  });

  test('readExportFile: 特殊文字・複数行の本文もそのまま', () => {
    const m = mem('a', 'project', { content: '<b>"引用"</b>\n改行\t& \\ 😀' });
    expect(readExportFile(JSON.stringify({ memories: [m] })).memories[0]).toEqual(m);
  });

  test('readExportFile: JSON でない・memories が無いと『エクスポートしたファイルではありません』', () => {
    for (const text of [
      '',
      'not json',
      '{"memories": [',
      'null',
      '1',
      '"memories"',
      '[]',
      '[{"id":"a"}]',
      '{}',
      '{"memories": null}',
      '{"memories": {}}',
      '{"memories": "[]"}',
      '{"memories": 3}',
    ]) {
      expect(() => readExportFile(text), text).toThrowError(NOT_EXPORT_FILE);
    }
    expect(NOT_EXPORT_FILE).toBe('エクスポートしたファイルではありません');
  });
});

describe('splitIntoChunks', () => {
  test('splitIntoChunks: 450 件を 200 ずつ → [200,200,50]、0 件 → []', () => {
    const items = Array.from({ length: 450 }, (_, i) => i);
    const chunks = splitIntoChunks(items);
    expect(chunks.map((c) => c.length)).toEqual([200, 200, 50]);
    expect(chunks.flat()).toEqual(items); // 順を保つ
    expect(splitIntoChunks([])).toEqual([]);
  });

  test('splitIntoChunks: 境界（199・200・201・1 件）と size の指定', () => {
    const n = (k: number) => Array.from({ length: k }, (_, i) => i);
    expect(splitIntoChunks(n(1)).map((c) => c.length)).toEqual([1]);
    expect(splitIntoChunks(n(199)).map((c) => c.length)).toEqual([199]);
    expect(splitIntoChunks(n(200)).map((c) => c.length)).toEqual([200]);
    expect(splitIntoChunks(n(201)).map((c) => c.length)).toEqual([200, 1]);
    expect(splitIntoChunks(n(5), 2).map((c) => c.length)).toEqual([2, 2, 1]);
    expect(splitIntoChunks(n(3), 1).map((c) => c.length)).toEqual([1, 1, 1]);
  });

  test('splitIntoChunks: size が 1 未満・整数でないと例外', () => {
    for (const size of [0, -1, 1.5, Number.NaN]) expect(() => splitIntoChunks([1], size)).toThrow();
  });
});

describe('sumImportResults', () => {
  test('sumImportResults: 件数を足し、skipped_too_long をつなぐ', () => {
    const results: ImportResult[] = [
      { imported: 3, skipped_duplicate: 1, skipped_scope: 2, skipped_invalid: 0, skipped_too_long: ['a'] },
      { imported: 0, skipped_duplicate: 5, skipped_scope: 0, skipped_invalid: 1, skipped_too_long: [] },
      { imported: 10, skipped_duplicate: 0, skipped_scope: 1, skipped_invalid: 2, skipped_too_long: [null, 'b'] },
    ];
    expect(sumImportResults(results)).toEqual({
      imported: 13,
      skipped_duplicate: 6,
      skipped_scope: 3,
      skipped_invalid: 3,
      skipped_too_long: ['a', null, 'b'],
    });
  });

  test('sumImportResults: 0 件は全部 0。項目が欠けた応答は 0 として足す', () => {
    expect(sumImportResults([])).toEqual(EMPTY_IMPORT_RESULT);
    expect(sumImportResults([{ imported: 2 } as unknown as ImportResult])).toEqual({ ...EMPTY_IMPORT_RESULT, imported: 2 });
  });
});

describe('runImport', () => {
  const ok = (n: number): ImportResult => ({ ...EMPTY_IMPORT_RESULT, imported: n });

  test('200 件ずつ順に送り、進み具合を知らせ、結果を足す', async () => {
    const items = Array.from({ length: 450 }, (_, i) => mem(String(i), 'project'));
    const send = vi.fn(async (chunk: unknown[]) => ok(chunk.length));
    const progress: Array<[number, number]> = [];
    const r = await runImport(items, send, (done, total) => progress.push([done, total]));
    expect(send.mock.calls.map((c) => c[0].length)).toEqual([200, 200, 50]);
    expect(send.mock.calls[1][0][0]).toEqual(items[200]);
    expect(progress).toEqual([
      [0, 450],
      [200, 450],
      [400, 450],
      [450, 450],
    ]);
    expect(r).toEqual({ ok: true, result: ok(450), done: 450 });
  });

  test('0 件なら送らない', async () => {
    const send = vi.fn(async () => ok(0));
    expect(await runImport([], send)).toEqual({ ok: true, result: EMPTY_IMPORT_RESULT, done: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  test('途中で失敗したら止め、そこまでに送り終えた件数と結果、エラーを返す', async () => {
    const items = Array.from({ length: 450 }, (_, i) => i);
    let call = 0;
    const send = vi.fn(async (chunk: unknown[]) => {
      call++;
      if (call === 2) throw new Error('この操作をする権限がありません');
      return ok(chunk.length);
    });
    const r = await runImport(items, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ ok: false, result: ok(200), done: 200, error: 'この操作をする権限がありません' });
  });

  test('途中で 401（ログインの期限切れ・キーの失効）なら、ログインし直してから取り込み直す文にする', async () => {
    let call = 0;
    const r = await runImport([1, 2, 3], async (chunk) => {
      call++;
      if (call === 2) throw new ApiError(401, 'ログインしてください');
      return ok(chunk.length);
    }, () => {}, 2);
    expect(r).toEqual({ ok: false, result: ok(2), done: 2, error: IMPORT_UNAUTHORIZED });
    expect(IMPORT_UNAUTHORIZED).toContain('ログインし直してから');
  });

  test('最初の塊で失敗したら 0 件目まで', async () => {
    const r = await runImport([1, 2], async () => {
      throw 'boom';
    });
    expect(r).toEqual({ ok: false, result: EMPTY_IMPORT_RESULT, done: 0, error: 'boom' });
  });
});

describe('exportFileName', () => {
  test('isac-export-<project_id>-<YYYYMMDD>.json（手元の日付）', () => {
    expect(exportFileName('my-project', new Date(2026, 11, 5, 23, 59))).toBe('isac-export-my-project-20261205.json');
    expect(exportFileName('p', new Date(2027, 0, 9))).toBe('isac-export-p-20270109.json');
  });

  test('ファイル名に使えない文字は _ にする', () => {
    expect(exportFileName('a/b\\c:d*e?f"g<h>i|j', new Date(2026, 0, 1))).toBe('isac-export-a_b_c_d_e_f_g_h_i_j-20260101.json');
    expect(exportFileName('日本語 プロジェクト', new Date(2026, 0, 1))).toBe('isac-export-日本語 プロジェクト-20260101.json');
  });
});
