# タグでの Cloudflare デプロイ Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `v*` のタグの push（と手動の実行）で、GitHub Actions が D1 のスキーマ更新 → Memory Service → 管理画面の順に本番へデプロイする。

**Architecture:** 本番用の wrangler 設定は `scripts/make-prod-wrangler.py` が `wrangler.toml` から作る（`database_id` の置き換えだけ。手元でテストできる）。ワークフロー `.github/workflows/deploy.yml` は 1 つのジョブで、`main` に含まれるかの確認 → 設定作成 → migrations → 2 つの deploy を順に流す。

**Tech Stack:** GitHub Actions（`actions/checkout@v4`・`actions/setup-node@v4` だけ）、wrangler（`memory-service/package.json` で固定）、Python 3（標準ライブラリだけ）、pytest

**Spec:** `docs/superpowers/specs/2026-12-05-tag-deploy-design.md`

## Global Constraints

- きっかけ: `push: tags: ['v*']` と `workflow_dispatch`。`main` への push では動かない
- 出すコミットが `origin/main` に含まれなければ、何もデプロイせずに失敗する
- 順番: migrations apply（`d1 migrations apply DB --remote`）→ Memory Service の deploy → web の build と deploy。途中の失敗で後ろを流さない
- Secrets: `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`・`D1_DATABASE_ID`。値をログに出さない（`set -x` を使わない、echo しない）
- Node 24。外部（GitHub 公式以外）の Action は使わない。`concurrency` で 1 本ずつ（`cancel-in-progress: false`）
- `permissions: contents: read`
- Worker の secret（`ADMIN_API_KEY` 等）は CI で扱わない

## Review Focus

1. `D1_DATABASE_ID` が未設定（空）→ 置き換えスクリプトが失敗し、プレースホルダーの ID のままデプロイしない → Task 1 のテスト
2. `wrangler.toml` に `database_id` の行が 0 行・2 行以上 → 失敗する（どれを置き換えるか曖昧にしない） → Task 1 のテスト
3. UUID の形でない値（改行・引用符入りなど）→ 失敗する（TOML を壊さない） → Task 1 のテスト
4. `main` 以外のブランチにだけあるコミットのタグ → ジョブが失敗する → Task 2 の手元の再現
5. 手動の実行でタグでない ref（ブランチ）を選んだ → `main` に含まれれば出る（許容。spec は「実行するタグを選ぶ」だが、ref の種類までは縛らない）

---

### Task 1: 本番用の wrangler 設定を作るスクリプト

**Files:**
- Create: `scripts/make-prod-wrangler.py`
- Test: `tests/test_make_prod_wrangler.py`（`test_export_for_d1.py` と同じく importlib で読み込む）

**Interfaces:**
- Produces: `make_prod_config(text: str, database_id: str) -> str`（置き換えた全文を返す。ダメなら `ValueError`）。CLI: `python3 scripts/make-prod-wrangler.py <入力> <出力>`、ID は環境変数 `D1_DATABASE_ID` から読む（引数に出さない＝ログに残さない）。失敗は終了コード 1 で、メッセージに ID の値を含めない

- [ ] **Step 1: 失敗するテストを書く** — 置き換え（実物の `memory-service/wrangler.toml` を使い、他の行が変わらない）、空・UUID でない値（`"abc"`・改行入り・`"x\"y"`）で `ValueError`、`database_id` の行が 0 行・2 行で `ValueError`、CLI で出力ファイルができる・環境変数が無ければ終了コード 1。UUID は `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`（大文字は小文字にしてから見る）
- [ ] **Step 2: 失敗を確かめる** — Run: `pytest tests/test_make_prod_wrangler.py -q` / Expected: FAIL（ファイルが無い）
- [ ] **Step 3: 実装する**（行頭の `database_id = "..."` を正規表現で 1 か所だけ置き換える）
- [ ] **Step 4: 通ることを確かめる** — 同じコマンドで PASS
- [ ] **Step 5: Commit** — `scripts: 本番用の wrangler 設定を作るスクリプト`

### Task 2: ワークフロー

**Files:**
- Create: `.github/workflows/deploy.yml`

**Interfaces:**
- Consumes: Task 1 の CLI（`D1_DATABASE_ID` を env で渡し、`memory-service/wrangler.toml` → `memory-service/wrangler.prod.toml`）

手順（ジョブ `deploy`、`runs-on: ubuntu-latest`）:
1. checkout（`fetch-depth: 0`）
2. 守り: `git fetch origin main` の後 `git merge-base --is-ancestor "$GITHUB_SHA" origin/main` が偽なら `::error::` を出して exit 1
3. setup-node（`node-version: 24`、npm のキャッシュは `memory-service/package-lock.json` と `web/package-lock.json`）
4. `memory-service`: `npm ci`、設定作成、`npx wrangler d1 migrations apply DB --remote -c wrangler.prod.toml`、`npx wrangler deploy -c wrangler.prod.toml`
5. `web`: `npm ci --ignore-scripts`、`npx void prepare`、`npx vite build`、`../memory-service/node_modules/.bin/wrangler deploy -c dist/ssr/wrangler.json`（web/README.md の今の手順と同じ呼び方に合わせる。違えば README に合わせ、Ruling に残す）
- 各 wrangler のステップに `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID` を env で渡す

- [ ] **Step 1: 書く**
- [ ] **Step 2: 検査** — `actionlint` があれば流す（無ければ `python3 -c 'import yaml; yaml.safe_load(open(...))'`）。守りのコマンドを手元で再現: main 上のコミットで真、main に無いコミット（作業ブランチの HEAD）で偽 / Expected: その通り
- [ ] **Step 3: Commit** — `ci: v* のタグで Cloudflare にデプロイする`

### Task 3: 文書（全文を読んでから直す）

- `docs/TEAM_SHARING.md` 6.2・6.7: 自動デプロイの節（最初に 1 回: API トークンの作り方＝Workers Scripts の編集と D1 の編集、Secrets 3 つの入れ方、`git tag v… && git push origin v…`、Actions の画面での確かめ方、⚠️ 未確認であること）。トークンの方針の文を spec の通りに改める
- `web/README.md` 本番へのデプロイ: 自動デプロイがあることと手の手順が残ること
- `CLAUDE.md`: ディレクトリ構成に `.github/workflows/`、`scripts/` の説明に make-prod-wrangler.py、技術的決定事項に 1 行（2026-12-05）
- [ ] Commit — `docs: タグでのデプロイを書く`

### 仕上げ

- [ ] 組み込みの `/code-review`、指摘を直す
- [ ] `bash tests/run_all_tests.sh`（フル）が通る
