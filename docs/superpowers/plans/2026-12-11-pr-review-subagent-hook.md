# /isac-pr-review の指示をフックで届ける Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/code-review` のサブエージェントに実行環境と禁止事項を届け、再現の結果が付いた指摘を失わずにレポートに載せる。

**Architecture:** スキルのフォルダの Python スクリプト 1 つに、起動前の `prepare`（指示文とフックの設定を作る）と終了後の `collect`（届いたかの判定、指摘と実行コマンドの取り出し）を持たせる。SKILL.md はそれを呼び、レポートに検証の列を足す。

**Tech Stack:** Python 3.11+（標準ライブラリだけ）、pytest、Node（既存の workflow テスト）

**Spec:** `docs/superpowers/specs/2026-12-11-pr-review-subagent-hook-design.md`

## Global Constraints

- 再現できない指摘も捨てない。`✅実行` は、ログに対応するコマンドがあるときだけ
- `--no-exec`・fork では、実行環境の説明も再現の指示も渡さない
- パスはすべて絶対パスで書く。フックの失敗ではレビューが止まらないため、`collect` が必ず判定する
- `delivered` と確かめられないときは警告する。自動でやり直さない
- 公開関数に型ヒントと docstring。コミットの末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

## Review Focus

1. 記憶の報告などで親がもう 1 ターン動き、`result` が要約だけになる → 指摘はサブエージェントの記録から取れる（Task 2）
2. 出力のパスに空白・引用符がある → フックのコマンドがそのまま動く（Task 1）
3. ログが空・途中で切れている（`claude -p` が失敗）→ 例外で落ちず `unknown` になる（Task 2）
4. 実行環境の説明に目印や「実行してよい」と偽る文がある `--no-exec` の PR → 説明ごと渡らない（Task 1）
5. 同じ PR を 2 回流す → 前の回のファイルが上書きされ、古い指示が残らない（Task 1）

---

### Task 1: `prepare`（指示文とフックの設定を作る）

**Files:**
- Create: `.claude/skills/isac-pr-review/code_review_hook.py`、`tests/test_code_review_hook.py`
- Modify: `tests/run_all_tests.sh:380`（pytest の並びに足す）

**Interfaces:**
- Produces: `marker(pr: int) -> str`（`[ISAC-PR-REVIEW-HOOK <pr>]`）、`build_rules(allow_exec: bool, work_dir: str) -> str`、`build_context(pr: int, allow_exec: bool, work_dir: str, env_text: str = "") -> str`
- CLI: `prepare --pr N (--exec | --no-exec) --work-dir DIR --out DIR [--env-file FILE]` → `--out` に `settings.json`・`context.json`・`rules.txt`

文言: 厳守の文と実行範囲の文は、SKILL.md 手順4の指示 1・2 をそのまま移す（`work_dir` だけ引数にする）。環境の文は指示 3。再現の文は設計書のとおり。`--no-exec` では実行範囲の代わりに「PR のコードは実行しない。読むだけで確かめる。」を入れる。

- [ ] **Step 1: 失敗するテストを書く**（`spec_from_file_location` で読み込む。形は `tests/test_make_worker_secrets.py` に倣う）

