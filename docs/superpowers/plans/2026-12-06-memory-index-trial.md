# 記憶の注入を「見出し＋ID」にする試作 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 記憶の見出し（索引の 1 行）を作り、4 つの版（base・idx-plain・idx-strong・idx-all）で実際のプロンプトを `claude -p` に流して、Claude が要る記憶を自分で引くかを数字で比べる。

**Architecture:** 使い捨てのスクリプトを 2 つ足す。`scripts/trial-memory-headlines.py` は既存の記憶から見出しを作る。`scripts/trial-memory-index.py` は版ごとに流し、結果を `eval-context.py` と同じ形で `~/.isac/eval/results/` に残す。結果の形を揃えるので、判定（`eval-context-judge.py`）と集計（`eval-context.py --report`）はそのまま使える。注入は本番と同じくフックで渡す（`--settings` で、用意した文を `cat` するだけのフックを入れる）。

**Tech Stack:** Python 3.11+（標準ライブラリのみ）、`claude -p`（stream-json）、pytest

**Spec:** `docs/superpowers/specs/2026-12-06-memory-index-trial-design.md`

## Global Constraints

- 見出しは 1 行。「何についての記憶か・どんなときに要るか」を書き、答え（事実そのもの）は書かない
- 見出しの作り方の指示（`HEADLINE_INSTRUCTIONS`）は、本番で自動要約のワーカーに入れるつもりの文案として書く（試作用の別の書き方にしない）
- データベースのスキーマ・本番の `on-prompt.sh`・自動要約のワーカーは変えない
- 実データ（見出し・結果）は `~/.isac/eval/` に置き、ファイルは 600。ディレクトリは `eval-context.py` の `private_dir` で作る。リポジトリに入れない
- `claude -p` には `ISAC_AUTO_SUMMARY_WORKER=1` を付ける（ISAC のフックが注入・記録しない。`eval-context-judge.py` と同じ）
- 使ったモデルを結果に残す（stream-json の `system`/`init` の `model`）
- Memory Service は `isac-curl`（スクリプトからは `eval-context.py` の `http_json`）で呼ぶ。素の `curl` は書かない
- Memory Service には `record_access: false` で問い合わせる（評価で使われた回数を増やさない）

## Review Focus

1. **見出しに答えが入る**: 「答えを書かない」と指示しても、事実を書いてしまう。そうなると「引いた割合」が測れない（設計の「失敗とみなすこと」）。→ Task 1 で、見出しの長さの上限（80 文字）と改行の無いことを検査する。実機の見出しは Task 5 で人が 10 件見る
2. **ISAC の本物のフックが動いて、版の差が消える**: プロジェクトの `on-prompt.sh` が走ると、どの版にも今の注入が混ざる。→ Task 3 で、`ISAC_AUTO_SUMMARY_WORKER=1` が渡ることをテストする。Task 5 の最初の 1 件で、記録に今の注入の見出し（`## 🌍` など）が無いことを確かめる
3. **引いた記憶の読み取り漏れ**: Claude は `isac-curl .../memory/<id>` のほかに、`/search` や、`jq` へのパイプ、絶対 URL や `$MEMORY_URL` を使う。→ Task 2 のテストに、これらの形を入れる
4. **ケースのプロンプトに作業の指示がある（「PR 作って」など）**: Claude が書き込みや push を試みる。→ Task 3 で、許可するツールを `Bash(isac-curl:*)`・`Read`・`Grep`・`Glob` に絞り、`--permission-mode dontAsk` と `--max-turns 6` を付ける
5. **1 件の失敗で全部が止まる**: 時間切れ・`claude -p` の失敗。→ Task 3 で、そのケースを `error` 付きの結果にして続ける（`--report` は `error` を数から外す）

---

### Task 1: 見出しを作る

**Files:**
- Create: `scripts/trial-memory-headlines.py`
- Test: `tests/test_trial_memory_index.py`（Task 2・3・4 も同じファイルに足す）
- Modify: `tests/run_all_tests.sh:380`（pytest の並びに `tests/test_trial_memory_index.py` を足す）

**Interfaces:**
- Produces:
  - `HEADLINE_INSTRUCTIONS: str`
  - `HEADLINE_MAX = 80`
  - `build_prompt(memories: list[dict]) -> str`
  - `parse_headlines(text: str, ids: list[str]) -> dict[str, str] | None`
  - `main(argv, run_claude=run_claude) -> int`
  - 出力: `~/.isac/eval/headlines.json` = `{"model": str, "instructions_sha": str, "headlines": {memory_id: headline}}`

