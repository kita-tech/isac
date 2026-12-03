# チームで Memory Service を共有する

1 台の Memory Service を複数人で使うときの手順と、共有する前に知っておくこと。
手元だけで使う（既定）なら、この文書の手順は要らない。

## 1. 先に知っておくこと

### 既定（認証なし）は「手元だけで使う」前提

- `REQUIRE_AUTH=false`（既定）では、API キーを送らない呼び出しは**すべて管理者として扱われる**。
  記憶の読み書き・削除、ユーザーの作成まで誰でもできる。
- そのため `docker-compose.yml` は `127.0.0.1:8100`（このマシン自身からだけ）で待ち受ける。
  **認証を有効にする前に、待ち受けを外に開かないこと。**
- 認証なしでは、全員の操作が `anonymous` として記録され、誰が書いた記憶か区別できない。

### 認証を有効にすると、読めるのは「全体共有・自分のチーム・メンバーのプロジェクト」の記憶

認証を有効にすると、利用者を見分け、読める・書ける範囲を分ける（詳しい表は [MEMORY_SERVICE.md](MEMORY_SERVICE.md)「ロールと権限」）。

| スコープ | 読める人 | 書ける人 |
|----------|---------|---------|
| `global`（全体共有） | **全員** | viewer 以外の全員 |
| `team` | そのチームの人 | そのチームの viewer 以外の人 |
| `project` | そのプロジェクトのメンバー | role が admin / member のメンバー |

- 期限切れの削除（`/cleanup`）と取り込み（`/import`）は管理者だけ。
- **`global` に入れた記憶は、キーを持つ全員が読み、全員の全プロジェクトの会話に注入される**。
  自動要約も、どのプロジェクトにも通じる知見は `global` に保存する。
- 2026-12 より前の版は読み取りを絞っておらず、メンバーでない利用者が他のプロジェクトの記憶を検索で読めた。
  共有のサーバーは、この版以降で動かすこと。

### 自動要約が有効な人は、会話の内容が共有される

自動要約（`auto_summary_enabled: true`。既定は無効）を有効にしたメンバーは、Claude Code での会話を AI が要約して記憶に保存する。

- 保存先はそのプロジェクト（`project` スコープ）か、どのプロジェクトにも通じる知見なら `global` スコープ。
  `global` に入った記憶は、**全員の全プロジェクトの会話に注入される**。
- 保存の前に機密情報のフィルタ（`.claude/hooks/sensitive-filter.sh`）を通す。フィルタが無い・失敗したときは保存しない
  （処理位置を進めず、次のきっかけでやり直す）。
- フィルタは**パターン照合**で、API キー・トークン・パスワード・秘密鍵・資格情報入りの URL などを伏せる。
  **顧客名・個人名・社内の固有名詞・数字など、形の決まっていない機密は伏せられない**。
  そうした話をするプロジェクトでは、自動要約を有効にしないこと。
- 自動要約は**メンバーごとに選ぶ**（各自の `~/.isac/config.yaml`）。チームで方針を決めておくこと。

## 2. サーバーを用意する（管理者が 1 回）

1. `memory-service/docker-compose.yml` の `environment` で認証を有効にする。

   ```yaml
   environment:
     - REQUIRE_AUTH=true
     - ADMIN_API_KEY=<十分に長いランダムな値>   # 例: python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
   ```

   `ADMIN_API_KEY` はリポジトリにコミットしない（`.env` などで渡す）。

2. 認証が有効になったことを確かめてから、待ち受けを開く（`ports` を `"127.0.0.1:8100:8000"` から `"8100:8000"` などに変える）。

   ```bash
   isac update   # 既存のサーバーを更新するときは先に（バックアップのフックを新しくする）
   cd memory-service && docker compose up -d --build
   curl -s http://<サーバー>:8100/health    # "auth_required": true になっていること
   ```

   社内ネットワークの外に出さない（必要なら VPN や逆プロキシの TLS の内側に置く）。

   Memory Service は Node 24 のイメージで動く（サーバーに要るのは Docker だけ）。Python 版だった頃（v2 まで）のサーバーを更新するときも
   同じコマンド（`--build` でイメージを作り直す）で、既存のデータベースはそのまま開く（初回の起動時に自動で移行する。先にバックアップを取っておくこと）。

3. バックアップを取る仕組みを用意する。`isac backup` は手元のコンテナ（`isac-memory`）を対象にするので、
   サーバーでは同じ `.claude/hooks/memory-backup.py` を cron などで動かす（`memory-service/README.md` の「バックアップと戻し方」）。

## 3. メンバーを追加する（管理者がメンバーごとに）

