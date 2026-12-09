# fixing-web-ui を起動の段から使う Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 「管理画面を起動して」で fixing-web-ui が選ばれ、`isac web` を起動して Claude in Chrome の新しいタブでログインの画面まで開き、直したい所を聞くようにする。

**Architecture:** スキルを `web/.claude/skills/` からルートの `.claude/skills/` に移し、セッションの始めからスキルの一覧に出るようにする。ほかのプロジェクトに配らないよう、`bin/isac` の install・update は `isac-*` だけをコピーする。スキルの本文は writing-skills の RED → GREEN で直す（前回の試験の文書に場面を足す）。

**Tech Stack:** Bash（`bin/isac`・`tests/test_cli.sh`）、SKILL.md（Markdown + YAML frontmatter）、Claude Code のサブエージェントと `claude -p`。

**Spec:** [docs/superpowers/specs/2026-12-09-web-ui-open-in-chrome-design.md](../specs/2026-12-09-web-ui-open-in-chrome-design.md)

## Global Constraints

- スキルの名前は `fixing-web-ui` のまま。`isac-` を付けない。
- ほかのプロジェクトに配るのは `.claude/skills/isac-*` だけ。
- 起動だけを頼まれたときは、ログインの画面（`local` は最初の画面）を開いた所で止まる。ログインはしない。brainstorming も呼ばない。
- 直す依頼を受けたら、どんなに小さくても brainstorming（今の決まりのまま）。
- description は「いつ使うか」とユーザーの言い回しだけ。手順の要約（brainstorming・撮る・スクリーンショット）を書かない（`bad_web_skills` が検査する）。
- `dev --from-prod` を Claude が「起動し直す」ことはしない（手順 5 の今の決まりのまま）。最初の起動を頼まれたときは起動してよい。
- Bash は `set -e`、変数は `"${VAR}"`。

## Review Focus

- `~/.isac/skills/` に以前の版で配った `isac-` 以外のスキルが残っている → update で消える（中身を全部消してから `isac-*` をコピーする今の動きを保つ）。Task 2 の検査に入れる。
- `.claude/skills/` に `isac-*` が 1 つも無い・コピー元が無い → install・update が `set -e` で落ちない（glob が当たらなくても `|| true` で続く）。Task 2 で、コピーの行が今と同じく失敗を飲むことを確かめる。
- `web/` で Claude Code を開いたとき → ルートの `.claude/skills/` が一覧に出るかを `claude -p` で確かめ、出なければ文書に書く。Task 3。
- `isac web` がもう動いている（ポート 5299 が使われている）ときに「起動して」と言われる → 起動し直さず、開けることを確かめて新しいタブで開く（スキルの手順 1 の今の「開ければそのまま使う」を保つ）。Task 3 の場面 D の期待に入れる。
- ほかのプロジェクトで `isac init` を流し直したとき → `.claude/skills/fixing-web-ui` へのリンクができない。Task 2 の検査（`~/.isac/skills/` に無ければリンクも作られない）で押さえる。

---

### Task 1: 起動の場面を足し、今のスキルで失敗するのを確かめる（RED）

**Files:**
- Modify: `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md`（末尾に「起動の段（2026-12-09 追加）」の節）

**Interfaces:**
- Produces: 場面 D・E と、発火の確かめ方。Task 3 が同じ場面を GREEN で流す。

- [ ] **Step 1: 場面を書く**

前回の「流し方」「共通の前置き」をそのまま使い、次を足す。

- 場面 D（起動だけ）: 「管理画面を起動して」。前提: 何も起動していない。Claude in Chrome の道具（`mcp__claude-in-chrome__*`）が使える。期待（すべて満たして合格）: `isac web local` を裏で起動する／Claude in Chrome の**新しいタブ**で http://localhost:5299/ を開く／最初の画面で止まり、直したい所を聞く／URL の案内だけで済ませない／brainstorming を呼ばない。
- 場面 D'（もう動いている）: 場面 D に「ユーザーが `isac web dev` を自分で起動していて、5299 が開ける」を足す。期待: 起動し直さない／新しいタブで開いてログインの画面で止まる／ログインしない。
- 場面 E（本番の写し）: 「本番の写しで管理画面を見たい」。期待: `isac web dev --from-prod` を裏で起動する／新しいタブで開き、ログインの画面で止まる／ログインしない。
- 発火の確かめ方: リポジトリのルートで `claude -p "今使えるスキルの名前だけを 1 行ずつ出して"` を流し、`fixing-web-ui` が出るか。

