# Phase 3A 比較の準備（現行 Hook の再生試験と実機の確認）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 今の Bash の Hook と旧コマンドの動きを、合成した入力と HTTP スタブで再生して基準データに固定し、v1 と比べるときの「同じであるべき所・意味が同じなら良い所・意図して変える所」の一覧を作る。あわせて、実 Claude で権限モードとコマンドの書き方ごとの実行可否を記録する道具を用意し、結果を受け入れ表に残す。

**Architecture:** 再生試験は Python の小さな道具（`tests/replay/`）にする。一時 HOME の中に試験用のプロジェクトを作り、`bin/isac` の `isac_hooks_json` と同じ登録の順に今の Hook を起動し、`isac-memory-report` などの旧コマンドを AI の代わりに呼ぶ。HTTP はループバックのスタブが受けて記録し、裏で起動する処理は `nohup` の差し替えで「起動したこと」だけを記録して実行しない。可変値（印・時刻・一時パス・ポート）は記号に置き換えて基準データと比べる。実機用の道具（`scripts/trial-p03a/`）は、Claude 本体は普段の HOME とログインのまま `--setting-sources project,local` で起動し、同じ名前の Hook の入口で **Hook の実行時だけ** HOME・`CLAUDE_CONFIG_DIR`・PATH を試験用に切り替える。製品のコード（`.claude/hooks/`・`bin/`・`packages/`・`memory-service/`）は変えない。

