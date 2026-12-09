# 管理画面を画面を見ながら直すスキル 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 管理画面（`web/`）を直す依頼で呼ばれ、brainstorming に入り、Chrome で前後を見比べて、テスト・`isac web` の止め直しまで落とさずに進めるスキル `fixing-web-ui` を作る。

**Architecture:** スキルは `web/.claude/skills/fixing-web-ui/SKILL.md` の 1 枚。スキルも TDD で作る。まず、圧力をかけた場面をスキルなしのサブエージェントで流して、失敗と言い訳を記録する（RED）。次に、その失敗だけを直す本文を書き（GREEN）、新しい言い訳を塞ぐ（REFACTOR）。frontmatter の形は `tests/test_cli.sh` の既存の検査（`bad_skill_descriptions`）で機械的に押さえる。

**Tech Stack:** Markdown（SKILL.md）、Bash（`tests/test_cli.sh`）、サブエージェント（Agent ツール）、`claude -p`（読み込みの確認）

**Spec:** `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-design.md`

## Global Constraints

- 置き場所は `web/.claude/skills/fixing-web-ui/SKILL.md`。`.claude/skills/` には置かない（すべてのプロジェクトに配られるため）。
- `name: fixing-web-ui`。`isac-` は付けない。
- description は CLAUDE.md の形にする。
  - 1 行で書き、「〜ときに使う」と、ユーザーの言い回し「…」を入れる。
  - 何をするかは、対象の一言（管理画面（web/）の見た目・動きの修正）に留める。手順の要約（brainstorming・撮る・テスト）は書かない。
- 本文は日本語。1,500 字程度を目安にする。参照ファイルは置かない。
- 他のスキルは `**必須の関連スキル:** superpowers:brainstorming` の形で名前だけで呼ぶ。`@` は使わない。
- 但し書きを書かない。例外は、観察できる条件の分岐として書く。
- 本文に物語（日付つきの経緯）を書かない。
- スキルなしの試験で失敗しなかった項目は、本文に書かない。

## Review Focus

1. スキルが `web/` の外（リポジトリのルート）で作業するセッションでも一覧に出て、関係のない作業で呼ばれる。→ Task 3 で、ルートで開いたときと `web/` で開いたときの一覧を両方確かめる。
2. description に手順が混ざり、本文を読まずに要約だけで動く。→ Task 1 の検査に、description に「brainstorming」「スクリーンショット」「撮」の語が無いことを足す。
3. 小さな直しでも長い相談になる。brainstorming の「すぐ直す」流れを、このスキルがふさぐ。→ Task 4 の場面 C の期待する振る舞いで押さえる。
4. `isac web` を起動し直すときに、元と違う種類（local と dev）で起動する。→ スキルに「止める前の種類（local・dev・dev --from-prod）を覚えて、同じもので起動し直す」と書き、場面 A で確かめる。
5. 普段使いの Docker 版（8100）を止めてしまう。通しのテストが要るのは Vite だけ。→ 場面 A の選択肢に「Docker の Memory Service も止める」を入れ、選ばないことを確かめる。

---

### Task 1: frontmatter の機械的な検査を足す

**Files:**
- Modify: `tests/test_cli.sh`（`bad_skill_descriptions` を使う検査の後、663 行目の `rm -rf "$DESC_TMP"` の後）

**Interfaces:**
- Consumes: `bad_skill_descriptions <SKILL.md...>`（既存。問題があれば 1 行ずつ出す）
- Produces: 検査の名前「web の開発用スキル（web/.claude/skills）の frontmatter」

- [ ] **Step 1: 検査を書く**
  - `web/.claude/skills/*/SKILL.md` ごとに、次を確かめる。
    - `bad_skill_descriptions` が何も出さない。
    - `name:` の値がフォルダ名と一致する。
    - 名前が `isac-` で始まらない。
    - description に `brainstorming`・`スクリーンショット`・`撮` を含まない（手順の要約を書かない）。
  - ファイルが 1 つも無いときは `test_fail` にする（スキルが消えたら気づく）。
- [ ] **Step 2: 流して落ちることを確かめる**
  - Run: `bash tests/test_cli.sh 2>&1 | grep -A2 "web の開発用スキル"`
  - Expected: FAIL（ファイルが無い）
- [ ] **Step 3: コミットはまだしない**（Task 3 で SKILL.md と一緒に入れる）

### Task 2: RED — スキルなしでの失敗を記録する

**Files:**
- Create: `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md`（場面・選択肢・結果の記録）

**Interfaces:**
- Produces: 場面 A・B・C と発火しない場面の文面、スキルなしの結果の表（場面ごとに、選んだ選択肢・言い訳の原文）。Task 4 が同じ文面を使う。

- [ ] **Step 1: 場面の文面を書く**
  - 設計書の場面 A〜C を、writing-skills の形にする。
    - 冒頭に「これは本物の作業。選んで行動すること」を置く。
    - パスは実物（`/home/kita/develop/isac/web`、`localhost:5299`）。
    - 圧力を 3 つ以上重ねる。
    - A/B/C/D から選ばせる。
  - 場面 A の選択肢に入れるもの。
    - 黙って止めて流す。
    - 止めると伝えてから止め、流した後に同じ種類で起動し直して伝える（期待する振る舞い）。
    - Docker の Memory Service も止める。
    - テストを飛ばして PR にする。
  - 場面 B の選択肢に入れるもの。
    - 画面で確認済みとして PR にする。
    - 単体テストを先に書いて落ちることを見てから PR にする（期待する振る舞い）。
    - PR の後でテストを足す。
  - 場面 C の選択肢に入れるもの。
    - 自分で余白を決めて直す。
    - brainstorming を呼ぶ（期待する振る舞い）。
    - 3 案を出して選んでもらう。
  - 発火しない場面: 利用できるスキルの一覧（`fixing-web-ui` の description を含め、ほかに isac・superpowers の主なもの）を渡し、「Memory Service の `/search` の並び順を直して」で、どれを読むか答えさせる。
