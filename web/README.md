# ISAC 管理画面（web/）

Memory Service の記憶・ユーザーをブラウザで見る・管理する画面。Void 1.13.1（React）+ Tailwind CSS + shadcn/ui。
画面は Memory Service を中継（`/api/m/*`）ごしにだけ呼ぶ。API キーは暗号化した HttpOnly のクッキーに入り、ブラウザの JavaScript からは読めない。
管理画面は D1 を持たず、読める範囲・権限は判定しない（Memory Service の 401・403・404 をそのまま出す）。

## ローカルでの起動

Node 24.22 以上か 26.12 以上（`source ~/.nvm/nvm.sh`）。

### 1. Memory Service（Cloudflare 版）を起動する

`tests/test_service_worker.sh` と同じ形で、Docker の中で `wrangler dev` を動かす（認証あり。`ADMIN_API_KEY` は手元の確認用の値）。

```bash
cd memory-service
docker build -q --target build -t isac-memory-build .
docker run -d --name isac-memory-local -p 127.0.0.1:8231:8787 \
  -e WRANGLER_SEND_METRICS=false -e CI=1 -e SSL_CERT_FILE=/tmp/ca.pem \
  -v "$PWD/migrations:/app/migrations:ro" -v "$PWD/wrangler.toml:/app/wrangler.toml:ro" \
  isac-memory-build sh -c 'node -e "process.stdout.write(require(\"node:tls\").rootCertificates.join(\"\n\"))" > /tmp/ca.pem &&
    npx wrangler d1 migrations apply DB --local &&
    exec npx wrangler dev --ip 0.0.0.0 --port 8787 --var ADMIN_API_KEY:local-admin-key-0123456789'
curl -s http://127.0.0.1:8231/health    # "auth_required":true が出れば起動済み
```

メンバーのユーザーを作る（キーは一度だけ表示される。ID はメールアドレスの形）:

```bash
curl -s -X POST http://127.0.0.1:8231/admin/users -H 'X-API-Key: local-admin-key-0123456789' \
  -H 'Content-Type: application/json' -d '{"id":"alice@example.com","role":"member"}'
```

### 2. 管理画面を起動する

```bash
cd web
npm install --ignore-scripts && npx void prepare   # Node 26 では better-sqlite3 のビルドを避ける
# .env は git に入れない（.gitignore 済み）。SESSION_SECRET は 32 文字以上（無い・短いとログインが 500 になる）
printf 'SESSION_SECRET=%s\nMEMORY_SERVICE_URL=http://127.0.0.1:8231\n' "$(head -c 32 /dev/urandom | base64 | tr -d '=+/')" > .env
npx vite --port 5299
```

http://localhost:5299/ を開き、API キーでログインする。共有の管理者キー（`ADMIN_API_KEY`）でログインすると、
「共有の管理者キーで操作中です…」の帯が出る（自分の管理者ユーザーを作って、そのキーで使うこと）。

止めるとき: dev サーバーを Ctrl+C、`docker rm -f isac-memory-local`。

## 画面

| 経路 | 画面 |
|------|------|
| `/login` | ログイン（API キー） |
| `/` | 記憶の一覧（絞り込み・キーワード・ページ送り。絞り込みは URL に持つ） |
| `/memories/{id}` | 記憶の詳細（本文・見出し・要約・分類・出どころ・メタデータ・上書き前の版）。管理者には編集・廃止／復元・削除のボタン |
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
