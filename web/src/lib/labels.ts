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

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * Memory Service の日時を、日本時間の日付（YYYY-MM-DD）と時刻（HH:MM JST）に分ける。読めなければ null。
 * 数字の部分を UTC として読み、Z や時差（+09:00 など）は見ない。Memory Service は作成日時などを時差なしの UTC で書き、
 * expires_at は受け取った形のまま保存して、時差を見ずに文字列で今の UTC と比べる（数字の部分が UTC として効く）ため、それに合わせる。
 * ブラウザのタイムゾーンには左右されない（日本は夏時間が無いので、常に UTC+9）。
 */
export function splitDateTime(iso: string | null | undefined): { date: string; time: string } | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(iso.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const parts = [y, mo, d, h, mi, s ?? '0'].map(Number);
  if (parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > 31 || parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return null;
  // Date.UTC は 0〜99 年を 1900 年代にするので、setUTCFullYear で年を入れる
  const at = new Date(0);
  at.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
  at.setUTCHours(parts[3], parts[4], parts[5], 0);
  // 存在しない日（2 月 31 日など）は、Date が翌月に繰り越すので読めないとする
  if (at.getUTCDate() !== parts[2]) return null;
  const jst = new Date(at.getTime() + JST_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${String(jst.getUTCFullYear()).padStart(4, '0')}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`,
    time: `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())} JST`,
  };
}

/** Memory Service の日時を、画面で読みやすい日本時間（YYYY-MM-DD HH:MM JST）にする。空は —、読めなければそのまま。 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parts = splitDateTime(iso);
  return parts ? `${parts.date} ${parts.time}` : iso;
}
