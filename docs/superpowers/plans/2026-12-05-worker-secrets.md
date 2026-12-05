# Worker の secret を GitHub で管理する Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** タグでのデプロイが、GitHub の Secrets／Variables から Worker の secret（`ADMIN_API_KEY`・`SESSION_SECRET`・`MEMORY_SERVICE_URL`）を毎回入れ、手での `wrangler secret put` をなくす。

**Architecture:** 新しいスクリプト `scripts/make-worker-secrets.py` が環境変数から値を読んで検査し、Worker ごとの JSON（Memory Service 用・管理画面用）を権限 600 で書く。`deploy.yml` は D1 のスキーマ更新の前にこれを流し（不正なら何も変えずに止まる）、2 つの `wrangler deploy` に `--secrets-file` で渡す。

**Tech Stack:** Python 3.11（標準ライブラリだけ）、pytest、GitHub Actions、wrangler 4.170.0

**Spec:** `docs/superpowers/specs/2026-12-05-worker-secrets-design.md`

## Global Constraints

- 値は環境変数で受け取り、コマンドの引数・標準出力・エラーの文に**値を出さない**（名前だけ出す）
- 出力の JSON は権限 600（`os.open(..., 0o600)`）。検査がすべて通ってから 2 つとも書く（片方だけ書かない）
- `SESSION_SECRET` は 32 文字以上（`web/server/session.ts` の `SESSION_SECRET_MIN_LENGTH = 32` と同じ）
- `MEMORY_SERVICE_URL` は `https://` で始まり、ホストがある URL
- ファイルは JSON（`.env` 形式は `$VAR` を展開するため使わない）
- 置き場所: `ADMIN_API_KEY`・`SESSION_SECRET` は `secrets.`、`MEMORY_SERVICE_URL` は `vars.`
- 既存の `scripts/make-prod-wrangler.py`・`tests/test_make_prod_wrangler.py` と同じ形（モジュールの関数＋`main(argv) -> int`、importlib で読むテスト）

## Review Focus

1. GitHub の画面に貼るとき末尾に改行・空白が付いた値 → 黙って入れずに、名前を示して止まる（Task 1 `test_rejects_surrounding_whitespace`）
2. Variables ではなく Secrets に `MEMORY_SERVICE_URL` を入れてしまった → `vars.` が空になり「MEMORY_SERVICE_URL がありません」で止まる（Task 1 `test_rejects_missing`。文書の表で種類を明記）
3. `http://` や `https://` だけの URL → 止まる（Task 1 `test_rejects_bad_url`）
4. 値に `$`・`"`・`\`・日本語が入っている → JSON で壊れずにそのまま入る（Task 1 `test_special_chars_roundtrip`）
5. 検査に失敗したときに値がログに出る → 出さない（Task 1 `test_error_does_not_print_values`）

---

### Task 1: secret の JSON を作るスクリプト

**Files:**
- Create: `scripts/make-worker-secrets.py`
- Create: `tests/test_make_worker_secrets.py`
- Modify: `tests/run_all_tests.sh:380`（pytest の並びに `tests/test_make_worker_secrets.py` を足す）
- Modify: `tests/README.md`（`test_make_prod_wrangler.py` の節の後に同じ形の節を足す）

**Interfaces:**
- Produces:
  - `build_secrets(env: Mapping[str, str]) -> tuple[dict[str, str], dict[str, str]]` — `(memory, web)` を返す。`memory == {"ADMIN_API_KEY": ...}`、`web == {"SESSION_SECRET": ..., "MEMORY_SERVICE_URL": ...}`。不正なら `ValueError`（文に名前だけ）
  - CLI: `ADMIN_API_KEY=... SESSION_SECRET=... MEMORY_SERVICE_URL=... python3 scripts/make-worker-secrets.py <memory の出力先> <web の出力先>` → 成功で 0、失敗で 1（何も書かない）

- [ ] **Step 1: テストを書く**（`tests/test_make_worker_secrets.py`。fixture `M` は `test_make_prod_wrangler.py` と同じ importlib の形）

```python
GOOD = {"ADMIN_API_KEY": "a" * 40, "SESSION_SECRET": "s" * 32,
        "MEMORY_SERVICE_URL": "https://isac-memory.example.workers.dev"}

