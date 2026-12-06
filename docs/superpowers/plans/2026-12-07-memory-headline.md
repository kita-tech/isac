# 記憶の見出し（headline）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 記憶に見出しの欄 `headline` を足し、todo 以外の保存と本文の書き換えで必須にする。書き手（自動要約のワーカー・スキル・フック・管理画面）が見出しを送るようにし、既存の記憶はスクリプトで埋める。

**Architecture:**
- Memory Service（TypeScript）に列 `headline` を足し、検査と必須の判定を入れる。
- 書き手は、それぞれの場所で見出しを作って送る。
- 見出しの指示は、自動要約のワーカーの定数 `HEADLINE_INSTRUCTIONS` の 1 か所に置く。

**Tech Stack:** TypeScript（Hono・node:sqlite・D1）、Python 3.11（ワーカー・スクリプト・pytest）、Bash（フック）、React（管理画面 `web/`）

**Spec:** `docs/superpowers/specs/2026-12-07-memory-headline-design.md`（必ず全文読むこと）

## Global Constraints

- 見出しの検査:
  - 前後の空白を除く。
  - 1 文字以上、**80 文字**（コードポイント）以内。
  - `\n`・`\r` を含まない。
  - 制御文字と NUL はほかの項目と同じく除く。
- 必須にする所（無い・不正なら 422）:
  - `POST /store` と `POST /batch` の保存（`key` での上書きを含む）で、type が `todo` 以外の記憶
  - `PATCH /memory/{id}` で、todo 以外の記憶の**本文の値が実際に変わる**とき
- 任意の所:
  - todo
  - 本文を変えない `PATCH`
  - `/import`・`/projects/{id}/import`。見出しが不正なら、見出しだけを無しにして記憶は入れ、応答で知らせる
- 見出しは検索用の列（`derivedColumns`）に入れない。`summary` の扱いは変えない。
- テストのために必須を外す逃げ道（環境変数など）を作らない。
- Memory Service に LLM を入れない。
- スキル・サブエージェントのコード例は `isac-curl` を使い、`printf '%s\n'` で jq に渡す（CLAUDE.md）。
- 変異の確認（CLAUDE.md「開発フロー」）を各タスクで行い、結果を報告に書く。
- コミットの末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` を付ける。モデル名はコミットに書かない。

## Review Focus

1. `key` での上書きと `/batch` の中の保存も、見出しが無ければ断られること（`/store` だけを直して漏れやすい）。
2. `PATCH` で同じ本文を送り直したとき・本文の前後の空白だけが違うときに、断らないこと（「実際に変わる」の比較は、保存される値どうしで行う）。
3. 見出しの値が 80 文字ちょうど（通る）・81 文字（断る）・空白だけ（断る）・絵文字などの 4 バイトの文字（コードポイントで数える）。
4. `post-edit.sh` で、長い・日本語のファイル名でも見出しが 80 文字に収まり、保存が断られないこと（失敗が `|| true` で黙って消える）。
5. 自動要約のワーカーで、見出しが一部の記憶にだけ欠けたとき、ほかの記憶は保存されること。

---

### Task 1: Memory Service — 列・検査・返す所

**Files:**
- Create: `memory-service/migrations/0003_headline.sql`
- Modify:
  - `memory-service/src/core/constants.ts`（`MAX_HEADLINE_LENGTH = 80`）
  - `memory-service/src/core/validate.ts`（`MemoryEntryModel`・`MemoryUpdateModel`・`MemoryEntry` に `headline`）
  - `memory-service/src/core/memory.ts`（行の型と返す形に `headline`）
  - `memory-service/src/routes/store.ts`・`update.ts`・`batch.ts`・`import_new.ts`・`/import` の処理（列を書く）
  - revisions を書く所すべて
  - `memory-service/src/db/migrate.ts`（マイグレーションの一覧に入れる必要があれば）
- Test:
  - `memory-service/test/write.test.ts`（または新しい `test/headline.test.ts`）
  - `tests/test_service_worker.sh`（全項目を上限まで使った記憶に headline 80 文字を足す）

**Interfaces:**
- Produces:
  - `MAX_HEADLINE_LENGTH: number`（80）
  - `normalizeHeadline(raw: unknown): { ok: true; value: string } | { ok: false; reason: string }`（`src/core/memory.ts`）。前後の空白を除き、空・81 文字以上・改行入りを不可にする。
  - 記憶を返すすべての JSON に `headline: string | null`。

- [ ] **Step 1: 失敗するテストを書く**
  - `normalizeHeadline`: `"a".repeat(80)` → ok。`"a".repeat(81)`・`"   "`・`"x\ny"`・`"x\ry"` → 不可。`" 見出し "` → `"見出し"`。`"😀".repeat(80)` → ok。
  - `POST /store` に `headline` を付けて保存 → `GET /memory/{id}` と `/search` の結果に同じ `headline` が出る。
  - `PATCH` で `headline` を変える → 前の版が `memory_revisions` に `headline` 付きで残る。
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/run_all_tests.sh --unit-only`
- [ ] **Step 3: 実装する**
  - `0003_headline.sql` は `ALTER TABLE memories ADD COLUMN headline TEXT;` と `ALTER TABLE memory_revisions ADD COLUMN headline TEXT;`。
  - モデルの `headline` は任意（この Task では必須にしない）。
