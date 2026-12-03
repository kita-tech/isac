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

## 6. Cloudflare で動かす（手順は別途）

同じソースを、Docker のサーバーの代わりに Cloudflare Workers + D1 でも動かせる（`memory-service/wrangler.toml`）。
手順は別途まとめる（設計は [DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md)）。