**Tech Stack:** Python 3.11 以上（標準ライブラリだけ。`http.server`・`subprocess`・`json`）・pytest・Bash（`tests/test_hooks.sh` からの呼び出し・実機の入口）・jq・Claude Code CLI（実機だけ。2.1.346 で確認済み）

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md` の「3A」節すべて（「3A の実機試験で使う設定」「コマンドと権限の確認」を含む）。背景は `03-runtime.md` §2 の 3A の行、`03-hook-typescript.md` §3「ターン付きの案内を出す条件（提案）」、`baseline-p03.md`。

## Global Constraints

- **製品のコードは変えない。** 変えてよいのは `tests/`・`scripts/trial-p03a/`・文書（`docs/`・`tests/README.md`・`CLAUDE.md` のディレクトリ構成）だけ。既存の製品に試験のための分岐を足さない（spec 3A の 2）。
- 自動試験は一時 HOME と `tests/_isolate.sh` の考え方（`ISAC_GLOBAL_DIR` を一時に、`ISAC_MEMORY_API_KEY`・`NOTION_API_TOKEN`・`CONTEXT7_API_KEY` を消す）で動かす。本人の `~/.isac`・`~/.claude`・`~/.local/bin`・シェルの起動ファイルを読まない・書かない。接続先はループバックのスタブだけ。
- 実機では認証情報をコピーしない・一時 HOME にリンクしない。Claude 本体は普段の HOME のまま `claude --setting-sources project,local` で起動し、対話と `-p` で同じ設定元を指定する。本人の HOME で `isac install` / `isac update` を実行しない。
- 実機の Hook は従来と同じ名前の入口（特に `on-stop-memory-report.sh`）を試験プロジェクトに置き、イベント名・引数・標準入力・終了値を保つ。HOME と `CLAUDE_CONFIG_DIR` を空の試験用の場所に、PATH を試験用の bin と `/usr/bin:/bin`（と jq・python3 のある場所）に限るのは、Hook を実行するときだけ。
- 実機の試行プロセスとその子は、`ISAC_GLOBAL_DIR` を専用の一時の場所に、`MEMORY_SERVICE_URL` をループバックのスタブにする。`ISAC_MEMORY_API_KEY` を引き継がない。更新の確認・バックアップ・実際の要約・外部への報告の送信を止める（`ISAC_SKIP_UPDATE_CHECK=1`・`ISAC_SKIP_BACKUP=1`・`ISAC_SKIP_USAGE_SEND=1`・自動要約を止める値は `on-auto-summary.sh` を読んで決める）。
- 試験用の同じ名前のコマンドは、起動した試行プロセスの PATH の先頭に置く一時の `bin/` にだけ置く。実際の呼び先が試験用だと確かめられなければ、そのケースを始めずに終了 3。
- 記録に、Hook の生の入力・発言・鍵・実際のコマンドの全文・本人のパス・設定の中身を残さない。試験の文は合成文 `設定の "優先順位" と {波括弧} を 確かめる`（日本語・空白・引用符・波括弧を含む）を使う。共有する表（`verification-p03.md`）にパスや設定の実値を書かない。
- managed の設定は外れたとみなさない。指定した設定元・実際に確かめられた設定元・managed の有無（`yes` / `no` / `unknown`）・追加の Hook とプラグインの影響を組ごとに記録する。条件を確かめられない結果は「参考」とし、index を有効にする根拠にしない。
- 3A で判定するのは「起動したか」と「入力が保たれたか」まで。新しいコマンドの成否・引数の形の採否は判定しない。旧コマンドの結果を新しいコマンドの欄に書き写さない。「未実施」「起動前の拒否（承認待ち）」「起動後のエラー」を分けて書く。
- 基準データ（golden）に絶対パス・ポート番号・印の生の値・時刻を残さない。時間は基準データに入れず、別に測る。
- Python は PEP 8・型ヒント・公開関数の docstring。Bash は `set -e`・`"${VAR}"`・`printf '%s\n' | jq`（`echo | jq` 禁止）。Hook 1 本は 5 秒以内（CLAUDE.md の禁止事項）。

## Review Focus

1. **同じ印の取り違えが記号化で隠れる** — 別の 2 つの印が同じ記号になる、または同じ印が別の記号になると、基準データが一致しても取り違えを見逃す。`Normalizer` が対応の崩れを `MappingBroken` で止める試験を Task 1 に置く。
2. **基準データの更新で回帰を飲み込む** — `--update` を流すと差が消える。2 回の再生が一致しないときは `--update` を断り、基準データに `/home/`・一時のルート・ポート・8 桁の印の生の値が無いことを Task 2 で検査する。
3. **実機の Hook が本人の設定を拾う** — 入口が HOME を切り替え忘れると、旧版の用意の判定が本人の許可や `~/.local/bin` を見て index になる。模擬の本人の設定と bin だけに許可・旧コマンドがある組で summary になる試験を Task 4 に置く。
4. **試験用のコマンドのつもりで本物を呼ぶ** — PATH の順や絶対パスの書き方で、本人の `isac` が呼ばれる。起動前の確認で終了 3 になる試験を Task 4 に置く。
5. **裏で起動した処理が残る・本物の処理が走る** — 送信役・ワーカー・バックアップが実際に起動して外へ通信する、またはスタブが残る。`nohup` の差し替えで実行しないこと、試験の後に子とスタブが残らないことを Task 1 で検査する。

---

### Task 1: 再生の道具（砂場・スタブ・起動・記号化）

**Files:**
- Create: `tests/replay/__init__.py`（空）
- Create: `tests/replay/harness.py`
- Create: `tests/replay/stub_server.py`
- Create: `tests/replay/normalize.py`
- Test: `tests/test_replay_harness.py`

**Interfaces:**
- Produces（`harness.py`）:
  - `Registration(event: str, matcher: str | None, command: str, args: list[str], timeout: int, order: int)`（dataclass。`command` は `.claude/hooks/` からの名前、`args` は `stop` などの引数）
  - `load_registrations(repo: Path) -> list[Registration]` — `bin/isac` の `isac_hooks_json` の本体を `sed -n '/^isac_hooks_json()/,/^}/p'` で取り出して実行した結果と、`repo/.claude/settings.json` の `.hooks` を比べ、違えば `RegistrationMismatch` を投げる
  - `Sandbox(root: Path, home: Path, global_dir: Path, project: Path, bin_dir: Path, layout: Literal["direct", "linked"])`
  - `make_sandbox(root: Path, repo: Path, layout: Literal["direct", "linked"], stub_url: str) -> Sandbox` — `direct` はプロジェクトの `.claude/hooks/` に今の Hook の実ファイルをコピー（ISAC 自身の checkout と同じ）、`linked` は `global_dir/hooks/` にコピーしてプロジェクトからシンボリックリンク（ふつうの導入先と同じ）。`.isac.yaml` は `project_id: replay`、settings は `load_registrations` の登録と `Bash(isac-memory-report:*)` の許可。`bin_dir` には `isac-memory-report`・`isac-curl`・`isac-memory-url` への repo の `bin/` のリンクと、`nohup` の差し替え
  - `StepResult(kind: Literal["hook", "cli"], name: str, exit: int, stdout: str, stderr: str, http: list[dict], spawns: list[list[str]], state: dict[str, str], elapsed_ms: float)`（`state` は `global_dir/state` の下の相対パス→中身）
  - `run_event(sb: Sandbox, event: str, payload: dict, env: dict[str, str] | None = None) -> list[StepResult]` — その event の登録を順に起動する（PostToolUse は `matcher` を `payload["tool_name"]` に正規表現で当てる）。環境は `HOME=sb.home`・`CLAUDE_PROJECT_DIR=sb.project`・`CLAUDE_CONFIG_DIR=sb.home/.claude`・`ISAC_GLOBAL_DIR=sb.global_dir`・`MEMORY_SERVICE_URL=stub_url`・`PATH=sb.bin_dir:/usr/bin:/bin`（と jq・python3 の場所）・`ISAC_SKIP_UPDATE_CHECK=1`。時間切れは登録の `timeout`
  - `run_cli(sb: Sandbox, argv: list[str], stdin: str = "", env: dict[str, str] | None = None) -> StepResult` — `sb.bin_dir` の旧コマンドを同じ環境で起動
- Produces（`stub_server.py`）: `StubServer(routes: list[dict])`（コンテキストマネージャ。`.url: str`、`.requests() -> list[dict]` は `{method, path, query, body}` の到着順。`routes` の要素は `{method, path_prefix, status, body, delay_ms?, close?}` で、最初に当たったものを返す。当たらなければ 404）
- Produces（`normalize.py`）: `Normalizer()`、`Normalizer.normalize(value: Any, roots: dict[str, str]) -> Any`（文字列の中の印 `[0-9a-f]{8}`（印の文脈の正規表現は `harness` が渡す）を `<TURN1>`…、ISO 8601 の時刻を `<TIME>`、エポック秒を `<EPOCH>`、`roots` の各パスを `<HOME>` などに、`127.0.0.1:<数字>` を `<STUB>` に置き換える）、`MappingBroken(Exception)`

- [ ] **Step 1: 失敗する試験を書く**（`tests/test_replay_harness.py`）

```python
def test_registrations_match_settings(repo): regs = load_registrations(repo); assert [ (r.event, r.command, r.args, r.timeout) for r in regs if r.event == "Stop"] == [("Stop","on-stop-memory-report.sh",[],5),("Stop","on-auto-summary.sh",["stop"],5)]
def test_registration_mismatch_detected(tmp_repo_with_edited_settings): with pytest.raises(RegistrationMismatch): load_registrations(tmp_repo_with_edited_settings)
def test_normalizer_same_turn_same_symbol(): n = Normalizer(); assert n.normalize("印: 0b8f5c0a / --turn 0b8f5c0a", {}) == "印: <TURN1> / --turn <TURN1>"
def test_normalizer_two_turns_two_symbols(): n = Normalizer(); assert n.normalize(["印: 0b8f5c0a", "印: b06780e2"], {}) == ["印: <TURN1>", "印: <TURN2>"]
def test_normalizer_mapping_broken(): n = Normalizer(); n.bind("<TURN1>", "0b8f5c0a"); with pytest.raises(MappingBroken): n.bind("<TURN1>", "b06780e2")
def test_normalizer_multibyte_untouched(): assert Normalizer().normalize("設定の \"優先順位\" と {波括弧}", {}) == "設定の \"優先順位\" と {波括弧}"
def test_stub_records_order_and_body(): with StubServer([{"method":"POST","path_prefix":"/context/","status":200,"body":{}}]) as s: post(s.url+"/context/replay", {"a":1}); get(s.url+"/health"); assert [r["path"] for r in s.requests()] == ["/context/replay","/health"] and s.requests()[0]["body"] == {"a":1}
def test_spawns_recorded_not_executed(sandbox, stub): r = run_event(sandbox, "Stop", {"session_id":"s1","stop_hook_active":False}, {"ISAC_AUTO_SUMMARY":"<有効にする値>", "CLAUDE_CODE_ENTRYPOINT":"cli"}); assert any("auto-summary-worker.py" in " ".join(a) for x in r for a in x.spawns); assert not worker_side_effects(sandbox)
def test_no_leftover_processes(sandbox, stub): run_event(sandbox, "SessionStart", {"session_id":"s1","source":"startup"}); stub.close(); assert children_of(os.getpid()) == []
def test_hook_cannot_see_real_home(sandbox, stub): r = run_event(sandbox, "UserPromptSubmit", {"session_id":"s1","prompt":"x"}); assert str(Path.home()) not in json.dumps([x.__dict__ for x in r])
```

`<有効にする値>` は `on-auto-summary.sh` を読んで決め、試験の中に定数で書く。`worker_side_effects` はワーカーが動いたときに出来るもの（要約の状態ファイル・`/store` への要求）が無いことを見る。

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q` / Expected: `ModuleNotFoundError: tests.replay.harness`
- [ ] **Step 3: `harness.py`・`stub_server.py`・`normalize.py` を書く** — `nohup` の差し替えは、引数を 1 行の JSON で `global_dir/../spawns.jsonl` に追記して 0 で終わるだけの Bash（実行しない）。スタブはスレッドで動かし、`close` でソケットを閉じて join する
- [ ] **Step 4: 通ることを確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q` / Expected: `10 passed`
- [ ] **Step 5: コミット** — `git add tests/replay tests/test_replay_harness.py && git commit -m "試験: 今の Hook を再生する道具（砂場・スタブ・記号化）を足す"`

### Task 2: 場面の台本・基準データ・2 回再生の一致

**Files:**
- Create: `tests/replay/run_replay.py`
- Create: `tests/replay/scenarios/{session-lifecycle,prompt-kinds,turn-flow,summary-and-edit,failures}.json`
- Create: `tests/replay/golden/<場面>.<layout>.json`（`--update` で作る）
- Test: `tests/test_replay_harness.py`（追記）

**Interfaces:**
- Consumes: Task 1 の `make_sandbox`・`run_event`・`run_cli`・`StubServer`・`Normalizer`
- Produces: `run_scenario(path: Path, layout: str, root: Path) -> list[dict]`（記号化した `StepResult` の列。`elapsed_ms` は除く）、CLI `python3 tests/replay/run_replay.py [--check|--update|--timing] [--layout direct|linked|both] [--scenario 名前]`（既定は `--check --layout both`。一致で 0、差があれば差分を出して 1）
- 台本の形: `{"name": str, "stub": [route...], "env": {...}, "setup": [{"file": 相対パス, "content": str} | {"chmod": 相対パス, "mode": "000"}], "steps": [{"event": str, "input": {...}} | {"cli": [str...], "stdin"?: str}]}`。`input` と `cli` の中の `$TURN` は、直前の on-prompt の出力の `この発言の印: ([0-9a-f]{8})` に置き換える。`$TURN_PREV` は 1 つ前の印

場面ごとに入れる手順（spec 3A の表の 5 行に 1 つずつ対応させる）:

| 台本 | 手順 |
|---|---|
| `session-lifecycle` | startup → 発言 → find（2 件）→ report → resume / compact / clear それぞれの SessionStart の後に発言。既出（memory-seen）と注入済み（context-injected）が resume で残り、compact / clear / startup で消えること。報告の残りがあるときの送信役の起動。`.source_dir` があり更新の確認を止めないケースの通知。`ISAC_SKIP_BACKUP` を外したケースでバックアップの起動 1 回 |
| `prompt-kinds` | 人の発言、`<task-notification>` の発言、空の発言、`isac status`、`ISAC_CONTEXT_MODE=summary`。スタブは本人の todo 1 件と要確認の記憶 1 件を返す。`/context` の本文の `record_access`・`exclude_ids` を記録 |
| `turn-flow` | find → `isac-curl` で `GET /memory/<id>` → report → Stop（reported）。none（`--scene none`）。find も report もなしの Stop（1 回目 block、`stop_hook_active:true` の 2 回目 missing）。後から報告（次の発言の前に report → 次の発言の始めで確定）。同じ印で「0 件 → 2 件」 |
| `summary-and-edit` | 自動要約の有効・無効それぞれで Edit・Write・`Read`（matcher に当たらない）、Stop、PreCompact、SessionEnd。`ISAC_AUTO_SUMMARY_WORKER=1` での再入。ワーカーの引数と起動回数、`post-edit.sh` の `/store` の回数 |
| `failures` | スタブを閉じた状態の発言と Stop、`/context` が 401、`/context` だけ 3 秒遅い、報告のロックを先に取った状態（ロックの形は `_memory_report.sh` のロック関数を読んで作る）、`state/memory-report` を書けない（chmod 000）。どれも終了 0 で、前の状態が壊れないこと |

- [ ] **Step 1: 失敗する試験を書く**

```python
def test_replay_twice_identical(tmp_path): a = run_scenario(SC/"turn-flow.json","direct",tmp_path/"a"); b = run_scenario(SC/"turn-flow.json","direct",tmp_path/"b"); assert a == b
def test_golden_has_no_raw_values(): for f in GOLDEN.glob("*.json"): t = f.read_text(); assert "/home/" not in t and "/tmp/" not in t and not re.search(r"127\.0\.0\.1:\d", t) and not re.search(r"印: [0-9a-f]{8}", t)
def test_update_refuses_when_nondeterministic(monkeypatch): monkeypatch.setattr(run_replay, "run_scenario", flaky); assert run_replay.main(["--update","--scenario","turn-flow"]) == 1
def test_check_reports_diff(tmp_golden_with_one_field_changed): assert run_replay.main(["--check","--scenario","turn-flow"]) == 1
def test_turn_flow_semantics(tmp_path): r = run_scenario(SC/"turn-flow.json","direct",tmp_path); stops = [s for s in r if s["name"]=="on-stop-memory-report.sh"]; assert block_count(stops, "<TURN2>") == 1 and finalized(r, "<TURN2>") == "missing"
def test_empty_then_hit_cancels_empty_report(tmp_path): r = run_scenario(SC/"turn-flow.json","direct",tmp_path); assert report_state(r, "<TURN4>", after_step="find-2") == "pending"
def test_direct_and_linked_same_except_paths(tmp_path): assert strip_layout(run_scenario(SC/"prompt-kinds.json","direct",tmp_path/"d")) == strip_layout(run_scenario(SC/"prompt-kinds.json","linked",tmp_path/"l"))
```

`block_count`・`finalized`・`report_state` は記号化した状態（`state` の `memory-report/turns/<TURN>` の中身）と出力を読む小さな補助関数で、試験の中に書く。`<TURN2>` などの番号は台本の手順の順で決まる。`strip_layout` は layout に由来する差（Hook の場所の記号）だけを消す。ほかに差が出たら、それは発見として Task 3 の一覧に載せる

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q -k "replay or golden or update or check or turn_flow or empty_then or direct_and"` / Expected: FAIL（`run_replay` が無い）
- [ ] **Step 3: `run_replay.py` と 5 つの台本を書く** — `--update` は各台本を 2 回ずつ別の砂場で再生し、一致したときだけ書く。`--timing` は Hook ごとに 5 回の中央値と最大を出し、5,000 ms 以上なら 1 で終わる（基準データには入れない）
- [ ] **Step 4: 基準データを作る** — Run: `python3 tests/replay/run_replay.py --update && python3 tests/replay/run_replay.py --check` / Expected: `10 scenarios x layouts: OK`（5 台本 × 2 layout）
- [ ] **Step 5: 通ることを確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q` / Expected: all passed
- [ ] **Step 6: コミット** — `git add tests/replay tests/test_replay_harness.py && git commit -m "試験: 今の Hook の 5 場面を再生して基準データに固定する"`

### Task 3: 差の一覧と Hook 試験からの呼び出し

**Files:**
- Create: `tests/replay/expectations.json`
- Create: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`
- Modify: `tests/test_hooks.sh`（末尾に再生試験の呼び出しを 1 つ足す）
- Modify: `tests/README.md`（再生試験の節）
- Test: `tests/test_replay_harness.py`（追記）

