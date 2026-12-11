import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { SCENE_LABELS, sceneLabel, sceneState } from './scenes';

describe('場面', () => {
  test('Memory Service の MEMORY_SCENES と同じ値・同じ並び', () => {
    const src = readFileSync(new URL('../../../memory-service/src/core/constants.ts', import.meta.url), 'utf8');
    const list = /MEMORY_SCENES = \[([^\]]*)\]/.exec(src)?.[1] ?? '';
    const scenes = [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(scenes.length).toBeGreaterThan(0);
    expect(Object.keys(SCENE_LABELS)).toEqual(scenes);
  });

  test('日本語の名前。知らない値は値のまま（オブジェクトの元からの名前も）', () => {
    expect(sceneLabel('design')).toBe('設計');
    expect(sceneLabel('operate')).toBe('起動と操作');
    expect(sceneLabel('future')).toBe('future');
    expect(sceneLabel('constructor')).toBe('constructor');
  });

  test('見せ方: 場面があれば並べる。無ければ、暫定と todo は空欄、ほかは付け忘れ', () => {
    const m = { type: 'knowledge', provisional: false, scenes: [] as string[] };
    expect(sceneState(m)).toBe('missing');
    expect(sceneState({ ...m, type: 'decision' })).toBe('missing');
    expect(sceneState({ ...m, scenes: undefined })).toBe('missing');
    expect(sceneState({ ...m, provisional: true })).toBe('blank');
    expect(sceneState({ ...m, type: 'todo' })).toBe('blank');
    expect(sceneState({ ...m, scenes: ['design'] })).toBe('labels');
    expect(sceneState({ ...m, scenes: ['design'], provisional: true })).toBe('labels');
    expect(sceneState({ ...m, scenes: ['test'], type: 'todo' })).toBe('labels');
  });
});