- [ ] **Step 4: 通ることを確かめる**: `bash tests/run_all_tests.sh --unit-only` と `bash tests/run_all_tests.sh --worker-only`。全項目を上限まで使った記憶が D1 に戻せること。
- [ ] **Step 5: 変異の確認をしてコミット**

### Task 2: Memory Service — 必須にする（と既存のテスト・スクリプトの書き手を直す）

**Files:**
- Modify:
  - `store.ts`・`batch.ts`（todo 以外で必須）
  - `update.ts`（本文が変わるとき必須）
  - `import_new.ts`・`/import`（不正なら見出しだけ落とし、応答の `headline_dropped: string[]` に元の ID を入れる）
- Modify（見出しを付ける）:
  - `tests/test_memory_service.py`・`test_permission.py`・`test_hooks.sh`（フックを経ない保存の所）・`test_cli.sh`・`test_service_worker.sh`・`test_integration.sh`・`test_todo.sh`（todo 以外の保存）・`test_retag_memories.py`・`test_prune_memory_fragments.py`・`test_eval_context.py`・`test_trial_memory_index.py`・`test_web.sh`、`memory-service/test/*.test.ts`
  - `scripts/measure-cloudflare.py`
- Test: `memory-service/test/headline.test.ts`、`tests/test_memory_service.py` に見出しの節

**Interfaces:**
- Consumes: Task 1 の `normalizeHeadline`
- Produces:
  - 422 の `detail` の文に「見出し（headline）」の語と、書くこと（何についての記憶か・どんなときに要るか、答えは書かない、80 文字以内の 1 行）を入れる。
  - `/import` 系の応答に `headline_dropped`（無ければ付けない）。

- [ ] **Step 1: 失敗するテストを書く**
  - 見出しの無い `POST /store`（knowledge・decision・work）→ 422、`detail` に `headline`。
  - 見出しの無い todo → 200。
  - `key` 付きで 2 回目の保存に見出しが無い → 422。
  - `/batch` で 2 件中 1 件に見出しが無い → 422 で、どちらも保存されない。
  - `PATCH` で本文を変え、見出しが無い → 422。本文は変わっていない。
  - `PATCH` で同じ本文・タグだけ・要確認の印だけ → 200。
  - `PATCH` で todo の本文を変える → 200。
  - `/import` で見出しが 81 文字の項目 → 記憶は入り、`headline` は `null`、`headline_dropped` にその ID が入る。
- [ ] **Step 2: 落ちることを確かめる**
- [ ] **Step 3: 実装する**: 本文が変わったかは、保存される値（制御文字を除いた後）どうしで比べる。
- [ ] **Step 4: 既存のテストとスクリプトの保存に見出しを付ける**
  - Python のテストは、共通の小さな関数（例: `def with_headline(payload)`）で足してよい。ただし、必須を外すスイッチにはしない。
- [ ] **Step 5: 通ることを確かめる**: `bash tests/run_all_tests.sh`（全部。SKIPPED があれば探して流す）
- [ ] **Step 6: 変異の確認をしてコミット**

### Task 3: 自動要約のワーカー

**Files:**
- Modify:
  - `.claude/hooks/auto-summary-worker.py`
  - `scripts/trial-memory-headlines.py`（`HEADLINE_INSTRUCTIONS` をワーカーから読み込むように変える）
- Test: `tests/test_auto_summary_worker.py`