**Interfaces:**
- Consumes: Task 2 の基準データ
- Produces: `expectations.json` は `[{"id": "R01", "scenario": str, "step": str, "field": "stdout"|"http"|"state"|"spawns"|"exit", "class": "exact"|"semantic"|"intended", "reason": str}]`。`exact`＝v1 でも同じ出力が要る、`semantic`＝同じ意味を確かめる（例: 案内の文は変わってよいが印の有無と回数は同じ）、`intended`＝意図して変える。`intended` の `reason` は spec 3A の表の「v1 で認める差」の語句か、`03-hook-typescript.md` の節を引く

- [ ] **Step 1: 失敗する試験を書く**

```python
def test_every_golden_step_classified(): steps = {(g.stem.split(".")[0], s["step_id"]) for g in GOLDEN.glob("*.direct.json") for s in json.loads(g.read_text())}; assert steps <= {(e["scenario"], e["step"]) for e in EXP}
def test_intended_ids_listed_in_doc(): doc = DOC.read_text(); assert all(f"| {e['id']} |" in doc for e in EXP if e["class"] == "intended")
def test_doc_ids_exist(): ids = set(re.findall(r"^\| (R\d\d) \|", DOC.read_text(), re.M)); assert ids <= {e["id"] for e in EXP}
```

