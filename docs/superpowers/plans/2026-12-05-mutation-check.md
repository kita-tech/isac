# テストのレビューを変異の確認（必須）と ペルソナのレビュー（任意）に分ける Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** CLAUDE.md と docs/TEST_DESIGN_GUIDE.md のテストのレビューを、必須＝変異の確認（手作業）・任意＝ペルソナのレビュー（既定の 4 人）に書き換える。

**Architecture:** 文書のみの変更。手順の本文は TEST_DESIGN_GUIDE.md に置き、CLAUDE.md は要点と参照だけにする（二重管理を避ける）。

**Tech Stack:** Markdown

**Spec:** docs/superpowers/specs/2026-12-05-mutation-check-design.md

## Global Constraints

- 壊すのは 3〜5 か所。テストは時間切れ付き（`timeout`）で流す
- 対象は「テストを足した・変えたすべての PR」
- ペルソナのレビューは任意（観点の洗い出し・学ぶため）で、既定の 4 人（`/isac-review テストケースの網羅性`）。`--team`（10 人）は広く見たいときに選べる、とだけ書く。正しさの保証には使わない
- ツール・スキル・スクリプトは足さない。過去の記録は書き換えない

## Review Focus

- 手順の本文が CLAUDE.md と TEST_DESIGN_GUIDE.md で食い違わない（本文は片方だけに置く）
- 「重要な機能の場合」の条件が残っていない（必須の範囲が変わったため）
- CLAUDE.md の「レビューの限界と実行検証」の表と矛盾しない
- 戻し忘れ防止（`git status` で差分なし）が手順に入っている
- テスト（`bash tests/run_all_tests.sh`）が文書の検査で落ちない

---

### Task 1: 文書を書き換えて PR にする

**Files:**
- Modify: `docs/TEST_DESIGN_GUIDE.md`（「## テストレビュー」の節、「## 変更履歴」の表）
- Modify: `CLAUDE.md`（「### 1. テストコードの作成」、「### 3. PR作成前チェックリスト」の 10 人の行）

- [ ] **Step 1:** TEST_DESIGN_GUIDE.md の「## テストレビュー」を、「### 変異の確認（必須）」（spec の手順 1〜7 をそのまま）と「### ペルソナのレビュー（任意）」（`/isac-review テストケースの網羅性`。既定の 4 人。観点の洗い出し・学ぶため。`--team` の 10 人は広く見たいとき）に書き換える。既存の「### レビュー観点」は残す。変更履歴に `| 2026-12-05 | テストのレビューを、必須＝変異の確認・任意＝ペルソナのレビュー（既定の 4 人）に分けた |` を足す
- [ ] **Step 2:** CLAUDE.md の「### 1. テストコードの作成」を、変異の確認が必須（要点と理由を数行。手順は TEST_DESIGN_GUIDE.md を参照）、ペルソナのレビューは任意（既定の 4 人）、に書き換える。チェックリストの 10 人の行を「変異の確認をした（テストを足した・変えたとき。結果を PR の説明に書いた）」に替え、任意の行としてペルソナのレビュー（既定の 4 人）を置く
- [ ] **Step 3:** `grep -n "10人のペルソナ\|重要な機能" CLAUDE.md docs/TEST_DESIGN_GUIDE.md` で残りを確かめる。Expected: 冒頭の経緯の 1 行（TEST_DESIGN_GUIDE.md:7）と任意の行だけ
- [ ] **Step 4:** `bash tests/run_all_tests.sh` を流す。Expected: 全部通る（SKIPPED なし）
- [ ] **Step 5:** 組み込みの `/code-review` を流し、指摘を直す
- [ ] **Step 6:** コミット（spec・plan・2 つの文書）し、`git log --oneline origin/main..HEAD` がこの目的のコミットだけであることを確かめて push、PR を作る（PR の説明には、文書のみの変更なので変異の確認は対象外である旨を書く）
