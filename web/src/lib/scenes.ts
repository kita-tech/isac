// 記憶が要る場面（scenes）の見せ方

/** 場面の日本語の名前（Memory Service の MEMORY_SCENES と同じ値・同じ並び。scenes.test.ts が確かめる） */
export const SCENE_LABELS: Record<string, string> = {
  design: '設計',
  build: '実装',
  test: 'テスト',
  review: 'レビュー',
  release: 'リリース',
  investigate: '調査',
  operate: '起動と操作',
};

/** 場面の日本語の名前。知らない値は値のまま。 */
export function sceneLabel(scene: string): string {
  return Object.hasOwn(SCENE_LABELS, scene) ? SCENE_LABELS[scene] : scene;
}

/**
 * 場面の見せ方。labels: 場面を並べる。missing: 付け忘れ（「なし」と出す）。
 * blank: まだ付かない（暫定。確定するときに付く）か、要らない（todo）ので何も出さない。
 * 一覧の絞り込みの「なし」（GET /memories の scene=none）と同じ条件にする。
 */
export function sceneState(m: { type: string; provisional: boolean; scenes?: string[] }): 'labels' | 'missing' | 'blank' {
  if (m.scenes?.length) return 'labels';
  return m.provisional || m.type === 'todo' ? 'blank' : 'missing';
}