def test_splits_per_worker(M):
    mem, web = M.build_secrets(GOOD)
    assert mem == {"ADMIN_API_KEY": "a" * 40}
    assert web == {"SESSION_SECRET": "s" * 32, "MEMORY_SERVICE_URL": GOOD["MEMORY_SERVICE_URL"]}

@pytest.mark.parametrize("name", list(GOOD))
def test_rejects_missing(M, name):          # 無い・空の両方
    for env in ({k: v for k, v in GOOD.items() if k != name}, {**GOOD, name: ""}):
        with pytest.raises(ValueError, match=name):
            M.build_secrets(env)

def test_session_secret_length_boundary(M):  # 31 は断る、32 は通る
    with pytest.raises(ValueError, match="SESSION_SECRET"):
        M.build_secrets({**GOOD, "SESSION_SECRET": "s" * 31})
    M.build_secrets({**GOOD, "SESSION_SECRET": "s" * 32})

@pytest.mark.parametrize("url", ["http://x.example", "https://", "isac.example", "ftp://x", " https://x.example"])
def test_rejects_bad_url(M, url): ...        # ValueError, match="MEMORY_SERVICE_URL"

@pytest.mark.parametrize("name", list(GOOD))
@pytest.mark.parametrize("wrap", [lambda v: v + "\n", lambda v: " " + v, lambda v: v + "\t"])
def test_rejects_surrounding_whitespace(M, name, wrap): ...   # ValueError, match=name

def test_rejects_control_chars_inside(M): ...  # "a\x00b"・"a\nb" を含む ADMIN_API_KEY は断る

def test_special_chars_roundtrip(tmp_path): # CLI で書いた JSON を json.load すると元の値と一致
    # ADMIN_API_KEY = 'x$HOME"\\y日本語' + "a" * 20

