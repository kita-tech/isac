# ISAC のスキル整理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Superpowers・組み込みの `/code-review` と重なる ISAC のスキル・Workflow を廃止し、`/isac-pr-review-v2` を `/isac-pr-review` として正式版にし、Superpowers を必須として `isac init` で確かめる。

**Architecture:** ファイルの削除・改名と文書の書き換えが主。コードの追加は `bin/isac` の `check_superpowers()` だけ。手元のリンクの掃除は既存の `sync_isac_links` に任せる。

**Tech Stack:** Bash（`bin/isac`・`tests/test_cli.sh`）、Node（Workflow とそのテスト `tests/workflow_*.test.mjs`）、Markdown

**Spec:** docs/superpowers/specs/2026-12-05-skill-cleanup-design.md

## Global Constraints

- 廃止: `isac-autopilot`・`isac-code-review`・`isac-pr-review`（旧）・`isac-review`・`isac-notion-design` のスキル、Workflow `isac-pr-review-issues.js`（旧）・`isac-review-agents.js`・`isac-review-dialectic.js`・`isac-review-issues.js`
- 改名: `.claude/skills/isac-pr-review-v2/` → `.claude/skills/isac-pr-review/`（frontmatter の `name: isac-pr-review`）、`.claude/workflows/isac-pr-review-v2-issues.js` → `.claude/workflows/isac-pr-review-issues.js`（`meta.name: 'isac-pr-review-issues'`、`【内部用・直接呼ばない】` は残す）
- 残す: `isac-suggest`・`isac-later`・`isac-memory`・`isac-decide`・`isac-todo`・`isac-save-memory`。Notion の MCP の登録と `NOTION_API_TOKEN` の許可キーは変えない
- Superpowers の入れ方の文言: `/plugin install superpowers@claude-plugins-official`
- 過去の記録（変更履歴・評価の記録・レビューの記録・設計書の経緯）は書き換えない
- 廃止したスキルの設計書は `docs/archive/` に移す（`docs/DESIGN_isac-review-agents.md` → `docs/archive/DESIGN_isac-review-agents.md`）

## Review Focus

- `claude plugin list` の中に `my-superpowers@x` のような似た名前しか無いときは、入っていないと判定する（Task 1 のテスト）
- `claude plugin list` が失敗する・`claude` が無いときに `isac init` が止まらない（Task 1 のテスト）
- 改名前の名前（`isac-pr-review-v2`）を、配布物・テスト・CLAUDE.md が指したまま残らない（Task 2・3 の grep）
- 既存のプロジェクトで `isac update` → `isac init` を流すと、廃止・改名したリンクが消え、新しい名前のリンクができる（Task 4）
- 残すスキルが、廃止したスキルを勧めない（`/isac-suggest` の提案表など。Task 2 の grep）

---

### Task 1: `isac init` で Superpowers が入っているかを確かめる

**Files:**
- Modify: `bin/isac`（`setup_mcp_servers()` の後ろに `check_superpowers()` を足し、`cmd_init` の `setup_mcp_servers` を呼ぶ 2 か所の直後で呼ぶ。`resync_claude_dir` の分岐でも呼ぶ）
- Test: `tests/test_cli.sh`（テスト18 の直後に「テスト18.5: check_superpowers」。テスト18 と同じく関数を `sed` で抜き出し、`claude` のモックで流す）

**Interfaces:**
- Produces: `check_superpowers()`（引数なし。常に `return 0`）。出力: 入っていれば `✓ Superpowers plugin: installed`。入っていなければ `⚠ Superpowers plugin not found (required by ISAC)` と次の行に `/plugin install superpowers@claude-plugins-official`。`claude` が無い・`claude plugin list` が 0 以外で終わるときは何も出さない
- 判定: `claude plugin list` の出力に、行頭か英数字・`_`・`-` 以外の文字の直後に `superpowers@` があれば入っている（POSIX の正規表現 `(^|[^[:alnum:]_-])superpowers@`）

- [ ] **Step 1:** テストを書く（モックの `claude plugin list` の出力ごと）
  - `  ❯ superpowers@synced` → 出力に `Superpowers plugin: installed`、`not found` を含まない
  - `  ❯ superpowers@claude-plugins-official` → `installed`
  - `  ❯ frontend-design@synced` だけ → `not found` と `/plugin install superpowers@claude-plugins-official` を含む
  - `  ❯ my-superpowers@x` だけ → `not found`
  - 空の出力 → `not found`
  - `claude plugin list` が `exit 1` → 出力が空、終了コード 0
  - `claude` が PATH に無い → 出力が空、終了コード 0