**Interfaces:**
- Produces:
  - `HEADLINE_INSTRUCTIONS: str`（ワーカーのモジュールの定数。文は試作の `scripts/trial-memory-headlines.py` の `HEADLINE_INSTRUCTIONS` と一字一句同じ）
  - `HEADLINE_MAX = 80`
- 要約役の答えの JSON 例（`INSTRUCTIONS` の最後の形）に `"headline": "80文字以内の見出し（何についての記憶か・どんなときに要るか。答えは書かない）"` を足す。
- 指示に、見出しの決まりと「全部の記憶に 1 つずつ見出しを付けて答えに入れる」を足す。

- [ ] **Step 1: 失敗するテストを書く**
  - 要約役のスタブが 2 件を返し、1 件だけ `headline` が無い → 見出しのある 1 件だけが `/store` に送られ、ログに見出しの欠けが出る。
  - 81 文字以上の見出しは 80 文字に切って送る。
  - 送る本文に `headline` が入っている。
  - `INSTRUCTIONS` に `"headline"` の語がある。
  - ワーカーの `HEADLINE_INSTRUCTIONS` と試作スクリプトの値が同じ（試作スクリプトがワーカーから読み込んでいる）。
- [ ] **Step 2〜4: 落ちる → 実装 → 通る**: `bash tests/run_all_tests.sh --hooks-only`。ワーカーのテストがどこで流れるかは `tests/README.md` で確かめる。
- [ ] **Step 5: 変異の確認をしてコミット**

### Task 4: `post-edit.sh`

**Files:**
- Modify: `.claude/hooks/post-edit.sh`
- Test: `tests/test_hooks.sh`

**Interfaces:**
- 見出しの形: `「<ファイル名>」の編集の記録。このファイルの変更の経緯を追うときに要る`。
  - 80 文字を超えるときは、ファイル名を先頭から削って `…` を付け、全体を 80 文字に収める（コードポイントで数える。jq で組み立ててよい）。

- [ ] **Step 1: 失敗するテストを書く**
  - 普通のファイル名 → 保存された記憶の `headline` が上の形。
  - 200 文字の日本語のファイル名 → `headline` が 80 文字以内で、保存されている（422 で黙って消えていない）。
- [ ] **Step 2〜4: 落ちる → 実装 → 通る**: `bash tests/run_all_tests.sh --hooks-only`
- [ ] **Step 5: 変異の確認をしてコミット**

### Task 5: スキル・サブエージェント

**Files:**
- Modify:
  - `.claude/skills/isac-decide/SKILL.md`・`isac-save-memory/SKILL.md`・`isac-pr-review/SKILL.md`（保存と、本文を書き換える PATCH の追記）・`isac-memory/SKILL.md`（保存の例があれば）
  - `.claude/agents/memory-classifier.md`・`memory-editor.md`（本文を直す例で見出しも送る）
- Test: `tests/test_cli.sh`（保存例の検査に `headline` を足す）

**Interfaces:**
- 書く決まりの文（各ファイルに同じ趣旨で）: 「何についての記憶か」と「どんなときに要るか」を 80 文字以内の 1 行で書く。答え（事実・数字・手順・結論）は書かない。
- 例は試作の指示と同じ組を使う:
  - ×「記憶の本文は 10,000 文字までに決めた」
  - ○「記憶の本文の長さの上限を決めた経緯。上限を変えるときや長い記憶を保存するときに要る」
- `test_cli.sh` の検査:
  - todo 以外の保存（`POST /store`）のコードブロックが `headline` を送っていること。
  - 本文を送る `PATCH` のコードブロックが `headline` も送っていること。
  - todo のスキル（`isac-todo`・`isac-later`）は対象外。

- [ ] **Step 1: 失敗する検査を書く**: `test_cli.sh` に足し、今のスキルで落ちることを確かめる。
- [ ] **Step 2: スキル・サブエージェントを直す**
- [ ] **Step 3: 通ることを確かめる**: `bash tests/run_all_tests.sh --cli-only`
- [ ] **Step 4: 変異の確認をしてコミット**

### Task 6: 管理画面（`web/`）

**Files:**
- Modify:
  - `web/src/lib/memory-form.ts`（`headline` の欄・検査・送る本文）
  - `web/src/lib/types.ts`
  - `web/src/components/memory-form-view.tsx`
  - `web/pages/memories/[id].tsx`（詳細に表示）
- Test: `web/src/lib/memory-form.test.ts`、`web/e2e/`（作成のフォームで見出しを入れる所があれば直す）

