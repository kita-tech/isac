# 場面で引く PR1「記憶に場面を付ける」 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 記憶に「要る場面」（`scenes`）を持たせ、書き手が付け、今ある記憶にも付けられるようにする。注入の動きはまだ変えない。

**Architecture:** `headline` を足したときと同じ道筋（列 → 検査 → 書く所・返す所・持ち運び → 書き手 → 付け直しのスクリプト）をたどる。違いは、必須にせず、無ければ警告だけにすること。

**Tech Stack:** TypeScript（Hono・`Db`。node:sqlite と D1）、Python 3.11、Bash

**Spec:** docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md（§1・§6。続きは [PR2 の計画](2026-12-11-memory-scenes-2-find.md)）

## Global Constraints

- 場面の値と順: `design`・`build`・`test`・`review`・`release`・`investigate`・`operate`。元は `memory-service/src/core/constants.ts` の `MEMORY_SCENES`。
- 省略できる。todo 以外で場面が付かなければ応答の `warnings` で知らせる。知らない値は 422。重複は 1 つ。
- 保存の形は JSON の配列（`MEMORY_SCENES` の順に並べる）。無ければ NULL。空の配列は、`/store`・`/batch` では省略と同じ、`PATCH` では「場面を外す」（NULL に戻す）。`PATCH` の null・省略は「変えない」。
- 検索の順位・`/context` の結果は変えない（`derivedColumns` に入れない）。
- 当てたマイグレーションは書き換えない。アプリ本体は `src/db/types.ts` の `Db` だけを使う。Memory Service に LLM を入れない。
- コード例は `isac-curl` と `printf '%s\n'`（CLAUDE.md）。
- worktree では git のコマンドを 1 つずつ単独で流す。テスト用の Docker は worktree の間で共有なので、同時に流さない。
- コミットの末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。push・PR は人が頼むまでしない。

## Review Focus

- `key` での上書き（自動要約の 2 回目）で `scenes` を省略しても、前に付けた場面が消えない → Task 1
- 取り込みのファイルの `scenes` が不正（文字列・知らない値・数）でも、記憶そのものは入る → Task 1
- 要約役が知らない場面・日本語の場面名を返しても、その記憶の保存が 422 で失われない → Task 2
- 付け直しの途中で人が場面を付けた記憶を、apply が上書きしない → Task 3
- 1 件の答えが崩れても、まとまりの残りが案に残り、流し直せば続きから付く → Task 3

---

### Task 1: Memory Service — 列・検査・持ち運び

**Files:**
- Create: `memory-service/migrations/0005_scenes.sql`, `memory-service/test/scenes.test.ts`
- Modify: `memory-service/src/core/constants.ts`・`core/validate.ts`（`MemoryEntryModel`・`MemoryEntry`・`MemoryUpdateModel`）・`core/memory.ts`（`MemoryRow`・`MemoryResponse`・`rowToMemory`）、`src/routes/store.ts`・`update.ts`（と revisions の応答）・`admin.ts`（export・`parseImportItem`・`importStatement`）・`import_new.ts`
- Modify（マイグレーションの一覧）: `memory-service/test/app.test.ts:303`・`:406`、`test/gaps.test.ts:594`
- Modify（警告が増えて落ちるもの）: `tests/test_memory_service.py` 3540〜3630 付近（`warnings` の件数を見ているテスト。分類の警告を見るテストの保存に `scenes` を足す）と、ほかに落ちたもの
- Test: `memory-service/test/scenes.test.ts`、`tests/test_service_worker.sh:194`・`:208`（全項目を上限まで使う記憶に場面 7 個）
- Docs: `docs/MEMORY_SERVICE.md`

**Interfaces:**
- Produces:
  - `MEMORY_SCENES: readonly string[]`、`SCENES_MISSING: string`（警告の文）
  - `normalizeScenes(raw: unknown): { ok: true; value: string[] | null } | { ok: false; reason: string }`（`core/memory.ts`。空の配列・null は `null`）
  - 記憶を返すすべての JSON と `/export` に `scenes: string[]`（無ければ `[]`）
  - `POST /store`・`/batch` の entry と `PATCH` の本文に `scenes`

- [ ] **Step 1: 失敗するテストを書く**（`scenes.test.ts`。`headline.test.ts` の `newDb`・`client` と同じ作り）

