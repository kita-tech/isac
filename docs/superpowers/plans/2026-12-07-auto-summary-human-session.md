# 自動要約: 人がいた会話かどうかを記録で判定する Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remote Control の会話（`CLAUDE_CODE_ENTRYPOINT=sdk-cli`）も自動要約し、人の発言が無い `claude -p` の会話は、ログに理由を残して飛ばす。

**Architecture:** 入り口のフックから `CLAUDE_CODE_ENTRYPOINT` の判定を外し、ワーカーの `main` が、ロックを取る前・状態ファイルを作る前に、会話の記録を読んで人の発言があるかを判定する。

**Tech Stack:** Python 3.11（ワーカー・pytest）、Bash（フック・tests/test_hooks.sh）

**Spec:** `docs/superpowers/specs/2026-12-07-auto-summary-human-session-design.md`

## Global Constraints

- フックは 5 秒以内に終わる（今の 1 秒未満を保つ。tests/test_hooks.sh テスト7）。
- ワーカーの中（`ISAC_AUTO_SUMMARY_WORKER=1`）・無効・`stop_hook_active` で何もしない条件は変えない。
- 飛ばしたときのログは `<session_id> <event> skip: 人の発言が無い（ヘッドレス）`。
- `auto_summary_include_headless` が `1`/`true`/`yes` のときは判定しない（フックと同じ真偽の読み方）。
- 人の発言が無い会話には、状態ファイル（`STATE_DIR/<id>.json`）もロックも作らない。

## 判定の規則（設計書の「古い記録への備え」を、既存テストの記録に合わせて具体化した。設計書にも反映する）

記録を先頭から 1 行ずつ JSON として読み、次の順で決める:

1. `origin.kind == "human"` の行がある → 人がいた（その行で読むのをやめる）
2. 1 が無く、出どころの項目（`origin`・`turnOrigin`・`promptSource` のどれか）を持つ行がある → 人はいない
3. 出どころの項目がどの行にも無い（古い版の Claude Code）→ `entrypoint` を持つ行があり、そのどれも `cli` でなければ人はいない。それ以外（`cli` がある・`entrypoint` も無い）は人がいたとみなす

規則 3 で「`entrypoint` も無い」ときに人がいたとみなすのは、記録の形式が分からないときに黙って止めないため（既存のテストの記録もこの形）。

## Review Focus

1. Remote Control の会話の最初の行が `isMeta` の user（`origin` 無し）でも、後の人の発言で人がいたと判定される（Task 1 のテスト `test_bridge_session_is_attended`）。
2. 4.5MB ある人の会話でも、判定は人の発言が見つかった所で止まる（Task 1 のテスト `test_stops_at_first_human_line`）。
3. 壊れた行・JSON でない行・dict でない `origin` があっても例外にならない（Task 1 のテスト `test_broken_lines_do_not_raise`）。
4. ヘッドレスの会話のあとのセッション開始の拾い直しが、その会話を処理しない（状態ファイルが無い。Task 1 のテスト `test_headless_leaves_no_state`）。
5. スケジュールで始まった会話に、後から人が発言した場合は、その後のきっかけで要約が始まる（Task 1 のテスト `test_human_later_in_session_is_attended`）。

---

### Task 1: ワーカーで人がいた会話かを判定する

**Files:**
- Modify: `.claude/hooks/auto-summary-worker.py`（`count_lines` の近くに関数を足す。`main` の `transcript.is_file()` の確認の直後に判定を入れる）
- Modify: `docs/superpowers/specs/2026-12-07-auto-summary-human-session-design.md`（「古い記録への備え」を上の判定の規則 3 に合わせる）
- Test: `tests/test_auto_summary_worker.py`（新しいクラス `TestAttended`）

**Interfaces:**
- Produces: `has_human_turn(transcript: Path) -> bool`、`include_headless(cfg: dict) -> bool`

- [ ] **Step 1: 失敗するテストを書く**

