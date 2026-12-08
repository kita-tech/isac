# isac web dev --from-prod 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `isac web prod` を廃止し、`isac web dev --from-prod` で練習用の Memory Service（Miniflare）を本番の D1 の写しで起動する。

**Architecture:** `web/dev.sh` の `dev` の起動に分岐を足す。
1. 手元の wrangler で本番の D1 を一時ファイルに書き出す（`--remote` は `export` だけ）。
2. 一時ファイルを、コンテナに読み取り専用で見せる。
3. コンテナの中で、空の D1 に入れてからマイグレーションを当て、`wrangler dev` を起動する。
4. `/health` が応えたら、一時ファイルを消す。

見本の投入は流さない。テストは `tests/test_cli.sh` のテスト22で、偽の wrangler・docker・vite と偽の `/health` を使う。

**Tech Stack:** Bash、wrangler（`memory-service/node_modules/.bin/wrangler`）、Docker（イメージ `isac-memory-build`）

**Spec:** `docs/superpowers/specs/2026-12-08-web-dev-from-prod-design.md`

## Global Constraints

- 本番に対して `--remote` で流すのは `d1 export` だけ（`execute`・`migrations` は `--local` だけ）。
- 書き出したファイルは、起動の後に手元に残さない（成功・失敗・Ctrl+C・TERM のどれでも）。
- `MEMORY_SERVICE_URL` を export しない（テスト 22.8 が見ている）。
- `--from-prod` のときは `seed-dev.ts` を流さない。
- `--from-prod` は `dev` にだけ付けられる。ほかの組み合わせ・知らない引数は、使い方を出して 2 で終わる。
- `prod` が渡されたら、「廃止した。本番のデータで確かめるなら `dev --from-prod`」の旨を出して 2 で終わる。
- 同時起動の止め方・コンテナ名（`isac-memory-webdev`）・ポート（8231）・管理者キー（`local-admin-key-0123456789`）は今の `dev` と同じ。
- Bash の規約（CLAUDE.md）: `set -e`、`"${VAR}"`、POSIX の正規表現。

## Review Focus

1. 書き出しの途中で Ctrl+C したとき（wrangler が動いている間）に、途中まで書かれた一時ファイルが残らないこと → 22.16 で、失敗した書き出しが途中のファイルを残す場合を押さえる。
2. 一時ファイルのパスに空白があるとき（`TMPDIR` に空白）に、`docker run -v` が壊れないこと → 22.17 で `TMPDIR` に空白を入れる。
3. 書き出しはできたが、D1 に入れるのに失敗したとき（長すぎる文・NUL）にファイルが残らないこと → 22.18（コンテナが起動しない）で押さえる。
4. `wrangler.prod.toml` はあるが、ログインしていないとき → wrangler の終了コードで止まる（22.16）。
5. `--from-prod` を付け忘れた `dev` が、今までどおり見本で動くこと（docker run に `/tmp/prod.sql` を渡さない） → 22.17 の後半。

---

### Task 1: `prod` を廃止し、引数の検査を `--from-prod` に備える

**Files:**
- Modify: `web/dev.sh`（冒頭のコメント・`usage`・引数の `case`・`prod)` の分岐）
- Test: `tests/test_cli.sh`（テスト22の 22.1・22.4・22.5）

**Interfaces:**
- Produces: dev.sh のグローバル変数 `FROM_PROD`（`--from-prod` があれば `1`、無ければ空）。Task 2 が使う。

- [ ] **Step 1: テストを書き換える**
  - 22.1: 使い方に `local` と `dev` と `--from-prod` が出る。次の 3 つも 2 で終わる。
    - `run_dev local --from-prod`
    - `run_dev dev --bogus`
    - `run_dev dev --from-prod extra`
  - 22.4 を「prod は廃止」に変える。`run_dev prod` が 2 で終わり、出力に `廃止` と `dev --from-prod` がある。
  - 22.5 を `local.env` の読み方に向け直す。ファイルの中身と検査は今の prod.env のものと同じにし、渡す URL は `$FAKE_URL`。
    - 期待: `MEMORY_SERVICE_URL=$FAKE_URL`・`WARNING.*OTHER`・`pwned` が無い。
    - 終わったら `local.env` を消す。

- [ ] **Step 2: 落ちることを確かめる**

  Run: `bash tests/test_cli.sh 2>&1 | grep -E '22\.(1|4|5) '`
  Expected: 22.1・22.4 が FAIL（22.5 は local でも通りうる。通れば理由を台帳に書く）