```bash
# ユーザーを作り、API キーを受け取る（キーはこのときだけ表示される。再発行は /admin/users/{id}/regenerate-key）
curl -X POST http://<サーバー>:8100/admin/users -H "X-API-Key: $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"id": "alice", "team_id": "my-team"}'

# 書き込むプロジェクトのメンバーにする（project_id は各リポジトリの .isac.yaml の値）
curl -X POST http://<サーバー>:8100/projects/<project_id>/members -H "X-API-Key: $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"user_id": "alice", "role": "member"}'
```

キーは本人にだけ、チャットの履歴に残らない方法で渡す。

## 4. メンバーの設定（各メンバー）

`~/.isac/config.yaml`:

```yaml
memory_service_url: http://<サーバー>:8100
memory_api_key: isac_xxxxxxxx      # 受け取ったキー
# auto_summary_enabled: true       # 自動要約を使うなら（上の「自動要約が有効な人は」を読んでから）
```

```bash
chmod 600 ~/.isac/config.yaml   # キーがあるので本人だけが読めるようにする
isac update                     # isac-curl を ~/.local/bin に置く（スキルが API キーを付けて呼ぶため）
isac init                       # 各プロジェクトで（フックと許可設定）
isac status                     # "Auth: required | API key: config.yaml" と出ること
```

環境変数 `ISAC_MEMORY_API_KEY` でも渡せる（`config.yaml` より優先）。
ISAC のフック・スキル（`isac-curl`）・自動要約・`isac` コマンドは、キーがあれば `X-API-Key` ヘッダを付けて呼ぶ（キーはコマンドラインに載せない）。

## 5. 手元の記憶をサーバーに移す（任意）

手元の記憶は `anonymous` が書いたものとして記録されている。移すときは、プロジェクトごとに `GET /export/{project_id}` で書き出し、
中身（社内の固有名詞や個人の作業メモが共有されて困らないか）を確かめてから、サーバーに `POST /import` で入れる。
`/import` は形の合わない項目（タイプ・スコープ・カテゴリが一覧に無い、など）を飛ばすので、応答の `imported` の数が、書き出したときの `count` と同じか確かめる。

## 6. Cloudflare で動かす（Workers + D1）