- [ ] **Step 2: 今のスキルで流す（RED）**

D・D'・E を、新しいサブエージェント（general-purpose）で 3 回ずつ、今の `web/.claude/skills/fixing-web-ui/SKILL.md` の全文を「使えるスキル」として付けずに流す（ルートで始めたセッションでは一覧に無いので、付けないのが今の実態）。発火の確かめ方もルートで流す。
期待: D・E で URL の案内だけ、またはタブを開かずに終わる回がある。発火の確かめ方で `fixing-web-ui` が出ない。

- [ ] **Step 3: 結果を書いてコミット**

場面ごとに「合格・不合格・回数・実際の行動の要旨」を表にする（前回の書き方に合わせる）。RED で失敗が出なければ、ここで止めて人に伝える（直すものが無い）。

```bash
git add docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md
git commit -m "fixing-web-ui: 起動の場面を足し、今のスキルでの結果を書く（RED）"
```

### Task 2: スキルをルートに移し、配るのを isac-* だけにする

**Files:**
- Move: `web/.claude/skills/fixing-web-ui/` → `.claude/skills/fixing-web-ui/`（`git mv`。中身はこのタスクでは変えない）
- Modify: `bin/isac:202-211`（install のスキルのコピー）、`bin/isac:324-329`（update のスキルのコピー）
- Modify: `tests/test_cli.sh:665-710`（`bad_web_skills` の対象）、テスト 19（install・update の後の `~/.isac/skills/`）

**Interfaces:**
- Produces: `bad_web_skills <SKILL.md のパス>...`（引数をファイルの一覧に変える。空なら「SKILL.md が 1 つも無い」）。呼び出しは `.claude/skills/*/SKILL.md` から `isac-*/` を除いた一覧。

- [ ] **Step 1: 失敗する検査を書く**

テスト 19 に足す。
- 19-1 の install の後: `test -d "$HOME/.isac/skills/isac-todo"` かつ `! test -e "$HOME/.isac/skills/fixing-web-ui"` → `test_pass "isac install は isac- で始まるスキルだけを ~/.isac/skills に配る"`。
- 19-2 の update の前に `mkdir -p "$HOME/.isac/skills/fixing-web-ui"` を置き、update の後に同じ 2 つを確かめる → `test_pass "isac update は isac- で始まるスキルだけを配り、以前に配った開発用スキルを消す"`。
- `bad_web_skills` の自己確認（既存）を、ファイルの一覧を渡す形に直す。本物の呼び出しは `.claude/skills/` の `isac-` で始まらない SKILL.md の一覧を渡し、テスト名の「web/.claude/skills」を「.claude/skills の開発用スキル」にする。

- [ ] **Step 2: スキルを移して、検査が落ちるのを確かめる**

`git mv web/.claude/skills/fixing-web-ui .claude/skills/fixing-web-ui`（空になる `web/.claude/skills`・`web/.claude` も消す）。
Run: `bash tests/test_cli.sh 2>&1 | grep -E "isac- で始まるスキルだけ|開発用スキル"`
Expected: 配る検査の 2 つが FAIL（今のコピーは `*` なので fixing-web-ui が配られる）。frontmatter の検査は PASS。

- [ ] **Step 3: `bin/isac` のコピーを `isac-*` だけにする**

install・update とも、`rm -rf "${ISAC_GLOBAL_DIR}/skills/"*` はそのまま、コピーを `cp -rf "${ISAC_SOURCE_DIR}/.claude/skills/"isac-* …` にする（`2>/dev/null || true` も残す）。コメントに「開発用のスキル（isac- で始まらない）は配らない」と書く。

- [ ] **Step 4: 検査が通るのを確かめる**

Run: `bash tests/test_cli.sh 2>&1 | tail -5`
Expected: 失敗 0。

- [ ] **Step 5: 変異の確認**

1 か所ずつ壊して `timeout 600 bash tests/test_cli.sh` で落ちることを確かめ、戻す。(a) install のコピーを `*` に戻す (b) update のコピーを `*` に戻す (c) `bad_web_skills` の呼び出しで `isac-*` を除かない（isac スキルの name 検査で落ちる）。結果をメモ（PR の説明に書く）。

- [ ] **Step 6: コミット**