`TestAttended` に次を書く。記録の行は、実物の項目の形にそろえる（ターミナル: `{"type":"user","origin":{"kind":"human"},"promptSource":"typed","turnOrigin":"human","entrypoint":"cli",...}`、Remote Control: 先頭に `{"type":"user","isMeta":true,"entrypoint":"sdk-cli",...}`（origin 無し）、続けて `origin.kind=human`・`promptSource:"sdk"`、`claude -p`: `{"type":"user","promptSource":"sdk","turnOrigin":"sdk","entrypoint":"sdk-cli",...}`）。

```python
def test_terminal_session_is_attended        # 規則 1 → True
def test_bridge_session_is_attended          # isMeta 行の後に origin.kind=human → True
def test_headless_session_is_not_attended    # turnOrigin=sdk だけ → False
def test_task_notification_only_is_not_attended  # origin.kind="task-notification" だけ → False
def test_human_later_in_session_is_attended  # 先に turnOrigin=sdk の行、後で origin.kind=human → True
def test_legacy_cli_is_attended              # 出どころ無し、entrypoint=cli → True
def test_legacy_sdk_cli_is_not_attended      # 出どころ無し、entrypoint=sdk-cli だけ → False
def test_no_provenance_no_entrypoint_is_attended  # user("…") だけ（既存テストの形）→ True
def test_broken_lines_do_not_raise           # "{broken"・"[1]"・{"origin":"human"}（dict でない）を混ぜても例外にならない。人の行があれば True
def test_stops_at_first_human_line           # 2 行目が human、3 行目以降は "{broken" を 10 万行 → True（読み切らない。時間ではなく結果で見る）
def test_headless_skips_and_leaves_no_state  # main(stop / session-end) → 0、ログに "skip: 人の発言が無い（ヘッドレス）"、STATE_DIR に <id>.json が無い、ロックも残らない
def test_include_headless_summarizes_headless  # config.yaml に auto_summary_include_headless: true → ログに "人の発言が無い" が無く、process_session が走る（"skip: 間引き" がログに出る）
def test_existing_state_skips_check          # 状態ファイルがある会話は、記録が headless でも判定せずに process_session に進む
```

`include_headless` は `@pytest.mark.parametrize` で `"true"`/`"1"`/`"yes"` → True、`"false"`/`""`/キー無し → False。

- [ ] **Step 2: 落ちることを確かめる**

Run: `pytest tests/test_auto_summary_worker.py -k TestAttended -v`
Expected: FAIL（`has_human_turn` が無い）

- [ ] **Step 3: 実装する**

- `has_human_turn(transcript: Path) -> bool`: 上の判定の規則どおり。`errors="replace"` で開き、JSON にできない行・dict でない行は飛ばす。
- `include_headless(cfg: dict) -> bool`: `cfg.get("auto_summary_include_headless", "").lower() in ("1", "true", "yes")`。
- `main`: `transcript.is_file()` の確認の直後、`request_finalize` より前に、`not include_headless(cfg) and not state_path(args.session_id).exists() and not has_human_turn(transcript)` なら、上のログを書いて 0 を返す。
- 設計書の「古い記録への備え」の行を、判定の規則 3 の内容に書き換える。

- [ ] **Step 4: 通ることを確かめる**

Run: `pytest tests/test_auto_summary_worker.py -v`
Expected: すべて PASS（既存のテストも。既存の記録は規則 3 で人がいたとみなされる）

- [ ] **Step 5: 変異の確認**

1 か所ずつ壊し、`pytest tests/test_auto_summary_worker.py -k TestAttended -q`（`timeout 120`）が落ちることを確かめて戻す:
(a) 規則 1 の `"human"` を `"humanX"` に、(b) 規則 2 を消す、(c) 規則 3 の「`cli` が無ければ False」を常に True に、(d) `main` の `state_path(...).exists()` の確認を外す、(e) `include_headless` を常に False に。結果を控えておく（PR の説明に書く）。

- [ ] **Step 6: コミット**