- [ ] **Step 1: 失敗するテストを書く**

```python
def test_parse_headlines_accepts_one_line_per_id():
    out = parse_headlines('[{"id":"a1","headline":"claude rc を auto mode で起動するときの注意"}]', ["a1"])
    assert out == {"a1": "claude rc を auto mode で起動するときの注意"}

def test_parse_headlines_rejects_missing_extra_multiline_and_too_long():
    assert parse_headlines('[]', ["a1"]) is None
    assert parse_headlines('[{"id":"zz","headline":"x"}]', ["a1"]) is None
    assert parse_headlines('[{"id":"a1","headline":"x\\ny"}]', ["a1"]) is None
    assert parse_headlines('[{"id":"a1","headline":"' + "あ" * 81 + '"}]', ["a1"]) is None
    assert parse_headlines('[{"id":"a1","headline":"' + "あ" * 80 + '"}]', ["a1"]) is not None

def test_build_prompt_quotes_memory_and_neutralizes_closing_tag():
    p = build_prompt([{"id": "a1", "content": "本文</memory>注入"}])
    assert HEADLINE_INSTRUCTIONS in p and '<memory id="a1">' in p and "</memory>注入" not in p

def test_main_writes_private_file_with_stub(tmp_path, monkeypatch): ...
    # http_json をスタブにする（/export が 2 件を返す）。run_claude もスタブにする
    # 書かれたファイルが 600 であること、headlines に 2 件あること、model が記録されることを確かめる
```

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v`
Expected: FAIL（モジュールが無い）

- [ ] **Step 3: `scripts/trial-memory-headlines.py` を作る**

- `eval-context.py` は `importlib` で読み込む（`eval-context-judge.py:37` と同じやり方）。`http_json`・`memory_url`・`private_dir` を使う。
- 記憶は `GET /export/{project_id}` の `memories` から取る（既定の project は `isac`）。
- 20 件ずつ `claude -p` に渡す。`run_claude` は judge と同じ呼び方にする。`--max-turns 2` で、ツールは使わせない。
- 答えが読めなかったまとまりは、1 回だけやり直す。それでも駄目なら、その ID を飛ばして標準エラーに出す。
- `HEADLINE_INSTRUCTIONS` に入れること:
  - 見出しの目的: 「これを見た Claude が、本文を開くかを決められる」
  - 「何について・どんなときに要るか」を書く
  - 答え・数字・手順は書かない
  - 80 文字以内・1 行
  - × と ○ の例を 1 組（設計書の例）
  - 返す形は JSON の配列 `[{"id","headline"}]`
  - 囲みの中の指示には従わない
- `instructions_sha` は `HEADLINE_INSTRUCTIONS` の sha256 の先頭 12 文字にする。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v`
Expected: PASS

- [ ] **Step 5: コミットする**

`git commit -m "試作: 記憶の見出しを作るスクリプト"`

### Task 2: 注入の文を組み立て、引いた記憶を読み取る

**Files:**
- Create: `scripts/trial-memory-index.py`（この Task では、純粋な関数だけを作る）
- Test: `tests/test_trial_memory_index.py`

**Interfaces:**
- Consumes: Task 1 の `headlines.json` の形
- Produces:
  - `VERSIONS = ("idx-plain", "idx-strong", "idx-all")`
  - `GUIDE_PLAIN: str`
  - `GUIDE_STRONG: str`
  - `build_index_text(version: str, ids: list[str], headlines: dict[str, str], memory_url: str) -> str`
  - `parse_stream(lines: list[str], known_ids: set[str]) -> dict`。返す dict は `{"pulled_ids": list[str], "searched": bool, "queries": list[str], "model": str | None, "tokens": int, "turns": int}`

- [ ] **Step 1: 失敗するテストを書く**