```ts
test("normalizeScenes: 決まった順に並べ、重複を除く", () => {
  assert.deepEqual(normalizeScenes(["test", "design", "test"]), { ok: true, value: ["design", "test"] });
  for (const none of [null, undefined, []]) assert.deepEqual(normalizeScenes(none), { ok: true, value: null });
  for (const bad of [["設計"], ["Design"], [""], ["design", "x"], "design", [1], {}]) assert.equal(normalizeScenes(bad).ok, false);
});
```

  ほかのテストの名前と、確かめること:
  - 「保存した場面が、/memory/{id}・/search・/context・/export に出る」: `["test","design"]` で保存 → どれも `["design","test"]`。場面なしは `[]`、DB は NULL
  - 「知らない場面は /store・/batch・PATCH で 422」: `/batch` は 1 件でも不正なら何も書かれない。`PATCH` の後も前の場面のまま
  - 「場面の無い保存は警告する」: knowledge で `warnings` に「場面」を含む 1 件。todo では無し。場面付きでは無し
  - 「key での上書きで省略すると前の場面が残る」: 残り、警告も出ない。値を送れば置き換わる
  - 「PATCH: 値で置き換え・null と省略は変えない・空の配列で外す」: 前の版が `GET /memory/{id}/revisions` に `scenes` 付きで残る
  - 「取り込みで持ち運ぶ」: `/import`・`/projects/{id}/import` とも `["build"]` が入る。`"build"`・`["x"]`・`5` は記憶が入り場面だけ `[]`。`scenes` の無い古い書き出しも入る。見出しが正しければ `headline_dropped` は付かない
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/run_all_tests.sh --unit-only` → `normalizeScenes` が無くて FAILED
- [ ] **Step 3: 実装する**
  - `0005_scenes.sql`: `memories` と `memory_revisions` に `ALTER TABLE … ADD COLUMN scenes TEXT;`
  - モデルは `{ kind: "strList" }`・`nullable: true`。値の検査は `prepareEntry` と `updateMemory` で `normalizeScenes`
  - `planStore`: `const scenes = entry.scenes ?? existing?.scenes`（前の行は JSON の文字列）。INSERT・UPDATE・`view.set`・`saveRevisionStatement` に足す。結果が NULL で todo 以外なら `SCENES_MISSING` を警告に足す
- [ ] **Step 4: 通ることを確かめる**: `bash tests/run_all_tests.sh --unit-only`、`--pytest-only`、`--worker-only`（書き出して戻せる）。どれも失敗 0
- [ ] **Step 5: 文書**: `docs/MEMORY_SERVICE.md` を全文読み、欄・省略の扱い・警告・取り込みを書く
- [ ] **Step 6: 変異の確認**（key 上書きの `existing?.scenes`・取り込みの検査・PATCH の空配列を 1 つずつ壊して落ちる）をしてコミット: `記憶: 要る場面（scenes）の欄を足す`

### Task 2: 書き手が場面を付ける

**Files:**
- Modify: `.claude/hooks/auto-summary-worker.py`、`.claude/hooks/post-edit.sh`（決まった `["build"]`）、`.claude/skills/{isac-decide,isac-save-memory,isac-memory,isac-pr-review}/SKILL.md`、`.claude/agents/{memory-classifier,memory-editor}.md`
- Test: `tests/test_auto_summary_worker.py`、`tests/test_cli.sh`（916〜956 の見出しの検査と同じ所）、`tests/test_hooks.sh`（post-edit）

**Interfaces:**
- Consumes: Task 1 の `scenes`
- Produces（ワーカーのモジュールの定数・関数。Task 3 と PR2 が使う）:
  - `SCENES: tuple[str, ...]`（`MEMORY_SCENES` と同じ並び）
  - `SCENE_RULES: str`（場面の表と選び方の文。1 か所に置く）
  - `clean_scenes(value: object) -> list[str]`（知らない値・文字列でない値を落とし、決まった順・重複なし。配列でなければ `[]`）

- [ ] **Step 1: 失敗するテストを書く**
  - `test_scenes_match_memory_service`: `constants.ts` の `MEMORY_SCENES` と `W.SCENES` が同じ（168 行目のカテゴリのテストと同じ読み方）
  - `test_clean_scenes`: `["test","design","設計",3,"test"]` → `["design","test"]`、`"design"`・`None` → `[]`
  - `test_parse_and_build_send_scenes`: 案の `"scenes": ["test","xx"]` → entry の `scenes` が `["test"]`。空なら entry に `scenes` を入れない（key の上書きで前の値を残すため）
  - `test_instructions_ask_for_scenes`: `INSTRUCTIONS` に `SCENE_RULES` と、答えの形の `"scenes"` がある
  - `test_cli.sh`: todo 以外の `POST /store` の例がすべて `scenes` を送る（`examples_missing_keys store scenes`）。検査が、`scenes` の無い例・`metadata` の中だけの例を見つける。`isac-decide`・`isac-save-memory`・`isac-memory`・`memory-classifier` の文に 7 つの値がすべてある
  - `test_hooks.sh`: post-edit の保存の `scenes` が `["build"]`
- [ ] **Step 2: 落ちることを確かめる**: `python3 -m pytest tests/test_auto_summary_worker.py -k scenes`、`bash tests/test_cli.sh` → FAIL
- [ ] **Step 3: 実装する**。`SCENE_RULES` の文:

```
【場面（scenes）】その記憶が要る場面を、次から当てはまるだけ選ぶ（1 個以上。念のための場面は入れない）。
何についての記憶かではなく、どの場面の作業をする人が、始める前に知っておくべきかで選ぶ。
- design: 設計。方針を決める、案を比べる、仕様を相談する、設計書や計画を書く。その話題を変える人が知るべき理由・制約・採らなかった案もここ
- build: 実装。コード・フック・スキル・文書を書く、直す
- test: テスト。テストを書く・流す、効果を測る
- review: PR・レビュー。コミット、PR を作る、コードレビュー、CI
- release: リリース。マージ後の後片付け、デプロイ、更新の配布、データの移行
- investigate: 調査。原因や現状を調べる、ログ・データ・記憶を見る、集計する
- operate: 起動・操作。サーバーや画面の起動・停止、ブラウザや外部サービスの操作、環境の準備
```

  スキル・エージェントには同じ表を短く書く（`isac-pr-review` の知見の保存は決まった `["review"]`）。`memory-editor` は、場面だけの `PATCH` の例を足す。
- [ ] **Step 4: 通ることを確かめる**: Step 2 のコマンドと `bash tests/test_hooks.sh` → 失敗 0
- [ ] **Step 5: 文書**: `docs/DESIGN_auto_summary.md`（要約役の答えの形）を全文読み、直す
- [ ] **Step 6: 変異の確認をしてコミット**: `書き手: 記憶に場面を付けて保存する`

### Task 3: 今ある記憶に付けるスクリプト

**Files:**
- Create: `scripts/backfill-scenes.py`、`tests/test_backfill_scenes.py`
- Modify: `tests/run_all_tests.sh`（`test_backfill_headlines.py` と同じ所で流す）
- Docs: `docs/MEMORY_SERVICE.md`、`CLAUDE.md`（scripts の一覧・技術的決定事項・保存のルール・API の例）

**Interfaces:**
- Consumes: ワーカーの `SCENE_RULES`・`SCENES`・`clean_scenes`。`backfill-headlines.py` を importlib で読み込み、`fetch_memories`・`http_json`・`memory_url`・`run_claude`・`describe_error` を使う（`backfill-headlines.py` の動きは変えない）
- Produces: `plan [--project P]` / `apply <案>`。案は `~/.isac/scenes/plan-<日時>.json`（ディレクトリ 700・ファイル 600）に `{"created_at","memory_url","items":[{"id","scenes","headline","content_head"}],"skipped":[{"id","reason"}]}`。終了コードは `backfill-headlines.py` と同じ（0・1・2）

- [ ] **Step 1: 失敗するテストを書く**（`test_backfill_headlines.py` と同じく `run_claude` をスタブにする）
  - 対象: todo・廃止・暫定・場面のあるもの・同じ ID の 2 つ目を除く
  - `parse_scenes(text, ids)`: 正しい項目だけを採る（知らない場面を含む項目・空の項目・欠けた ID はその項目だけ落とす）。頼んでいない ID は無視。JSON でなければ `{}`
  - 1 回目で欠けた ID だけを 2 回目に尋ね、それでも無ければ `skipped`・終了 1。ほかは案に入る
  - 本文の `</memory>` が囲みを閉じない
  - apply: 送るのは `{"scenes": [...]}` だけ。すでに場面のある記憶は飛ばす。403 は飛ばす・500 は失敗・つながらなければ失敗で残りを続ける・接続先が違えば 2・手で直した案の知らない場面は送らず失敗
- [ ] **Step 2: 落ちることを確かめる**: `python3 -m pytest tests/test_backfill_scenes.py` → FAIL
- [ ] **Step 3: 実装する**。1 回 20 件。答えの形は `[{"id":"…","scenes":["design"]}]`。最後に場面ごとの件数と 1 件平均の数を出す（いつも全部を選んでいないかを人が見るため）
- [ ] **Step 4: 通ることを確かめる**: 同じコマンド → 全部 PASS
- [ ] **Step 5: 文書を書き、変異の確認をしてコミット**: `既存の記憶に場面を付けるスクリプトを足す`

### Task 4: 全体の確認

- [ ] **Step 1**: `bash tests/run_all_tests.sh --strict` → 失敗 0・SKIPPED 0
- [ ] **Step 2**: 組み込みの `/code-review` を流し、指摘を直して Step 1 をもう一度
- [ ] **Step 3**: 人に報告し、push・PR の許可を得る

### マージの後（人の許可を得てから）

1. タグで本番へ出し、`isac update`（自動要約が場面を付け始める）
2. `isac backup` → `backfill-scenes.py plan`（プロジェクトごとに `--project`）→ 人が案を確かめる → `apply`
3. 付いた数の分布を見て、PR2 に進む
