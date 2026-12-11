// 管理画面の通しのテスト。Memory Service（Cloudflare 版・認証あり）と管理画面を tests/test_web.sh が起動してから流す。
// 利用者（ID は <名前>@example.com）: boss（全体の管理者）、alice（p1 の member）、carol（p1 の admin）、dave（p2 だけの member）。記憶は p1 に 3 件、p2 に 1 件。
import { expect, test } from '@playwright/test';
import {
  ADMIN_KEY,
  KEYS,
  WEB_URL,
  api,
  createUser,
  loggedInPage,
  login,
  projectSnapshot,
  readDownload,
  rowWith,
  storeMemory,
  waitForList,
} from './helpers';

const NOT_FOUND = '見つかりません（存在しないか、読む権限がありません）';
const SHARED_KEY_NOTICE = '共有の管理者キーで操作中です。監査ログに個人が残りません。自分の管理者ユーザーを作ってください';
const NEW_KEY_NOTICE = 'このキーは今だけ表示されます。本人にだけ渡してください';

test('ログイン: 正しいキーで入れ、間違ったキーでは『API キーが正しくありません』', async ({ page, context }) => {
  await page.goto('/');
  // ログインしていなければログイン画面へ
  await page.waitForURL((u) => u.pathname === '/login');

  await page.locator('button[type=submit]:not([disabled])').waitFor();
  await page.fill('input[type=password]', 'isac_wrong_key_0123456789');
  await page.click('button[type=submit]');
  await expect(page.getByTestId('login-error')).toHaveText('API キーが正しくありません');
  expect(new URL(page.url()).pathname).toBe('/login');
  expect((await context.cookies()).some((c) => c.name === 'isac_session')).toBe(false);

  await login(page, KEYS.alice);
  await expect(page.getByTestId('current-user')).toHaveText('alice@example.com');
  // キーは HttpOnly のクッキー（暗号化済み）にだけあり、ブラウザの JavaScript から読めない
  const cookie = (await context.cookies()).find((c) => c.name === 'isac_session');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.value).not.toContain(KEYS.alice);
  const visible = await page.evaluate(() => JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage }, c: document.cookie }));
  expect(visible).not.toContain(KEYS.alice);
  expect(await page.content()).not.toContain(KEYS.alice);
});

test('キーを再発行されたら、次の操作でログイン画面に戻る', async ({ page }) => {
  // この利用者のキーだけを再発行する（ほかのテストのキーを変えない）
  const key = await createUser('erin@example.com', 'member');
  expect((await api('POST', '/projects/p1/members', ADMIN_KEY, { user_id: 'erin@example.com', role: 'member' })).status).toBe(200);
  await login(page, key);
  await waitForList(page);
  await expect(rowWith(page, 'p1 の記憶 1')).toHaveCount(1);

  const r = await api('POST', '/admin/users/erin@example.com/regenerate-key', ADMIN_KEY);
  expect(r.status).toBe(200);
  expect((await api('GET', '/me', key)).status).toBe(401);

  // 次の操作（絞り込み）で Memory Service が 401 を返し、ログイン画面に移る
  await page.getByRole('button', { name: '絞り込む' }).click();
  await page.waitForURL((u) => u.pathname === '/login');
  // セッションのクッキーも消えている（もう一度開いてもログイン画面）
  await page.goto('/');
  await page.waitForURL((u) => u.pathname === '/login');
  // 新しいキーなら入れる
  await login(page, r.body.api_key);
  await expect(page.getByTestId('current-user')).toHaveText('erin@example.com');
});

