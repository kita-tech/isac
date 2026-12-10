/**
 * 記憶の作成・編集の画面の入力欄と、Memory Service に送る本文（POST /store・PATCH /memory/{id}）。
 * 長さの上限は Memory Service と同じ（docs/MEMORY_SERVICE.md「項目の長さの上限」）。最終的な検査は Memory Service が行う。
 */
import type { Memory } from './types';

/** 入力欄の値（すべて文字列。タグはカンマ区切り）。 */
export type MemoryForm = {
  scope: string;
  scopeId: string;
  type: string;
  content: string;
  headline: string;
  summary: string;
  category: string;
  tags: string;
  importance: string;
};

export const EMPTY_MEMORY_FORM: MemoryForm = {
  scope: 'project',
  scopeId: '',
  type: 'knowledge',
  content: '',
  headline: '',
  summary: '',
  category: '',
  tags: '',
  importance: '0.5',
};

export const MAX_CONTENT_LENGTH = 10000;
export const MAX_HEADLINE_LENGTH = 80;
export const MAX_SUMMARY_LENGTH = 500;
export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 50;
export const MAX_ID_LENGTH = 128;

// 文字数は Memory Service（Python の len と同じ数え方）に合わせ、コードポイントで数える
const len = (s: string) => [...s].length;

// 見出しの前後の空白は Memory Service と同じ文字で除く（memory-service/src/core/py.ts の pyStrip。Python の str.strip() が
// 空白とみなす文字で、JavaScript の trim() とは集合が違う。\x1c〜\x1f と \x85 を含み、U+FEFF を含まない）
const PY_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_STRIP_RE = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g');
const pyStrip = (s: string) => s.replace(PY_STRIP_RE, '');
// 見出しに使えない改行（Memory Service の normalizeHeadline と同じ。\n・\r と、行を分ける U+0085・U+2028・U+2029）
const HEADLINE_LINE_BREAK_RE = /[\n\r\u0085\u2028\u2029]/;

/** タグの入力（カンマ・読点・改行区切り）を配列にする。前後の空白と空を除き、大文字小文字を区別せずに重複を除く（先のものを残す）。 */
export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of text.split(/[,、\n]/)) {
    const t = raw.trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    tags.push(t);
  }
  return tags;
}

// 大文字小文字を区別せずに、同じタグが同じ順か（Memory Service はタグを小文字にして持つ）
const sameTags = (a: string[], b: string[]) =>
  a.length === b.length && a.every((t, i) => t.toLowerCase() === b[i].toLowerCase());

function parseImportance(text: string): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

/**
 * 入力の誤りを、画面に出す文の配列で返す（誤りが無ければ []）。edit ではスコープの ID を見ない（変えられないため）。
 * edit で元の記憶（original）を渡すと、長さの上限は変えた項目だけで見る（patchBody と同じ比べ方）。以前の上限で保存された
 * 長い記憶でも、ほかの項目だけを変えて保存できるようにするため。また、要約のある記憶の要約を空にしようとしたら止める
 * （空の要約が送られると、要約が空のまま残り、作り直されないため）。
 */
export function validateMemoryForm(form: MemoryForm, mode: 'create' | 'edit', original?: Memory): string[] {
  const errors: string[] = [];
  const base = mode === 'edit' ? original : undefined;
  if (mode === 'create' && form.scope !== 'global') {
    if (!form.scopeId.trim()) errors.push('スコープの ID を入力してください');
    else if (len(form.scopeId.trim()) > MAX_ID_LENGTH) errors.push(`スコープの ID は ${MAX_ID_LENGTH} 文字までです`);
  }
  if (!form.content.trim()) errors.push('本文を入力してください');
  else if ((!base || form.content !== base.content) && len(form.content) > MAX_CONTENT_LENGTH) {
    errors.push(`本文は ${MAX_CONTENT_LENGTH} 文字までです`);
  }
  // 見出し: todo 以外は、作成では必須、編集では本文を変えたときに必須（Memory Service と同じ）。入っていれば、変えたときだけ形を見る
  const headline = pyStrip(form.headline);
  const contentChanged = !!base && form.content !== base.content;
  const headlineRequired = (form.type !== 'todo') && (!base || contentChanged);
  if (!headline) {
    if (base && pyStrip(base.headline ?? '') !== '') errors.push('見出しは空にできません');
    else if (headlineRequired) errors.push('見出しを入力してください');
  } else if (!base || contentChanged || headline !== pyStrip(base.headline ?? '')) {
    if (HEADLINE_LINE_BREAK_RE.test(headline)) errors.push('見出しに改行は使えません');
    else if (len(headline) > MAX_HEADLINE_LENGTH) errors.push(`見出しは ${MAX_HEADLINE_LENGTH} 文字までです`);
  }
  const summary = form.summary.trim();
  if (base && !summary && (base.summary ?? '').trim() !== '') errors.push('要約は空にできません');
  else if ((!base || summary !== (base.summary ?? '').trim()) && len(summary) > MAX_SUMMARY_LENGTH) {
    errors.push(`要約は ${MAX_SUMMARY_LENGTH} 文字までです`);
  }
  if (!form.category) errors.push('カテゴリを選んでください');
  const tags = parseTags(form.tags);
  const tagsChanged = !base || !sameTags(tags, base.tags);
  if (tags.length === 0) errors.push('タグを 1 つ以上入力してください');
  else if (tagsChanged && tags.length > MAX_TAGS) errors.push(`タグは ${MAX_TAGS} 個までです`);
  else if (tagsChanged && tags.some((t) => len(t) > MAX_TAG_LENGTH)) errors.push(`タグは 1 個 ${MAX_TAG_LENGTH} 文字までです`);
  if (parseImportance(form.importance) === null) errors.push('重要度は 0 から 1 の数で入力してください');
  return errors;
}