def test_cli_writes_files_mode_600(tmp_path): # 終了コード 0、2 ファイルとも stat の下位 9 ビットが 0o600
def test_cli_missing_writes_nothing(tmp_path): # 1 つ欠け → 終了コード 1、どちらの出力先も存在しない
def test_error_does_not_print_values(tmp_path): # SESSION_SECRET が短い → stdout+stderr に ADMIN_API_KEY・SESSION_SECRET の値が含まれない
def test_cli_wrong_arg_count(tmp_path): # 引数 1 個 → 終了コード 1
```

CLI のテストは `subprocess.run([sys.executable, SCRIPT, ...], env=...)` で、環境から 3 つの名前を除いた上で必要な値だけ足す（`test_make_prod_wrangler.py` の `_run` と同じ形）。

- [ ] **Step 2: 失敗を確かめる**

Run: `pytest tests/test_make_worker_secrets.py -q`
Expected: FAIL（スクリプトが無い）

- [ ] **Step 3: `scripts/make-worker-secrets.py` を書く**

先頭の docstring に用途（deploy.yml が使う・値は環境変数から・ログに出さない）と使い方。検査の順: 3 つの名前それぞれ「ある・空でない」→「前後に空白が無い（`v != v.strip()` なら断る）」→「制御文字（`ord(c) < 0x20` か `0x7f`）が無い」→ 個別の条件（長さ・URL は `urllib.parse.urlsplit` で `scheme == "https"` かつ `netloc` がある）。
`main` は `build_secrets` が通ってから 2 ファイルを `os.open(path, O_WRONLY|O_CREAT|O_TRUNC, 0o600)` で書き（既存ファイルの権限も `os.fchmod(fd, 0o600)` でそろえる）、`json.dump(..., ensure_ascii=False)`。成功時は出力先のパスだけを表示。

- [ ] **Step 4: 通ることを確かめる**

Run: `pytest tests/test_make_worker_secrets.py tests/test_make_prod_wrangler.py -q`
Expected: すべて PASS

- [ ] **Step 5: `run_all_tests.sh` と `tests/README.md` に足して、コミット**

```bash
git add scripts/make-worker-secrets.py tests/test_make_worker_secrets.py tests/run_all_tests.sh tests/README.md
git commit -m "デプロイ: Worker の secret を検査して JSON を作るスクリプト"
```

### Task 2: デプロイのワークフローと文書

**Files:**
- Modify: `.github/workflows/deploy.yml`
- Modify: `docs/TEAM_SHARING.md`（6.7・6.8。全文を読んでから）
- Modify: `web/README.md`（本番へのデプロイ。全文を読んでから）
- Modify: `CLAUDE.md`（技術的決定事項のデプロイの行）
- Modify: `docs/superpowers/specs/2026-12-05-tag-deploy-design.md`（「Worker 側の secret はそのまま」の行に、この設計で改めたと注記）

**Interfaces:**
- Consumes: Task 1 の CLI（`python3 scripts/make-worker-secrets.py <memory> <web>`）

- [ ] **Step 1: `deploy.yml` を直す**
  - 先頭のコメントの「要る Secrets」に `ADMIN_API_KEY`・`SESSION_SECRET`、Variables の `MEMORY_SERVICE_URL` を足す
  - 「main に入っているコミットか確かめる」の直後（`setup-node` より前でよい。D1 の更新より必ず前）に「Worker の secret を確かめて用意する」ステップ:
    `env:` で `ADMIN_API_KEY: ${{ secrets.ADMIN_API_KEY }}`・`SESSION_SECRET: ${{ secrets.SESSION_SECRET }}`・`MEMORY_SERVICE_URL: ${{ vars.MEMORY_SERVICE_URL }}` を**このステップにだけ**渡し、
    `python3 scripts/make-worker-secrets.py "$RUNNER_TEMP/memory-secrets.json" "$RUNNER_TEMP/web-secrets.json"`
  - 「Memory Service をデプロイする」: `npx wrangler -c wrangler.prod.toml deploy --secrets-file "$RUNNER_TEMP/memory-secrets.json"`
  - 「管理画面をデプロイする」: 末尾に `--secrets-file "$RUNNER_TEMP/web-secrets.json"`
  - 最後に `if: always()` で 2 ファイルを `rm -f` するステップ

- [ ] **Step 2: 確かめる**

Run（YAML として読めること）: `python3 -c 'import yaml,sys; yaml.safe_load(open(".github/workflows/deploy.yml"))'`
Run（wrangler が `--secrets-file` を受け付けること。値はダミー）: Task 1 の CLI でスクラッチパッドに 2 ファイルを作り、
`cd memory-service && npx wrangler deploy --dry-run --outdir <scratch>/out --secrets-file <memory の JSON>` と、
`web` をビルド済みなら `cd web && ../memory-service/node_modules/.bin/wrangler deploy --dry-run -c dist/ssr/wrangler.json --outdir <scratch>/out2 --secrets-file <web の JSON>`
Expected: どちらも bindings に secret の名前が `"(hidden)"` で出て、`--dry-run: exiting now.`（値は出ない）

- [ ] **Step 3: 文書を直す**
  - TEAM_SHARING.md 6.8「最初に 1 回やること」の表に 3 つを足す（`ADMIN_API_KEY`・`SESSION_SECRET` は Secrets、`MEMORY_SERVICE_URL` は **Variables**。`SESSION_SECRET` の作り方 `openssl rand -base64 48 | tr -d '\n'`）。「ワークフローでは扱わない」の行を「毎回 GitHub の値で入れる。値が無い・不正ならデプロイ全体が何も変えずに止まる。GitHub の `SESSION_SECRET` を変えると次のデプロイで全員のログインが切れる」に改める
  - 6.8 に「いまの本番から移るとき」（`ADMIN_API_KEY` はいまの値を入れる。`SESSION_SECRET` は控えていないので新しく作る＝最初のデプロイで 1 回ログインが切れる。`MEMORY_SERVICE_URL` はいまの URL）
  - 6.7・`web/README.md`: 手での `secret put` は「自動デプロイを使わないとき」の手順として残し、自動デプロイを使うなら 6.8 の GitHub の設定で入ると書く
  - ⚠️ 未確認として明記: `--secrets-file` で既存の同じ名前の secret が上書きされること（最初のタグで確かめる）
  - CLAUDE.md の技術的決定事項のデプロイの行に「Worker の secret（`ADMIN_API_KEY`・`SESSION_SECRET` は Secrets、`MEMORY_SERVICE_URL` は Variables）も GitHub に置き、デプロイのたびに `--secrets-file` で入れる」を足す

- [ ] **Step 4: テストを流す**

Run: `bash tests/run_all_tests.sh`
Expected: すべて PASS（SKIPPED なし）

- [ ] **Step 5: コミット**

```bash
git add .github/workflows/deploy.yml docs/TEAM_SHARING.md web/README.md CLAUDE.md docs/superpowers/specs/2026-12-05-tag-deploy-design.md
git commit -m "デプロイ: Worker の secret を GitHub の Secrets／Variables から毎回入れる"
```