（`step_id` は Task 2 の `run_scenario` が各手順に付ける `<番号>-<event か cli の名前>`。無ければ Task 2 に戻って足す）

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q -k "classified or doc"` / Expected: FAIL（ファイルが無い）
- [ ] **Step 3: `expectations.json` と `replay-p03a.md` を書く** — 文書は、対象コミット・Node・Bash・Python・OS の版、流した試験、場面ごとの表（ID・手順・class・理由）、再生で見つけた予想外の差（direct と linked の差を含む）の節。spec 3A の 4「旧版と同じ出力が要る箇所、同じ意味を確認する箇所、意図して変える箇所を分ける」をこの文書で満たす。`03-runtime.md` §2 の「再生で見つけた差は IF と試験例に反映してから 3B に進む」に従い、IF に響く差は「3B の前に反映するもの」として別の表にする（IF 自体はこの計画では変えない）
- [ ] **Step 4: `tests/test_hooks.sh` から呼ぶ** — 末尾の集計の前に `python3 "$SCRIPT_DIR/tests/replay/run_replay.py" --check` を 1 件の試験として数える（python3 が無ければ FAIL。SKIPPED にしない）。`tests/README.md` に、基準データの作り直し方（`--update` は 2 回の一致が要る）と、差が出たときの読み方を書く
- [ ] **Step 5: 通ることを確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q && bash tests/run_all_tests.sh --hooks-only --strict` / Expected: all passed、`Hook Tests: PASSED`
- [ ] **Step 6: コミット** — `git add tests docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md && git commit -m "試験: 再生の差の一覧を作り、Hook 試験から再生試験を流す"`

