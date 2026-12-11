// 通しのテストの共通の部品。キーと URL は tests/test_web.sh が環境変数で渡す。
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`環境変数 ${name} が無い（tests/test_web.sh から流すこと）`);
  return v;
}

/** Memory Service の URL（ブラウザを通さずに状態を確かめる・用意するのに使う） */
export const MS_URL = required('MS_URL');
/** 管理画面の URL */
export const WEB_URL = required('WEB_URL');
/** 共有の管理者キー（ADMIN_API_KEY） */
export const ADMIN_KEY = required('ADMIN_KEY');
export const KEYS = {
  boss: required('BOSS_KEY'),
  alice: required('ALICE_KEY'),
  carol: required('CAROL_KEY'),
  dave: required('DAVE_KEY'),
};

/** Memory Service を直接呼ぶ。応答の status と JSON の本文を返す。 */
export async function api(method: string, path: string, key: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(MS_URL + path, {
    method,
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

/** 共有の管理者キーで利用者を作って、キーを返す。 */
export async function createUser(id: string, role: 'admin' | 'member' | 'viewer'): Promise<string> {
  const r = await api('POST', '/admin/users', ADMIN_KEY, { id, role });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.api_key as string;
}

/** 記憶を置いて、ID を返す（boss が書く）。 */
export async function storeMemory(scopeId: string, content: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await api('POST', '/store', KEYS.boss, {
    content,
    headline: '通しのテストの記憶の見出し',
    type: 'knowledge',
    scope: 'project',
    scope_id: scopeId,
    category: 'test',
    tags: ['e2e'],
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.id as string;
}

/** プロジェクトの記憶（廃止済みを含む）を、比べられる形で返す。 */
export async function projectSnapshot(projectId: string): Promise<string> {
  const r = await api('GET', `/memories?scope=project&scope_id=${projectId}&include_deprecated=true&limit=100`, KEYS.boss);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const rows = (r.body.memories as any[])
    .map((m) => ({ id: m.id, content: m.content, deprecated: m.deprecated, revision: m.revision, tags: m.tags, category: m.category }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return JSON.stringify(rows);
}

/** ログイン画面からキーでログインし、画面の枠（利用者の名前）が出るまで待つ。 */
export async function login(page: Page, key: string, next = '/'): Promise<void> {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  // 画面が動き出す（ボタンが押せる）まで待つ
  await page.locator('button[type=submit]:not([disabled])').waitFor();
  await page.fill('input[type=password]', key);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.getByTestId('current-user').waitFor();
}

/** 新しいブラウザのコンテキスト（クッキーを分ける）でログインしたページを返す。 */
export async function loggedInPage(browser: Browser, key: string, next = '/'): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await login(page, key, next);
  return { context, page };
}

/** 一覧を読み終えるまで待つ。 */
export async function waitForList(page: Page): Promise<void> {
  await expect(page.getByTestId('list-count')).toBeVisible();
  await expect(page.getByTestId('list-count')).not.toContainText('読み込み中');
}

/** 一覧のうち、本文に text を含む行 */
export function rowWith(page: Page, text: string) {
  return page.getByTestId('memory-row').filter({ hasText: text });
}

/** ダウンロードしたファイルを JSON として読む。 */
export async function readDownload(path: string | null): Promise<any> {
  if (!path) throw new Error('ダウンロードしたファイルが無い');
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}
