# ISAC 管理画面（web/）

Memory Service の記憶・ユーザーをブラウザで見る・管理する画面。Void 1.13.1（React）+ Tailwind CSS + shadcn/ui。
画面は Memory Service を中継（`/api/m/*`）ごしにだけ呼ぶ。API キーは暗号化した HttpOnly のクッキーに入り、ブラウザの JavaScript からは読めない。
管理画面は D1 を持たず、読める範囲・権限は判定しない（Memory Service の 401・403・404 をそのまま出す）。

## ローカルでの起動

`web/dev.sh <local|dev> [--from-prod]`（どのフォルダからでも `isac web <local|dev> [--from-prod]`）で、つなぐ先の Memory Service を選んで管理画面を起動する。
管理画面は http://localhost:5299/ （`ISAC_WEB_PORT` で変えられる）。止めるのは Ctrl+C（`dev` の練習用の Memory Service も一緒に止めて消す）。

| 引数 | つなぐ先 | ログイン | 使う人 |
|------|---------|---------|-------|
| `local` | 普段使いの Docker 版（既定 `http://127.0.0.1:8100`） | 認証なしなら出さずに入る | 手元の Docker 版に記憶を置いている人 |
| `dev` | 練習用の Memory Service（Miniflare・認証あり・見本入り・使い捨て。`http://127.0.0.1:8231`） | 下のキー | 管理画面を開発する人 |
| `dev --from-prod` | 練習用の Memory Service（本番の D1 の写し・使い捨て。本番には書かない） | 自分の本番のキーか、下の管理者キー | 管理画面を開発する人（手元の最新の画面を本物のデータで確かめる） |

本番の記憶を画面で見るだけなら、デプロイした本番の管理画面を開く（`dev.sh` は使わない）。
Claude Code に「管理画面を起動して」と頼むと、スキル `fixing-web-ui`（リポジトリのルートの `.claude/skills/`。ISAC のスキルではないので、ほかのプロジェクトには配らない）に沿って、起動して Claude in Chrome のタブでログインの画面まで開く。そこで直したい所を伝えると、画面を見ながら直す。作ったときの試験は [docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md](../docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md)。
本番の Memory Service に直接つなぐ `prod` は廃止した（作りかけの画面が本番の記憶を書き換えうるため。`dev.sh prod` は案内を出して止まる）。

**前提**: Node 24.22 以上か 26.12 以上（PATH に無ければ `~/.nvm/nvm.sh` を読み込む）と、依存（初回だけ。`dev.sh` は勝手に入れない）:

```bash
cd web && npm install --ignore-scripts && npx void prepare   # Node 26 では better-sqlite3 のビルドを避ける
```

**`local` のつなぐ先**を既定から変えるときは、`web/envs/local.env`（git の管理外）に `MEMORY_SERVICE_URL=...` の 1 行で書く。
ファイルは実行せずに 1 行ずつ読み、`MEMORY_SERVICE_URL` のほかのキーは警告して使わない。

```bash
mkdir -p web/envs && printf 'MEMORY_SERVICE_URL=http://127.0.0.1:8100\n' > web/envs/local.env
```

- つなぐ先の URL と `SESSION_SECRET`（起動のたびに作る。起動し直すとログインが切れる）は、vite のプロセスにだけ渡す。
  **シェルで `export MEMORY_SERVICE_URL=...` しない**: フック・スキル・自動要約（`isac-memory-url`）が最初に見る接続先と同じ名前なので、
  同じシェルから起動した Claude の記憶の行き先まで変わる。
- `web/.env` に `MEMORY_SERVICE_URL` があると、`dev.sh` は起動せずに止まる（渡す値とどちらが使われるか分からないため）。
  `web/` の直下に `.env.*`・`.dev.vars` などを置くと Void が起動しないので、環境ごとの値は `web/envs/` に置く。
- `local` は Memory Service を起動しない（`/health` に届かなければ、何を起動すればよいかを出して止まる）。
  普段使いの Docker 版は `cd memory-service && docker compose up -d`。