### Task 4: 実機の道具（設定元の分離・試験用の Hook の入口・同じ名前の受け口）

**Files:**
- Create: `scripts/trial-p03a/setup.sh`
- Create: `scripts/trial-p03a/hook-entry.sh`（試験プロジェクトの `.claude/hooks/<元の名前>` にコピーされる入口の雛形）
- Create: `scripts/trial-p03a/receiver.py`（試験用の同じ名前の受け口）
- Create: `scripts/trial-p03a/summarize.py`
- Create: `scripts/trial-p03a/README.md`（手順）
- Test: `tests/test_trial_p03a.py`

**Interfaces:**
- Consumes: Task 1 の `stub_server.py`（`python3 tests/replay/stub_server.py --port 0 --routes <file> --log <file>` の形で単独でも起動できるようにする。無ければ Task 4 で足す）
- Produces:
  - `setup.sh WORKDIR --mode legacy|candidate --allow none|legacy|session-json [--abs]` — WORKDIR が既にある・`$HOME/.isac` か `$HOME/.claude` の下なら終了 2。作るもの: `WORKDIR/project/`（`git init`、`.isac.yaml` の `project_id: trial-p03a`、`.claude/settings.json` は `isac_hooks_json` と同じ登録と `--allow` の許可、`.claude/settings.local.json` は `{}`、`.claude/hooks/` に 5 つの入口）、`WORKDIR/hook-home/`（空。Hook 用の HOME と `CLAUDE_CONFIG_DIR`）、`WORKDIR/isac-global/`、`WORKDIR/bin/`、`WORKDIR/obs/`、`WORKDIR/run-claude.sh`
  - `--allow`: `none` は許可なし、`legacy` は `Bash(isac-memory-report:*)`、`session-json` は `Bash(isac memory --json --session *)`
  - `--mode legacy`: `bin/` に repo の `isac-memory-report`・`isac-curl`・`isac-memory-url` へのリンク（旧コマンドをスタブに対して実行する）。`--mode candidate`: `bin/isac` に `receiver.py` を置く（`--abs` なら Claude に渡す案内が絶対パス `WORKDIR/bin/isac` を使う）
  - `hook-entry.sh`: 標準入力を読み、`obs/hooks.jsonl` に `{event, has_permission_mode, permission_mode, keys}` を 1 行追記（`permission_mode` は `default`・`acceptEdits`・`auto`・`plan`・`bypassPermissions` のどれかならその値、ほかは `other`。`keys` は入力の JSON のキー名を並べたものだけ）し、`env HOME=WORKDIR/hook-home CLAUDE_CONFIG_DIR=WORKDIR/hook-home/.claude PATH=WORKDIR/bin:<jq と python3 の場所>:/usr/bin:/bin` で repo の同じ名前の Hook に同じ引数と標準入力を渡し、その終了値で終わる
  - `run-claude.sh [claude の引数…]`: `PATH=WORKDIR/bin:$PATH`、`ISAC_GLOBAL_DIR`・`MEMORY_SERVICE_URL`・`ISAC_SKIP_*`・自動要約を止める値を設定し、`ISAC_MEMORY_API_KEY` を消す。`command -v isac-memory-report`（legacy）か `command -v isac`（candidate）が `WORKDIR/bin/` の下でなければ終了 3。スタブを起動して、`cd WORKDIR/project && claude --setting-sources project,local "$@"` を子として実行し、終わったらスタブを止める
  - `receiver.py`: 引数の形（`--json`・`--session` の有無と位置、引数の数）と、標準入力または引数の中の作業文が合成文と同じか（同じなら `match`、違えば `mismatch`。文そのものは残さない）、起動回数を `obs/receiver.jsonl` に追記し、`{"v":1,"ok":true,"op":<受けた op>,"data":{}}` を出して 0 で終わる。通信も保存もしない
  - `summarize.py WORKDIR --case <名前> --verdict not-run|denied-before-launch|error-after-launch|ok [--note …]` は 1 組 1 操作の記録を `obs/cases.jsonl` に足す。`summarize.py WORKDIR --table` は `verification-p03.md` の「コマンドと権限の確認」の表と同じ 6 列の Markdown 行を出す（パス・設定の実値を含めない）。Claude の版は `claude --version`、managed は spec の「CLI の設定元指定」の公式文書で示された managed の設定ファイルの場所があるかで `yes` / `no`、確かめられなければ `unknown`