test('alice には p2 の記憶が一覧にも詳細の URL でも出ない', async ({ browser }) => {
  const p2 = await api('GET', '/memories?scope=project&scope_id=p2&limit=10', KEYS.boss);
  expect(p2.status).toBe(200);
  const p2Id: string = p2.body.memories.find((m: any) => m.content.startsWith('p2 だけの記憶')).id;

  const { context, page } = await loggedInPage(browser, KEYS.alice);
  await waitForList(page);
  await expect(rowWith(page, 'p1 の記憶 1')).toHaveCount(1);
  await expect(rowWith(page, 'p2 だけの記憶')).toHaveCount(0);
  // キーワードで探しても出ない
  await page.goto('/?q=' + encodeURIComponent('p2 だけの記憶'));
  await waitForList(page);
  await expect(rowWith(page, 'p2 だけの記憶')).toHaveCount(0);
  // 詳細の URL を直接開いても、Memory Service の 404 がそのまま出る
  await page.goto(`/memories/${encodeURIComponent(p2Id)}`);
  await expect(page.getByText(NOT_FOUND)).toBeVisible();
  await expect(page.getByTestId('memory-content')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('alice には見えない');
  await context.close();

  // 確かめ: p2 のメンバーの dave には同じ URL で出る（ID が正しいこと）
  const d = await loggedInPage(browser, KEYS.dave, `/memories/${encodeURIComponent(p2Id)}`);
  await expect(d.page.getByTestId('memory-content')).toContainText('p2 だけの記憶');
  await d.context.close();
});

test('alice・carol（p1 の admin）には管理者のメニューが無い', async ({ browser }) => {
  const p1 = await api('GET', '/memories?scope=project&scope_id=p1&limit=10', KEYS.boss);
  const p1Id: string = p1.body.memories[0].id;
  for (const [name, key] of [
    ['alice@example.com', KEYS.alice],
    ['carol@example.com', KEYS.carol],
  ] as const) {
    const { context, page } = await loggedInPage(browser, key);
    await expect(page.getByTestId('current-user')).toHaveText(name);
    await waitForList(page);
    await expect(page.getByTestId('admin-nav')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '記憶を作る' })).toHaveCount(0);
    // 詳細にも管理者のボタンが無い
    await page.goto(`/memories/${encodeURIComponent(p1Id)}`);
    await page.getByTestId('memory-content').waitFor();
    await expect(page.getByRole('button', { name: '廃止' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '削除' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: '編集' })).toHaveCount(0);
    // 管理者の画面を直接開くと「権限がありません」
    for (const path of ['/admin/users', '/admin/transfer', '/admin/memories/new']) {
      await page.goto(path);
      await expect(page.getByTestId('no-permission')).toHaveText('権限がありません');
    }
    await context.close();
  }
});

test('ADMIN_API_KEY で入ると帯が出て、自分の管理者ユーザーを作れる', async ({ browser }) => {
  const { context, page } = await loggedInPage(browser, ADMIN_KEY);
  await expect(page.getByTestId('shared-admin-key-notice')).toContainText(SHARED_KEY_NOTICE);
  await expect(page.getByTestId('admin-nav')).toBeVisible();

  await page.goto('/admin/users');
  await page.getByTestId('user-row').first().waitFor();
  await expect(page.getByTestId('shared-admin-key-notice')).toBeVisible();
  await page.fill('#new-user-id', 'boss2@example.com');
  await page.selectOption('#new-user-role', 'admin');
  await page.getByRole('button', { name: '作る' }).click();
  await page.getByTestId('new-key-dialog').waitFor();
  const key = await page.getByTestId('new-key').inputValue();
  expect(key.startsWith('isac_')).toBe(true);
  await page.getByTestId('close-new-key').click();
  await page.locator('[data-testid=user-row][data-user-id="boss2@example.com"]').waitFor();
  await context.close();

  const users = await api('GET', '/admin/users', ADMIN_KEY);
  expect(users.body.users.find((u: any) => u.id === 'boss2@example.com')?.role).toBe('admin');

  // 作ったキーで入ると、自分の名前で管理者のメニューが出て、帯は出ない
  const mine = await loggedInPage(browser, key);
  await expect(mine.page.getByTestId('current-user')).toHaveText('boss2@example.com');
  await expect(mine.page.getByTestId('admin-nav')).toBeVisible();
  await expect(mine.page.getByTestId('shared-admin-key-notice')).toHaveCount(0);
  await mine.context.close();
});

test('ユーザーを作る: ID がメールアドレスの形でなければ、送らずにエラーを出す', async ({ browser }) => {
  const before = (await api('GET', '/admin/users', ADMIN_KEY)).body.users.length;
  const { context, page } = await loggedInPage(browser, KEYS.boss, '/admin/users');
  await page.getByTestId('user-row').first().waitFor();
  await page.fill('#new-user-id', 'george');
  await page.getByRole('button', { name: '作る' }).click();
  await expect(page.getByTestId('create-user-error')).toContainText('ID はメールアドレスの形（例: alice@example.com）で入力してください');
  await expect(page.getByTestId('new-key-dialog')).toHaveCount(0);
  await context.close();
  expect((await api('GET', '/admin/users', ADMIN_KEY)).body.users.length).toBe(before);
});