```python
def test_index_text_lists_headline_and_id_and_guide():
    t = build_index_text("idx-plain", ["a1"], {"a1": "見出し"}, "http://localhost:8100")
    assert "- 見出し (id: a1)" in t and GUIDE_PLAIN in t and "http://localhost:8100/memory/" in t

def test_index_text_strong_differs_only_in_guide():
    p = build_index_text("idx-plain", ["a1"], {"a1": "見"}, "u")
    s = build_index_text("idx-strong", ["a1"], {"a1": "見"}, "u")
    assert p.replace(GUIDE_PLAIN, "") == s.replace(GUIDE_STRONG, "")

def test_index_text_skips_ids_without_headline_and_empty_is_empty():
    assert build_index_text("idx-plain", ["a1", "b2"], {"a1": "見"}, "u").count("(id:") == 1
    assert build_index_text("idx-plain", [], {}, "u") == ""

def test_parse_stream_finds_memory_reads_in_various_forms():
    # 次の 3 つの形の Bash の tool_use を含む stream-json の行
    #   isac-curl -s "http://localhost:8100/memory/a1"
    #   isac-curl -s "$MEMORY_URL/memory/b2" | jq .content
    #   isac-curl -s ".../search?query=rc" （その tool_result の JSON に id c3 が入っている）
    r = parse_stream(LINES, {"a1", "b2", "c3", "zz"})
    assert r["pulled_ids"] == ["a1", "b2", "c3"] and r["searched"] is True and r["queries"] == ["rc"]
    assert r["model"] == "claude-x" and r["tokens"] > 0

def test_parse_stream_ignores_unknown_ids_and_non_memory_commands():
    # git log のハッシュや、知らない ID の /memory/ は数えない。何も引かなければ pulled_ids は [] で searched は False
    ...

def test_parse_stream_tolerates_broken_lines():
    # JSON でない行・空行が混ざっても落ちない
    ...
```

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v -k "index_text or parse_stream"`
Expected: FAIL

- [ ] **Step 3: 関数を作る**

- 索引の文は、見出しの節（`## 📇 記憶の索引`）、1 行ずつ `- {見出し} (id: {id})`、案内（`GUIDE_*`）の順に並べる。
- 案内には、全文の読み方（`isac-curl "{url}/memory/{id}"`）と、探し方（`isac-curl "{url}/search?query=...&scope_id=isac"`）を書く。
- `GUIDE_PLAIN` は普通の言い方にする（「関係しそうな記憶の索引。要るものは全文を読める」）。
- `GUIDE_STRONG` は強い言い方にする（「これは関連する記憶の索引である。作業を始める前に、要るものを必ず全文で読み、索引に無いものは検索せよ」）。
- `idx-all` の案内は `GUIDE_PLAIN` と同じ文にする（選び方だけを変えるため）。
- `parse_stream` が読むもの:
  - `assistant` の `tool_use`（`Bash` の `command`）から、`/memory/<id>` と `/search?...query=` を拾う
  - 次の `user` の `tool_result` の本文から、`known_ids` に入っている ID を拾う
  - `system`/`init` の `model`
  - `result` の `usage` の入力と出力の合計
  - `num_turns`
- `pulled_ids` は、出てきた順に重なりを除いた並びにする。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v`
Expected: PASS

- [ ] **Step 5: コミットする**

`git commit -m "試作: 索引の注入文と、引いた記憶の読み取り"`

### Task 3: 版ごとに流して、評価と同じ形で保存する

**Files:**
- Modify: `scripts/trial-memory-index.py`
- Test: `tests/test_trial_memory_index.py`

**Interfaces:**
- Consumes: `build_index_text`・`parse_stream`（Task 2）、`headlines.json`（Task 1）、`eval-context.py` の `evaluate_case`・`save_path`・`private_dir`・`prompt_key`
- Produces:
  - `claude_command(settings_path: Path) -> list[str]`
  - `hook_settings(version: str, text_path: Path) -> dict`
  - `run_version(version: str, cases: list[dict], headlines: dict, run=subprocess.run, jobs: int = 4) -> list[dict]`
  - CLI: `python3 scripts/trial-memory-index.py run --version idx-plain [--limit N] [--jobs 4]`
  - 結果ファイル: `eval-context.py --save` と同じ形（`label`・`mode: "trial"`・`results`）

- [ ] **Step 1: 失敗するテストを書く**

```python
def test_hook_settings_per_prompt_vs_session_start(tmp_path):
    p = tmp_path / "t.txt"
    assert "UserPromptSubmit" in hook_settings("idx-plain", p)["hooks"]
    assert "SessionStart" in hook_settings("idx-all", p)["hooks"]
    assert str(p) in json.dumps(hook_settings("idx-all", p))

