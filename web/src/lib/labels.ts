// 画面に出す日本語の名前（値そのものは Memory Service の値）

export const SCOPE_LABELS: Record<string, string> = {
  global: '全体共有',
  team: 'チーム',
  project: 'プロジェクト',
};

export const TYPE_LABELS: Record<string, string> = {
  decision: '決定',
  work: '作業',
  knowledge: '知見',
  todo: 'TODO',
};

/** 値に日本語の名前があれば「名前（値）」、無ければ値のまま。 */
export function labelOf(labels: Record<string, string>, value: string | null | undefined): string {
  if (!value) return '—';
  return labels[value] ? `${labels[value]}（${value}）` : value;
}

/** Memory Service の日時（タイムゾーンなしの UTC）を、画面で読みやすい形（YYYY-MM-DD HH:MM UTC）にする。読めなければそのまま。 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]} UTC` : iso;
}