- [ ] **Step 2:** `bash tests/run_all_tests.sh --cli-only` で、新しいテストが失敗することを確かめる（関数が無い）
- [ ] **Step 3:** `check_superpowers()` を実装し、`cmd_init` から呼ぶ
- [ ] **Step 4:** `bash tests/run_all_tests.sh --cli-only` が通る
- [ ] **Step 5:** 変異の確認（docs/TEST_DESIGN_GUIDE.md「変異の確認」）: 正規表現の `[^[:alnum:]_-]` を消す／`return 0` を `return 1` にする／`not found` の分岐を消す の 3 つで、それぞれテストが落ちることを確かめて戻す
- [ ] **Step 6:** コミット

### Task 2: スキルと Workflow を消し、v2 を正式版にする

**Files:**
- Delete: `.claude/skills/{isac-autopilot,isac-code-review,isac-pr-review,isac-review,isac-notion-design}/`、`.claude/workflows/{isac-pr-review-issues,isac-review-agents,isac-review-dialectic,isac-review-issues}.js`、`tests/workflow_pr_review_v1.test.mjs`、`tests/workflow_review.test.mjs`
- Rename（`git mv`）: Global Constraints の 2 つ、`tests/workflow_pr_review_v2.test.mjs` → `tests/workflow_pr_review.test.mjs`
- Modify: 改名したスキルの SKILL.md、改名した Workflow（冒頭のコメントと `meta`）、改名したテスト（読み込むファイル名）、`.claude/skills/{isac-suggest,isac-memory,isac-decide,isac-save-memory}/SKILL.md`、`tests/test_cli.sh`、`tests/README.md`

- [ ] **Step 1:** 削除と改名を行う（旧 `isac-pr-review` を消してから v2 を改名する）
- [ ] **Step 2:** 改名した SKILL.md を直す: frontmatter `name: isac-pr-review`、description から「（実験版）」と「/isac-pr-review --agents との比較用」を消す。「v1 との違い」の節と v1 への案内を消す。`--agents` は受け付けて「既定で徹底版なので `--agents` は不要です」と一言出す、と書く。軽い PR は組み込みの `/code-review`（`--comment` で PR に投稿）を案内する。既定では投稿せず `--post` のときだけ投稿することを、使い方の節の先頭に書く。`isac-pr-review-v2` という文字列を残さない（作業用のパス・ブランチ名も `isac-pr-review` に）
- [ ] **Step 3:** 改名した Workflow の冒頭のコメントから v1 との比較を消し、`meta.description` の `【内部用・直接呼ばない】` の後ろを「/isac-pr-review の手順5で呼ばれる部品…PRレビューは /isac-pr-review を使うこと」にする
- [ ] **Step 4:** 残すスキルの参照を直す。`/isac-suggest` の提案は、設計・計画は `superpowers:brainstorming` → `superpowers:writing-plans`、実装は `superpowers:subagent-driven-development`、コードのレビューは組み込みの `/code-review`、PR のレビューは `/isac-pr-review` に置き換える
- [ ] **Step 5:** `tests/test_cli.sh`: 「実施側の問題点の保存の節が v1 と v2 で一致する」検査（582〜590 行目付近）を消す。19.5-1 の配布の検査を `~/.isac/workflows/isac-pr-review-issues.js` に変える。`tests/README.md` の該当箇所を合わせる
- [ ] **Step 6:** 検査: `grep -rnE "isac-pr-review-v2|isac-autopilot|isac-code-review|isac-notion-design|isac-review-(agents|dialectic|issues)|(^|[^-])isac-review" .claude bin tests scripts templates` が 0 件
- [ ] **Step 7:** `bash tests/run_all_tests.sh --workflows-only` と `--cli-only` が通る
- [ ] **Step 8:** コミット

### Task 3: 文書を直す