/**
 * 見出しの欄の説明（必須かどうか）。validateMemoryForm と同じ決まり: 見出しのある記憶の編集では空にできない（todo でも）、
 * todo は省略できる、そのほかの編集では本文を変えるときに必須、作成では必須。
 */
export function headlineFieldNote(type: string, mode: 'create' | 'edit', original?: Memory): string {
  if (mode === 'edit' && original && pyStrip(original.headline ?? '') !== '') return '空にできない';
  if (type === 'todo') return '省略できる';
  return mode === 'edit' ? '本文を変えるときは必須' : '必須';
}

/** POST /store の本文。category と tags は必ず送る。要約が空なら送らない（Memory Service が作る）。source は manual。 */
export function storeBody(form: MemoryForm): Record<string, unknown> {
  const body: Record<string, unknown> = {
    content: form.content,
    type: form.type,
    scope: form.scope,
  };
  if (form.scope !== 'global') body.scope_id = form.scopeId.trim();
  body.importance = parseImportance(form.importance);
  const headline = pyStrip(form.headline);
  if (headline) body.headline = headline;
  const summary = form.summary.trim();
  if (summary) body.summary = summary;
  body.category = form.category;
  body.tags = parseTags(form.tags);
  body.source = 'manual';
  return body;
}

/**
 * 保存の応答の警告のうち、画面で利用者に見せるもの。場面（scenes）の欄はこの画面に無く、警告を出しても直せないので除く
 * （Memory Service の SCENES_MISSING。文の始まりで見分ける）。
 */
export function actionableWarnings(warnings: string[] | undefined): string[] {
  return (warnings ?? []).filter((w) => !w.startsWith('場面（scenes）が未指定'));
}

/** 記憶から編集の入力欄を作る。 */
export function formFromMemory(m: Memory): MemoryForm {
  return {
    scope: m.scope,
    scopeId: m.scope_id ?? '',
    type: m.type,
    content: m.content,
    headline: m.headline ?? '',
    summary: m.summary ?? '',
    category: m.category ?? '',
    tags: m.tags.join(', '),
    importance: String(m.importance),
  };
}

/**
 * PATCH /memory/{id} の本文。変えた項目（本文・見出し・要約・カテゴリ・タグ・重要度）だけ。何も変えていなければ null。スコープ・種類は送らない。
 * 空の要約は送らない（validateMemoryForm が先に止める）。
 */
export function patchBody(m: Memory, form: MemoryForm): Record<string, unknown> | null {
  const body: Record<string, unknown> = {};
  if (form.content !== m.content) body.content = form.content;
  // 見出しは、前と変わったとき、または本文を変えたとき（Memory Service が要る）に送る。空は送らない
  const headline = pyStrip(form.headline);
  if (headline && (headline !== pyStrip(m.headline ?? '') || form.content !== m.content)) body.headline = headline;
  const summary = form.summary.trim();
  if (summary && summary !== (m.summary ?? '').trim()) body.summary = summary;
  if (form.category !== (m.category ?? '')) body.category = form.category;
  const tags = parseTags(form.tags);
  if (!sameTags(tags, m.tags)) body.tags = tags;
  const importance = parseImportance(form.importance);
  if (importance !== null && importance !== m.importance) body.importance = importance;
  return Object.keys(body).length > 0 ? body : null;
}
