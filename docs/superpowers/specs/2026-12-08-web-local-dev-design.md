# 管理画面を手元で動かす環境の整理（`web/dev.sh`・`isac web`）

2026-12-08 の brainstorming で決めた設計。

> 追記（同日）: ここで決めた `prod`（本番に直接つなぐ）は廃止し、`dev --from-prod`（本番の D1 の写しを練習用の Memory Service に入れる）に置き換えた。[2026-12-08-web-dev-from-prod-design.md](2026-12-08-web-dev-from-prod-design.md)

## 目的と背景

- 管理画面（`web/`）を手元で起動するとき、つなぐ先の Memory Service を `web/.env` の書き換えで切り替えている。手順が長く（`web/README.md`「ローカルでの起動」）、切り替えのたびにファイルを直す。
- 手元の Docker 版 Memory Service（Node、8100）を記憶の置き場にしているエンジニアが、自分の記憶を GUI で見て直せるようにしたい。今の Docker 版は認証なしのため、管理画面のログイン（入力したキーで `GET /me` を呼ぶ）が通らない。認証なしの Memory Service は、キーが無ければ anonymous の管理者として通すが、知らないキーは 401 にする（`memory-service/src/core/auth.ts` の `getCurrentUser`）。
- 管理画面を開発している間も、Claude の記憶（フック・スキル・自動要約）は、各自の `~/.isac/config.yaml` の接続先（作者の場合は本番）に置いたままにする。

## ゴール

1. `web/dev.sh <local|dev|prod>` と `isac web <local|dev|prod>` の 1 コマンドで、つなぐ先を選んで管理画面を起動できる。
2. つなぐ先が認証なしの Memory Service なら、ログインの画面を出さずに入れる（キーを入れない）。
3. 管理画面を開発する人は、認証ありの使い捨ての Memory Service（見本のデータ入り）を 1 コマンドで用意できる。
4. Claude の接続先（環境変数 `MEMORY_SERVICE_URL`・`config.yaml`）には一切触れない。

## ゴールでないこと

- 普段使いの Docker 版（8100）を Miniflare（wrangler dev）に置き換えること。Memory Service は API と DB の差し込み口（`Db`）で抽象化されていて、D1 だけの制約（SQL 文 1 つ 99,999 バイト・対話的なトランザクションが無い・CPU 時間）は CI の `--worker-only` が押さえているため、手元の置き場を Miniflare にする必要は無いと判断した。
- 普段使いの Docker 版（8100）に認証を足すこと。足すと、そこを置き場にしている本人のフック・スキルにもキーの設定が要るようになる。
- Memory Service の認証（`auth.ts`）や API を変えること。
- 本番の管理画面（Cloudflare の `isac-web`）の動きを変えること。
- `tests/test_web.sh` の見本データを変えること（通しのテストが件数・中身を前提にしている）。

## してはいけないこと（技術的には動いても失敗）

- 起動スクリプトがシェルに `MEMORY_SERVICE_URL` を `export` する、または利用者にそうさせる手順を書く。
  管理画面とフック・スキル（`bin/isac-memory-url`・`.claude/hooks/*.sh`・`auto-summary-worker.py`）が同じ名前の環境変数を最初に見るため、同じシェルから起動した Claude の記憶の行き先まで変わる。値は vite のプロセスにだけ渡す（`MEMORY_SERVICE_URL=… node …/vite.js` の形。`tests/test_web.sh` と同じ）。
- `web/` の直下に `.env.*`・`.env.example`・`.dev.vars*` を置く。Void 1.13.1 は `web/.env` しか読まず、これらがあると dev サーバーが「only .env is supported」で起動しない（`node_modules/void/dist/env-validation-*.mjs` で確認）。
- 練習用の Memory Service の決まった管理者キーを、普段使いの Docker 版や本番の手順に流用できる形で書く。決まった値を使ってよいのは、中身が見本だけの使い捨てのもの（`dev`）に限る。

## 決めたこと

### 3 つのつなぐ先