- [ ] **Step 3: dev.sh を直す**
  - `prod)` の分岐と、コメント・`usage` の prod の行を消す。
  - `usage` に `dev --from-prod` の 1 行を足す（「本番の D1 の写しで起動する（Cloudflare へのログインと memory-service/wrangler.prod.toml が要る）」）。
  - 引数の検査:
    - `$1` が `prod` → 廃止の案内を出して `exit 2`。
    - `$2` が `--from-prod` で、かつ `$1` が `dev` → `FROM_PROD=1`。
    - `$2` がほかの値、または `$3` がある → `usage` を出して `exit 2`。
  - コメントの `web/envs/<local|prod>.env` は `web/envs/local.env` にする。

- [ ] **Step 4: 通ることを確かめる**

  Run: `bash tests/test_cli.sh 2>&1 | tail -5`
  Expected: 失敗 0

- [ ] **Step 5: コミット**（`web/dev.sh tests/test_cli.sh`。メッセージ「web/dev.sh: prod を廃止する（dev --from-prod に置き換える準備）」）

### Task 2: `dev --from-prod` で本番の D1 の写しから起動する

**Files:**
- Modify: `web/dev.sh`（環境変数の説明・`cleanup`・`start_dev_memory_service`・新しい関数 `export_prod_d1`）
- Test: `tests/test_cli.sh`（22.15〜22.18 を、22.14 の後に足す）

**Interfaces:**
- Consumes: Task 1 の `FROM_PROD`。
- Produces:
  - 環境変数 `ISAC_WEB_SERVICE_DIR`（既定は今の `SERVICE_DIR`。テスト用）。
  - グローバル変数 `PROD_SQL`（一時ファイルのパス。`cleanup` が消す）。
  - 関数 `export_prod_d1()`: `PROD_SQL` を作って書き出す。失敗なら 1 で終わる。

- [ ] **Step 1: テストを書く**

  共通の準備:
  - 偽の memory-service: `$WEBDEV_TMP/svc` に `wrangler.prod.toml` と `node_modules/.bin/wrangler` を置く。
  - 偽の wrangler:
    - 引数を `$FAKE_WRANGLER_LOG` に 1 行で書く。
    - `--output` の次の値に `-- fake` を書いて 0 で終わる。
    - `FAKE_WRANGLER_FAIL=1` なら、`--output` に途中まで書いて 1 で終わる。
  - 偽の docker（22.14 のものを広げる）:
    - `run` の引数全体を `$FAKE_DOCKER_LOG` に書く。
    - `run` の後は、`$WEBDEV_TMP/started` を作る。`ps -q` は、`started` があって `FAKE_DOCKER_DIES` が無いときに ID を返す。
  - 偽の `/health`: `{"auth_required": true}` を返す 2 つ目の python のサーバー。ポートを `ISAC_WEB_DEV_MS_PORT` に渡す。
  - 偽の vite:
    - `FAKE_VITE_EXIT=1` なら、`$FAKE_WRANGLER_LOG` から `--output` のパスを読む。
    - そのファイルが「ある」か「ない」かを `$FAKE_VITE_OUT` に書いて、すぐ終わる。

  テスト:
  - **22.15**: `wrangler.prod.toml` が無ければ、出力に `wrangler.prod.toml` と `6.2` があって 1 で終わる。wrangler も `docker run` も呼ばない。
  - **22.16**: 書き出しが失敗すれば（`FAKE_WRANGLER_FAIL=1`）、1 で終わる。`docker run` を呼ばず、`--output` のファイルが残っていない。
  - **22.17**: 成功するとき（パスに空白を入れた `TMPDIR` で）。
    - 0 で終わる。
    - wrangler の呼び出しがちょうど `-c wrangler.prod.toml d1 export DB --remote --output <パス>` の 1 回だけ。
    - `docker run` の行に `:/tmp/prod.sql:ro` と `d1 execute DB --local --file /tmp/prod.sql` がある。
    - vite が起動した時点で、ファイルは「ない」。
    - 出力に見本の投入（`seed-dev`）が無い。
    - 終わった後に、`TMPDIR` に `isac-web-prod` で始まるファイルが無い。
    - 後半: `--from-prod` なしの `dev` では、`docker run` に `/tmp/prod.sql` が無い。
  - **22.18**: コンテナが起動しないとき（`FAKE_DOCKER_DIES=1`）は 1 で終わり、ファイルが残っていない。

- [ ] **Step 2: 落ちることを確かめる**

  Run: `bash tests/test_cli.sh 2>&1 | grep -E '22\.1[5-8]'`
  Expected: 22.15〜22.18 が FAIL