### 認証なしの Memory Service（`local`）

管理画面をループバックのホスト（`localhost`・`127.0.0.1`・`[::1]`）で開いていて、つなぐ先の `GET /health` が `auth_required: false` なら、
ログインの画面を出さずに、キーなしのセッション（anonymous の管理者）で入る（`server/auth.ts` の `getSessionInfo`。中継はキーのヘッダを付けない）。
ループバックでないホスト（デプロイした管理画面など）では、認証なしの Memory Service につないでもキーなしでは入れない。キーなしのセッションのクッキーも、
ループバックでないホストの中継では 401 になる。認証なしの Memory Service を指す管理画面を外向きに置いたときに、誰でも管理者で入れる事故を防ぐため
（ホスト名はリクエストの Host から来るので、手元の dev サーバーをネットワークに公開すると偽れる。境界ではない）。そのときは「認証なしの Memory Service につないでいます」の帯を出し、
ログアウトのボタンは出さない（押してもすぐに入り直すため）。全員が管理者なので、member から見た画面は `dev` で確かめる。
本番の Memory Service は `auth_required: true` なので、本番の管理画面の動きは変わらない。後から認証が有効になれば、キーなしの呼び出しが 401 になり、ログイン画面に戻る。

### 練習用の Memory Service（`dev`）

`tests/test_web.sh` と同じ形で、Docker の中で `wrangler dev`（Miniflare。workerd + D1）を認証ありで起動する（コンテナ `isac-memory-webdev`、
ポートは `ISAC_WEB_DEV_MS_PORT` で変えられる）。起動のたびに空の D1 から作り直し（このコンテナは volume を持たない。普段使いの `isac-memory` と volume `isac-memory-data` には触れない）、`scripts/seed-dev.ts` が API で見本を入れる
（DB に直接書かない。通しのテストの見本とは別）。起動の最後に、ログインに使うキーが出る:

| キー | 中身 |
|------|------|
| 共有の管理者キー `local-admin-key-0123456789` | 決まった値（中身が見本だけの使い捨てなのでよい。ほかの環境に使わない） |
| `dev-admin@example.com`（全体の管理者） | 記憶を書いた人。キーは起動のたびに変わる |
| `alice@example.com`（`dev-p1` の member）・`carol@example.com`（`dev-p1` の admin）・`dave@example.com`（`dev-p2` だけの member） | 見える範囲の確認用。キーは起動のたびに変わる |

`isac-memory-webdev` がもう動いていれば（ほかの `dev.sh dev` が使っている）、消さずに案内を出して止まる。止まった残り（前回の異常終了など）は消して作り直す。

見本の記憶は、`dev-p1` に 60 件（一覧のページ送りが出る）・特殊文字・9,000 文字・決定・廃止済み・todo、`dev-p2` に 1 件、global に 1 件。

### 本番の D1 の写しで起動する（`dev --from-prod`）

手元の最新の管理画面を、本番の記憶・利用者で確かめる。本番には書かない（本番に対して流すのは `wrangler d1 export --remote` の読み出しだけ）。

1. 手元の wrangler（`memory-service/node_modules/.bin/wrangler`。無ければ `cd memory-service && npm ci`）で、本番の D1 を一時ファイル（`$TMPDIR/isac-web-prod.*`。自分だけが読める）に書き出す。
2. 練習用のコンテナ（`dev` と同じ `isac-memory-webdev`）に読み取り専用で見せ、空の D1 に `wrangler d1 execute --local --file` で入れてから、`migrations apply` を当てる
   （手元にだけある新しいマイグレーションが、本物のデータに当たるかも確かめられる）。見本は入れない。
3. 起動したら一時ファイルを消す（失敗・Ctrl+C でも消す）。写しはコンテナと一緒に、終わるときに消える。