test('boss がユーザーを作るとキーが一度だけ出て、そのキーで入れる', async ({ browser }) => {
  const { context, page } = await loggedInPage(browser, KEYS.boss, '/admin/users');
  await page.getByTestId('user-row').first().waitFor();
  await expect(page.getByTestId('shared-admin-key-notice')).toHaveCount(0);
  await page.fill('#new-user-id', 'frank@example.com');
  await page.getByRole('button', { name: '作る' }).click();
  await page.getByTestId('new-key-dialog').waitFor();
  const key = await page.getByTestId('new-key').inputValue();
  expect(key.startsWith('isac_')).toBe(true);
  await expect(page.getByTestId('new-key-notice')).toHaveText(NEW_KEY_NOTICE);
  // 一度だけのキーなので、Esc・背景のクリックでは閉じない（「閉じる」ボタンだけ）
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await expect(page.getByTestId('new-key-dialog')).toBeVisible();
  // キーをストレージ・JS から読めるクッキー・URL に置かない
  const stored = await page.evaluate(() => JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage }, c: document.cookie, u: location.href }));
  expect(stored).not.toContain(key);
  // 閉じると画面から消え、開き直しても出ない（一度だけ）
  await page.getByTestId('close-new-key').click();
  await page.locator('[data-testid=user-row][data-user-id="frank@example.com"]').waitFor();
  expect(await page.content()).not.toContain(key);
  await page.reload();
  await page.locator('[data-testid=user-row][data-user-id="frank@example.com"]').waitFor();
  expect(await page.content()).not.toContain(key);
  await context.close();

  const frank = await loggedInPage(browser, key);
  await expect(frank.page.getByTestId('current-user')).toHaveText('frank@example.com');
  await expect(frank.page.getByTestId('admin-nav')).toHaveCount(0);
  await frank.context.close();
});

test('一覧に場面が出て、場面で絞れる。カテゴリとタグは一覧に出ず、詳細に出る', async ({ browser }) => {
  // ほかのテストの件数に混ざらないよう、専用のプロジェクトに置く
  const id = await storeMemory('p-scenes', '場面が 2 つの記憶', { scenes: ['design', 'operate'] });
  await storeMemory('p-scenes', '場面を付け忘れた記憶');
  const provisionalId = await storeMemory('p-scenes', '途中の記憶', { provisional: true, session_id: 'e2e-scenes' });
  await storeMemory('p-scenes', '場面の要らないやること', { type: 'todo' });

  const { context, page } = await loggedInPage(browser, KEYS.boss, '/?project=p-scenes');
  await waitForList(page);
  expect(await page.locator('thead th').allTextContents()).toEqual(['作成日時', '種類', 'スコープ', '内容', '場面']);
  const cell = (text: string) => rowWith(page, text).getByTestId('scenes');
  await expect(cell('場面が 2 つの記憶').locator('[data-slot=badge]')).toHaveText(['設計', '起動と操作']);
  await expect(cell('場面を付け忘れた記憶')).toHaveText('なし');
  await expect(cell('途中の記憶')).toHaveText('');
  await expect(rowWith(page, '途中の記憶').locator('[data-slot=badge]')).toHaveText(['暫定']);
  await expect(cell('場面の要らないやること')).toHaveText('');
  await expect(page.getByLabel('カテゴリ')).toHaveCount(0);
  await expect(page.getByLabel('タグ', { exact: true })).toHaveCount(0);

  await page.getByLabel('場面').selectOption({ label: '設計' });
  await page.getByRole('button', { name: '絞り込む' }).click();
  await page.waitForURL((u) => u.searchParams.get('scene') === 'design');
  await expect(page.getByTestId('list-count')).toContainText('1 件中');
  await expect(rowWith(page, '場面が 2 つの記憶')).toHaveCount(1);

  await page.getByLabel('場面').selectOption({ label: 'なし（付け忘れ）' });
  await page.getByRole('button', { name: '絞り込む' }).click();
  await page.waitForURL((u) => u.searchParams.get('scene') === 'none');
  await expect(page.getByTestId('list-count')).toContainText('1 件中');
  await expect(rowWith(page, '場面を付け忘れた記憶')).toHaveCount(1);

  await page.goto(`/memories/${encodeURIComponent(id)}`);
  await expect(page.getByTestId('scenes').locator('[data-slot=badge]')).toHaveText(['設計', '起動と操作']);
  await expect(page.getByText('カテゴリ', { exact: true })).toBeVisible();
  await expect(page.getByText('タグ', { exact: true })).toBeVisible();
  await page.goto(`/memories/${encodeURIComponent(provisionalId)}`);
  await expect(page.getByTestId('scenes')).toHaveText('—');
  await context.close();
});

