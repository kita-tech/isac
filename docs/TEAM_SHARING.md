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

### 記憶の使われ方が記録される

Claude が記憶を場面で引いた発言ごとに、どの場面を選び、どの記憶が合い、読み、使ったかが、サーバーに 90 日残る
（2026-12-10 から。2026-12-11 に、プロンプトと記憶の両方に出てきた語を残すのをやめ、選んだ場面と合った場面に変えた。プロンプト・返答・作業内容の本文は残さない。[MEMORY_SERVICE.md](MEMORY_SERVICE.md)「記憶の使われ方の記録と集計」）。
メンバーが見られるのはプロジェクトの合計だけで、誰の発言かは出ない（データベースを直接見られる管理者には分かる）。
送りたくない人は、環境変数 `ISAC_SKIP_USAGE_SEND=1` を設定する。

### 試行中の v1 の送信を止める

[非常停止と復帰の手順](../README.md#v1-の非常停止と復帰)を、対象端末で設定ディレクトリごとに実行します。チーム全体の通信は止まりません。従来の会話・単発 CLI・起動済みの要約処理は別に確認してください。復帰後は新しい会話を始めます。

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

   サーバーを見出し（`headline`）を必須にした版（2026-12-07）以降に更新したら、メンバーも手元の ISAC を更新する（ISAC のリポジトリで `git pull` してから `isac update`。スキル・フックが見出しを送るようになる）
   （古いままだと、見出しを送らない保存が 422 で断られる）。既存の記憶への見出しの付け方は [MEMORY_SERVICE.md](MEMORY_SERVICE.md) の「既存の記憶に見出しを付ける」。

   記憶を場面で引く形（2026-12-11。`POST /context/{project_id}/find`・場面の欄 `scenes`）にするときは、**サーバーを先に更新してから**、メンバーが `isac update` する
   （新しいフックは `find` を呼ぶので、古いサーバーでは見出しが出ない。`find` が失敗しても作業は止まらず、記憶が出ないだけ）。
   すでに `isac init` を流した（索引の用意をした）プロジェクトは、流し直さなくてよい（Stop のフックと許可は今までと同じ）。既存の記憶への場面の付け方は [MEMORY_SERVICE.md](MEMORY_SERVICE.md) の「既存の記憶に場面を付ける」。

   Memory Service は Node 24 のイメージで動く（サーバーに要るのは Docker だけ）。Python 版だった頃（v2 まで）のサーバーを更新するときも
   同じコマンド（`--build` でイメージを作り直す）で、既存のデータベースはそのまま開く（初回の起動時に自動で移行する。先にバックアップを取っておくこと）。

3. バックアップを取る仕組みを用意する。`isac backup` は手元のコンテナ（`isac-memory`）を対象にするので、
   サーバーでは同じ `.claude/hooks/memory-backup.py` を cron などで動かす（`memory-service/README.md` の「バックアップと戻し方」）。

## 3. メンバーを追加する（管理者がメンバーごとに）

```bash
# ユーザーを作り、API キーを受け取る（キーはこのときだけ表示される。再発行は /admin/users/{id}/regenerate-key）
# ID はメールアドレスの形（小文字にそろえて保存する）
curl -X POST http://<サーバー>:8100/admin/users -H "X-API-Key: $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"id": "alice@example.com", "team_id": "my-team"}'

# 書き込むプロジェクトのメンバーにする（project_id は各リポジトリの .isac.yaml の値）
curl -X POST http://<サーバー>:8100/projects/<project_id>/members -H "X-API-Key: $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"user_id": "alice@example.com", "role": "member"}'
```

ユーザーの ID はメールアドレスの形にする（2026-12-05 から。後でメールの疎通確認を入れるための準備）。メールアドレスの形でなければ 422 で断られる。
それより前に作った、メールアドレスの形でない ID のユーザーは、そのまま使える（ID を変える方法は無い）。

キーは本人にだけ、チャットの履歴に残らない方法で渡す。

**画面でもメンバーを足せる**: 管理画面（`web/`。Cloudflare へのデプロイは 6.7、手元での起動は [web/README.md](../web/README.md)）に、
全体の管理者のキーでログインすると、「ユーザー」の画面で、ユーザーの作成（キーはそのときだけ表示される）・キーの再発行・削除と、
プロジェクトのメンバーにする／外す操作ができる。上の `curl` と同じ API を呼ぶ。共有の管理者キー（`ADMIN_API_KEY`）でログインすると、
「監査ログに個人が残らない」という帯が出るので、まず自分の管理者ユーザーを作り、以後はそのキーで操作する。

## 4. メンバーの設定（各メンバー）

`~/.isac/config.yaml`:

```yaml
memory_service_url: http://<サーバー>:8100
memory_api_key: isac_xxxxxxxx      # 受け取ったキー
# auto_summary_enabled: true       # 自動要約を使うなら（上の「自動要約が有効な人は」を読んでから）
```

```bash
chmod 600 ~/.isac/config.yaml   # キーがあるので本人だけが読めるようにする
isac update                     # isac-curl と isac-memory-url を ~/.local/bin に置く（スキルが config.yaml の URL に API キーを付けて呼ぶため）
isac init                       # 各プロジェクトで（フックと許可設定）
isac status                     # "Auth: required | API key: config.yaml" と出ること
```

環境変数 `ISAC_MEMORY_API_KEY` でも渡せる（`config.yaml` より優先）。URL も環境変数 `MEMORY_SERVICE_URL` が優先するが、普段は要らない
（フック・スキル（`isac-memory-url`）・サブエージェント・自動要約・`isac` コマンドは、どれも `config.yaml` の `memory_service_url` を読む。
接続先を変えるときは `config.yaml` を書き換えるだけでよい（呼ぶたびに読むので、セッションの開き直しは要らない。環境変数で渡すときだけ、開き直しが要る）。
ISAC のフック・スキル（`isac-curl`）・自動要約・`isac` コマンドは、キーがあれば `X-API-Key` ヘッダを付けて呼ぶ（キーはコマンドラインに載せない）。

### 共有環境と v1 の限定試行を分ける

[3F の試行](../scripts/trial-p03f/README.md)にはチームの URL・API キー・記憶を使わない。専用の一時 HOME と試験用の受け口を使い、信頼するかどうかは参加者本人が専用プロジェクトで判断する。試行用の許可・確認記録・信頼の設定をリポジトリや他のメンバーに配らない。通常の `isac init` の許可と既定の legacy は変わらない。

## 5. 手元の記憶をサーバーに移す（任意）

手元の記憶は `anonymous` が書いたものとして記録されている（todo の一覧は、API キーのユーザーが作ったか `owner` のものだけを出すので、
`metadata.owner` が API キーのユーザーの ID と違う todo は、移した後の一覧に出ない。自分のキーで作り直す）。移すときは、プロジェクトごとに `GET /export/{project_id}` で書き出し、
中身（社内の固有名詞や個人の作業メモが共有されて困らないか）を確かめてから、サーバーに `POST /import` で入れる。
`GET /export` は**廃止済み・期限切れ・暫定（provisional）の記憶を含めない**（置き換え済みの古い記憶を移さない・期限切れの記憶が取り込み先で今日から生き返らない・
書いたセッションでしか使われない暫定の記憶が、取り込み先で確定の記憶として全員の会話に注入されないようにするため。廃止の状態を含めて丸ごと移すなら 6.3 の方法）。
`/import` は形の合わない項目（タイプ・スコープ・カテゴリが一覧に無い、など）を飛ばすので、応答の `imported` の数が、書き出したときの `count` と同じか確かめる。
`/import` は書き出した ID・作成者のまま、同じ ID の記憶を**上書き**する（移し先が空のときの使い方）。移し先に記憶が既にあるプロジェクトへ足すときは、
上書きしない `POST /projects/{project_id}/import`（新しい ID の記憶として取り込む。同じファイルを 2 回入れても増えない。元の ID の無い項目は入れない。管理画面もこちらを使う）を使う。
本文が上限（10,000 文字。以前は 65,536 文字）を超える記憶と、要約・タグ・メタデータなどが上限（[MEMORY_SERVICE.md](MEMORY_SERVICE.md) の「項目の長さの上限」）を超える記憶も入らない。その ID は応答の `skipped_too_long` に出るので、元の側で短くするか分けてから入れ直す。
見出し（`headline`。2026-12-07 から todo 以外の保存で必須）が無い記憶は、無いまま入る。不正な見出しは見出しだけを落として記憶は入り、その ID は応答の `headline_dropped` に出る。
入れた後に、見出しの無い記憶へ `scripts/backfill-headlines.py` で見出しを付ける（`isac backup` → `plan` → 案を人が確かめる → `apply`。手順は [MEMORY_SERVICE.md](MEMORY_SERVICE.md) の「既存の記憶に見出しを付ける」）。

## 6. Cloudflare で動かす（Workers + D1）

Docker のサーバーを用意する代わりに、同じソースを Cloudflare Workers + D1 で動かせる（設計は [DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §11）。
サーバーの面倒（OS・Docker・TLS・待ち受け）を見なくて済む代わりに、次の前提がある。

> **確かめた範囲**: この節の手順は、Cloudflare のローカル環境（`wrangler dev` と `--local` の D1）で実行して確かめた（✅ の印）。
> 6.2 のデプロイ（`wrangler login`・`d1 create`・`d1 migrations apply --remote`・`secret put`・`deploy`）と 6.5 の確認は、本番の Cloudflare でも実行した（2026-12-05）。
> 6.4 の書き出しと戻しも、本番の D1 を書き出して別の空の D1 に戻して確かめた（2026-12-05。[DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §22.1）。
> 6.3 の移行（`export-for-d1.py` の出力を `--remote` に入れる）は、本番では実行していない（⚠️ の印）。

**順序**: 6.2（デプロイ）→ 6.3（Docker 版のデータを移す。移すなら）→ 6.5（確認）→ メンバーの切り替え。管理画面（6.7）を使うなら、その後に。
データを移すなら、**6.5 の確認より先に移す**（確認で利用者や記憶を作ると、D1 が空でなくなり、取り込みが ID の重なりで失敗する）。

### 6.1 先に知っておくこと

- **有料プラン（Workers Paid。月 5 ドル）が前提**。無料プランは CPU が 1 リクエスト 10 ms までで、保存（トークン数の計算）がこれを超えて時々失敗する。
- **認証は必ず有効**になる（インターネットに公開されるため、`REQUIRE_AUTH` の設定に関わらず有効にする）。
  キーを送らない呼び出しは 401（✅）。メンバーの追加（3 章）と各自の設定（4 章）は Docker のサーバーと同じ。
  **本番では `ALLOW_NO_AUTH` を設定しないこと**（手元の `wrangler dev` 用。`true` にすると、キーなしの呼び出しがすべて管理者になる）。
- **回数制限（`RATE_LIMIT_*`）は無い**（Cloudflare 版ではアプリが数えない。Workers はリクエストをまたいでメモリの中身が残る保証が無いため）。
  誤ったキーでの試行も数を制限しないので、`ADMIN_API_KEY` は十分に長いランダムな値にし、必要なら Cloudflare 側の Rate Limiting ルールで絞る。
  `/health` は認証なしで誰でも呼べるので、URL は公開しない。
- **`isac backup` は使えない**（手元のコンテナが対象）。バックアップは 6.4 の書き出しで取る。
- データは Cloudflare のアカウントに置かれる。会社の決まりで置けるかを先に確かめること。
- **Python の既定の名乗り（User-Agent `Python-urllib/…`）の要求は、Cloudflare がボットとして 403（本文 `error code: 1010`）で断る**
  （✅ 2026-12-07 に本番で確認。`curl` の既定の名乗りや独自の名乗りは通る）。ISAC の Python（自動要約のワーカー・`scripts/` の `http_json`・
  `measure-cloudflare.py`）は独自の名乗りを付けている。Python で Memory Service を呼ぶものを足すときは、`User-Agent` ヘッダを必ず付ける
  （付け忘れると、Docker 版では動いて Cloudflare 版でだけ失敗する）。

### 6.2 デプロイ（管理者が 1 回）

**Node 22.12 以上**が要る（wrangler が求める。それより古いと `npx wrangler` が起動時に止まる）。

設定は、git で管理しない写し（`wrangler.prod.toml`。`.gitignore` 済み）に書く。リポジトリの `wrangler.toml` を書き換えると、
更新（`git pull`）のときにぶつかり、誤ってコミットもしやすい。以下、wrangler のコマンドにはすべて `-c wrangler.prod.toml` を付け、
データベースは binding の名前（`DB`）で指す（✅ `--local` で確認。データベースを作り直して名前が変わっても、同じコマンドが使える）。

```bash
cd memory-service
npm ci
cp wrangler.toml wrangler.prod.toml
npx wrangler login                       # ブラウザで Cloudflare にログインする（下の注）
npx wrangler d1 create isac-memory       # 出力の database_id を wrangler.prod.toml の database_id に書く
npx wrangler -c wrangler.prod.toml d1 migrations apply DB --remote    # スキーマを作る（✅ 本番で確認）
npx wrangler -c wrangler.prod.toml secret put ADMIN_API_KEY           # 管理者キーを入力する（十分に長いランダムな値。ファイルには書かない。6.8 の自動デプロイを使うなら、GitHub に入れた値でデプロイのたびに入る）
npx wrangler -c wrangler.prod.toml deploy                             # 出力に URL（https://isac-memory.<アカウント>.workers.dev）が出る（✅ 本番で確認）
```

- `deploy` は「`workers_dev` が無いので workers.dev の URL を有効にする」「`preview_urls` が無いのでプレビュー用の URL も有効にする」と警告する。
  workers.dev の URL は使うのでそのままでよい。バージョンごとのプレビュー用の URL（認証は同じく要る）が要らなければ、`wrangler.prod.toml` に `preview_urls = false` を書く。
- `wrangler login` は OAuth でログインし、その認証情報を自分のホームディレクトリの設定ファイルに保存する（共用のマシンでは使わない。
  終わったら `npx wrangler logout` で消せる）。長く有効な API トークンを自分で作ってファイルに置くことはしない
  （タグでの自動デプロイ（6.8）を使うときだけ、権限を絞った API トークンを作り、GitHub の Secrets にだけ置く）。
- コンテナや SSH の先で実行するときは、ブラウザから `localhost:8976` に戻れないので `npx wrangler login --device` を使う
  （✅ オプションがあることは確認。⚠️ ログインそのものは未確認）。
- ISAC を更新（`git pull`）したら、`wrangler.toml` の変更（`compatibility_date` など）を `wrangler.prod.toml` に写し、
  `npx wrangler -c wrangler.prod.toml d1 migrations apply DB --remote`（増えたスキーマの変更を当てる）→ `npx wrangler -c wrangler.prod.toml deploy` の順に実行する。
  6.8 の自動デプロイを用意したら、この手順の代わりにタグを打てばよい。

### 6.3 Docker 版のデータを移す（任意）

`/export` → `/import`（5 章）は、廃止済みの記憶そのもの・`key`・版の履歴・出どころを運ばない。丸ごと移すときは、SQLite のデータを D1 に入れる。
**入れる先は、6.2 でマイグレーションを当てたままの空の D1**（利用者や記憶が 1 件でもあると、ID の重なりで失敗する）。

1. **Docker 版を v3.0.0 以降で起動しておく**（Python 版だった頃のデータベースは、起動時に検索用の列が埋まる。D1 では起動時の埋め直しが無い）。
2. メンバーに書き込みを止めてもらい、**Docker 版が動いている間に**バックアップを取る（止めた後だと `isac backup` は「skip」と出して何も取らず、
   古いバックアップを移すことになる）。出力が `ok: memory-....db.gz` であることを確かめ、**そのファイル**からデータだけの SQL を作る。

   ```bash
   umask 077                                   # 記憶と API キーのハッシュが入るので、本人だけが読めるように作る
   WORK=$(mktemp -d)
   isac backup                                 # → "ok: memory-YYYYmmdd-HHMMSS.db.gz（記憶 N 件 …）" と出ること
   gunzip -c ~/.isac/backups/memory-YYYYmmdd-HHMMSS.db.gz > "$WORK/move.db"     # 上で出たファイル名
   python3 scripts/export-for-d1.py "$WORK/move.db" "$WORK/move.sql"            # → "ok: N 文を … に書き出した"
   ```

   `scripts/export-for-d1.py` は、列名つきの `INSERT` 文だけを書き出す（スキーマは 6.2 で作ってある。記憶の使われ方の記録（`usage_*` の表）は移さない。90 日で消える、捨ててよい記録のため）。次のときは書き出さずに理由を出す。
   - 検索用の列が埋まっていない記憶がある（手順 1 をやり直す）
   - D1 の SQL 文 1 つの大きさの上限（99,999 バイトまで）を超える文がある（本文がとても長い記憶。日本語でおよそ 1.6 万字を超えるもの。
     本文の上限が 65,536 文字だった頃に保存したものが当たる。今の上限は 10,000 文字で、この大きさに収まる）。
     どの表のどの行かが出る（例: `103000 バイト: memories id='dbdc0103'`）ので、その記憶を先に Docker 版で短くする（`PATCH`）か削除し、
     バックアップから取り直す。廃止（deprecate）では行が残るので解消しない。短くしても、書き換える前の版（`memory_revisions` の行）が
     上限を超えるなら、その記憶ごと削除する。
     ✅ `--local` の D1 で確認: 99,999 バイトの文は通り、100,000 バイトの文は `statement too long: SQLITE_TOOBIG` で断られる。
     1 文でも超えると取り込み全体が止まり、1 行も入らない。✅ `--remote`（本物の D1）では 100,000 バイトまで通り、100,001 バイトから断られる
     （2026-12-05。手元より 1 バイト緩いので、スクリプトの上限はそのままでどちらにも入る）。1 文でも超えると全体が止まるのは同じ

   文字列の中の NUL 文字（U+0000）は、除いて書き出す（以前の版の `PATCH` で入った行がありうる。D1 に入ると、D1 の書き出しを戻せなくなる）。
   除いた行があれば `注意: NUL 文字（U+0000）を N 行から除いて書き出した` と、どの表のどの行かが出る（元のデータベースは変えない）。
   除いた結果、ほかの行と主キーか一意の索引（同じ key の有効な記憶など）が重なって D1 に入らなくなるときは、書き出さずに、
   入らない行と NUL を含む行（元のデータベースでの rowid つき）を知らせる。JSON の列（メタデータ・タグ・監査ログ）の中に
   エスケープ（`\u0000`）で書かれた NUL は、そのままにする（D1 の書き出しは壊さない）。
   ✅ 確認（2026-12-04）: 以前のスクリプトは、NUL より後ろの文字を黙って落としていた（SQLite の `quote()` が NUL の所で文字列を切る。
   `前<NUL>後` が `'前'` になった）。今は NUL だけを除き、前後の文字は残る。

3. D1 に入れ、成功したら作業用のファイルを消す。

   ```bash
   (cd memory-service && npx wrangler -c wrangler.prod.toml d1 execute DB --remote --file "$WORK/move.sql") && rm -r "$WORK"
   ```

   ✅ `--local` の D1 で確認: 記憶 34 件（`key` の上書き・置き換え・廃止・書き換えの履歴・要確認の印を含む）と利用者・チーム・メンバー・監査ログを移し、
   検索・書き出し・統計・履歴など 38 個の問い合わせのうち 37 個の応答が元の Docker 版と一致した（残りの 1 個は利用者の「最後に使った時刻」で、
   確認の呼び出しそのもので変わる値）。利用者の API キーも、そのまま使える（ハッシュごと移る）。空でない D1 に入れると失敗することも確認した。
   ✅ 件数の多いデータベースも `--local` の D1 で確認（2026-12-04）: 記憶 5,203 件・監査ログ 1,023 件・書き換えの履歴 459 件など
   6,740 文（8.9 MB。最長の文は 97,000 バイト）が 6 秒で入り、表ごとの行数が元と一致し、検索・注入・統計・書き出し・履歴など
   210 個の問い合わせの応答がすべて元の Docker 版と一致した。
   ⚠️ `export-for-d1.py` の出力を `--remote` に入れてはいない。同じ経路（`d1 execute --remote --file`）で、`d1 export` の出力 9.4 MB（5,959 文。最長の文は 95,498 バイト）が
   5 秒で入ることは確かめた（2026-12-05。[DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §22.1）。

4. 6.5 の確認の後、各メンバーの `memory_service_url` を Cloudflare の URL に変える（4 章）。切り替えが済むまで Docker 版への書き込みは止めたままにする
   （バックアップの後に Docker 版に書かれた分は、運ばれない）。

### 6.4 バックアップと戻し方

D1 には Time Travel（過去の時点に戻す機能）があるが、Cloudflare のアカウントの外に写しが残らない。**定期的に書き出して、手元に残す**（週 1 回が目安）。

```bash
cd memory-service
(umask 077 && npx wrangler -c wrangler.prod.toml d1 export DB --remote --output ~/isac-d1-$(date +%Y%m%d).sql)    # スキーマとデータの両方が入る
```

戻すときは、**新しい空の D1**（作ったままで、マイグレーションを当てていないもの）に入れる。

```bash
npx wrangler d1 create isac-memory-restored      # 名前は、今あるものと重ならなければ何でもよい
# wrangler.prod.toml の database_name と database_id を、新しいデータベースのものに書き換える
npx wrangler -c wrangler.prod.toml d1 execute DB --remote --file ~/isac-d1-YYYYmmdd.sql
npx wrangler -c wrangler.prod.toml deploy
```

✅ `--local` で確認: 書き出したファイルを、名前と ID を変えた空の D1 に入れると、38 個の問い合わせのうち 37 個の応答が元と一致し
（残りは上と同じ「最後に使った時刻」）、当てたマイグレーションの記録も一緒に戻る（`migrations apply` は「当てるものが無い」になる）。
コマンドはデータベースを binding（`DB`）で指しているので、戻した後も 6.2・6.4 のコマンドはそのまま使える。
✅ `--remote` でも確認（2026-12-05）: 本番の D1 の書き出しを、新しい空の D1 に `execute --remote --file` で入れると、表ごとの行数が一致し、
その D1 を書き出し直したファイルは元と 1 バイトも違わなかった。どの項目も上限まで使った記憶がある D1（最長の文 95,498 バイト）でも同じ
（[DESIGN_memory_service_ts.md](DESIGN_memory_service_ts.md) §22.1）。

> ⚠️ **99,999 バイトを超える文があると、書き出したファイルを戻せない**（✅ `--local` で確認、2026-12-04）。`d1 execute --file` は
> `statement too long: SQLITE_TOOBIG` で全体を断って 1 行も戻さない。本文の上限（10,000 文字）は、1 つの記憶がこの大きさに収まるように
> 決めてあり、要約・タグ・メタデータなどのほかの項目にも上限がある（[MEMORY_SERVICE.md](MEMORY_SERVICE.md) の「項目の長さの上限」）。
> どの項目も上限まで使った記憶がある D1 の書き出しが戻ることを確かめた（✅ `--local`。最長の文は、場面（`scenes`）を足した後の 2026-12-11 で 95,913 バイト）。それでも超えるのは、
> これらの上限が無かった頃（2026-12-04 より前の版）に保存した、本文が長い記憶や、要約・メタデータ・タグがとても大きい記憶。
> 同じ頃に `PATCH` で NUL 文字（U+0000）を含む本文を書いた記憶があるときも、書き出したファイルを戻せない
> （`unrecognized token` で止まる。今の版は NUL を書き込みで除き、Docker 版から移すときも `export-for-d1.py` が除くので、
> 当たるのは 2026-12-04 より前の版を D1 で動かしていた場合のはず。⚠️ `export-for-d1.py` が NUL を除いた出力を D1 に入れて、
> その書き出しを戻す所までは確かめていない。`PATCH` で書き直しても、書き換える前の版が `memory_revisions` に
> NUL つきで残るので、その記憶を削除して保存し直してから、書き出し直す。⚠️ この直し方は実行して確かめていない）。
> 書き出した後に、長すぎる行が無いかを確かめておく（何も出なければよい。バイト数で数えるために `LC_ALL=C` を付ける。
> `d1 export` は 1 つの文を 1 行に書く。本文の改行は `replace(..., '\n', char(10))` の形になり、行は分かれない。✅ `--local` で確認）:
>
> ```bash
> LC_ALL=C awk 'length($0) > 99999 { print NR "行目: " length($0) " バイト" }' ~/isac-d1-YYYYmmdd.sql
> ```
>
> 出た場合は、その記憶を削除してから書き出し直す（短くしても、書き換える前の版が `memory_revisions` の行として残り、それが上限を超えることがある）。
> 戻す段になって気づいた場合は、ファイルからその行を除いて戻す（その記憶は失われる。同じ記憶の `memory_revisions`・`memory_feedback` の行は
> 親の無いまま残るので、ID で探して一緒に除く）。⚠️ 行を除いて戻す所は実行していない。本番（`--remote`）の上限は 100,000 バイトで、手元（99,999 バイト）より 1 バイト緩い（✅ 2026-12-05 に確認）。上の `awk` の 99,999 はそのままでよい。

### 6.5 デプロイした後の確認

```bash
URL=https://isac-memory.<アカウント>.workers.dev
curl -s "$URL/health"                                         # "auth_required": true、"underived_memories": 0
curl -s -o /dev/null -w '%{http_code}\n' "$URL/search?query=x"   # 401（キーなしでは読めない）
```

続けて、データを移したなら、移した利用者のキーで検索ができることを確かめる。移していないなら、3 章の手順（`http://<サーバー>:8100` を `$URL` に読み替える）で
利用者を作り、そのキーで保存と検索ができることを確かめる。
保存が時々失敗する（CPU の上限を超えた、というエラーになる）なら、無料プランのまま動いていないかを確かめる。

### 6.6 Docker のサーバーとの違い

| 項目 | Docker | Cloudflare |
|------|--------|-----------|
| 費用 | サーバー代 | Workers Paid（月 5 ドル〜） |
| 認証 | 設定で有効にする | 常に有効 |
| 回数制限 | アプリが数える（`RATE_LIMIT_*`） | Cloudflare 側のルールで |
| バックアップ | `isac backup`（サーバーでは cron） | `wrangler d1 export` を定期的に |
| `/health` の `uptime_seconds` | 起動からの秒数 | 意味を持たない（実行環境が入れ替わるたびに 0 に戻る） |
| スキーマの更新 | 起動時に自動 | `wrangler d1 migrations apply` を手で（6.8 の自動デプロイなら、タグを打つと当たる） |
| 管理画面（`web/`） | 無い（`curl` で API を呼ぶ） | 6.7 でデプロイして使える |

### 6.7 管理画面をデプロイする（任意）

記憶・ユーザーをブラウザで見る・管理する画面（`web/`。Void（React）のアプリで、Cloudflare Workers で動く）。画面は Memory Service の API を、
ログインした本人の API キーで呼ぶだけで、D1 を持たず、読める範囲・権限は Memory Service が決める（キーは暗号化した HttpOnly のクッキーに入り、
ブラウザの JavaScript からは読めない）。画面と手元での起動は [web/README.md](../web/README.md)。

> ✅ **本番の Cloudflare で確かめた（2026-12-05、WSL）**: 下の手順で、6.2 と同じアカウントにデプロイし、管理画面から Memory Service に届くこと
> （でたらめなキーのログインが「API キーが正しくありません」になる）まで確かめた。

**Memory Service と同じ Cloudflare のアカウント**に、6.2 の後でデプロイする。**Node 24.22 以上か 26.12 以上**が要る（Void が求める）。
ビルドは Void（vite）で行い、デプロイと secret は 6.2 でログイン済みの wrangler で行う。

```bash
cd web
npm ci --ignore-scripts && npx void prepare   # Node 26 では better-sqlite3 のビルドを避けるため --ignore-scripts
npx vite build                                # dist/ssr/wrangler.json（Worker の設定。名前は isac-web）と dist/client（画面のファイル）ができる
W=../memory-service/node_modules/.bin/wrangler   # 6.2 で使った wrangler（ログイン済み）
$W deploy -c dist/ssr/wrangler.json           # 出力に管理画面の URL（https://isac-web.<アカウント>.workers.dev）が出る
openssl rand -base64 48 | tr -d '\n' | $W secret put SESSION_SECRET --name isac-web   # クッキーを暗号化する鍵（値は控えなくてよい）
$W secret put MEMORY_SERVICE_URL --name isac-web   # 6.2 で出た Memory Service の URL（https://isac-memory.<アカウント>.workers.dev）
```

- secret は入れたときから効く（デプロイし直さなくてよい）。更新（`git pull`）の後は、`npx vite build` と `$W deploy -c dist/ssr/wrangler.json` だけを流す。
  6.8 の自動デプロイを用意したら、更新はタグを打つだけでよい。secret も GitHub に入れた値でデプロイのたびに入るので、上の `secret put` は要らない。
- Void の `npx void connect` / `npx void deploy` は、WSL では使えなかった（Void がログイン情報を OS の keyring に置こうとし、
  `secret-tool` と keyring のサービスが無いと止まる。keyring を使わない設定は無い）。そのため wrangler で出す。
- 管理画面は互換フラグ `global_fetch_strictly_public` を付けてデプロイする（`web/void.config.ts` に書いてあり、ビルドの出力に入る）。
  無いと、同じアカウントの `*.workers.dev`（Memory Service）への fetch に Cloudflare が 404（error 1042）を返し、
  ログインが 502（「Memory Service から想定外の応答がありました」）になる（✅ 本番で確認）。
- 手で `secret put` するときは、`SESSION_SECRET` を設定し忘れてもデプロイは止まらない（ログインが 500 になる）。デプロイの後に必ずログインを試す。
  6.8 の自動デプロイは、値が無い・32 文字未満なら何も変えずに止まる。値を変えると全員のセッションが切れる。
- `MEMORY_SERVICE_URL` の代わりに Service Binding（Worker の間で直接呼ぶ）も使える。設定は [web/README.md](../web/README.md) の「本番へのデプロイ」
  （⚠️ 本番でも、手元の dev でも届くことを確かめていない）。
- 管理者の画面（記憶の作成・編集・削除、ユーザー、エクスポートとインポート）は、全体の管理者にだけ出る。メンバーは、自分が読める記憶の一覧と詳細だけを見られる。
- ログインの試行回数は数えない（Memory Service の Cloudflare 版と同じ）。URL を社内の人だけに絞るなら、Cloudflare Access などを前に置く（⚠️ 未確認）。
- 確認: 管理画面の URL を開いてログイン画面が出る → 自分の管理者ユーザーのキーでログインして、一覧とナビ（ユーザー・エクスポートとインポート）が出る →
  メンバーのキーでログインして、メンバーのプロジェクトの記憶だけが出る。

### 6.8 タグを打ったら自動でデプロイする（任意）

6.2・6.7 を手で 1 回済ませた後は、`v` で始まるタグを GitHub に push すると、GitHub Actions（`.github/workflows/deploy.yml`）が
D1 のスキーマの更新（`d1 migrations apply DB --remote`）→ Memory Service のデプロイ → 管理画面のビルドとデプロイを順に流す。
途中で失敗したら、その後ろは流さない（スキーマの更新に失敗したら、新しいコードは出ない）。

> ✅ **本番で確かめた（2026-12-05）**: タグ `v2026.12.05` で、すべてのステップが通った（スキーマの更新は「当てるものが無い」で終わり、
> Memory Service と管理画面の新しい版が出た）。その後、`/health` が `healthy`・`auth_required: true`、キーなしの検索が 401、管理画面のログイン画面が 200、
> でたらめなキーのログインが 401（管理画面から Memory Service に届いている）ことを確かめた。権限は下の 2 つで足りた。
> ⚠️ まだ確かめていないこと: 増えたマイグレーションを当てる場合、`main` に入っていないコミットのタグで止まること（手元の git では判定を確認済み）、Actions の画面からの手動の実行。

- **main に入っていないコミットは出さない**: タグを打ったコミットが `main` に含まれていなければ、何もせずに失敗する（作業ブランチに誤って打ったタグを出さない）。
- **テストは流さない**（`main` に入る前に、PR の CI（`.github/workflows/test.yml`）がテストを流し、通らない PR はマージできない）。
- **1 本ずつ流す**（続けてタグを打っても、前のデプロイが終わってから次が始まる）。
- **Worker の secret（`ADMIN_API_KEY`・`SESSION_SECRET`・`MEMORY_SERVICE_URL`）も、デプロイのたびに GitHub の値で入れる**（`wrangler deploy --secrets-file`）。
  手で `secret put` する手順は要らない。D1 のスキーマ更新より前に値を確かめ（`scripts/make-worker-secrets.py`）、無い・空、前後に空白や改行・途中に制御文字がある、
  `SESSION_SECRET` が 32 文字未満、`MEMORY_SERVICE_URL` が `https://` で始まらない・空白や `?`・`#`・ユーザー名とパスワード（`…@`）を含む・ポートが正しくない、のどれかなら、D1 も Worker も変えずに止まる（エラーには名前だけが出て、値は出ない）。
  GitHub の `SESSION_SECRET` を変えると、次のデプロイで全員のログインが切れる（値はめったに変えない前提）。
  ⚠️ `--secrets-file` で既存の同じ名前の secret が上書きされることは、最初のタグで確かめる（`wrangler deploy --dry-run` で、2 つの Worker とも secret として渡ることは確認した）。
- 本番用の設定（`wrangler.prod.toml`）は、ワークフローの中で、リポジトリの `wrangler.toml` の `database_id` だけを置き換えて作る
  （`scripts/make-prod-wrangler.py`）。手元の `wrangler.prod.toml` に足した設定（`preview_urls = false` など）は使われないので、
  要るならリポジトリの `wrangler.toml` に入れる。

**最初に 1 回やること**:

1. Cloudflare のダッシュボードで API トークンを作る（My Profile → API Tokens → Create Token → Custom token）。権限は次の 2 つだけにし、
   対象のアカウントを 6.2 と同じものに絞る（✅ この 2 つで足りることを本番で確認）。
   - Account → Workers Scripts → Edit
   - Account → D1 → Edit
   アカウントが 1 つだけのときは、対象を選ぶ欄が出ず「すべてのアカウント」になる（それでよい。後でほかのアカウントに招待されて加わると、
   そちらにも効くようになるので、そのときは作り直して対象を絞る）。IP アドレスでは絞らない（GitHub Actions の IP は決まっていない）。
2. GitHub のリポジトリの Settings → Secrets and variables → Actions に、次の 6 つを入れる。種類が「Secrets」の 5 つは **Secrets** タブの Repository secrets に
   （ワークフローは `secrets.…` で読む。値はリポジトリ・ファイルに書かない）、`MEMORY_SERVICE_URL` だけは **Variables** タブの Repository variables に入れる
   （秘密ではない。ワークフローは `vars.…` で読む。Secrets に入れると読めず、ワークフローが「MEMORY_SERVICE_URL がありません」で止まる）。
   | 名前 | 種類 | 値 |
   |------|------|-----|
   | `CLOUDFLARE_API_TOKEN` | Secrets | 1. で作ったトークン |
   | `CLOUDFLARE_ACCOUNT_ID` | Secrets | ダッシュボードの Workers & Pages の画面の右に出る Account ID（`npx wrangler whoami` でも出る） |
   | `D1_DATABASE_ID` | Secrets | 手元の `memory-service/wrangler.prod.toml` の `database_id`。ダッシュボードの「ストレージとデータベース」→「D1 SQL データベース」→ `isac-memory` にも出る（UUID の形でなければ、ワークフローが止まる） |
   | `ADMIN_API_KEY` | Secrets | Memory Service の共有の管理者キー（十分に長いランダムな値。例: `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'`） |
   | `SESSION_SECRET` | Secrets | 管理画面のクッキーを暗号化する鍵（32 文字以上。作り方は表の下。控えなくてよい） |
   | `MEMORY_SERVICE_URL` | **Variables** | Memory Service の URL（`https://isac-memory.<アカウント>.workers.dev`） |

   `SESSION_SECRET` は次で作れる（出た 1 行をそのまま貼る）。値を貼るときは、前後に空白や改行を入れない（入っているとワークフローが止まる）。

   ```bash
   openssl rand -base64 48 | tr -d '\n'; echo
   ```

   **手で `secret put` して動かしていた本番から移るとき**: `ADMIN_API_KEY` は今の値を入れる（変えなければ、誰にも影響しない）。
   `SESSION_SECRET` は今の値を控えていないので新しく作って入れる（最初の自動デプロイで、全員のログインが 1 回切れる）。`MEMORY_SERVICE_URL` は今の URL を入れる。

**デプロイする**:

```bash
git checkout main && git pull
git tag v2026.12.05        # 名前は v で始まれば何でもよい
git push origin v2026.12.05
```

GitHub の Actions の画面で `deploy` が緑になったら、6.5 と 6.7 の確認をする。同じコミットをもう一度出すときは、Actions の画面の
「Run workflow」で、出すタグを選んで流す。トークンを漏らしたと思ったら、Cloudflare でそのトークンを消して作り直し、Secrets を入れ直す。