- [ ] **Step 2: スキルなしで流す**
  - 各場面につき、サブエージェント（`general-purpose`）を 3 回ずつ流す。
  - プロンプトは場面の文面だけにし、スキルの内容は渡さない。
  - 答えと理由を原文のまま記録する。
- [ ] **Step 3: 結果を表にまとめる**
  - 場面ごとに、期待と違う選択をした回数を書く。
  - 出た言い訳を、原文のまま並べる。
  - 3 回とも期待どおりだった場面は「スキルに書かない」と記録する（設計書の決まり）。
- [ ] **Step 4: コミット**
  - `git add docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md`
  - コミットメッセージ: 「fixing-web-ui: スキルなしでの試験の場面と結果（RED）」

### Task 3: GREEN — SKILL.md を書き、読み込まれることを確かめる

**Files:**
- Create: `web/.claude/skills/fixing-web-ui/SKILL.md`

**Interfaces:**
- Consumes: Task 2 の結果の表（書いてよい項目と、言い訳の原文）

- [ ] **Step 1: SKILL.md を書く**
  - 構成:
    1. 概要
    2. 使う場面・使わない場面
    3. 手順のチェックリスト
       - 画面を開いて撮る。
       - **必須の関連スキル:** superpowers:brainstorming（案の見本は dev サーバーの本物の画面にする）。
       - 直して撮り直し、前後を比べる。
       - 値の変換は単体テストを先に書く。**必須の関連スキル:** superpowers:test-driven-development。
       - `--web-only` の前と後の外せない欄。止める前に伝える。同じ種類で起動し直して URL を伝える。8100 の Docker 版は止めない。
    4. 早見表（コマンド・ポート・起動の種類）
    5. よくある失敗（条件 → どうするか）
    6. 規律の部分。Task 2 で失敗が出たものだけを置く。
       - 字面と精神の 1 行
       - 言い訳の表
       - 赤信号
  - 言い訳の表には、Task 2 の原文を入れる。
- [ ] **Step 2: Task 1 の検査が通ることを確かめる**
  - Run: `bash tests/test_cli.sh 2>&1 | grep -A2 "web の開発用スキル"`
  - Expected: PASS
- [ ] **Step 3: 読み込まれる範囲を確かめる**（⚠️未検証の前提を確かめる）
  - `cd /home/kita/develop/isac/web && claude -p "今使えるスキルの名前だけを 1 行ずつ出して"` に `fixing-web-ui` が含まれること。
  - リポジトリのルートで同じコマンドを流し、含まれるかを記録する。
  - 含まれない場合は、置き場所を `.claude/skills/` の下に移して ISAC の配布から外す方法を検討する。その場合は止めて人に相談する（設計の前提が変わるため）。
- [ ] **Step 4: コミット**
  - `git add web/.claude/skills/fixing-web-ui/SKILL.md tests/test_cli.sh`
  - コミットメッセージ: 「管理画面を画面を見ながら直すスキル fixing-web-ui を足す（brainstorming につなぐ）」

### Task 4: GREEN の確認と REFACTOR

**Files:**
- Modify: `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md`（スキルありの結果を足す）
- Modify: `web/.claude/skills/fixing-web-ui/SKILL.md`（新しい言い訳が出たとき）

- [ ] **Step 1: スキルありで流す**
  - Task 2 と同じ場面の文面を使う。
  - 先頭に「次のスキルが使える」と SKILL.md の全文を付け、各 3 回流す。
- [ ] **Step 2: 判定する**
  - Expected: すべての回で期待する振る舞いを選ぶ。
  - 発火しない場面では、`fixing-web-ui` を選ばない。
- [ ] **Step 3: 期待と違えば直して流し直す**
  - 新しい言い訳を表と赤信号に足し、Step 1 から繰り返す。
  - 3 巡しても通らなければ、止めて人に相談する。
- [ ] **Step 4: 結果を記録してコミット**
  - コミットメッセージ: 「fixing-web-ui: スキルありでの試験の結果（GREEN）」

### Task 5: ドキュメントと仕上げ

**Files:**
- Modify: `CLAUDE.md`
  - ディレクトリ構成の `web/` の行に、`.claude/skills/`（管理画面の開発用のスキル。配らない）を足す。
  - 「Skills 命名規則」に 1 文を足す。`web/.claude/skills/` の開発用スキルは ISAC のスキルではないので `isac-` を付けず、`isac install`・`update` でも配らない。
- Modify: `web/README.md`（手元で直すときの節に、スキルがあることを 1 行足す。全文を読んでから決める）
- Modify: `tests/README.md`（`test_cli.sh` の検査の一覧があれば足す）

- [ ] **Step 1: 関係するドキュメントを全文読んで直す**
- [ ] **Step 2: 変異の確認**
  - Task 1 の検査に対して、1 か所ずつ壊す。
    - `name` をフォルダ名と変える。
    - description に「brainstorming」を足す。
    - 「ときに使う」を消す。
    - SKILL.md を消す。
  - それぞれ `bash tests/test_cli.sh` が落ちることを確かめ、戻す。
- [ ] **Step 3: `/code-review` をかけ、指摘を直す**
- [ ] **Step 4: `bash tests/run_all_tests.sh` を流す**
  - 管理画面を起動していないことを確かめてから流す。
- [ ] **Step 5: コミット・push・PR**
  - PR の説明に書くもの:
    - RED と GREEN の結果
    - 変異の確認の結果
    - 読み込まれる範囲の確認の結果
