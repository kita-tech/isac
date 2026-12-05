/**
 * 記憶の一覧の絞り込み。画面の URL（?project=...）と、Memory Service の GET /memories の引数の間を変換する。
 * 絞り込みを画面の URL に持つので、詳細から戻ったときや再読み込みで同じ一覧に戻る。
 */

/** 一覧の 1 ページの件数（GET /memories の limit。上限は 100）。 */
export const PAGE_SIZE = 50;

export type Filters = {
  /** プロジェクト（GET /memories の scope_id） */
  project: string;
  scope: string;
  type: string;
  category: string;
  tag: string;
  includeDeprecated: boolean;
  /** キーワード（GET /memories の query） */
  q: string;
  offset: number;
};

export const EMPTY_FILTERS: Filters = {
  project: '',
  scope: '',
  type: '',
  category: '',
  tag: '',
  includeDeprecated: false,
  q: '',
  offset: 0,
};

// 文字列の項目と、画面の URL・API での名前
const TEXT_FIELDS = [
  ['project', 'project', 'scope_id'],
  ['scope', 'scope', 'scope'],
  ['type', 'type', 'type'],
  ['category', 'category', 'category'],
  ['tag', 'tag', 'tag'],
  ['q', 'q', 'query'],
] as const;

/** 画面の URL のクエリ（location.search）から絞り込みを読む。知らない引数は無視する。 */
export function filtersFromSearch(search: string): Filters {
  const p = new URLSearchParams(search);
  const f: Filters = { ...EMPTY_FILTERS };
  for (const [key, urlName] of TEXT_FIELDS) f[key] = p.get(urlName) ?? '';
  f.includeDeprecated = p.get('deprecated') === 'true';
  const offset = p.get('offset') ?? '';
  f.offset = /^\d+$/.test(offset) ? Number(offset) : 0;
  return f;
}

/** 絞り込みを画面の URL のクエリにする（先頭の ? を含む。何も無ければ空文字）。 */
export function filtersToSearch(f: Filters): string {
  const p = new URLSearchParams();
  for (const [key, urlName] of TEXT_FIELDS) {
    if (f[key].trim()) p.set(urlName, f[key]);
  }
  if (f.includeDeprecated) p.set('deprecated', 'true');
  if (f.offset > 0) p.set('offset', String(f.offset));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** 絞り込みから、中継（/api/m）に渡す GET /memories の経路を作る。 */
export function memoriesPath(f: Filters): string {
  const p = new URLSearchParams();
  for (const [key, , apiName] of TEXT_FIELDS) {
    const v = f[key].trim();
    if (v) p.set(apiName, v);
  }
  if (f.includeDeprecated) p.set('include_deprecated', 'true');
  p.set('limit', String(PAGE_SIZE));
  p.set('offset', String(f.offset));
  return `/memories?${p.toString()}`;
}

// 解釈の基準にするだけの仮のサイト（同じサイトかどうかを、ブラウザと同じ URL の解釈で確かめる）
const NEXT_BASE = 'https://isac-admin.invalid';

/**
 * ログイン後の戻り先。同じサイトの経路だけを通し、ほかは /。ログイン画面には戻さない。
 * 制御文字（タブ・改行など。URL の解釈で取り除かれ、/<TAB>/evil が //evil になる）を含むものは拒む。
 * URL として解釈して同じサイトのときだけ、解釈した後の pathname + search + hash を返す。
 */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || /[\x00-\x1F\x7F]/.test(next)) return '/';
  let url: URL;
  try {
    url = new URL(next, NEXT_BASE);
  } catch {
    return '/';
  }
  if (url.origin !== NEXT_BASE) return '/';
  // . や .. を畳んだ後の経路が // や /\ で始まると、ブラウザはスキームなしの外のサイトとして扱う
  const result = url.pathname + url.search + url.hash;
  if (!/^\/(?![/\\])/.test(result)) return '/';
  // ログイン画面には戻さない（エンコードした /%6cogin も。デコードできない経路は /）
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return '/';
  }
  if (path === '/login' || path.startsWith('/login/')) return '/';
  return result;
}