- **要るもの**: 本番の `memory-service/wrangler.prod.toml`（[docs/TEAM_SHARING.md](../docs/TEAM_SHARING.md) 6.2）と、Cloudflare へのログイン（`cd memory-service && npx wrangler login`）。`wrangler.prod.toml` か wrangler が無ければ、本番から取る前に止まる。ログインしていなければ wrangler がログインを求める（断る・端末でなければ止まる）。書き出しの確認で中止して写しが空なら、起動せずに止まる。
- **ログイン**: 写しには利用者の表（キーのハッシュ）も入るので、自分の本番のキーで入れる（その人の権限の見え方を確かめられる）。共有の管理者キー `local-admin-key-0123456789` でも入れる（本番の `ADMIN_API_KEY` は D1 に無く、写しには入らない）。
- **注意**: 写しはチーム全員の記憶。動いている間はコンテナの中にある（`127.0.0.1` だけで待ち受ける）。起動のたびに本番から取り直すので、ログインと書き出しの時間（データの量による）がかかる。起動を待つのは最大 300 秒。
- **本番への影響**: `wrangler d1 export` は書き出しの間、本番の D1 が問い合わせに応えられなくなると警告する。利用者の多い時間に繰り返し起動しない。
- **画面に出る URL**: wrangler は、書き出しを 1 時間取りに行ける URL を出す。知っていれば誰でも本番の全記憶を取れるので、出力を人に見せない・貼らない。

## 画面

| 経路 | 画面 |
|------|------|
| `/login` | ログイン（API キー） |
| `/` | 記憶の一覧（絞り込み・キーワード・ページ送り。絞り込みは URL に持つ）。場面の列は、場面が無い記憶を「なし」（付け忘れ）と出し、暫定と todo は空欄にする。カテゴリとタグは一覧には出さない。「内容」は 1 行目が見出し、その下が要約（無ければ本文の始め。見出しの無い記憶はこれだけ） |
| `/memories/{id}` | 記憶の詳細（見出し・本文・要約・分類（場面・カテゴリ・タグなど）・出どころ・メタデータ・上書き前の版）。管理者には編集・廃止／復元・削除のボタン |
| `/admin/memories/new` | 記憶の作成（管理者。カテゴリは `/categories` から選ぶ、タグは必須） |
| `/admin/memories/{id}/edit` | 記憶の編集（管理者。本文・見出し・要約・カテゴリ・タグ・重要度。スコープ・種類は変えられない） |
| `/admin/users` | ユーザー（管理者）: 一覧・作成（ID はメールアドレス。キーを一度だけ表示）・編集・削除・キーの再発行・プロジェクトのメンバーにする／外す |
| `/admin/transfer` | エクスポート・インポート（管理者）。インポートは 200 件ずつ送り、途中で失敗したら同じファイルをもう一度取り込めば続きから入る |

管理者の画面とメニューは、全体の管理者（ログインしたときの `GET /me` の `is_admin`）だけに出す。管理者でない人が URL を直接開くと「権限がありません」。
ログインの後に降格された人は、操作したときに Memory Service の 403 がそのまま文で出る。
自分の行にはキーの再発行・削除を出さない（再発行すると今のセッションがすぐ切れ、削除は Memory Service が断るため）。
新しいキーは画面の状態にだけ置き、ダイアログを閉じると消える（保存しない・URL に載せない）。ダイアログは「閉じる」ボタンでだけ閉じる（Esc・背景のクリックでは閉じない）。
ユーザーを作るときの ID はメールアドレスの形に限る（小文字にそろえて送る。形が違えば送らずにエラーを出す。Memory Service も同じ検査をする）。
以前に作った、メールアドレスの形でない ID のユーザーは、一覧・編集・削除・キーの再発行・メンバーへの追加がそのままできる。
共有の管理者キーで入っているときは、どの行も「自分」にしない（ID が `admin` の利用者がいても、その人のキーで入っているわけではないため）。
記憶の編集では、変えた項目だけを今の長さの上限で見る（以前の上限で保存された長い記憶でも、ほかの項目だけを変えられる）。要約は空にできない。
見出しは、todo 以外で作るとき、本文を変えるときに必須（80 文字まで・改行なし。改行には U+0085・U+2028・U+2029 も含む。前後の空白は Memory Service と同じ文字で除く）。見出しのある記憶の見出しは、編集で空にできない（todo でも。欄の説明にも出す）。
インポートの途中でログインが切れても、ログイン画面へは移らず、何件目まで入ったかとログインし直す案内を出す。