Docker のサーバーを用意する代わりに、同じソースを Cloudflare Workers + D1 で動かせる（設計は [DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §11）。
サーバーの面倒（OS・Docker・TLS・待ち受け）を見なくて済む代わりに、次の前提がある。

> **確かめた範囲**: この節の手順は、Cloudflare のローカル環境（`wrangler dev` と `--local` の D1）で実行して確かめた（✅ の印）。
> **本番の Cloudflare へのデプロイ（`--remote`・`wrangler deploy`）は、この手順どおりには実行していない**（⚠️ の印）。
> 初めて本番に出すときは、手順 6.2 の後に 6.5 の確認を必ず行うこと。

### 6.1 先に知っておくこと

- **有料プラン（Workers Paid。月 5 ドル）が前提**。無料プランは CPU が 1 リクエスト 10 ms までで、保存（トークン数の計算）がこれを超えて時々失敗する。
- **認証は必ず有効**になる（インターネットに公開されるため、`REQUIRE_AUTH` の設定に関わらず有効にする）。
  キーを送らない呼び出しは 401（✅）。メンバーの追加（3 章）と各自の設定（4 章）は Docker のサーバーと同じ。
- **回数制限（`RATE_LIMIT_*`）は無い**（Cloudflare 版ではアプリが数えない。Workers はリクエストをまたいでメモリの中身が残る保証が無いため）。必要なら Cloudflare 側の Rate Limiting ルールで絞る。
  `/health` は認証なしで誰でも呼べるので、URL は公開しない。
- **`isac backup` は使えない**（手元のコンテナが対象）。バックアップは 6.4 の書き出しで取る。
- データは Cloudflare のアカウントに置かれる。会社の決まりで置けるかを先に確かめること。

### 6.2 デプロイ（管理者が 1 回）

Node（20 以上）が要る。手元に無ければ、`node:24-bookworm` のコンテナの中で実行する。

```bash
cd memory-service
npm ci
npx wrangler login                       # ブラウザで Cloudflare にログインする（API トークンをファイルに置かない）
npx wrangler d1 create isac-memory       # 出力の database_id を wrangler.toml の database_id に書く
npx wrangler d1 migrations apply isac-memory --remote    # スキーマを作る（✅ --local で確認。⚠️ --remote は未確認）
npx wrangler secret put ADMIN_API_KEY    # 管理者キーを入力する（十分に長いランダムな値。wrangler.toml には書かない）
npx wrangler deploy                      # 出力に URL（https://isac-memory.<アカウント>.workers.dev）が出る（⚠️ 未確認）
```

`wrangler.toml` の `database_id` は秘密ではないが、自分のアカウントの値なので、共有のリポジトリにはコミットしない（手元だけの変更にする）。

ISAC を更新（`git pull`）したら、`npx wrangler d1 migrations apply isac-memory --remote`（増えたスキーマの変更を当てる）→ `npx wrangler deploy` の順に実行する。

### 6.3 Docker 版のデータを移す（任意）

`/export` → `/import`（5 章）は、廃止の状態・`key`・版の履歴・出どころを運ばない。丸ごと移すときは、SQLite のデータを D1 に入れる。

1. **Docker 版を v3.0.0 以降で 1 回起動しておく**（Python 版だった頃のデータベースは、起動時に検索用の列が埋まる。
   `curl -s http://localhost:8100/health` の `underived_memories` が 0 であること）。
2. バックアップを取り、データだけ（`INSERT` 文）を書き出す。スキーマは 6.2 のマイグレーションで作ってあるので、入れない。

   ```bash
   isac backup
   gunzip -c "$(ls -t ~/.isac/backups/memory-*.db.gz | head -1)" > /tmp/isac-move.db
   python3 - <<'PY'
   import sqlite3
   skip = ('INSERT INTO "schema_migrations"', 'INSERT INTO "sqlite_sequence"')   # D1 は当てたマイグレーションを別の表で持つ
   rows = [s for s in sqlite3.connect("/tmp/isac-move.db").iterdump() if s.startswith("INSERT INTO") and not s.startswith(skip)]
   open("/tmp/isac-move.sql", "w", encoding="utf-8").write("\n".join(rows) + "\n")
   print(len(rows), "文")
   PY
   ```

3. 空の D1（6.2 でマイグレーションを当てた直後）に入れる。

   ```bash
   cd memory-service && npx wrangler d1 execute isac-memory --remote --file /tmp/isac-move.sql
   rm /tmp/isac-move.db /tmp/isac-move.sql      # 記憶と API キーのハッシュが入っているので、残さない
   ```

   ✅ `--local` の D1 で確認: 記憶 34 件（`key` の上書き・置き換え・廃止・書き換えの履歴・要確認の印を含む）と利用者・チーム・メンバー・監査ログを移し、
   検索・書き出し・統計・履歴など 38 個の問い合わせの応答が、元の Docker 版と一致した。利用者の API キーも、そのまま使える（ハッシュごと移る）。
   ⚠️ `--remote` では未確認。⚠️ 件数の多いデータベース（数千件以上）では試していない（D1 の 1 回の取り込みの大きさの上限に当たる可能性がある）。

4. 移した後、各メンバーの `memory_service_url` を Cloudflare の URL に変える（4 章）。Docker 版に書き込みが続くと、移した後の分は運ばれない。
   先に Docker 版を止めるか、全員の切り替えを同時に行う。

### 6.4 バックアップと戻し方

D1 には Time Travel（過去の時点に戻す機能）があるが、Cloudflare のアカウントの外に写しが残らない。**定期的に書き出して、手元に残す**（週 1 回が目安）。

```bash
cd memory-service
npx wrangler d1 export isac-memory --remote --output ~/isac-d1-$(date +%Y%m%d).sql    # スキーマとデータの両方が入る
chmod 600 ~/isac-d1-*.sql
```

戻すときは、**新しい空の D1**（`wrangler d1 create` したままで、マイグレーションを当てていないもの）に入れる。

```bash
npx wrangler d1 execute <新しい DB の名前> --remote --file ~/isac-d1-YYYYmmdd.sql
# wrangler.toml の database_name と database_id を新しい DB に変えて、npx wrangler deploy
```

✅ `--local` で確認: 書き出したファイルを空の D1 に入れると、38 個の問い合わせの応答が元と一致し、その後の保存もできた
（当てたマイグレーションの記録も一緒に戻るので、`migrations apply` は「当てるものが無い」になる）。⚠️ `--remote` では未確認。

### 6.5 デプロイした後の確認

```bash
URL=https://isac-memory.<アカウント>.workers.dev
curl -s "$URL/health"                                         # "auth_required": true、"underived_memories": 0
curl -s -o /dev/null -w '%{http_code}\n' "$URL/search?query=x"   # 401（キーなしでは読めない）
```

続けて、3 章の手順（`http://<サーバー>:8100` を `$URL` に読み替える）で利用者を作り、そのキーで保存と検索ができることを確かめる。
保存が時々失敗する（CPU の上限を超えた、というエラーになる）なら、無料プランのまま動いていないかを確かめる。

### 6.6 Docker のサーバーとの違い

| 項目 | Docker | Cloudflare |
|------|--------|-----------|
| 費用 | サーバー代 | Workers Paid（月 5 ドル〜） |
| 認証 | 設定で有効にする | 常に有効 |
| 回数制限 | アプリが数える（`RATE_LIMIT_*`） | Cloudflare 側のルールで |
| バックアップ | `isac backup`（サーバーでは cron） | `wrangler d1 export` を定期的に |
| `/health` の `uptime_seconds` | 起動からの秒数 | 意味を持たない（実行環境が入れ替わるたびに 0 に戻る） |
| スキーマの更新 | 起動時に自動 | `wrangler d1 migrations apply` を手で |