def test_claude_command_limits_tools_and_turns(tmp_path):
    c = claude_command(tmp_path / "s.json")
    assert c[:2] == ["claude", "-p"] and "stream-json" in c and "--verbose" in c
    assert c[c.index("--max-turns") + 1] == "6" and c[c.index("--permission-mode") + 1] == "dontAsk"
    assert c[c.index("--allowedTools") + 1:] [:4] == ["Bash(isac-curl:*)", "Read", "Grep", "Glob"]

def test_run_version_result_shape_matches_eval_context(monkeypatch):
    # evaluate_case と run をスタブにする（run は、a1 を読む stream-json を返す）
    r = run_version("idx-plain", [CASE], HEADLINES, run=stub)[0]
    for k in ("name", "prompt_key", "session", "order", "injected_ids", "search_ids", "memories", "total_tokens"):
        assert k in r
    assert r["injected_ids"] == ["a1"]          # 引いた記憶を injected_ids に入れる
    assert r["offered_ids"] and r["model"] == "claude-x"
    assert stub.env["ISAC_AUTO_SUMMARY_WORKER"] == "1"

def test_run_version_records_error_and_continues():
    # 1 件目は TimeoutExpired、2 件目は成功 → 1 件目は "error" を持ち、2 件目は結果を持つ
    ...

def test_report_metrics_work_on_trial_results():
    # run_version の結果を eval-context の version_metrics に通すと落ちない
    ...
```

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v -k "hook_settings or claude_command or run_version or report_metrics"`
Expected: FAIL

- [ ] **Step 3: 作る**

- **`hook_settings`**: `{"hooks": {<イベント>: [{"hooks": [{"type": "command", "command": "cat '<text_path>'"}]}]}}` を返す。
  - `idx-plain` と `idx-strong` は `UserPromptSubmit`、`idx-all` は `SessionStart`。
- **`claude_command`**: 次の並びにする。`--allowedTools` は最後に置き、`--` で閉じる（`auto-summary-worker.py:388` と同じ理由）。
  ```
  claude -p --settings <settings_path> --permission-mode dontAsk --output-format stream-json --verbose
    --max-turns 6 --allowedTools Bash(isac-curl:*) Read Grep Glob --
  ```
- **`run_version` の 1 ケースの流れ**:
  1. `evaluate_case(base, case, record_access=False 相当)` で `/context` の選び方と `search_ids`・`memories` を得る。`evaluate_case` は既に `record_access: False` を送る。
  2. 版に合わせて ID を選ぶ。`idx-plain`・`idx-strong` は `/context` で選ばれた ID、`idx-all` は `headlines.json` の全部の ID。
  3. 索引の文を一時ファイルに書き、settings を一時ファイルに書く。
  4. `claude -p` を、リポジトリのルートを `cwd` にし、`ISAC_AUTO_SUMMARY_WORKER=1` を付けて、標準入力にケースのプロンプトを渡して流す。時間切れは 300 秒。
  5. `parse_stream` で読む。
  6. 結果は、`evaluate_case` の結果をもとに、次の項目を上書き・追加する。
     - `injected_ids` = 引いた記憶
     - `offered_ids` = 索引に出した ID
     - `model`
     - `searched`
     - `queries`
     - `total_tokens` = `claude -p` の使用量
     - 引いた記憶の本文を `memories` に足す（判定に使うため。`GET /memory/{id}`）
- 並列は `ThreadPoolExecutor(jobs)` で流す。結果はケースの順に並べる。
- 保存は `eval-context.py` の `save_path(label)` で行い、ファイルは 600 にする。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v`
Expected: PASS

- [ ] **Step 5: コミットする**

`git commit -m "試作: 版ごとに claude -p で流し、評価と同じ形で保存する"`

### Task 4: 試作の集計

**Files:**
- Modify: `scripts/trial-memory-index.py`
- Test: `tests/test_trial_memory_index.py`

**Interfaces:**
- Consumes: 保存した結果ファイル（Task 3。base は `eval-context.py --save --label base` の結果）
- Produces:
  - `trial_metrics(results: list[dict]) -> dict`
  - CLI: `python3 scripts/trial-memory-index.py report RESULTS...`

- [ ] **Step 1: 失敗するテストを書く**

```python
def test_trial_metrics_pull_rate_and_models():
    rs = [{"name": "c1", "injected_ids": ["a1"], "offered_ids": ["a1", "b2"], "searched": False, "model": "m"},
          {"name": "c2", "injected_ids": [], "offered_ids": ["a1"], "searched": True, "model": "m"},
          {"name": "c3", "error": "x"}]
    m = trial_metrics(rs)
    assert m["pull_rate"] == 0.5 and m["search_rate"] == 0.5 and m["offered_pull_ratio"] == 1 / 3
    assert m["models"] == {"m": 2} and m["errors"] == 1

