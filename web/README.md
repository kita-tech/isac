# ISAC 管理画面（web/）

Memory Service の記憶・ユーザーをブラウザで見る・管理する画面。Void 1.13.1（React）+ Tailwind CSS + shadcn/ui。
画面は Memory Service を中継（`/api/m/*`）ごしにだけ呼ぶ。API キーは暗号化した HttpOnly のクッキーに入り、ブラウザの JavaScript からは読めない。
管理画面は D1 を持たず、読める範囲・権限は判定しない（Memory Service の 401・403・404 をそのまま出す）。

> テスト・本番へのデプロイの手順は Task 11 で足す。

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

メンバーのユーザーを作る（キーは一度だけ表示される）:

```bash
curl -s -X POST http://127.0.0.1:8231/admin/users -H 'X-API-Key: local-admin-key-0123456789' \
  -H 'Content-Type: application/json' -d '{"id":"alice","role":"member"}'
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
| `/memories/{id}` | 記憶の詳細（本文・要約・分類・出どころ・メタデータ・上書き前の版）。管理者には編集・廃止／復元・削除のボタン |
| `/admin/memories/new` | 記憶の作成（管理者。カテゴリは `/categories` から選ぶ、タグは必須） |
| `/admin/memories/{id}/edit` | 記憶の編集（管理者。本文・要約・カテゴリ・タグ・重要度。スコープ・種類は変えられない） |
| `/admin/users` | ユーザー（管理者）: 一覧・作成（キーを一度だけ表示）・編集・削除・キーの再発行・プロジェクトのメンバーにする／外す |
| `/admin/transfer` | エクスポート・インポート（管理者）。インポートは 200 件ずつ送り、途中で失敗したら同じファイルをもう一度取り込めば続きから入る |

管理者の画面とメニューは、全体の管理者（ログインしたときの `GET /me` の `is_admin`）だけに出す。管理者でない人が URL を直接開くと「権限がありません」。
ログインの後に降格された人は、操作したときに Memory Service の 403 がそのまま文で出る。
自分の行にはキーの再発行・削除を出さない（再発行すると今のセッションがすぐ切れ、削除は Memory Service が断るため）。
新しいキーは画面の状態にだけ置き、ダイアログを閉じると消える（保存しない・URL に載せない）。

## API（画面のサーバー側）

| 経路 | 中身 |
|------|------|
| `POST /api/login` | 本文 `{ apiKey }`。`GET /me` が 200 ならクッキー `isac_session` と `{ userId, isAdmin, isSharedAdminKey }`、401 なら 401 |
| `POST /api/logout` | クッキーを消す |
| `GET /api/session` | `{ userId, isAdmin, isSharedAdminKey }` か 401 |
| `/api/m/*` | Memory Service への中継（許す経路は `server/proxy.ts`） |

POST は Origin が自分と同じときだけ受け付ける。

## ファイル

- `routes/api/` — API の経路（中身は `server/` の関数を呼ぶだけ）
- `server/` — セッション（AES-GCM）・中継・ログインの本体と Vitest のテスト
- `pages/` — 画面。`src/components/ui/` は shadcn/ui の部品（ソースをこのリポジトリに置く。`components.json`）
- `src/lib/` — 画面から使う関数（API の呼び出し・絞り込みと URL・記憶の入力欄・取り込むファイルの読み込みと分割）とテスト

## テスト

```bash
npx vitest run && npx tsc --noEmit
```