**Files:**
- Move: `docs/DESIGN_isac-review-agents.md` → `docs/archive/DESIGN_isac-review-agents.md`（冒頭に `> **廃止済み（2026-12-05）**: …経緯として残す。今の動きの根拠にしない。` を足す）
- Create: `docs/archive/README.md`（廃止した機能の設計書の置き場であること、今の動きの根拠にしないこと、置いてあるファイルと廃止日の表）
- Modify: `CLAUDE.md`、`README.md`、`docs/TEST_DESIGN_GUIDE.md`、`docs/MEMORY_SERVICE.md`、`docs/DESIGN_auto_summary.md`、`docs/DESIGN_memory_service_ts.md`（案内だけ。経緯の記録は変えない）

- [ ] **Step 1:** CLAUDE.md を直す:
  - 技術スタック: 「Superpowers（Claude Code のプラグイン。必須）」と入れ方 `/plugin install superpowers@claude-plugins-official`、`isac init` が入っているかを確かめること
  - MCP の表: notion の用途を「Notion のページを読む」に
  - ディレクトリ構成: Workflow の例を `isac-pr-review-issues.js` に、`docs/archive/` を 1 行
  - Skills 命名規則の表・effort の表・Workflow の節の例: 廃止したものを消し、`/isac-pr-review` を改名後の説明に
  - 設計原則 7: 「PR レビュー（`/isac-pr-review`）には懐疑的な観点を含める」。原則 8: 「correctness は実行で確かめる。設計判断は brainstorming で人と詰める」。原則 9: 考え方を残し `/isac-review` の名前を外す。§11 へのリンクは `docs/archive/DESIGN_isac-review-agents.md` を指し「（経緯）」を添える
  - 「レビューの限界と実行検証」: 「ペルソナレビュー（`/isac-review` 等）」の語を「同じモデルによるレビュー（ペルソナ・複数のサブエージェントを含む）」に、表の「ペルソナ議論（`/isac-review` 等）」を「brainstorming で人と詰める」に
  - 開発フロー: 「ペルソナのレビューは任意…」の段落と `/isac-review` のコードブロック、チェックリストの「（任意）ペルソナで…」の行を消す
  - ナレッジ共有の段落の「`/isac-pr-review`・`/isac-pr-review-v2` の最後の手順で保存する」を `/isac-pr-review` に
- [ ] **Step 2:** `docs/TEST_DESIGN_GUIDE.md` の「ペルソナのレビュー（任意）」の節を消し、変更履歴に 1 行足す
- [ ] **Step 3:** README.md と docs/*.md の、廃止したスキルへの案内を直す（スキルの一覧・使い方の案内。変更履歴や当時の記録はそのまま）。README.md に Superpowers が必須であることと入れ方を書く
- [ ] **Step 4:** 移動とリンクの直し: `grep -rn "DESIGN_isac-review-agents" --include=*.md .` のリンクがすべて `docs/archive/` を指す
- [ ] **Step 5:** 検査: `grep -rnE "isac-pr-review-v2|/isac-autopilot|/isac-code-review|/isac-notion-design|(^|[^-])/isac-review" CLAUDE.md README.md docs --include=*.md | grep -v "docs/archive/\|docs/superpowers/"` の残りが、すべて過去の記録（変更履歴・経緯）であることを目で確かめる
- [ ] **Step 6:** コミット

### Task 4: 手元のリンクの掃除を確かめ、PR にする

- [ ] **Step 1:** 一時ディレクトリに `HOME` を向け、main の `bin/isac` で `isac install` → 一時プロジェクトで `isac init` → このブランチの `bin/isac` で `isac update` → `isac init`。廃止・改名した 9 つ（スキル 6・Workflow 4 のうち v2 の 2 つは改名）のリンクが消え、`.claude/skills/isac-pr-review`・`.claude/workflows/isac-pr-review-issues.js` が新しい中身を指すことを確かめる（実 HOME は触らない）
- [ ] **Step 2:** `bash tests/run_all_tests.sh` が全部通る（SKIPPED なし）
- [ ] **Step 3:** 組み込みの `/code-review` を流し、指摘を直して、テストを流し直す
- [ ] **Step 4:** `git log --oneline origin/main..HEAD` がこの目的のコミットだけであることを確かめ、push して PR を作る。PR の説明に、廃止したスキル・改名・Superpowers 必須、`/isac-pr-review` の動きの変化（既定で徹底版・投稿は `--post` のとき）、Task 1 の変異の確認の結果を書く