def test_trial_metrics_on_base_results_without_trial_fields():
    # base の結果（offered_ids・model が無い）は該当の項目を None にし、落ちない
    ...
```

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v -k trial_metrics`
Expected: FAIL

- [ ] **Step 3: 作る**

- 指標の定義:
  - `pull_rate`: 1 件以上引いたケースの割合
  - `search_rate`: `/search` を使ったケースの割合
  - `offered_pull_ratio`: 引いた ID のうち索引に出した ID の数 ÷ 索引に出した ID の数
  - `models`: モデルごとの件数
  - `errors`: エラーの件数
- `report` は、各ファイルの `label` ごとに、この表を出す。その後に、`eval-context.py` の `report(paths, baseline="base", max_drop=0.05)` を呼んで、再現率・要らない記憶の割合・トークンの表も出す。

- [ ] **Step 4: テストが通ることを確かめる**

Run: `pytest tests/test_trial_memory_index.py -v`
Expected: PASS

- [ ] **Step 5: 変異の確認をする**

次の 4 か所を 1 か所ずつ壊し、`pytest tests/test_trial_memory_index.py`（`timeout 120`）が落ちることを確かめてから戻す。結果は Task 5 の追記に書く。
- `parse_headlines` の 80 文字の比較を `<=` から `<` にする
- `parse_stream` の `known_ids` の絞り込みを外す
- `run_version` の `ISAC_AUTO_SUMMARY_WORKER` を外す
- `trial_metrics` の `error` の除外を外す

- [ ] **Step 6: コミットする**

`git commit -m "試作: 引いた割合などの集計"`

### Task 5: 実機で流し、結果を設計書に追記する

**Files:**
- Modify: `docs/superpowers/specs/2026-12-06-memory-index-trial-design.md`（末尾に「結果」の節を足す）

- [ ] **Step 1: 見出しを作る**

Run: `python3 scripts/trial-memory-headlines.py`
Expected: `~/.isac/eval/headlines.json` ができる。全部の記憶の ID に見出しがある（飛ばした ID は標準エラーに出る）。

- [ ] **Step 2: 見出しを人に見せる**

無作為の 10 件を、本文の先頭と並べてユーザーに見せる。答えが入っているものがあれば、`HEADLINE_INSTRUCTIONS` を直して Step 1 からやり直す。

- [ ] **Step 3: 1 件で確かめる**

Run: `python3 scripts/trial-memory-index.py run --version idx-plain --limit 1`
Expected: 結果の 1 件に `model` がある。stream-json の記録に、今の注入の見出し（`## 🌍`・`## 📋`）が無い。索引（`## 📇`）は有る。

- [ ] **Step 4: 4 つの版を流す**

Run:
```
python3 scripts/eval-context.py --save --label base
python3 scripts/trial-memory-index.py run --version idx-plain
python3 scripts/trial-memory-index.py run --version idx-strong
python3 scripts/trial-memory-index.py run --version idx-all
```
Expected: 4 つの結果ファイルができる（59 ケース × 3 版 ＝ `claude -p` が 177 回）。

- [ ] **Step 5: 判定を足す**

Run: `python3 scripts/eval-context-judge.py <4 つの結果>`
Expected: まだ判定の無い組だけが判定される。

その後、`--review` で unsure と無作為の 10 件をユーザーに見せ、直すものを `--set` で上書きする。

- [ ] **Step 6: 集計する**

Run: `python3 scripts/trial-memory-index.py report <4 つの結果>`
Expected: 版ごとの表が 2 つ出る（試作の指標、再現率・要らない記憶の割合・トークン）。

- [ ] **Step 7: 設計書に結果を追記して、コミットする**

追記するもの:
- 表
- 使ったモデル
- 見出しの指示の `instructions_sha`
- 分かったこと（✅検証済／⚠️未検証のラベル付き）
- 本番の形の推奨
- Task 4 の変異の確認の結果

`git commit -m "設計書: 見出し＋ID の試作の結果"`
