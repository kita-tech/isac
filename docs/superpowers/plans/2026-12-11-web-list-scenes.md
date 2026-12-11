# 管理画面の一覧を場面に替える Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. 人の承認を得て、このセッションで続けて行う。

**Goal:** 記憶の一覧のカテゴリ・タグを、場面の列と絞り込みに替える

**Architecture:** `GET /memories` に `scene` を足し、画面は場面の表示の決まりを `web/src/lib/scenes.ts` の純粋な関数に置く

**Tech Stack:** Hono・SQLite/D1、Void（React）・vitest・Playwright

**Spec:** docs/superpowers/specs/2026-12-11-web-list-scenes-design.md

## Global Constraints

- カテゴリ・タグの API とデータは変えない
- 場面が無いときの見せ方は、一覧・詳細・絞り込みで同じ条件

## Review Focus

- 場面が NULL と空の配列（`PATCH` で外した後）のどちらも「なし」に入る → Task 1 のテスト
- 複数の場面を持つ記憶が重複して数えられない（`total`） → Task 1 のテスト
- 読めないプロジェクトの記憶が `scene` でも出ない → Task 1 のテスト
- 以前の `?category=`・`?tag=` の URL を開いても壊れない → Task 2 のテスト
- 知らない場面の値 → Task 2 のテスト

### Task 1: `GET /memories?scene=`

**Files:** Modify `memory-service/src/core/validate.ts`（`ListQueryModel`・`ListQuery`）、`memory-service/src/routes/list.ts`、`docs/MEMORY_SERVICE.md`。Test `memory-service/test/web_admin.test.ts`

- [ ] 失敗するテスト: 場面 1 つ・複数・`none`（NULL と空）・todo と暫定は `none` に出ない・廃止済み・権限・total・ほかの条件との組み合わせ・知らない値と空は 422
- [ ] 実装 → `bash tests/test_service_unit.sh` → コミット

### Task 2: 画面

**Files:** Create `web/src/lib/scenes.ts`（`SCENE_LABELS`・`sceneLabel(value)`・`sceneState(memory): 'labels' | 'missing' | 'blank'`）・`scenes.test.ts`・`web/src/components/scene-list.tsx`。Modify `filters.ts`（`category`・`tag` を `scene` に）・`types.ts`・`pages/index.tsx`・`pages/memories/[id].tsx`・`scripts/seed-dev.ts`・`web/README.md`。Test `filters.test.ts`・`e2e/admin.spec.ts`

- [ ] 失敗するテスト → 実装 → `bash tests/run_all_tests.sh --web-only` → コミット

### Task 3: 仕上げ

- [ ] 画面を見る・変異の確認・`/code-review`・全テスト（`--strict`）・人に報告