**Interfaces:**
- `MAX_HEADLINE_LENGTH = 80`（`web/src/lib/memory-form.ts`。サーバと同じ値）
- 検査:
  - 作成で todo 以外は必須。
  - 編集では、本文を変えたとき（todo 以外）は必須。
  - 80 文字・改行の検査はサーバと同じ。
- 編集の本文（PATCH）: 見出しが前と変わったか、本文を変えたときに `headline` を送る。

- [ ] **Step 1: 失敗するテストを書く**（`memory-form.test.ts`）
  - 作成（knowledge）で見出しが空 → エラー「見出しを入力してください」。
  - 作成（todo）で空 → エラーなし。
  - 編集で本文を変えて見出しを消す → エラー。
  - 編集でタグだけ変える → `headline` を送らない。
  - 81 文字 → エラー。
- [ ] **Step 2〜4: 落ちる → 実装 → 通る**: `bash tests/run_all_tests.sh --web-only`
- [ ] **Step 5: 変異の確認をしてコミット**

### Task 7: 既存の記憶を埋めるスクリプト

**Files:**
- Create:
  - `scripts/backfill-headlines.py`
  - `tests/test_backfill_headlines.py`
- Modify: `tests/run_all_tests.sh`（pytest の一覧に足す）

**Interfaces:**
- Consumes: ワーカーの `HEADLINE_INSTRUCTIONS`・`HEADLINE_MAX`（Task 3）。試作の `parse_headlines` の考え方（ID の欠け・余り・改行・80 文字超えは読めないとする）。
- CLI:
  - `python3 scripts/backfill-headlines.py plan [--project ID] [--from-trial PATH]`
    - 見出しの無い記憶を取る（todo・廃止済み・暫定を除く）。取るのは `GET /export/{project}` か、それで足りなければ `/search` から。廃止・暫定の除き方は `/export` の仕様で確かめる。
    - 20 件ずつ `claude -p`（フックを止める: `ISAC_AUTO_SUMMARY_WORKER=1`）に作らせる。
    - 案を `~/.isac/headlines/plan-<日時>.json`（ディレクトリ 700・ファイル 600）に書く。
    - `--from-trial` は、試作の `~/.isac/eval/headlines.json` にある ID の見出しを、作り直さずに案に使う。
  - `python3 scripts/backfill-headlines.py apply <案のファイル>`: 案の記憶ごとに `PATCH /memory/{id}` で `{"headline": ...}` だけを送る。
    - すでに見出しのある記憶は飛ばす。
    - 結果（反映・飛ばし・失敗の数）を出す。
    - 1 件でも失敗があれば終了コード 1。
- 案のファイルの形: `{"created_at", "instructions_sha", "items": [{"id", "headline", "content_head"}]}`。`content_head` は人が確かめるための本文の先頭 200 文字。

- [ ] **Step 1: 失敗するテストを書く**（claude はスタブ）
  - 対象の絞り込み（todo・見出しのある記憶を外す）
  - 案のファイルの権限が 600
  - `--from-trial` の ID は claude を呼ばない
  - apply は見出しのある記憶を飛ばす
  - apply は `headline` だけを送る（本文を送らない）
  - 読めない答えのまとまりは 1 回やり直して、駄目なら飛ばす
- [ ] **Step 2〜4: 落ちる → 実装 → 通る**: `python3 -m pytest -q tests/test_backfill_headlines.py`
- [ ] **Step 5: 変異の確認をしてコミット**

### Task 8: 文書

**Files:**
- Modify:
  - `docs/MEMORY_SERVICE.md`: 欄、必須の扱い（表）、「項目の長さの上限」の行（80 文字・320 バイト）、`PATCH` の扱い、import の `headline_dropped`
  - `CLAUDE.md`: 技術的決定事項に 1 項目。`scripts/` の一覧に `backfill-headlines.py`。長さの上限の項目に見出し
  - `docs/DESIGN_auto_summary.md`: 要約役の答えの形に `headline`
  - `docs/TEAM_SHARING.md`: 既存の記憶への反映の手順（`isac backup` → plan → 人が確かめる → apply）を書くなら、ここか `MEMORY_SERVICE.md`
- 関連する文書は全文読んでから直す（CLAUDE.md の決まり）。

- [ ] **Step 1: 各文書を全文読み、食い違う所を直す**
- [ ] **Step 2: `bash tests/run_all_tests.sh --cli-only`**（文書を検査するテストがあれば）
- [ ] **Step 3: コミット**