- [ ] **Step 1: 失敗する試験を書く**（`tests/test_trial_p03a.py`。Claude 本体は起動しない）

```python
def test_setup_refuses_existing_workdir(tmp_path): (tmp_path/"w").mkdir(); assert run_setup(tmp_path/"w").returncode == 2
def test_setup_refuses_under_isac_or_claude(fake_home): assert run_setup(fake_home/".claude"/"w", env={"HOME": str(fake_home)}).returncode == 2
def test_permission_only_in_mock_user_settings_is_summary(trial): write_json(trial.mock_user_claude/"settings.json", {"permissions":{"allow":["Bash(isac-memory-report:*)"]}}); assert context_mode_via_entry(trial) == ("summary", "not_ready(missing=permission)")
def test_command_only_in_mock_user_bin_is_summary(trial_without_bin_cmd): install_exec(trial_without_bin_cmd.mock_home/".local/bin/isac-memory-report"); assert context_mode_via_entry(trial_without_bin_cmd)[0] == "summary"
def test_project_ready_is_index(trial): assert context_mode_via_entry(trial) == ("index", "ready")
def test_entry_preserves_exit_and_stdin(trial): r = run_entry(trial, "on-stop-memory-report.sh", stdin='{"session_id":"s","stop_hook_active":false}'); assert r.returncode == direct_hook_exit(trial, "on-stop-memory-report.sh", same_stdin=True)
def test_entry_records_no_values(trial): run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id":"s","prompt":SYNTH,"permission_mode":"acceptEdits"})); t = (trial.obs/"hooks.jsonl").read_text(); assert SYNTH not in t and '"permission_mode": "acceptEdits"' in t and '"has_permission_mode": true' in t
def test_unknown_permission_mode_recorded_as_other(trial): run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id":"s","prompt":"x","permission_mode":"weird"})); assert '"permission_mode": "other"' in (trial.obs/"hooks.jsonl").read_text()
def test_run_claude_aborts_when_real_command_first(trial, tmp_path): shadow = tmp_path/"shadow"; install_exec(shadow/"isac-memory-report"); assert run_launcher(trial, extra_path_first=shadow, claude="/bin/true").returncode == 3
def test_receiver_match_without_text(tmp_path): r = run_receiver(tmp_path, ["memory","--json","--session","R"], stdin=json.dumps({"v":1,"op":"find","input":{"query":SYNTH}})); rec = read_jsonl(tmp_path/"obs/receiver.jsonl")[-1]; assert rec["input"] == "match" and SYNTH not in json.dumps(rec) and r.returncode == 0
def test_summarize_table_has_no_paths(trial_with_cases): t = run_summarize_table(trial_with_cases); assert str(trial_with_cases.root) not in t and str(Path.home()) not in t and t.count("|") % 7 == 0
```