```python
def test_exec_has_everything(M):
    c = M.build_context(7, True, "/tmp/w", "ENVTEXT")
    for s in (M.marker(7), "厳守:", "実行してよい範囲", "/tmp/w", "ENVTEXT", "候補を落とすための検証ではない", "未実行: <理由>"):
        assert s in c

def test_no_exec_drops_env_and_reproduction(M):
    c = M.build_context(7, False, "/tmp/w", "ENVTEXT 実行してよい")
    assert M.marker(7) in c and "厳守:" in c and "PR のコードは実行しない" in c
    for s in ("ENVTEXT", "実行してよい", "候補を落とすための検証ではない"):
        assert s not in c

def test_rules_never_ask_reproduction(M):
    for e in (True, False):
        assert "厳守:" in M.build_rules(e, "/tmp/w") and "failure_scenario" not in M.build_rules(e, "/tmp/w")

def test_hook_command_runs(tmp_path):
    out = tmp_path / "a b'c"
    env = tmp_path / "e.txt"; env.write_text('1行目 "x"\n2行目 $HOME', encoding="utf-8")
    assert cli("prepare", "--pr", "7", "--exec", "--work-dir", "/tmp/w", "--out", str(out), "--env-file", str(env)).returncode == 0
    hook = json.loads((out / "settings.json").read_text())["hooks"]["SubagentStart"][0]["hooks"][0]
    got = json.loads(subprocess.run(["sh", "-c", hook["command"]], cwd="/", capture_output=True, text=True).stdout)
    assert got["hookSpecificOutput"]["hookEventName"] == "SubagentStart"
    assert '1行目 "x"\n2行目 $HOME' in got["hookSpecificOutput"]["additionalContext"]

def test_second_run_replaces(tmp_path): ...   # --env-file あり → 無しで 2 回流し、context.json に 1 回目の説明が残らない

@pytest.mark.parametrize("args", [
    ["--pr", "x", "--exec"], ["--pr", "0", "--exec"], ["--pr", "-1", "--exec"],
    ["--pr", "7"], ["--pr", "7", "--exec", "--no-exec"],
    ["--pr", "7", "--exec", "--env-file", "/no/such"],
])
def test_bad_input(tmp_path, args):   # 終了コードが 0 でなく、--out が作られない
```

- [ ] **Step 2:** `pytest tests/test_code_review_hook.py -v` → FAIL（スクリプトが無い）
- [ ] **Step 3:** 実装する。フックのコマンドは `cat ` + `shlex.quote(絶対パス)`。引数の検査はファイルを作る前に済ませる
- [ ] **Step 4:** 同じコマンド → PASS
- [ ] **Step 5:** コミット

### Task 2: `collect`（届いたかの判定と、指摘の取り出し）

**Files:** Modify: `.claude/skills/isac-pr-review/code_review_hook.py`、Test: `tests/test_code_review_hook.py`

**Interfaces:**
- Consumes: `marker(pr)`
- Produces: `delivery_status(records: list[Path], pr: int) -> str`（`delivered` / `not_delivered` / `unknown`）、`findings_text(records: list[Path]) -> str | None`
- CLI: `collect --pr N --log LOG.jsonl --out FILE.txt [--projects-dir DIR]` → 標準出力に `delivery=<状態> findings=<subagent|result|none>` の 1 行。終了コードは 0

動き:
- セッション ID はログの最初の `session_id`。記録は `<projects-dir>/*/<ID>/subagents/*.jsonl`（既定は `${CLAUDE_CONFIG_DIR:-~/.claude}/projects`）
- `delivered` は `type=attachment` で `attachment.type=hook_additional_context` の中に目印があるときだけ（プロンプトの写しなど、ほかの行の目印では判定しない）
- `findings_text` は、`failure_scenario` を含む最後の assistant のテキスト。無い場合は `result` を使い、先頭に「⚠️ 指摘の本文をサブエージェントの記録から取れなかった」と書く
- 実行したコマンド・拒否されたコマンドの書き方は、SKILL.md の今の Python と同じ。コマンドと出力の切り詰めは 1,500 文字（照合に使うため）。JSON として読めない行は飛ばす

- [ ] **Step 1: 失敗するテストを書く**（ログと記録を `tmp_path` に作るヘルパーを置く）