```bash
git add .claude/hooks/auto-summary-worker.py tests/test_auto_summary_worker.py docs/superpowers/specs/2026-12-07-auto-summary-human-session-design.md
git commit -m "自動要約のワーカー: 人の発言がある会話だけを要約する（記録の origin で判定。Remote Control の会話も入る）"
```

### Task 2: フックから CLAUDE_CODE_ENTRYPOINT の判定を外し、ドキュメントを直す

**Files:**
- Modify: `.claude/hooks/on-auto-summary.sh:12-17`（先頭のコメント）, `:38-43`（判定を消す）
- Modify: `docs/DESIGN_auto_summary.md`（全文を読み、§8.5 の「ヘッドレス（`CLAUDE_CODE_ENTRYPOINT` が…）」を、ワーカーの記録による判定に書き換え、経緯（2026-12-07、Remote Control で `sdk-cli` になる）を 1〜2 行足す。ほかに食い違う記述があれば直す）
- Modify: `README.md:263`（`auto_summary_include_headless` の説明を「人の発言が無い会話（`claude -p` など）も要約するか」に）
- Test: `tests/test_hooks.sh:975-980`（テスト5）

**Interfaces:**
- Consumes: Task 1 のログの文言 `skip: 人の発言が無い（ヘッドレス）`

- [ ] **Step 1: テスト5 を書き換える**

`CLAUDE_CODE_ENTRYPOINT=sdk-cli` でもフックがワーカーを起動すること（`AS_INPUT` は記録が無いので、ログに `hook-as-1 stop skip: 会話の記録が無い` が出る）を確かめる。`auto_summary_include_headless` の行は消す（判定はワーカーのテストで見る）。

- [ ] **Step 2: 落ちることを確かめる**

Run: `bash tests/test_hooks.sh 2>&1 | grep -E "FAIL|sdk-cli"`
Expected: テスト5 が FAIL

- [ ] **Step 3: フックの判定とコメントを直し、ドキュメントを直す**

- [ ] **Step 4: 通ることを確かめる**

Run: `bash tests/test_hooks.sh`
Expected: FAIL 0

- [ ] **Step 5: 変異の確認**

フックの `sdk-cli` の打ち切りを戻して、テスト5 が落ちることを確かめて戻す。

- [ ] **Step 6: コミット**

```bash
git add .claude/hooks/on-auto-summary.sh tests/test_hooks.sh docs/DESIGN_auto_summary.md README.md
git commit -m "自動要約のフック: CLAUDE_CODE_ENTRYPOINT で打ち切らない（Remote Control も sdk-cli のため。判定はワーカー）"
```

### Task 3: 仕上げ（全体のテスト・レビュー・取りこぼした会話の要約・PR）

- [ ] **Step 1:** 組み込みの `/code-review` を流し、指摘を直す
- [ ] **Step 2:** `bash tests/run_all_tests.sh`（オプションなし）が通る。SKIPPED があれば理由を確かめる
- [ ] **Step 3: 取りこぼした会話を要約する**（このブランチのワーカーで。本番の Memory Service に保存される）

```bash
for s in 91aaa3ac ee5e5f05 6e24f036; do
  t=$(ls ~/.claude/projects/-home-kita-develop-isac/$s*.jsonl)
  python3 .claude/hooks/auto-summary-worker.py --event session-end --session-id "$(basename "$t" .jsonl)" \
    --transcript "$t" --project-dir "$PWD"
done
tail -n 10 ~/.isac/logs/auto-summary.log
```

Expected: 3 件とも `session-end ok: …`（403 などのエラーが無い）。保存された記憶を `isac-curl "$(isac-memory-url)/search?..."` か `/isac-memory` で 1 件確かめる。

- [ ] **Step 4:** `git fetch origin && git log --oneline origin/main..HEAD` でこの PR のコミットだけであることを確かめ、push して PR を作る（説明に、原因・判定の規則・変異の確認の結果・取りこぼした会話の結果を書く）
- [ ] **Step 5:** 個人の todo（ID 1b1aca7a）を、要約が動いたことを確かめてから完了にする