`context_mode_via_entry` は入口と同じ環境の切り替えで `bash -c 'source <repo>/.claude/hooks/_memory_report.sh; isac_context_mode; printf "%s %s" "$ISAC_CONTEXT_MODE_RESOLVED" "$ISAC_CONTEXT_MODE_REASON"'` を呼ぶ補助関数。`mock_home` は入口が切り替える前の HOME の代わり（試験の HOME）で、`run-claude.sh` と入口には本物の HOME の代わりにこれを渡す。`run_launcher(…, claude="/bin/true")` は Claude の代わりに `/bin/true` を起動する試験用の上書き（`ISAC_TRIAL_CLAUDE_BIN`。試験だけで使い、README に書く）

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_trial_p03a.py -q` / Expected: FAIL（`scripts/trial-p03a/setup.sh` が無い）
- [ ] **Step 3: `setup.sh`・`hook-entry.sh`・`receiver.py`・`summarize.py`・`README.md` を書く** — README には、spec の「3A の実機試験で使う設定」の 4 行をどこで満たすかの対応表と、managed を外せないこと・確かめられない結果は参考扱いにすることを書く
- [ ] **Step 4: 通ることを確かめる** — Run: `python3 -m pytest tests/test_trial_p03a.py -q && bash -n scripts/trial-p03a/*.sh` / Expected: `11 passed`、構文の誤りなし
- [ ] **Step 5: `run_all_tests.sh` から流す** — `tests/test_trial_p03a.py` と `tests/test_replay_harness.py` が `--pytest-only` の pytest の対象に入っているかを確かめ、入っていなければ Docker の要らない pytest の組に足す（既存の `test_trial_memory_report.py` と同じ扱い）。CI の matrix の変更が要るなら `.github/workflows/test.yml` を直す
- [ ] **Step 6: コミット** — `git add scripts/trial-p03a tests && git commit -m "試験: 3A の実機の道具（Hook の実行時だけ HOME を切り替える入口と受け口）を足す"`

### Task 5: 実機での観測と記録

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「コマンドと権限の確認」の表、「実機での完了判定」の 3A 旧経路の列）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（実機で見つけた差）

**Interfaces:**
- Consumes: Task 4 の `setup.sh`・`run-claude.sh`・`summarize.py`

組（1 組 1 操作につき 1 行）:

| 担当 | 起動 | 権限モード | mode / 書き方 / パス | 許可 |
|---|---|---|---|---|
| 実装者（Claude） | `-p` | `acceptEdits`・`auto` | legacy の find・report・none・`isac-curl` の read | none・legacy |
| 実装者（Claude） | `-p` | `acceptEdits`・`auto` | candidate の JSON ヒアドキュメント・標準入力へのパイプ・引数形式 × PATH・絶対パス | none・session-json |
| 人（利用者か Astra） | 対話 | 発言の間と、発言と Stop の間で `acceptEdits` ⇄ `auto` を切り替える | legacy の find・report | legacy |

- [ ] **Step 1: 前提を記録する** — 対象コミット、Node・Bash・Python・Claude の版、OS、managed の有無（`summarize.py` が出す値）、指定した設定元 `project,local`、追加の Hook・プラグインの影響（`claude plugin list --json` の有効なものの数だけ。名前は残さない）
- [ ] **Step 2: `-p` の組を流す** — 組ごとに `setup.sh` で新しい WORKDIR を作り、`run-claude.sh -p --permission-mode <モード> "<合成文を使った指示>"` を流し、`summarize.py --case … --verdict …` で記録する。承認待ちで止まった組は `denied-before-launch`、受け口が起動して違う入力を受けた組は `ok` ではなく入力不一致として残す。`obs/hooks.jsonl` から SessionStart・UserPromptSubmit・Stop ごとの `permission_mode` の有無と値を表に移す
- [ ] **Step 3: 対話の組を人に渡す** — README の手順を人に渡し、モードの切り替えと Stop までの観測をしてもらう。任意の時点で切り替えられなかった箇所は「合成入力でのみ試験」と「実機は未確認」に分けて書く
- [ ] **Step 4: 表を書く** — `summarize.py --table` の出力を `verification-p03.md` に貼り、「実機での完了判定」の 3A 旧経路の列を 4 行それぞれ埋める（未実施は理由つき）。3F の列は「未実施」のまま
- [ ] **Step 5: 後片付けを確かめる** — WORKDIR を消す前に、本人の `~/.isac`・`~/.claude/settings.json`・`~/.local/bin` の更新時刻が試行の前と同じこと、スタブのプロセスが残っていないことを確かめる
- [ ] **Step 6: コミット** — `git add docs/superpowers/specs/2026-12-14-agent-runtime && git commit -m "記録: 3A の実機でのコマンドと権限の観測結果"`

### Task 6: 変異の確認・文書・最終確認

**Files:**
- Modify: `CLAUDE.md`（ディレクトリ構成の `tests/`・`scripts/` の説明に `tests/replay/` と `scripts/trial-p03a/` を 1 行ずつ）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/baseline-p03.md`（「引き継いだ課題」の `01951d9f` の行に 3A の観測結果への参照）

- [ ] **Step 1: 変異の確認** — 1 か所ずつ壊して、時間切れ付きで関係する試験を流し、落ちることを確かめてから戻す。対象: (a) `Normalizer` が同じ印に別の記号を付ける、(b) `run_event` が Stop の登録順を逆にする、(c) `nohup` の差し替えが記録しない、(d) `hook-entry.sh` が HOME を切り替えない、(e) `run-claude.sh` の起動前の確認を外す、(f) 製品の `on-stop-memory-report.sh` の block の回数の判定を一時的に変える（再生試験が基準データとの差で落ちることを見る。戻したことを `git diff --exit-code .claude/hooks` で確かめる）。結果を PR の説明に書く
- [ ] **Step 2: 文書を読み直す** — 変えた文書と `tests/README.md` を全文読み、記述と道具が合っていることを確かめる
- [ ] **Step 3: 全部の試験** — `/code-review` を通して指摘を直したあと、Run: `bash tests/run_all_tests.sh --strict` / Expected: すべて PASSED、SKIPPED なし
- [ ] **Step 4: 製品のコードを変えていないことを確かめる** — Run: `git diff --stat origin/main -- .claude/hooks bin packages memory-service web` / Expected: 出力なし
- [ ] **Step 5: コミット** — `git add CLAUDE.md docs && git commit -m "文書: 再生試験と 3A の実機の道具をディレクトリ構成に載せる"`