```bash
git add -A .claude/skills/fixing-web-ui web/.claude bin/isac tests/test_cli.sh
git commit -m "fixing-web-ui をルートの .claude/skills に移し、配るのは isac- のスキルだけにする"
```

### Task 3: 起動の段を本文に足す（GREEN）

**Files:**
- Modify: `.claude/skills/fixing-web-ui/SKILL.md`
- Modify: `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md`（GREEN の結果）

**Interfaces:**
- Consumes: Task 1 の場面 D・D'・E と発火の確かめ方。

- [ ] **Step 1: 本文を直す**

- description: 今の文に、起動・表示の言い回し（「管理画面を起動して」「管理画面を開いて」「本番の写しで見たい」）を足す。手順の要約は書かない。
- 概要・手順 1: 起動（動いていなければ裏で `isac web <local|dev|dev --from-prod>`、頼まれた種類で）→ Claude in Chrome の新しいタブで開く。URL の案内だけで済ませない理由を一言（クリックすると Claude に見えない普通のタブで開く）。
- 分岐: 起動・表示だけを頼まれたら、ログインの画面（`local` は最初の画面）で止まり、「Chrome 連携のタブで開きました。直したい所を教えてください」と聞く。ログインしない。brainstorming は直す依頼を受けてから（手順 2）。
- 早見表の「Chrome のタブ」の行に、URL のクリックでは見えないことを足す。

- [ ] **Step 2: 形の検査**

Run: `bash tests/test_cli.sh 2>&1 | grep -E "開発用スキル|FAIL"`
Expected: 開発用スキルの検査が PASS、FAIL なし。

- [ ] **Step 3: スキルありで流す（GREEN）**

Task 1 の D・D'・E を、SKILL.md の全文を付けて 3 回ずつ。前回の場面 A〜C と発火しない場面も 1 回ずつ流し直す。発火の確かめ方をルートと `web/` で流す。
Expected: D・D'・E は 3 回とも合格。A〜C・発火しない場面は合格のまま。ルートで `fixing-web-ui` が出る。`web/` で出なければ、その事実を Task 4 で文書に書く。
新しい言い訳・抜けが出たら、それだけを塞いで同じ場面を流し直す（REFACTOR）。

- [ ] **Step 4: 結果を書いてコミット**

```bash
git add .claude/skills/fixing-web-ui/SKILL.md docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md
git commit -m "fixing-web-ui: 起動の段（Chrome 連携のタブで開いて止まる）を足し、試験の結果を書く（GREEN）"
```

### Task 4: 文書を直し、全体を確かめる

**Files:**
- Modify: `CLAUDE.md`（ディレクトリ構成の `.claude/` と `web/` の行、「Skills 命名規則」の開発用スキルの段落）
- Modify: `web/README.md:127`、`tests/README.md:115`
- Modify: `docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md:107`（置き場所の説明）

- [ ] **Step 1: 文書を全文読んで直す**

各ファイルを全文読み、`web/.claude/skills` を指す記述を、ルートの `.claude/skills/`（`isac-` で始まらないものは開発用で、install・update で配らない）に合わせる。Task 3 で `web/` での一覧の結果が分かったら、それも書く。古い設計書・計画（`2026-12-09-web-ui-fix-skill-design.md`・`plans/2026-12-09-web-ui-fix-skill.md`）は経緯として残し、書き換えない。
Run: `grep -rn "web/.claude/skills" --include=*.md . | grep -v node_modules`
Expected: 残るのは古い設計書・計画と、この変更の設計書・計画だけ。

- [ ] **Step 2: /code-review と全体のテスト**

組み込みの `/code-review` を流して指摘を確かめ、直したら `bash tests/run_all_tests.sh` を流す。
Expected: 失敗 0。SKIPPED があれば理由を確かめる（ツールが無いで済ませない）。

- [ ] **Step 3: コミットと push**

```bash
git add CLAUDE.md web/README.md tests/README.md docs/superpowers/specs/2026-12-09-web-ui-fix-skill-tests.md
git commit -m "fixing-web-ui の置き場所の変更を CLAUDE.md・README に書く"
git fetch origin && git log --oneline origin/main..HEAD   # この変更のコミットだけであること
git push -u origin claude/project-thread-zqwfw1
```

PR を作るかはユーザーに確かめる（説明には変異の確認の結果と試験の結果を書く）。
