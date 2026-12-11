/**
 * 練習用の Memory Service（web/dev.sh dev）に見本を入れる。
 * 本物と同じ入口（API）で入れる（検査・検索用の列・見出しの必須を本物と同じに通すため。DB に直接書かない）。
 * 通しのテスト（tests/test_web.sh）の見本とは別に持つ（テストが件数・中身を前提にしているため）。
 *
 * 使い方: node web/scripts/seed-dev.ts <memory_service_url> <admin_key>
 * 終わりに、作った利用者とキーを 1 行ずつ出す。どれかの呼び出しが 2xx でなければ、理由を出して 1 で終わる。
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 作った利用者。 */
export type SeededUser = { id: string; role: string; apiKey: string };

const ADMIN_ID = 'dev-admin@example.com';
const USERS: ReadonlyArray<{ id: string; role: string }> = [
  { id: ADMIN_ID, role: 'admin' },
  { id: 'alice@example.com', role: 'member' },
  { id: 'carol@example.com', role: 'member' },
  { id: 'dave@example.com', role: 'member' },
];
const MEMBERS: ReadonlyArray<{ project: string; userId: string; role: string }> = [
  { project: 'dev-p1', userId: 'alice@example.com', role: 'member' },
  { project: 'dev-p1', userId: 'carol@example.com', role: 'admin' },
  { project: 'dev-p2', userId: 'dave@example.com', role: 'member' },
];
/** dev-p1 に置く番号付きの記憶の件数（一覧の 1 ページ 50 件を超えて、ページ送りが出る数）。 */
const NUMBERED_MEMORIES = 60;

type Body = Record<string, unknown>;

/** 練習用の Memory Service に、利用者・プロジェクトのメンバー・記憶を入れ、作った利用者とキーを返す。 */
export async function seedDev(baseUrl: string, adminKey: string, fetchImpl: typeof fetch = fetch): Promise<SeededUser[]> {
  const base = baseUrl.replace(/\/+$/, '');

  async function call(key: string, method: string, path: string, body?: Body): Promise<Body> {
    const res = await fetchImpl(base + path, {
      method,
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} が ${res.status} を返しました: ${text.slice(0, 300)}`);
    return text ? (JSON.parse(text) as Body) : {};
  }

  const users: SeededUser[] = [];
  for (const u of USERS) {
    const res = await call(adminKey, 'POST', '/admin/users', { id: u.id, role: u.role });
    if (typeof res.api_key !== 'string' || res.api_key.length === 0) {
      throw new Error(`POST /admin/users（${u.id}）の応答に api_key がありません`);
    }
    users.push({ id: u.id, role: u.role, apiKey: res.api_key });
  }
  for (const m of MEMBERS) {
    await call(adminKey, 'POST', `/projects/${m.project}/members`, { user_id: m.userId, role: m.role });
  }

  const writer = users[0].apiKey;
  const store = (b: Body) => call(writer, 'POST', '/store', b);
  const knowledge = (scope: string, scopeId: string | undefined, content: string, headline: string, tags: string[]) =>
    store({ content, headline, type: 'knowledge', scope, ...(scopeId ? { scope_id: scopeId } : {}), category: 'docs', tags });

  for (let i = 1; i <= NUMBERED_MEMORIES; i++) {
    await knowledge('project', 'dev-p1', `dev-p1 の見本の記憶 ${i}: 一覧のページ送りを確かめるための記憶`, `見本の記憶 ${i}。一覧の確認に使う`, ['sample']);
  }
  await knowledge('project', 'dev-p1', 'dev-p1 の特殊文字の記憶: <b>"引用"</b> & \\ 😀\n2 行目', '特殊文字を含む見本。表示の崩れを確かめるときに使う', ['sample', 'special-chars']);
  await knowledge('project', 'dev-p1', 'あ'.repeat(9000), '長い本文の見本。長い記憶の表示を確かめるときに使う', ['sample', 'long']);
  await store({
    content: 'dev-p1 の見本の決定: 管理画面の確認は web/dev.sh dev で行う',
    headline: '見本の決定。決定の表示を確かめるときに使う',
    type: 'decision', scope: 'project', scope_id: 'dev-p1', category: 'process', tags: ['sample'], scenes: ['design', 'operate'],
  });
  const old = await knowledge('project', 'dev-p1', 'dev-p1 の廃止済みの見本の記憶', '廃止済みの見本。廃止の表示を確かめるときに使う', ['sample', 'deprecated']);
  if (typeof old.id !== 'string') throw new Error('POST /store の応答に id がありません');
  await call(writer, 'PATCH', `/memory/${old.id}/deprecate`, { deprecated: true });
  await store({
    content: 'dev-p1 の見本の todo', type: 'todo', scope: 'project', scope_id: 'dev-p1',
    category: 'process', tags: ['sample'], metadata: { owner: ADMIN_ID, status: 'pending' },
  });
  await knowledge('project', 'dev-p2', 'dev-p2 だけの見本の記憶: alice には見えない', 'dev-p2 だけの見本。見える範囲を確かめるときに使う', ['sample']);
  await knowledge('global', undefined, '全体の見本の記憶: 誰にでも見える', '全体の見本。global の表示を確かめるときに使う', ['sample']);
  return users;
}

/** このファイルが node で直接起動されたか（実体のパスで比べる。Node は import.meta.url をリンクを解いた実体にするが、argv[1] はリンクのまま） */
function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// node web/scripts/seed-dev.ts <url> <admin_key> で動かしたとき
if (isMain()) {
  const [url, key] = process.argv.slice(2);
  if (!url || !key) {
    console.error('使い方: node web/scripts/seed-dev.ts <memory_service_url> <admin_key>');
    process.exit(2);
  }
  seedDev(url, key).then(
    (users) => {
      console.log('見本を入れました。ログインに使うキー:');
      console.log(`  共有の管理者キー: ${key}`);
      for (const u of users) console.log(`  利用者: ${u.id}（${u.role}）  キー: ${u.apiKey}`);
    },
    (e: unknown) => {
      console.error(`ERROR: 見本を入れられませんでした: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