- [ ] **Step 3: dev.sh に実装する**
  - `SERVICE_DIR="${ISAC_WEB_SERVICE_DIR:-…今の値…}"`。
  - `export_prod_d1()`:
    1. `${SERVICE_DIR}/wrangler.prod.toml` か `${SERVICE_DIR}/node_modules/.bin/wrangler` が無ければ、用意の仕方を出して `exit 1`。案内は「docs/TEAM_SHARING.md 6.2」「`cd memory-service && npm ci`」「`npx wrangler login`」。
    2. `PROD_SQL="$(mktemp "${TMPDIR:-/tmp}/isac-web-prod.XXXXXX")"`（mktemp は 0600 で作る）。
    3. `(cd "${SERVICE_DIR}" && ./node_modules/.bin/wrangler -c wrangler.prod.toml d1 export DB --remote --output "${PROD_SQL}")` を流す。失敗したら「Cloudflare にログインしているか（npx wrangler login）を確かめて」と出して `exit 1`。
  - `cleanup` に `[ -n "${PROD_SQL}" ] && rm -f "${PROD_SQL}"` を足す（`PROD_SQL` は上で空に初期化する）。
  - `start_dev_memory_service`:
    - 同時起動の確かめの後・`DEV_STARTED=1` の前で、`FROM_PROD` なら `export_prod_d1` を呼ぶ。同時起動で止まるときに本番から取らないため。
    - `docker run` に `-v "${PROD_SQL}:/tmp/prod.sql:ro"` を足す（`FROM_PROD` のときだけ。配列で組み立てる）。
    - コンテナのシェルの最初の `migrations apply` の前に、`if [ -f /tmp/prod.sql ]; then npx wrangler d1 execute DB --local --file /tmp/prod.sql; fi &&` を足す。
    - 待つ長さ: `FROM_PROD` なら 300 秒、そうでなければ 90 秒。
    - 応えたら、`FROM_PROD` のときは `rm -f "${PROD_SQL}"` して「本番の D1 の写しで起動しました（見本は入れません。ログインは自分の本番のキーか、管理者キー local-admin-key-0123456789）」と出す。見本の投入は飛ばす。
  - dev の分岐: `ISAC_WEB_DEV_DRY_RUN=1` でも `FROM_PROD` なら `start_dev_memory_service` を呼ぶ（テストは偽の docker で動かす）。

- [ ] **Step 4: 通ることを確かめる**

  Run: `bash tests/test_cli.sh 2>&1 | tail -5`
  Expected: 失敗 0

- [ ] **Step 5: 変異の確認**（1 つずつ壊して、どれかのテストが落ちることを確かめ、戻す）
  - `cleanup` の `rm -f "${PROD_SQL}"` を消す。
  - `/health` の後の `rm -f` を消す。
  - `--remote` を `--local` にする。
  - 見本の投入を飛ばさない。
  - `-v …:ro` の `:ro` を消す。

- [ ] **Step 6: コミット**（メッセージ「web/dev.sh: dev --from-prod で本番の D1 の写しから練習用の Memory Service を起動する」）

### Task 3: ドキュメントと本物での確認

**Files:**
- Modify:
  - `web/README.md`（「ローカルでの起動」の表・envs の説明・注意・ファイル一覧）
  - `CLAUDE.md`（コマンドの `isac web`、ディレクトリ構成の web/、技術的決定事項の管理画面の行）
  - `bin/isac`（ヘルプの web の行と例）
  - `tests/README.md`（テスト22の説明）
  - `docs/superpowers/specs/2026-12-08-web-dev-from-prod-design.md`（確かめた所に ✅）
  - `docs/superpowers/specs/2026-12-08-web-local-dev-design.md`（冒頭に、`prod` を廃止したことと新しい設計へのリンク）

- [ ] **Step 1: 関係するファイルを全文読み、`prod` の記述を `dev --from-prod` に直す**
  - README の表の `prod` の行を、`dev --from-prod` の行に置き換える。つなぐ先は「練習用の Memory Service（本番の D1 の写し。使い捨て）」、ログインは「自分の本番のキーか、管理者キー」、使う人は「管理画面を開発する人（本物のデータで確かめる。本番には書かない）」。
  - README に注意を足す: Cloudflare へのログインと `wrangler.prod.toml` が要ること、写しはチーム全員の記憶であること、写しはコンテナと一緒に消えること。
  - `git grep -n "isac web.*prod\|dev.sh.*prod\|envs/prod"` が 0 件になること。

- [ ] **Step 2: テストを流す**

  Run: `bash tests/test_cli.sh 2>&1 | tail -3`
  Expected: 失敗 0

- [ ] **Step 3: 本物の本番の D1 で通しで動かす**（読み出しだけ。人のログインを使う）
  - `bash web/dev.sh dev --from-prod` を流す。
  - 確かめること:
    - `/health` が応える。
    - 管理者キーで `GET /admin/users` と `/search` が本番と同じ件数の桁を返す。
    - Ctrl+C の後に、`isac-web-prod.*` が残らず、コンテナが消える。
  - 結果を設計書の ✅／⚠️ に書く。

- [ ] **Step 4: コミット**（メッセージ「ドキュメント: isac web prod の廃止と dev --from-prod」）
