# 自動要約の断片をなくす 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 自動要約が 5 つの型の断片（作業の記録・その時点の数字・経緯・リポジトリの写し・未修正の既知の問題）を書かないようにし、今ある自動要約の記憶から断片を取り除く。

**Architecture:** 断片の決まりを `auto-summary-worker.py` の定数 `FRAGMENT_RULES` に 1 か所で書き、要約役の指示（`INSTRUCTIONS`）と新しい整理のスクリプト `scripts/prune-memory-fragments.py` の両方が使う。整理のスクリプトは `retag-memories.py` と同じ plan → 人が確かめる → apply の 2 段で、取得・対象の選び方は `retag-memories.py` の関数を読み込んで使う。

**Tech Stack:** Python 3.11+（標準ライブラリのみ）、pytest、`claude -p`（要約役・判定役）、Memory Service の HTTP API

**Spec:** `docs/superpowers/specs/2026-12-06-auto-summary-fragments-design.md`

## Global Constraints

- 断片の型は 5 つ: 1 作業の記録 / 2 その時点の数字・前後の差 / 3 経緯（誰がいつ認めた・レビューで何が出た・議論） / 4 リポジトリの内容の写し / 5 未修正の不具合・既知の問題
- 3 の例外: 「X はしない（理由）」という結論は書いてよい
- 4 の例外: 場所を指す（「詳しくは docs/X.md §N」）のはよい
- 「(PR #N)」のような出典を末尾に添えるのはよい（§8.12 のまま）
- 人が書いた記憶は整理の対象にしない（オプションも作らない）
- 整理は本文と要約だけを変える。タグ・カテゴリ・key は変えない
- 案のファイルは実データを含むので `~/.isac/prune/`（700、ファイルは 600）に置き、リポジトリに入れない
- 操作者は `X-ISAC-Actor: prune-memory-fragments`
- 本文 1500 文字以内・要約 200 文字以内（要約役の出力と同じ上限）
- 新しい依存を足さない。フックの処理時間は変えない（指示の文が増えるだけ）

## Review Focus

1. 書き直し役が新しい本文に機密情報を持ち込む・元の本文の機密のマスクが外れる → 書き直した本文と要約を `filter_sensitive` に通し、フィルタが失敗したらその案を落とす（Task 3 のテスト）
2. 判定役の返事に、頼んでいない ID・人が書いた記憶の ID・壊れた項目がある → その項目は案に入れない（Task 3 のテスト）
3. plan の後に記憶が変わった・既に廃止された → apply は飛ばし、やり直しても二重に反映しない（Task 4 のテスト）
4. 書き直しの本文が空・元と同じ・上限を超える → `rewrite` にしない（空・同じは `keep`、超えたら落とす）（Task 3 のテスト）
5. 断片を恐れて役に立つ事実まで書かなくなる（失敗とみなすこと） → 指示に「書くもの」の ○ 例を残し、実機の確かめで断片でない事実だけの会話が 0 件にならないことを見る（Task 2）

---

### Task 1: 断片の決まりを要約役の指示に入れる

**Files:**
- Modify: `.claude/hooks/auto-summary-worker.py:310-330`（`INSTRUCTIONS` の【時間で古くなる書き方をしない】と【企画段階の話は書かない】の一部）
- Test: `tests/test_auto_summary_worker.py`（`test_no_fixed_date_in_instructions` 付近）

**Interfaces:**
- Produces: `FRAGMENT_RULES: str`（`auto-summary-worker.py` のモジュール定数。見出し `【時間で古くなる書き方をしない】` から始まる。`INSTRUCTIONS` に `__FRAGMENTS__` の置き換えで入る。Task 3 が判定役の指示に使う）

- [ ] **Step 1: 落ちるテストを書く**

```python
class TestFragmentRules:
    def test_rules_cover_five_types(self, W):
        r = W.FRAGMENT_RULES
        for phrase in ("やった作業の記録", "前後の差", "経緯", "言い直さない", "未修正"):
            assert phrase in r, phrase
        assert "X はしない" in r and "詳しくは docs/" in r and "(PR #" in r   # 例外が書いてある
        assert r.count("×") >= 5 and r.count("○") >= 5                         # 型ごとに例

    def test_instructions_include_rules_once(self, W):
        assert W.INSTRUCTIONS.count(W.FRAGMENT_RULES) == 1

    def test_no_permission_for_known_issues(self, W):
        # 5 と食い違う古い文が残っていない
        assert "未実装（YYYY-MM-DD 時点）" not in W.INSTRUCTIONS
        assert "未実装の制限・既知の問題は上の書き方で" not in W.INSTRUCTIONS
```

`test_no_fixed_date_in_instructions` の 2 つ目の assert（`（YYYY-MM-DD 時点）` と `今日の日付を添えて` があること）は消す（決まりごと消えるため）。日付の正規表現の assert と、会話の記録の日付がそのまま渡る assert は残す。

- [ ] **Step 2: 落ちることを確かめる**

Run: `pytest tests/test_auto_summary_worker.py -k "Fragment or fixed_date or planning" -q -p no:cacheprovider`
Expected: `TestFragmentRules` の 3 件が FAIL（`FRAGMENT_RULES` が無い）

- [ ] **Step 3: `FRAGMENT_RULES` を作り、`INSTRUCTIONS` を直す**

今の【時間で古くなる書き方をしない】の段落（314-319 行）を `FRAGMENT_RULES` に置き換える。考え方の 1 文（「後でこの記憶だけを読んだ人が、今も正しいと受け取ってよいことだけを書く」）＋ 型 1〜5 の決まりと ×/○ の例（設計書「A」の各行と、設計書の表の実例を下敷きにする。日付は書かない）＋ §8.12 の「マージ済み・次は・残りは」の例は型 1 の例として残す。【企画段階の話は書かない】の「（検討の中で確かめたことを含む。未実装の制限・既知の問題は上の書き方で）」から後半を消し、「設計書 docs/X.md に案がある。未実装」の例は「設計書 docs/X.md に案がある」に変える。

- [ ] **Step 4: 通ることを確かめる**

Run: `pytest tests/test_auto_summary_worker.py -q -p no:cacheprovider`
Expected: すべて PASS（`TestEndToEnd` 等はテスト用の Memory Service が要る。無ければ `bash tests/run_all_tests.sh --pytest-only` で流す。SKIPPED で済ませない）

- [ ] **Step 5: コミット**

```bash
git add .claude/hooks/auto-summary-worker.py tests/test_auto_summary_worker.py
git commit -m "自動要約: 作業の記録・その時点の数字・経緯・写し・未修正の問題を書かせない"
```

### Task 2: 実機で確かめて設計書に残す

**Files:**
- Create（コミットしない）: スクラッチの `live_check.py`（§8.13 の確かめ方。`git show origin/main:.claude/hooks/auto-summary-worker.py` を旧版として読み込み、新旧で `build_prompt` → `call_claude` を流す。保存しない）
- Modify: `docs/DESIGN_auto_summary.md`（§8.12 の「未実装は日付を添えて書いてよい」の記述・§8 に新しい節 §8.14）

**Interfaces:**
- Consumes: Task 1 の `INSTRUCTIONS`

- [ ] **Step 1: 合成した会話を 6 つ作る**: 型 1〜5 がそれぞれ主に出る会話 5 つ（今ある記憶 5f6d6faf・36e0da3a・148b300f・2767212e・c8e1810c の元になった作業を模す）と、断片の無い会話 1 つ（はまった点と解決・今の仕組みだけ）
- [ ] **Step 2: 新旧の指示で各 2 回流す**。期待: 新しい指示で 1〜5 の型が出ない。断片の無い会話は 2 回とも 1 件以上の記憶を書く。外れたら Task 1 の文面を直して流し直す（2 回まで。それでも外れたら止めて人に相談）
- [ ] **Step 3: `docs/DESIGN_auto_summary.md` を全文読み、§8.14 を足す**（見えたこと＝設計書の表、対応、実機の結果の表。§8.13 の書き方に倣う。✅/⚠️ のラベルを付ける）。§8.12 の「まだ実装していない制限は日付を添えて書いてよい」を、§8.14 で取り消したと書き直す
- [ ] **Step 4: コミット**

```bash
git add docs/DESIGN_auto_summary.md
git commit -m "設計書: 自動要約に断片を書かせない決まりと実機の結果（§8.14）"
```

### Task 3: 整理のスクリプトの plan

**Files:**
- Create: `scripts/prune-memory-fragments.py`
- Test: `tests/test_prune_memory_fragments.py`（`tests/test_retag_memories.py` の作りに倣う。フィクスチャ `R` 相当で `ISAC_GLOBAL_DIR` を一時ディレクトリに向ける）

**Interfaces:**
- Consumes: `retag-memories.py` を importlib で読み込み、`load_worker()`・`fetch_by_source(W, url, source, project)`・`select_targets(memories, W, include_human=False)`・`describe_error(err)` を使う。ワーカーの `FRAGMENT_RULES`・`call_claude`・`extract_json`・`filter_sensitive`・`SensitiveFilterError`・`is_ai_written`・`memory_url`・`load_config`・`http_json`。読み込んだワーカーの `ACTOR` は `"prune-memory-fragments"` に上書きする
- Produces:
  - `ACTIONS = ("keep", "rewrite", "deprecate")`、`PLAN_DIR = <ISAC_GLOBAL_DIR>/prune`、`BATCH_SIZE = 5`、`CONTENT_LIMIT = 1500`、`SUMMARY_LIMIT = 200`
  - `build_prompt(batch: list[dict], W) -> str`: 判定役の指示（`FRAGMENT_RULES` を含む）と、記憶ごとの ID と本文（`<memory id="…">` で囲み、閉じタグはエスケープ）。返事の形 `{"items": [{"id", "action", "reason", "content"?, "summary"?}]}`
  - `parse_reply(text: str, batch: list[dict], W) -> dict[str, dict]`: ID → `{"action", "reason", "content"?, "summary"?}`。落とす: batch に無い ID・action が一覧に無い・rewrite で content が文字列でない・上限超え。rewrite で content が空か元と同じなら keep に直す
  - `plan_entry(mem: dict, item: dict, W) -> dict | None`: `{"id", "revision", "action", "reason", "old_head"（元の本文の先頭 120 文字）, "content"?, "summary"?}`。rewrite の content と summary は `filter_sensitive` に通す。`SensitiveFilterError` なら None
  - `main(argv: list[str]) -> int`: サブコマンド `plan`（`--project`・`--limit`・`--out`）と `apply <案のファイル>`。案のファイルは `{"memory_url", "created_at", "entries", "skipped"}`

- [ ] **Step 1: 落ちるテストを書く**（どれも LLM を呼ばない単体テスト）

```python
class TestParseReply:
    def test_valid_actions(self, R): ...       # keep / rewrite(content, summary) / deprecate がそのまま取れる
    def test_drops_unknown_id_and_action(self, R): ...   # batch に無い ID・"delete" のような action は結果に無い
    def test_rewrite_same_or_empty_becomes_keep(self, R): ...  # content == 元の本文（前後の空白違いも）／"" → action == "keep"
    def test_rewrite_over_limit_dropped(self, R): ...    # content 1501 文字・summary 201 文字 → 結果に無い。1500・200 ちょうどは残る
    def test_errors(self, R): ...              # JSON が無い・items が配列でない → {}
class TestPlanEntry:
    def test_filters_sensitive(self, R, monkeypatch): ...   # filter_sensitive を「秘密→***」に差し替え、content と summary に効く
    def test_filter_failure_drops(self, R, monkeypatch): ...  # SensitiveFilterError → None
class TestPrompt:
    def test_has_rules_and_fenced(self, R): ...  # FRAGMENT_RULES を含む。本文中の "</memory>" はエスケープされる
class TestTargets:
    def test_human_never_targeted(self, R): ...   # source の無い記憶・source=skill:* は対象にならない（select_targets(…, include_human=False) の結果）
```

- [ ] **Step 2: 落ちることを確かめる**: `pytest tests/test_prune_memory_fragments.py -q -p no:cacheprovider` → 全件 FAIL（スクリプトが無い）
- [ ] **Step 3: `plan` まで作る**。モジュールの docstring は `retag-memories.py` に倣い、何をするか・2 段・変えないもの・案の置き場所・使い方を書く。`plan` は対象を `BATCH_SIZE` 件ずつ判定役に頼み、1 回の呼び出しの失敗では止めずにその件を skipped に入れる。案のファイルは 600 で書き、書けない場所なら判定役を呼ぶ前に止める（`retag-memories.py` の `cmd_plan` と同じ）。結果を「残す N・書き直す N・廃止 N・飛ばした N」で表示し、書き直しと廃止は ID と理由を 1 行ずつ出す
- [ ] **Step 4: 通ることを確かめる**: 同じコマンドで PASS
- [ ] **Step 5: コミット**

```bash
git add scripts/prune-memory-fragments.py tests/test_prune_memory_fragments.py
git commit -m "記憶の断片の整理: 案を作る plan"
```

### Task 4: 整理のスクリプトの apply

**Files:**
- Modify: `scripts/prune-memory-fragments.py`
- Test: `tests/test_prune_memory_fragments.py`（`TestEndToEnd`。テスト用の Memory Service（`ISAC_TEST_URL`、既定 `http://localhost:8200`）と、判定役のスタブ（`ISAC_AUTO_SUMMARY_CLAUDE_CMD`）を使う。`test_retag_memories.py` の `env` フィクスチャに倣う）
- Modify: `tests/run_all_tests.sh:380`・`tests/test_service_worker.sh:244`（pytest の対象に `tests/test_prune_memory_fragments.py` を足す）

**Interfaces:**
- Consumes: Task 3 の案のファイルの形
- Produces: `apply` の動き: `rewrite` → `PATCH /memory/{id}` に `{"content", "summary"}`。`deprecate` → `PATCH /memory/{id}/deprecate` に `{"deprecated": true}`。`keep` → 何もしない。最後に「書き直し N・廃止 N・変更なし N・飛ばした N・失敗 N」。失敗が 1 件でもあれば終了コード 1

- [ ] **Step 1: 落ちるテストを書く**

```python
class TestEndToEnd:
    def test_plan_then_apply(self, env, capsys):
        # 自動要約の記憶 3 件（keep・rewrite・deprecate を返すスタブ）と、暫定 1 件・人が書いた 1 件
        # plan: 暫定と人の記憶は案に無く、判定役のプロンプトにも出ない。案のファイルは 600。記憶は変わらない
        # apply: rewrite の記憶は content・summary が案のとおり、tags・category・key は元のまま、revision 2、前の版が revisions に残る
        #        deprecate の記憶は deprecated == True。keep の記憶は revision 1 のまま
        # もう一度 apply: 「書き直し 0・廃止 0・変更なし 3」で、版は増えない
    def test_skips_changed_after_plan(self, env, capsys): ...   # plan の後に PATCH で本文を変えた記憶は「案を作った後で変わった」で飛ばし、本文は変えた後のまま
    def test_skips_human_disguised(self, env, capsys): ...      # 案のファイルに人が書いた記憶の ID を手で入れても、apply は飛ばす
    def test_rejects_bad_plan(self, env, capsys): ...           # 読めない・entries が無い・memory_url が今の接続先と違う → 終了コード 2、何も変えない
    def test_unreachable_service(self, env, monkeypatch, capsys): ...  # 接続できない → 例外で落ちず、失敗として数えて終了コード 1
```

- [ ] **Step 2: 落ちることを確かめる**: `bash tests/run_all_tests.sh --pytest-only` で `test_prune_memory_fragments.py::TestEndToEnd` が FAIL
- [ ] **Step 3: `apply` を作る**。`retag-memories.py` の `cmd_apply` の順に倣う: 案の形の確認 → 接続先の一致 → 1 件ずつ GET → 既に案の状態（rewrite で本文が同じ・deprecate で廃止済み）なら「変更なし」→ 版が違えば飛ばす → `is_ai_written` でなければ飛ばす → 反映。最初に「反映の前に isac backup を取ること」を表示する
- [ ] **Step 4: 通ることを確かめる**: `bash tests/run_all_tests.sh --pytest-only` が PASS（SKIPPED が出たら原因を探して流す）
- [ ] **Step 5: コミット**

```bash
git add scripts/prune-memory-fragments.py tests/test_prune_memory_fragments.py tests/run_all_tests.sh tests/test_service_worker.sh
git commit -m "記憶の断片の整理: 案を反映する apply"
```

### Task 5: ドキュメント・確認・PR

**Files:**
- Modify: `CLAUDE.md:134`（scripts の説明に「自動要約の記憶の断片の整理（prune-memory-fragments.py）」を足す）
- Modify: `docs/MEMORY_SERVICE.md:681` 付近（「既存の記憶の付け直し」の後に「自動要約の記憶の断片の整理」の小節。使い方・2 段・変えるもの・操作者）

- [ ] **Step 1: 関連ドキュメントを全文読んで直す**（CLAUDE.md・docs/MEMORY_SERVICE.md・docs/DESIGN_auto_summary.md・tests/README.md）
- [ ] **Step 2: 変異の確認**（docs/TEST_DESIGN_GUIDE.md「変異の確認」）: 次を 1 つずつ壊し、関係するテストが落ちることを確かめて戻す。
  `parse_reply` の batch に無い ID の除外を消す／rewrite が元と同じなら keep に直す処理を消す／`plan_entry` の `filter_sensitive` を外す／apply の版の比較を消す／apply の `is_ai_written` の確認を消す。結果を PR の説明に書く
- [ ] **Step 3: 組み込みの `/code-review` を流し、指摘を直す**
- [ ] **Step 4: `bash tests/run_all_tests.sh` が通る**（SKIPPED があれば探して流す）
- [ ] **Step 5: `git fetch origin && git log --oneline origin/main..HEAD` でこの PR のコミットだけであることを確かめ、push して PR を作る**（PR の説明は設計書・変異の確認の結果・実機の結果へのリンク）

### Task 6: 今ある記憶に当てる（PR とは別。人の確認が要る）

- [ ] **Step 1: `isac backup` を取る**
- [ ] **Step 2: `python3 scripts/prune-memory-fragments.py plan` を流し、案の表示（書き直しは新旧の本文、廃止は理由）を人に見せる**
- [ ] **Step 3: 人が OK した案だけを残した案のファイルで `apply` する**（人が外したい項目は案のファイルから消す）
- [ ] **Step 4: todo 9dfd2795 を完了にする**（`/isac-todo done`）