## API（画面のサーバー側）

| 経路 | 中身 |
|------|------|
| `POST /api/login` | 本文 `{ apiKey }`。`GET /me` が 200 ならクッキー `isac_session` と `{ userId, isAdmin, isSharedAdminKey }`、401 なら 401 |
| `POST /api/logout` | クッキーを消す |
| `GET /api/session` | `{ userId, isAdmin, isSharedAdminKey }` か 401 |
| `/api/m/*` | Memory Service への中継（許す経路は `server/proxy.ts`）。応答には `Cache-Control: no-store` を付ける（記憶・新しいキーをキャッシュに残さない） |

POST は Origin が自分と同じときだけ受け付ける。

## ファイル

- `routes/api/` — API の経路（中身は `server/` の関数を呼ぶだけ）
- `server/` — セッション（AES-GCM）・中継・ログインの本体と Vitest のテスト
- `pages/` — 画面。`src/components/ui/` は shadcn/ui の部品（ソースをこのリポジトリに置く。`components.json`）
- `src/lib/` — 画面から使う関数（API の呼び出し・絞り込みと URL・記憶の入力欄・取り込むファイルの読み込みと分割）とテスト

- `e2e/` — 通しのテスト（Playwright）。`playwright.config.ts` が設定
- `dev.sh` — 手元での起動（`local`・`dev`・`dev --from-prod`。上の「ローカルでの起動」）。`envs/` は `local` のつなぐ先の値の置き場（git の管理外）
- `scripts/seed-dev.ts` — `dev` の練習用の Memory Service に見本を入れる（とテスト）

## テスト

単体テストと型検査（Node だけで流れる）:

```bash
npx vitest run && npx tsc --noEmit
```

通しのテスト（Playwright）は、リポジトリのルートから流す（Docker と Node が要る）:

```bash
bash tests/run_all_tests.sh --web-only    # = bash tests/test_web.sh
```

`tests/test_web.sh` は、上の単体テストと型検査を流した後、Memory Service の Cloudflare 版を認証ありで起動し（ポート 8220）、
テスト用の利用者（`boss@example.com`・`alice@example.com`・`carol@example.com`・`dave@example.com`）と記憶を置き、管理画面を起動して（ポート 5320。`SESSION_SECRET` は起動のたびに作り、
環境変数で渡すので `.env` は使わず変えない）、Playwright を公式のイメージ（`mcr.microsoft.com/playwright`。版は `package.json` の
`@playwright/test` と同じ）の中で流し、最後に両方を止める。テストの中身は [tests/README.md](../tests/README.md) の「管理画面のテスト」。
`e2e/` は Vitest では流さない（`vite.config.ts` の `test.exclude`）。`@playwright/test` の版を上げるときは、イメージも同じ版のものが使われる
（`tests/test_web.sh` が `package.json` から読む）。

## 本番へのデプロイ

> ✅ 本番の Cloudflare で確かめた（2026-12-05、WSL）: 下の手順でデプロイし、管理画面から Memory Service に届くことまで確かめた。

前提: Memory Service を Cloudflare にデプロイ済みであること（[docs/TEAM_SHARING.md](../docs/TEAM_SHARING.md) の 6 章）。
管理画面は **Memory Service と同じ Cloudflare のアカウント**にデプロイする（Service Binding は同じアカウントの Worker にだけ張れる）。
管理画面は D1 を持たないので、デプロイで D1 は作られない。ビルドは Void（vite）で、デプロイと secret は Memory Service のデプロイでログイン済みの wrangler で行う。