| 引数 | つなぐ先 | ログイン | 使う人 |
|---|---|---|---|
| `local` | 普段使いの Docker 版（既定 `http://127.0.0.1:8100`。認証なし） | 出さずに入る | 手元の Docker 版に記憶を置いているエンジニア |
| `dev` | 練習用の Memory Service（Miniflare・認証あり・使い捨て。既定 `http://127.0.0.1:8231`） | 決まった管理者キー、または見本の利用者のキー | 管理画面を開発する人 |
| `prod` | 本番の Memory Service（Cloudflare） | 自分のキー | 管理画面を開発する人（作りかけの画面を本番のデータで確かめる） |

本番の記憶を画面で見るだけの人は、デプロイ済みの本番の管理画面を開く（`dev.sh` は使わない）。

### アプローチ（練習用の Memory Service を何で動かすか）

- **A. Miniflare（wrangler dev）を Docker で動かす（採用）**: `web/README.md` の今の手順と `tests/test_web.sh` がすでにこの形で動いている。本番と同じ workerd と D1 で、ログイン・権限の画面を本番に近い形で確かめられる。初回はイメージのビルドで時間がかかる。
- **B. Docker 版（Node）を認証ありで別のポートに立てる（不採用）**: 起動は速いが、認証ありの Node 版は手元・テストのどちらでもまだ使っていないので、確かめる手間が新しく増える。

練習用は毎回作り直すので、データを残せるかは比べる理由にならない。利用者の判断で A。

### 練習用の Memory Service（`dev`）

- 起動のたびに、前のコンテナを消して空の D1 から作り直す（データは残さない）。
- 管理者キー（`ADMIN_API_KEY`）は決まった値（今の README と同じ `local-admin-key-0123456789`）。中身が見本だけの使い捨てなので、固定でよい。
- 起動後に **Seeder** が API（`POST /admin/users`・`/projects/{id}/members`・`/store` など）で見本を入れる。DB に直接書かない（検査・検索用の列・見出しの必須を本物と同じ入口で通すため）。
- 見本の利用者は、全体の管理者 1 人と member 数人（プロジェクトのメンバーの有無で見え方が違う組を含む）。キーは Memory Service がランダムに作るので、起動の最後に利用者 ID とキーの組を画面に出す。
- 見本の記憶は、開発で見たいもの: 一覧のページ送りが出る件数・複数のプロジェクト・廃止済み・todo・長い本文・特殊文字。中身は builder が決める。
- Seeder は `tests/test_web.sh` とは別に持つ（テストの前提を変えないため）。コンテナの起動の部分（`docker run … wrangler dev`・`/health` 待ち）を test_web.sh と共有するかは builder に任せる。

### ログインを出さずに入る（`local`）

- 管理画面のサーバーが、つなぐ先の Memory Service の `GET /health` の `auth_required` を見る。`false` のときだけ、キーなしのセッションを作る（`GET /me` をキーなしで呼び、返った anonymous の情報をセッションに入れる）。
- 中継（`/api/m/*`）は、キーなしのセッションではキーのヘッダを付けずに Memory Service を呼ぶ。
- キーなしで入れるのは、管理画面をループバックのホスト（`localhost`・`127.0.0.1`・`[::1]`）で開いているときだけ。キーなしのセッションのクッキーも、ループバックでないホストの中継では 401 にする（最終レビューの指摘を受けて利用者が採用。認証なしの Memory Service を指す管理画面を外向きに置いたときに、誰でも管理者で入れる事故を防ぐ。ホスト名は Host から来るので、手元の dev サーバーを公開すると偽れる。境界ではない）。
- それ以外の判定は Memory Service の応答だけで行い、管理画面側に「認証を飛ばす」設定は持たない。本番の Memory Service は `auth_required: true` なので、本番の管理画面の動きは変わらない。後から Memory Service の認証が有効になれば、キーなしの呼び出しが 401 になり、今の作り（401 でクッキーを捨てる）でログインの画面に戻る。
- キーなしのセッションでは、ログアウトのボタンを出さない（押しても、すぐにまたキーなしで入り直すため。設計の作り手の判断）。
- 認証なしでつないでいることを画面に出す（共有の管理者キーの帯と同じ場所に、「認証なしの Memory Service につないでいます」の帯）。
- 認証なしでは全員が anonymous の管理者なので、member から見た画面は `local` では確かめられない（`dev` か通しのテストで確かめる）。