test('一覧の内容の 1 行目は見出し（無ければ本文だけ）、詳細は見出しが本文の上', async ({ browser }) => {
  const headline = '見出しの並びの見本 <b>&"。見出しを確かめるときに要る';
  const id = await storeMemory('p-headline', '見出しのある記憶の本文', { headline });
  await storeMemory('p-headline', '見出しの無いやること', { type: 'todo', headline: undefined });

  const { context, page } = await loggedInPage(browser, KEYS.boss, '/?project=p-headline');
  await waitForList(page);
  // innerText は見えている行ごとに分かれる。リンクのどちらの行からも詳細に行ける
  const link = (text: string) => rowWith(page, text).getByRole('link');
  expect((await link('見出しのある記憶の本文').innerText()).split('\n')).toEqual([headline, '見出しのある記憶の本文']);
  expect((await link('見出しの無いやること').innerText()).split('\n')).toEqual(['見出しの無いやること']);
  await link('見出しのある記憶の本文').click();
  await page.waitForURL((u) => u.pathname === `/memories/${id}`);
  await expect(page.getByTestId('memory-headline')).toHaveText(headline);
  const top = async (testId: string) => (await page.getByTestId(testId).boundingBox())!.y;
  expect(await top('memory-headline')).toBeLessThan(await top('memory-content'));
  await context.close();
});

test('boss が記憶を廃止すると alice の一覧から消え、『廃止済みを含む』で出る', async ({ browser }) => {
  const content = '廃止のテスト用の記憶（p1）';
  const id = await storeMemory('p1', content);

  const alice = await loggedInPage(browser, KEYS.alice);
  await waitForList(alice.page);
  await expect(rowWith(alice.page, content)).toHaveCount(1);

  const boss = await loggedInPage(browser, KEYS.boss, `/memories/${encodeURIComponent(id)}`);
  await boss.page.getByTestId('memory-content').waitFor();
  await boss.page.getByRole('button', { name: '廃止' }).click();
  await boss.page.getByRole('button', { name: '復元' }).waitFor();
  await expect(boss.page.getByText('この記憶は廃止されています。')).toBeVisible();
  expect((await api('GET', `/memory/${id}`, KEYS.boss)).body.deprecated).toBe(true);
  await boss.context.close();

  await alice.page.reload();
  await waitForList(alice.page);
  await expect(rowWith(alice.page, 'p1 の記憶 1')).toHaveCount(1);
  await expect(rowWith(alice.page, content)).toHaveCount(0);
  await alice.page.getByLabel('廃止済みを含む').check();
  await alice.page.getByRole('button', { name: '絞り込む' }).click();
  await alice.page.waitForURL((u) => u.searchParams.get('deprecated') === 'true');
  await waitForList(alice.page);
  await expect(rowWith(alice.page, content)).toHaveCount(1);
  // 本文に「廃止」が入っているので、印（バッジ）そのものを見る
  await expect(rowWith(alice.page, content).locator('[data-slot=badge]', { hasText: /^廃止$/ })).toHaveCount(1);
  await expect(rowWith(alice.page, 'p1 の記憶 1').locator('[data-slot=badge]', { hasText: /^廃止$/ })).toHaveCount(0);
  await alice.context.close();
});