```bash
cd web
npm ci --ignore-scripts && npx void prepare
npx vite build                                    # dist/ssr/wrangler.json（Worker の設定。名前は isac-web）と dist/client ができる
W=../memory-service/node_modules/.bin/wrangler       # Memory Service のデプロイで使った wrangler（ログイン済み）
$W deploy -c dist/ssr/wrangler.json               # 出力に管理画面の URL が出る
# 下の 2 つは手でデプロイするときだけ（タグでの自動デプロイを使うなら、GitHub に入れた値がデプロイのたびに入る）
openssl rand -base64 48 | tr -d '\n' | $W secret put SESSION_SECRET --name isac-web   # 32 文字以上のランダムな値。控えなくてよい
$W secret put MEMORY_SERVICE_URL --name isac-web  # https://isac-memory.<アカウント>.workers.dev（Service Binding を使うなら要らない。ただしタグでの自動デプロイでは必須で、無いと止まる）
```

- secret は入れたときから効く。更新の後は `npx vite build` と `$W deploy -c dist/ssr/wrangler.json` だけを流す。
  タグを打ったら Memory Service と一緒に自動でデプロイすることもできる（[docs/TEAM_SHARING.md](../docs/TEAM_SHARING.md) の 6.8。✅ 本番で確認）。
  そのときは `SESSION_SECRET`（Secrets）と `MEMORY_SERVICE_URL`（Variables）を GitHub に入れておけば、デプロイのたびに `--secrets-file` で入り、`secret put` は要らない。
- `npx void connect` / `npx void deploy` は WSL では使えなかった（Void がログイン情報を OS の keyring に置こうとし、`secret-tool` と
  keyring のサービスが無いと止まる。keyring を使わない設定は無い）。
- 互換フラグ `global_fetch_strictly_public` を `void.config.ts` に書いてある（ビルドの出力に入る）。無いと、同じアカウントの `*.workers.dev`
  （Memory Service）への fetch に Cloudflare が 404（error 1042）を返し、ログインが 502（「Memory Service から想定外の応答がありました」）になる（✅ 本番で確認）。
  手元の dev とテスト（`127.0.0.1` の Memory Service を呼ぶ）は、このフラグがあっても通る（✅ `--web-only` で確認）。
- `SESSION_SECRET` が無い・32 文字未満だと、ログインと画面の API が 500 になる（既定の値には戻さない）。
  `env.ts` では Void 1.13.1 の不具合を避けるために任意（`optional()`）にしているので、手でのデプロイは設定し忘れを止めない。デプロイの後に必ずログインを試す。
  タグでの自動デプロイは、値が無い・32 文字未満なら何も変えずに止まる。
  値を変えると、全員のセッションが切れる（ログインし直す）。
- `env.ts` に書いた値は、平文の `vars` ではなく secret で入れる（Void がそう求める）。`.env` はデプロイされない。
- **Memory Service の呼び方は 2 つ**（`server/memory.ts`。両方あれば Service Binding を使う）:
  - `MEMORY_SERVICE_URL`: Memory Service の公開の URL に fetch する
  - Service Binding（`MEMORY_SERVICE`）: `void.config.ts` に `cloudflare: { services: [{ binding: 'MEMORY_SERVICE', service: 'isac-memory' }] }` を足す
    （`service` は Memory Service の Worker の名前。`memory-service/wrangler.prod.toml` の `name`）。Worker の間で直接呼ぶ。
    ⚠️ ローカルの dev では届かず（試作で確認）、本番でも未確認。まず `MEMORY_SERVICE_URL` で動かし、Binding に替えるならその後で確かめる
- ログインの試行回数は数えない（Memory Service の Cloudflare 版と同じ）。管理画面の URL は、必要なら Cloudflare Access などで社内の人だけに絞る（⚠️ 未確認）。
- 確認: 管理画面の URL を開いてログイン画面が出ること、各自の API キーでログインして一覧が出ること、全体の管理者でログインしてナビ（ユーザー・エクスポートとインポート）が出ること。
  共有の管理者キー（`ADMIN_API_KEY`）でログインすると帯が出るので、まず自分の管理者ユーザーを作り、以後はそのキーで使う。