### 起動スクリプト（`web/dev.sh`）と `isac web`

- 実装は `web/dev.sh` の 1 か所。`isac web <引数>` は `${ISAC_SOURCE_DIR}/web/dev.sh` を呼ぶだけ（どのフォルダからでも打てる。`isac` の `case` に `web)` を足す）。
- 環境ごとの値は `web/envs/`（git の管理外。`web/.gitignore` に足す）に置く。`local` は既定の URL があるのでファイルが無くても動き、`web/envs/local.env` で上書きできる。`prod` は `web/envs/prod.env` の `MEMORY_SERVICE_URL` が要り、無ければ書き方を出して止まる。`dev` は URL を決め打ち（ポートだけ上書きできてよい）。
- `SESSION_SECRET` は起動のたびに作って vite のプロセスに渡す（`tests/test_web.sh` と同じ。再起動でセッションが切れるのは受け入れる）。
- `dev` は Memory Service（Docker）を起動・見本を入れてから管理画面を起動する。`local`・`prod` は Memory Service を起動しない（`/health` に届かなければ、何を起動すればよいかを出して止まる）。
- 管理画面のポートは README と同じ 5299。止めるのは Ctrl+C。`dev` の Memory Service のコンテナも、そのとき一緒に止めて消す。
- `npm install` と `void prepare` が済んでいなければ、そのことを出して止まる（勝手に入れない）か、入れるかは builder に任せる。

### docs

- `web/README.md`「ローカルでの起動」を `dev.sh` の 3 つの使い方に書き直す（今の長い手順は `dev.sh dev` の中に入る）。
- `CLAUDE.md`: コマンドの節に `isac web`、ディレクトリ構成の `web/` に `dev.sh`・`envs/`、技術的決定事項に「管理画面は、つなぐ先の Memory Service が認証なしならログインを出さずに入る」と「管理画面の起動の値は vite のプロセスにだけ渡し、`MEMORY_SERVICE_URL` を export しない（フック・スキルの接続先と同じ名前のため）」。

## 制約

- Void 1.13.1 は `web/.env` しか読まない（上記）。シェルの環境変数で渡した値は効く（`tests/test_web.sh` がこの形で動いている）。
- 利用者の `web/.env` に `MEMORY_SERVICE_URL` があるとき、プロセスに渡した値と `.env` のどちらが勝つかは確かめていない。`dev.sh` はそのとき起動せずに止まる形にしたので、確かめずに済む（実装の計画で決めた）。
- テストの決まり（CLAUDE.md）: 変異の確認、特殊文字、異常系。ログインを飛ばす変更は `server/*.test.ts`（Vitest）で、`auth_required` が `true`・`false`・取れない（届かない・形が違う）ときを分けて確かめる。`dev.sh` はシェルのテスト（`tests/test_cli.sh` か新しいテスト）で、`MEMORY_SERVICE_URL` を export しないこと・引数の誤り・`prod.env` が無いときを確かめる。
- `tests/test_web.sh`・CI（`test.yml`）の通しのテストは今のまま通ること。

## builder に任せること

- `dev.sh` の中の作り（関数の分け方、ポートの上書きの仕方、待ち時間）。
- Seeder の置き場所・言語（シェルか node）と見本の中身。
- コンテナ起動の部分を `tests/test_web.sh` と共有するか。
- キーなしのセッションを作る経路（`GET /api/session` で作るか、ログイン画面が自動で `POST /api/login` を送るか）と、`Session` の型での「キーなし」の表し方。
- 帯の文言。