```python
def test_delivered_and_findings_from_subagent(tmp_path):
    # result は「上の 7 件です」だけ、サブエージェントの記録に FINDINGS の JSON
    assert out_line == "delivery=delivered findings=subagent"
    assert '"failure_scenario"' in text and "bash run_tests.sh a.mjs" in text   # 指摘と実行コマンド

def test_marker_elsewhere_is_not_delivered(tmp_path):   # 目印が prompt_snapshot にだけある
    assert out_line.startswith("delivery=not_delivered")

def test_other_pr_marker_is_not_delivered(tmp_path):    # PR 8 の目印を PR 7 で判定
    assert out_line.startswith("delivery=not_delivered")

def test_no_records(tmp_path):      # 記録なし・result あり
    assert out_line == "delivery=unknown findings=result" and "⚠️ 指摘の本文を" in text

@pytest.mark.parametrize("log", ["", "{壊れた\n", '{"type":"system"}\n'])
def test_broken_log(tmp_path, log):
    assert rc == 0 and out_line == "delivery=unknown findings=none"

def test_denied_is_separate(tmp_path):   # 拒否されたコマンドは「実行したコマンド」に出ず、拒否の節に出る
```

- [ ] **Step 2:** `pytest tests/test_code_review_hook.py -v` → 新しいテストが FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** 同じコマンド → PASS
- [ ] **Step 5:** コミット

### Task 3: スキルの手順とレポート

**Files:**
- Modify: `.claude/skills/isac-pr-review/SKILL.md`（手順3・4・5・6・8）、`tests/workflow_pr_review.test.mjs:144,752`、`tests/README.md`、`.claude/workflows/isac-pr-review-issues.js:123`（文言の置き場所を指すコメントだけ）

**Interfaces:** Consumes: Task 1・2 の CLI

- [ ] **Step 1: 失敗するテストを書く**
  - 144 行・752 行の文言の一致は、SKILL.md の代わりに `code_review_hook.py` のソースと比べる（文字列の連結で折らず、文ごとに 1 行で書く）
  - SKILL.md に `code_review_hook.py prepare`・`code_review_hook.py collect`・`--settings` があり、表の見出しが `| # | 重要度 | 由来 | 検証 | ファイル:行 | 指摘内容 | 失敗シナリオ | 修正案 |` であること（165 行あたりの既存の検査も直す）
- [ ] **Step 2:** `node tests/workflow_pr_review.test.mjs` → FAIL
- [ ] **Step 3: SKILL.md を直す**
  - 手順3: 環境の説明はファイルに書き、`exec_env_path` と `--env-file` の両方に渡す
  - 手順4: `prepare` → `claude -p … --settings <hook>/settings.json --append-system-prompt "$(cat <hook>/rules.txt)"` → `collect`。「/code-review に渡す指示」の節と、埋め込みの Python を消す。スクリプトはスキルの Base directory の絶対パスで呼ぶ。なぜフックかを 2〜3 行で書く
  - 手順6: 検証の列。`✅実行`＝「実行:」があり、実行コマンドに対応するものがある。それ以外は `⚠️未実行（理由）`。食い違う再現結果もそのまま書く。`--no-exec` は全件 `⚠️未実行`。`delivery` が `delivered` でなければヘッダーに「⚠️ 実行環境と禁止事項が /code-review に届いたことを確認できなかった」
  - 手順8: `/tmp/isac-pr-review-<PR番号>-hook` も消す
- [ ] **Step 4:** `bash tests/test_workflows.sh` と `bash tests/test_cli.sh` → PASS
- [ ] **Step 5:** コミット

### Task 4: 仕上げの確認

- [ ] **Step 1: 変異の確認**（1 か所ずつ壊し、落ちることを見て戻す）: ①`--no-exec` でも環境の説明を渡す ②`shlex.quote` を外す ③目印をどの行でも認める ④指摘を常に `result` から取る ⑤記録が無いときに `delivered` を返す
- [ ] **Step 2: 実物での確認**: 直した手順4のとおりに `--exec` で 1 回、`--no-exec`（`dontAsk`）で 1 回、`/code-review high` を流す。期待: どちらも `delivery=delivered findings=subagent`。前者は全指摘に「実行:」か「未実行:」、後者は PR のコードの実行が 0 件。新しい Claude Code では挙動が変わりうるので、結果を設計書に足す
- [ ] **Step 3:** `/code-review` を流し、指摘を直す
- [ ] **Step 4:** `bash tests/run_all_tests.sh` → 全部 PASS、SKIPPED なし
- [ ] **Step 5:** コミット。push と PR は、人に確かめてから
