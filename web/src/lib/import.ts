/**
 * エクスポート・インポートの画面で使う関数。
 * 取り込むファイルは GET /export/{project_id} の応答のまま（{ project_id, memories: [...], count }）。
 * 大きなファイルは 200 件ずつに分けて POST /projects/{project_id}/import に送る（Cloudflare の 1 リクエストの処理時間の上限のため）。
 */

import { ApiError } from './api';

/** POST /projects/{project_id}/import の応答（docs/MEMORY_SERVICE.md）。 */
export type ImportResult = {
  imported: number;
  skipped_duplicate: number;
  skipped_scope: number;
  skipped_invalid: number;
  /** 長さの上限を超えて飛ばした記憶の元の ID（ID が無い項目は null） */
  skipped_too_long: (string | null)[];
};

/** 何も取り込んでいない結果。 */
export const EMPTY_IMPORT_RESULT: ImportResult = Object.freeze({
  imported: 0,
  skipped_duplicate: 0,
  skipped_scope: 0,
  skipped_invalid: 0,
  skipped_too_long: [] as (string | null)[],
}) as ImportResult;

/** 1 回に送る件数。 */
export const IMPORT_CHUNK_SIZE = 200;

/** readExportFile が投げる例外の文言。 */
export const NOT_EXPORT_FILE = 'エクスポートしたファイルではありません';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * エクスポートしたファイルの中身（文字列）を読む。JSON でない・memories が配列でなければ NOT_EXPORT_FILE の例外。
 * projectCount はスコープが project の記憶、otherScopeCount はそれ以外のスコープ（global・team など）の記憶の数。
 * 形の合わない項目（オブジェクトでない・scope が文字列でない）はどちらにも数えない（送ると Memory Service が skipped_invalid にする）。
 */
export function readExportFile(text: string): { memories: unknown[]; projectCount: number; otherScopeCount: number } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(NOT_EXPORT_FILE);
  }
  if (!isPlainObject(data) || !Array.isArray(data.memories)) throw new Error(NOT_EXPORT_FILE);
  const memories = data.memories as unknown[];
  let projectCount = 0;
  let otherScopeCount = 0;
  for (const m of memories) {
    if (!isPlainObject(m) || typeof m.scope !== 'string') continue;
    if (m.scope === 'project') projectCount++;
    else otherScopeCount++;
  }
  return { memories, projectCount, otherScopeCount };
}

/** items を size 件ずつに分ける（順を保つ）。0 件なら []。size は 1 以上の整数。 */
export function splitIntoChunks<T>(items: T[], size = IMPORT_CHUNK_SIZE): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error(`size は 1 以上の整数: ${size}`);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** 取り込みの応答を足し合わせる（件数は足し、skipped_too_long はつなぐ。欠けた項目は 0・空として扱う）。 */
export function sumImportResults(results: ImportResult[]): ImportResult {
  const sum: ImportResult = { imported: 0, skipped_duplicate: 0, skipped_scope: 0, skipped_invalid: 0, skipped_too_long: [] };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  for (const r of results) {
    sum.imported += n(r.imported);
    sum.skipped_duplicate += n(r.skipped_duplicate);
    sum.skipped_scope += n(r.skipped_scope);
    sum.skipped_invalid += n(r.skipped_invalid);
    if (Array.isArray(r.skipped_too_long)) sum.skipped_too_long.push(...r.skipped_too_long);
  }
  return sum;
}

/** 取り込みの途中で 401（ログインの期限切れ・キーの失効）になったときの文。 */
export const IMPORT_UNAUTHORIZED =
  'ログインの期限が切れたか、キーが使えなくなりました。ログインし直してから、同じファイルをもう一度取り込んでください';

/** runImport の結果。done はファイルの先頭から送り終えた件数（失敗した塊は含まない）。 */
export type ImportRun =
  | { ok: true; result: ImportResult; done: number }
  | { ok: false; result: ImportResult; done: number; error: string };

/**
 * memories を 200 件ずつ順に send で送る。onProgress(送り終えた件数, 全件数) を最初と各塊の後に呼ぶ。
 * 途中で失敗したら、そこで止めて、それまでの結果と送り終えた件数を返す（重複は飛ばされるので、同じファイルをもう一度取り込めば続きから入る）。
 * 401 の失敗は IMPORT_UNAUTHORIZED の文にする（send はログイン画面へ移らずに 401 を投げること。移ると入った件数が画面に出ない）。
 */
export async function runImport(
  memories: unknown[],
  send: (chunk: unknown[]) => Promise<ImportResult>,
  onProgress: (done: number, total: number) => void = () => {},
  size = IMPORT_CHUNK_SIZE,
): Promise<ImportRun> {
  const results: ImportResult[] = [];
  let done = 0;
  if (memories.length === 0) return { ok: true, result: sumImportResults([]), done };
  onProgress(done, memories.length);
  for (const chunk of splitIntoChunks(memories, size)) {
    try {
      results.push(await send(chunk));
    } catch (e) {
      const error = e instanceof ApiError && e.status === 401 ? IMPORT_UNAUTHORIZED : e instanceof Error ? e.message : String(e);
      return { ok: false, result: sumImportResults(results), done, error };
    }
    done += chunk.length;
    onProgress(done, memories.length);
  }
  return { ok: true, result: sumImportResults(results), done };
}

/** エクスポートを保存するファイル名 isac-export-<project_id>-<YYYYMMDD>.json（日付は手元の時刻。ファイル名に使えない文字は _）。 */
export function exportFileName(projectId: string, date: Date = new Date()): string {
  const safe = projectId.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  const ymd = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  return `isac-export-${safe}-${ymd}.json`;
}