test('boss が p1 をエクスポートして p3 に取り込むと p3 に入り、もう一度取り込むと全件が重複で飛ぶ。p1 は変わらない', async ({ browser }) => {
  const before = await projectSnapshot('p1');
  expect((await api('GET', '/memories?scope=project&scope_id=p3&limit=1', KEYS.boss)).body.total).toBe(0);

  const { context, page } = await loggedInPage(browser, KEYS.boss, '/admin/transfer');
  await page.locator('#export-project option[value="p1"]').waitFor({ state: 'attached' });
  await page.selectOption('#export-project', 'p1');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'エクスポートする' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^isac-export-p1-\d{8}\.json$/);
  const file = await download.path();
  const exported = await readDownload(file);
  const p1Count = exported.memories.filter((m: any) => m.scope === 'project' && m.scope_id === 'p1').length;
  // p1 の 3 件（廃止済みの記憶はエクスポートに入らない）
  expect(p1Count).toBe(3);
  expect(exported.memories.some((m: any) => m.deprecated)).toBe(false);
  expect(exported.memories.some((m: any) => String(m.content).startsWith('廃止のテスト用の記憶'))).toBe(false);

  async function importTo(target: string) {
    await page.setInputFiles('#import-file', file!);
    await page.getByTestId('import-file-summary').waitFor();
    await page.selectOption('#import-target', '__manual__');
    await page.fill('[data-testid=import-target-manual]', target);
    await page.getByRole('button', { name: '確認へ' }).click();
    await expect(page.getByTestId('import-confirm')).toContainText(target);
    await page.getByRole('button', { name: '取り込む' }).click();
    await page.getByTestId('import-result').waitFor();
    const r: Record<string, number> = {};
    for (const k of ['imported', 'skipped_duplicate', 'skipped_scope', 'skipped_invalid', 'skipped_too_long']) {
      r[k] = parseInt((await page.getByTestId(`result-${k}`).textContent()) ?? '', 10);
    }
    await expect(page.getByTestId('import-failed')).toHaveCount(0);
    return r;
  }

  const first = await importTo('p3');
  expect(first.imported).toBe(p1Count);
  expect(first.skipped_duplicate).toBe(0);
  const p3 = await api('GET', '/memories?scope=project&scope_id=p3&limit=100', KEYS.boss);
  expect(p3.body.total).toBe(p1Count);
  expect(p3.body.memories.map((m: any) => m.content).sort()).toEqual(
    exported.memories.filter((m: any) => m.scope_id === 'p1').map((m: any) => m.content).sort(),
  );

  await page.getByRole('button', { name: '別のファイルを取り込む' }).click();
  const second = await importTo('p3');
  expect(second.imported).toBe(0);
  expect(second.skipped_duplicate).toBe(p1Count);
  expect((await api('GET', '/memories?scope=project&scope_id=p3&limit=1', KEYS.boss)).body.total).toBe(p1Count);
  await context.close();

  // 元の p1 は変わらない（ID・本文・版・廃止の状態）
  expect(await projectSnapshot('p1')).toBe(before);
});

test('書き込みの API を別の Origin から呼ぶと 403', async ({ browser }) => {
  const { context, page } = await loggedInPage(browser, KEYS.boss);
  const memory = {
    content: 'Origin のテスト',
    headline: 'Origin のテストの記憶の見出し',
    type: 'knowledge',
    scope: 'project',
    scope_id: 'p-origin',
    category: 'test',
    tags: ['e2e'],
  };
  const evil = { Origin: 'http://evil.example.com', 'Content-Type': 'application/json' };
  const same = { Origin: new URL(WEB_URL).origin, 'Content-Type': 'application/json' };
  const count = async () => (await api('GET', '/memories?scope=project&scope_id=p-origin&limit=1', KEYS.boss)).body.total;

  // セッションのクッキーは付いているが、Origin が違うので中継しない
  const r1 = await page.request.post('/api/m/store', { headers: evil, data: memory });
  expect(r1.status()).toBe(403);
  expect(await count()).toBe(0);
  const p1Id: string = (await api('GET', '/memories?scope=project&scope_id=p1&limit=1', KEYS.boss)).body.memories[0].id;
  for (const [method, path] of [
    ['PATCH', `/api/m/memory/${encodeURIComponent(p1Id)}/deprecate`],
    ['DELETE', `/api/m/memory/${encodeURIComponent(p1Id)}`],
  ] as const) {
    const r = await page.request.fetch(path, { method, headers: evil, data: { deprecated: true } });
    expect(r.status(), `${method} ${path}`).toBe(403);
  }
  expect((await api('GET', `/memory/${p1Id}`, KEYS.boss)).body.deprecated).toBe(false);
  // ログイン・ログアウトも同じ
  expect((await page.request.post('/api/login', { headers: evil, data: { apiKey: KEYS.alice } })).status()).toBe(403);
  expect((await page.request.post('/api/logout', { headers: evil })).status()).toBe(403);
  // ログアウトされていない（同じセッションで読める）
  expect((await page.request.get('/api/session')).status()).toBe(200);

  // 確かめ: 同じ Origin なら通る（403 は Origin のせい）
  const ok = await page.request.post('/api/m/store', { headers: same, data: memory });
  expect(ok.status()).toBe(200);
  expect(await count()).toBe(1);
  await context.close();
});
