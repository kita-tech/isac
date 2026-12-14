# Phase 3A 比較の準備（現行 Hook の再生試験と実機の確認）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 今の Bash の Hook と旧コマンドの動きを、合成した入力と HTTP スタブで再生して基準データに固定し、v1 と比べるときの「同じであるべき所・意味が同じなら良い所・意図して変える所」の一覧を作る。あわせて、実 Claude で権限モードとコマンドの書き方ごとの実行可否を記録する道具を用意し、結果を受け入れ表に残す。

**Architecture:** 再生試験は Python の小さな道具（`tests/replay/`）にする。一時 HOME の中に試験用のプロジェクトを作り、`bin/isac` の `isac_hooks_json` と同じ登録の順に今の Hook を起動し、`isac-memory-report` などの旧コマンドを AI の代わりに呼ぶ。HTTP はループバックのスタブが受けて記録し、裏で起動する処理は `nohup` の差し替えで「起動したこと」だけを記録して実行しない。可変値（印・時刻・一時パス・ポート）は記号に置き換えて基準データと比べる。実機用の道具（`scripts/trial-p03a/`）は、Claude 本体は普段の HOME とログインのまま `--setting-sources project,local` で起動し、同じ名前の Hook の入口で **Hook の実行時だけ** HOME・`CLAUDE_CONFIG_DIR`・PATH を試験用に切り替える。製品のコード（`.claude/hooks/`・`bin/`・`packages/`・`memory-service/`）は変えない。

**Tech Stack:** Python 3.11 以上（標準ライブラリだけ。`http.server`・`subprocess`・`json`）・pytest・Bash（`tests/test_hooks.sh` からの呼び出し・実機の入口）・jq・Claude Code CLI（実機だけ。2.1.346 で確認済み）

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md` の「3A」節すべて（「3A の実機試験で使う設定」「コマンドと権限の確認」を含む）。背景は `03-runtime.md` §2 の 3A の行、`03-hook-typescript.md` §3「ターン付きの案内を出す条件（提案）」、`baseline-p03.md`。

## 初回レビュー（Astra）で直した点

| # | 指摘 | 反映した場所 |
|---|---|---|
| 1 | 台本の手順ごとにスタブの応答・環境変数・ファイル操作を変えられるようにする | Task 1 `StubServer.set_routes`・Task 2 の台本の形（`stub`・`env`・`files`） |
| 2 | `nohup` の記録を期限付きで待ち、並列の起動の順序に頼らずに比べる | Task 1 の差し替えと `wait_spawns`。`spawns` は並べ替えた多重集合で比べる |
| 3 | `memory-report-send.sh` を試験側から同期で流し、送った内容と送った後の状態を基準データに入れる | Task 1 `run_send`・Task 2 の `{"send": true}` の手順 |
| 4 | 実機の呼び先・実際のコマンドの形・承認待ちと未実行の区別・managed の判定 | Task 4 の `cases.json`・観測用の PreToolUse・結果の区別・managed の規則、Task 5 |
| 5 | 古いサーバーの POST 405 → GET 200、今の summary の POST 401 → GET、index は GET しない | Task 2 の `failures` |
| 6 | 実ファイル側の `bin/isac`（ソースの判定）とバックアップの置き場の条件 | Task 1 `make_sandbox` の `source_bin`・`backup_script`、Task 2 の `session-lifecycle` |

### 再レビュー（Astra、a0da41d）で直した点

Astra の実測（`replay.sh`・`inputs.sh`・`old-server.sh` による。資料は手元だけにあり、リポジトリには入れない）に合わせた。

| # | 指摘 | 反映した場所 |
|---|---|---|
| 7 | `$TURN`・`$TURN_PREV` の置き換えを、ファイル操作のパスと中身・スタブの応答の本文にも当てる（例: 対象の find の直前に `global:state/memory-report/turns/$TURN.json.lock`）。記号化は比べるデータにだけ当てる | Task 1 の `expand_turns`・`StubServer` の `echo_turns`、Task 2 の台本の形 |
| 8 | 送信の試験では、親の `ISAC_SKIP_USAGE_SEND=1` を **印を作る前から** 引き継がない（発行時に止めていると `.rejected` が付き、後で送信役だけ許しても送られない） | Task 1 の環境の作り方（`send_enabled`）と試験、Task 2 の `turn-flow` |
| 9 | 401・405 の HTTP の列は `/context/` だけを取り出して比べ、先に来る `/health` 2 回と `/projects/suggest` 1 回は別に確かめる。遅延の試験は時間に余裕を持たせる | Task 2 の `http_seq`・`failures` |
| 10 | `source_bin` の `exit 0` だけのファイルはソースの判定にだけ使う。`isac status` は、Git のリモートの無い一時プロジェクトに本物の `bin/isac` をコピーした direct だけの台本で確かめ、direct と linked の比較から外す | Task 2 の `isac-status-direct` |
| 11 | 実機の試験の印は 16 進（`a0000001` など）、候補用のセッション参照は 64 桁の小文字 16 進。JSON は全体を符号化してからヒアドキュメントとパイプに使う。find は query を含めて、read・report・none は入力の全体で照合する | Task 4 の `cases.json` |
| 12 | 旧経路で許可なしの自然な発言は summary になって印が出ない（そのまま記録する）。コマンドだけの比較には、試験用の別の状態に有効な印を用意する（report は find 済み、read は取得できる合成の記憶がある状態） | Task 4 の `prepare`、Task 5 |
| 13 | 観測の前にどの組かを決めておき、試行を区別する。自然な会話と作り込んだ前提は別の行 | Task 4 の `--case`・`attempt`・`kind` |
| 14 | 親の `command -v` は親での解決まで。Claude の Bash の側でも呼び先を確かめ、確かめられなければ中断する（read の中の `isac-memory-url` も。絶対パスの組ではそれも絶対パス） | Task 4 の `isac-trial-probe` |
| 15 | legacy も試験専用の薄い入口で、到達回数・引数の一致・終了値を記録し、固定した旧コマンドに標準入出力を保って渡す。生のログに発言やパスを残さない | Task 4 の legacy の入口・抽出 |
| 16 | 判定できないものは `indeterminate`。承認待ちと明示の拒否は理由が取れる範囲で分ける。起動の記録があるのに PreToolUse が無くても未実行にしない。呼び直しを記録する | Task 4 の結果の区別 |
| 17 | `-p` の拒否の情報は公式資料では `--permission-prompts none` と stream-json の組の `permission_denied` と最終結果の `permission_denials`。`--output-format json` は実機で別に確かめ、拒否が 1 件も無い実行だけでは照合の方法を確かめたことにしない | Task 4 Step 3 |
| 18 | managed の規則を 1 つにする。Linux と WSL は `/etc/claude-code/` の `managed-settings.json` と `managed-settings.d/` | Task 4 の managed |
| 19 | 計画の Python の例の構文の誤り、`StepResult.kind` に `send` | Task 1・2 の試験の例 |

確かめた事実（2026-12-14、main 507082f のコード）: `on-prompt.sh` は `/context` を `curl -f` の POST で送り、失敗（405・401・接続不能）で空になると、summary のときだけ `-f` なしの GET を送る（401 の GET は本文を受け取る）。index は GET しない。`on-session-start.sh` のバックアップは `$ISAC_GLOBAL_DIR/hooks/memory-backup.py` があるときだけ起動し、Hook の隣のファイルは見ない。更新の確認のソースの場所は `.source_dir`、無ければ Hook の 2 つ上に `bin/isac` があるときだけその場所。`memory-report-send.sh` は `ISAC_SKIP_USAGE_SEND=1` で何もしない。送信の応答は `{"results":[{"turn": <印>, "result": "accepted"|"rejected"}]}` で、その印に `.sent` か `.rejected` を付ける。印を作るときに `ISAC_SKIP_USAGE_SEND=1` なら、その印には `.rejected` が付いてもう送らない（Astra の実測と `_memory_report.sh` の説明）。旧コマンドは、状態の無い印・形の違う印・find の前の report を終了 1 で断る。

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
  - `Sandbox(root: Path, home: Path, global_dir: Path, project: Path, bin_dir: Path, layout: Literal["direct", "linked"], send_enabled: bool)`
  - 環境の作り方: 親の環境（`os.environ`）は引き継がず、`base_env(sb) -> dict[str, str]` で毎回作る。`send_enabled=False`（既定）なら `ISAC_SKIP_USAGE_SEND=1` を入れ、`True` なら最初の手順から入れない（印を作る前から外す）。`True` の砂場では、送信役は `nohup` の差し替えで記録だけされ、送るのは `run_send` だけ
  - `expand_turns(value: Any, turns: list[str]) -> Any` — 文字列の中の `$TURN`（最新の印）と `$TURN_PREV`（1 つ前の印）を実際の値にする。台本の `input`・`cli`・`stdin`・`files` の `path` と `content`・スタブの応答の `body` に、手順を実行する直前に当てる。記号化（`Normalizer`）は比べるデータにだけ当て、実行には当てない
  - `make_sandbox(root: Path, repo: Path, layout: Literal["direct", "linked"], stub_url: str, source_bin: bool = False, backup_script: bool = False, send_enabled: bool = False) -> Sandbox` — `source_bin=True` は `direct` のときだけ使え、プロジェクトに実行できる `bin/isac`（中身は `exit 0` だけ）を置いて ISAC 自身の checkout に見せる（更新の確認のソースの判定にだけ使う。`isac status` の試験には使わない）。`backup_script=True` は `global_dir/hooks/memory-backup.py` を置く（`linked` でも `direct` でも置き場はここだけ）。`direct` はプロジェクトの `.claude/hooks/` に今の Hook の実ファイルをコピー（ISAC 自身の checkout と同じ）、`linked` は `global_dir/hooks/` にコピーしてプロジェクトからシンボリックリンク（ふつうの導入先と同じ）。`global_dir/hooks/` へのコピーは `memory-backup.py` を除く（置くかは `backup_script` だけで決める。Astra の実測では、全部をコピーした linked だけでバックアップが起動し、配置で差が出た）。`.isac.yaml` は `project_id: replay`、settings は `load_registrations` の登録と `Bash(isac-memory-report:*)` の許可。`bin_dir` には `isac-memory-report`・`isac-curl`・`isac-memory-url` への repo の `bin/` のリンクと、`nohup` の差し替え
  - `nohup` の差し替え: 起動 1 回ごとに `spawns/<一意名>.pending` を作り、引数の JSON を一時ファイルに書いて `spawns/<一意名>.json` に `mv` し、`.pending` を消して 0 で終わる（実行はしない）。並列に起動しても互いに書き潰さない
  - `wait_spawns(sb: Sandbox, deadline_ms: int = 2000, quiet_ms: int = 200) -> tuple[list[list[str]], bool]` — `.pending` が無く、新しい `.json` が `quiet_ms` 出ない状態になるまで、`deadline_ms` まで待つ。返すのは引数の列を並べ替えたもの（多重集合）と、期限切れかどうか。`run_event`・`run_cli` は各手順の後に呼び、期限切れなら `StepResult.spawn_timeout=True`
  - `run_send(sb: Sandbox, env: dict[str, str] | None = None) -> StepResult` — `global_dir/hooks/memory-report-send.sh`（無ければ repo の同じファイル）を **同期で** 起動する。`ISAC_SKIP_USAGE_SEND` を外し、ほかは `run_event` と同じ環境（`send_enabled=False` の砂場でも動かせる。そのときは発行時に `.rejected` が付いた印が送られないことを確かめる）。`http` に `POST /usage/report` の本文と応答、`state` に送った後の `<印>.sent`・`<印>.rejected` の有無が入る
  - `StepResult(kind: Literal["hook", "cli", "send"], name: str, exit: int, stdout: str, stderr: str, http: list[dict], spawns: list[list[str]], state: dict[str, str], elapsed_ms: float, spawn_timeout: bool = False)`（`state` は `global_dir/state` の下の相対パス→中身）
  - `run_event(sb: Sandbox, event: str, payload: dict, env: dict[str, str] | None = None) -> list[StepResult]` — その event の登録を順に起動する（PostToolUse は `matcher` を `payload["tool_name"]` に正規表現で当てる）。環境は `HOME=sb.home`・`CLAUDE_PROJECT_DIR=sb.project`・`CLAUDE_CONFIG_DIR=sb.home/.claude`・`ISAC_GLOBAL_DIR=sb.global_dir`・`MEMORY_SERVICE_URL=stub_url`・`PATH=sb.bin_dir:/usr/bin:/bin`（と jq・python3 の場所）・`ISAC_SKIP_UPDATE_CHECK=1`。時間切れは登録の `timeout`
  - `run_cli(sb: Sandbox, argv: list[str], stdin: str = "", env: dict[str, str] | None = None) -> StepResult` — `sb.bin_dir` の旧コマンドを同じ環境で起動
- Produces（`stub_server.py`）: `StubServer(routes: list[dict])`（コンテキストマネージャ。`.url: str`、`.requests() -> list[dict]` は `{method, path, query, body, status}` の到着順。`.set_routes(routes)` で次の要求から応答を替える。`routes` の要素は `{method, path_prefix, status, body, delay_ms?, close?, echo_turns?}` で、最初に当たったものを返す。`echo_turns: "accepted"|"rejected"` は要求の本文の `turns[].turn` をそのまま `{"results":[{"turn": …, "result": …}]}` にして返す（送信の応答を印の実際の値に合わせるため）。当たらなければ 404）
- Produces（`normalize.py`）: `Normalizer()`、`Normalizer.normalize(value: Any, roots: dict[str, str]) -> Any`（文字列の中の印 `[0-9a-f]{8}`（印の文脈の正規表現は `harness` が渡す）を `<TURN1>`…、ISO 8601 の時刻を `<TIME>`、エポック秒を `<EPOCH>`、`roots` の各パスを `<HOME>` などに、`127.0.0.1:<数字>` を `<STUB>` に置き換える）、`MappingBroken(Exception)`

- [ ] **Step 1: 失敗する試験を書く**（`tests/test_replay_harness.py`）

```python
def test_registrations_match_settings(repo):
    regs = load_registrations(repo)
    assert [(r.event, r.command, r.args, r.timeout) for r in regs if r.event == "Stop"] == [
        ("Stop", "on-stop-memory-report.sh", [], 5), ("Stop", "on-auto-summary.sh", ["stop"], 5)]

def test_registration_mismatch_detected(tmp_repo_with_edited_settings):
    with pytest.raises(RegistrationMismatch):
        load_registrations(tmp_repo_with_edited_settings)

def test_normalizer_same_turn_same_symbol():
    assert Normalizer().normalize("印: 0b8f5c0a / --turn 0b8f5c0a", {}) == "印: <TURN1> / --turn <TURN1>"

def test_normalizer_two_turns_two_symbols():
    assert Normalizer().normalize(["印: 0b8f5c0a", "印: b06780e2"], {}) == ["印: <TURN1>", "印: <TURN2>"]

def test_normalizer_mapping_broken():
    n = Normalizer()
    n.bind("<TURN1>", "0b8f5c0a")
    with pytest.raises(MappingBroken):
        n.bind("<TURN1>", "b06780e2")

def test_normalizer_multibyte_untouched():
    s = '設定の "優先順位" と {波括弧}'
    assert Normalizer().normalize(s, {}) == s

def test_expand_turns_in_paths_and_bodies():
    v = {"path": "global:state/memory-report/turns/$TURN.json.lock", "body": {"t": "$TURN_PREV"}}
    assert expand_turns(v, ["0b8f5c0a", "b06780e2"]) == {
        "path": "global:state/memory-report/turns/b06780e2.json.lock", "body": {"t": "0b8f5c0a"}}

def test_stub_records_order_and_body():
    with StubServer([{"method": "POST", "path_prefix": "/context/", "status": 200, "body": {}}]) as s:
        post(s.url + "/context/replay", {"a": 1})
        get(s.url + "/health")
        assert [r["path"] for r in s.requests()] == ["/context/replay", "/health"]
        assert s.requests()[0]["body"] == {"a": 1}

def test_stub_set_routes_changes_next_response():
    with StubServer([{"method": "POST", "path_prefix": "/context/", "status": 200, "body": {}}]) as s:
        s.set_routes([{"method": "POST", "path_prefix": "/context/", "status": 401, "body": {}}])
        assert post(s.url + "/context/x", {}).status == 401

def test_stub_echo_turns():
    with StubServer([{"method": "POST", "path_prefix": "/usage/report", "status": 200, "echo_turns": "accepted"}]) as s:
        body = post(s.url + "/usage/report", {"turns": [{"turn": "0b8f5c0a"}]}).json()
        assert body == {"results": [{"turn": "0b8f5c0a", "result": "accepted"}]}

def test_spawns_recorded_not_executed(sandbox, stub):
    r = run_event(sandbox, "Stop", {"session_id": "s1", "stop_hook_active": False},
                  {"ISAC_AUTO_SUMMARY": AUTO_SUMMARY_ON, "CLAUDE_CODE_ENTRYPOINT": "cli"})
    assert any("auto-summary-worker.py" in " ".join(a) for x in r for a in x.spawns)
    assert not worker_side_effects(sandbox)

def test_parallel_spawns_all_recorded(sandbox):
    spawn_many_via_shim(sandbox, n=5, jitter_ms=50)
    spawns, timed_out = wait_spawns(sandbox)
    assert len(spawns) == 5 and not timed_out

def test_wait_spawns_deadline(sandbox):
    leave_pending(sandbox)
    assert wait_spawns(sandbox, deadline_ms=300)[1] is True

def test_no_leftover_processes(sandbox, stub):
    run_event(sandbox, "SessionStart", {"session_id": "s1", "source": "startup"})
    stub.close()
    assert children_of(os.getpid()) == []

def test_send_runs_synchronously(tmp_path, stub_echo_accepted):
    sb = make_sandbox(tmp_path, REPO, "direct", stub_echo_accepted.url, send_enabled=True)
    turn = finalize_one_turn(sb)
    r = run_send(sb)
    assert [h["path"] for h in r.http] == ["/usage/report"]
    assert f"memory-report/turns/{turn}.sent" in r.state

def test_skip_at_issue_is_never_sent(tmp_path, stub_echo_accepted):
    sb = make_sandbox(tmp_path, REPO, "direct", stub_echo_accepted.url, send_enabled=False)
    turn = finalize_one_turn(sb)
    r = run_send(sb)
    assert r.http == [] and f"memory-report/turns/{turn}.rejected" in r.state

def test_backup_spawn_requires_global_script(tmp_path, stub_ok):
    for flag, n in ((False, 0), (True, 1)):
        sb = make_sandbox(tmp_path / str(flag), REPO, "direct", stub_ok.url, backup_script=flag)
        r = run_event(sb, "SessionStart", {"session_id": "s", "source": "startup"}, {"ISAC_SKIP_BACKUP": ""})
        assert count_spawns(r, "memory-backup.py") == n

def test_hook_cannot_see_real_home(sandbox, stub):
    r = run_event(sandbox, "UserPromptSubmit", {"session_id": "s1", "prompt": "x"})
    assert str(Path.home()) not in json.dumps([x.__dict__ for x in r])
```

`AUTO_SUMMARY_ON` は `on-auto-summary.sh` を読んで決め、試験の中に定数で書く。`finalize_one_turn` は発言 → find（スタブが 1 件返す）→ report → Stop を流して、確定した印を返す。`worker_side_effects` はワーカーが動いたときに出来るもの（要約の状態ファイル・`/store` への要求）が無いことを見る。

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q` / Expected: `ModuleNotFoundError: tests.replay.harness`
- [ ] **Step 3: `harness.py`・`stub_server.py`・`normalize.py` を書く** — `nohup` の差し替えは上の Interfaces の形（`.pending` → `.json` の `mv`）。スタブはスレッドで動かし、`close` でソケットを閉じて join する
- [ ] **Step 4: 通ることを確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q` / Expected: all passed（上の 18 件）
- [ ] **Step 5: コミット** — `git add tests/replay tests/test_replay_harness.py && git commit -m "試験: 今の Hook を再生する道具（砂場・スタブ・記号化）を足す"`

### Task 2: 場面の台本・基準データ・2 回再生の一致

**Files:**
- Create: `tests/replay/run_replay.py`
- Create: `tests/replay/scenarios/{session-lifecycle,prompt-kinds,turn-flow,turn-flow-skip,summary-and-edit,failures,isac-status-direct}.json`
- Create: `tests/replay/golden/<場面>.<layout>.json`（`--update` で作る）
- Test: `tests/test_replay_harness.py`（追記）

**Interfaces:**
- Consumes: Task 1 の `make_sandbox`・`run_event`・`run_cli`・`StubServer`・`Normalizer`
- Produces: `run_scenario(path: Path, layout: str, root: Path) -> list[dict]`（記号化した `StepResult` の列。`elapsed_ms` は除く）、CLI `python3 tests/replay/run_replay.py [--check|--update|--timing] [--layout direct|linked|both] [--scenario 名前]`（既定は `--check --layout both`。一致で 0、差があれば差分を出して 1）
- 台本の形: `{"name": str, "layouts"?: ["direct"] | ["direct", "linked"], "sandbox": {"source_bin"?: bool, "backup_script"?: bool, "send_enabled"?: bool, "real_isac_bin"?: bool}, "stub": [route...], "env": {...}, "steps": [step...]}`。`step` は `{"event": str, "input": {...}}`・`{"cli": [str...], "stdin"?: str}`・`{"send": true}` のどれかに、次を足せる: `"stub": [route...]`（この手順の前に `set_routes`。後の手順にも残る）、`"env": {...}`（この手順だけ台本の `env` に重ねる。値が空文字なら外す）、`"files": [{"op": "write"|"chmod"|"remove"|"mkdir", "path": "<home|global|project>:<相対パス>", "content"?: str, "mode"?: "000"}]`（この手順の前に順に当てる）、`"id": str`（基準データと一覧で使う手順の名前。無ければ `<番号>-<event|cli|send>`）。印は on-prompt の出力の `この発言の印: ([0-9a-f]{8})` から順に集め、手順の直前に `expand_turns` を、`input`・`cli`・`stdin`・`files`（`path` と `content`）・その手順の `stub` の `body` に当てる。`real_isac_bin: true` は、Git のリモートの無い一時プロジェクトに本物の `bin/isac` をコピーする（`isac status` の試験だけ。`layouts` は `["direct"]`）

場面ごとに入れる手順（spec 3A の表の 5 行に 1 つずつ対応させる）:

| 台本 | 手順 |
|---|---|
| `session-lifecycle`（`send_enabled: true`） | startup → 発言 → find（2 件）→ report → Stop → `send` → resume / compact / clear それぞれの SessionStart の後に発言。既出（memory-seen）と注入済み（context-injected）が resume で残り、compact / clear / startup で消えること。報告の残りがあるときの送信役の起動。更新の確認は、`.source_dir` がある、`.source_dir` が無く `source_bin` あり（ISAC 自身の checkout）、どちらも無い、の 3 つ（その手順だけ `ISAC_SKIP_UPDATE_CHECK` を外す。`git` の呼び出しはスタブのリポジトリに向ける）。バックアップは `backup_script` の有無 × `ISAC_SKIP_BACKUP` の有無 × `memory_backup_enabled: false` で、起動が 1 回になるのは「置き場にあり・止めていない」ときだけ |
| `isac-status-direct`（`layouts: ["direct"]`、`real_isac_bin: true`） | `isac status` の発言。今の出力と HTTP（`/health`・`/stats/…`・`/search` など、実際の列は基準データで固定）を記録する。direct と linked の比較には入れない |
| `prompt-kinds` | 人の発言、`<task-notification>` の発言、空の発言、`isac status`、`ISAC_CONTEXT_MODE=summary`。スタブは本人の todo 1 件と要確認の記憶 1 件を返す。`/context` の本文の `record_access`・`exclude_ids` を記録。summary の 2 回目の発言は注入済みの ID を `exclude_ids` で送る |
| `turn-flow`（`send_enabled: true`） | find → `isac-curl` で `GET /memory/<id>` → report → Stop（reported）→ `send`（スタブは `echo_turns: "accepted"` で `.sent`）。別の印で `echo_turns: "rejected"` なら `.rejected`、500 なら何も付かず、次の `send` で同じ本文を送り直す。別の台本 `turn-flow-skip`（`send_enabled: false`）で、発行時に止めた印は後の `send` で送られず `.rejected` のままであること。none（`--scene none`）。find も report もなしの Stop（1 回目 block、`stop_hook_active:true` の 2 回目 missing）。後から報告（次の発言の前に report → 次の発言の始めで確定）。同じ印で「0 件 → 2 件」 |
| `summary-and-edit` | 自動要約の有効・無効それぞれで Edit・Write・`Read`（matcher に当たらない）、Stop、PreCompact、SessionEnd。`ISAC_AUTO_SUMMARY_WORKER=1` での再入。ワーカーの引数と起動回数、`post-edit.sh` の `/store` の回数 |
| `failures` | スタブを閉じた状態の発言と Stop。古いサーバー（POST `/context` が 405、GET が 200）で summary は GET に戻って注入し、index は GET しない。今のサーバーで POST が 401 のとき、summary は GET を送る（GET も 401。その後の出力を記録）、index は GET しない。どれも手順ごとの `stub` と `env` で切り替える。index で `/context` の POST だけ 4 秒遅い（index の待ちは 3 秒、登録の時間切れは 10 秒。summary では流さない。案内が出て終了 0 であることを見る）、報告のロックを先に取った状態（対象の find の直前の手順の `files` で `global:state/memory-report/turns/$TURN.json.lock` を作る。形は `_memory_report.sh` のロック関数を読んで合わせる）、`state/memory-report` を書けない（chmod 000）。どれも終了 0 で、前の状態が壊れないこと |

- [ ] **Step 1: 失敗する試験を書く**

```python
def test_replay_twice_identical(tmp_path):
    a = run_scenario(SC / "turn-flow.json", "direct", tmp_path / "a")
    b = run_scenario(SC / "turn-flow.json", "direct", tmp_path / "b")
    assert a == b

def test_golden_has_no_raw_values():
    for f in GOLDEN.glob("*.json"):
        t = f.read_text()
        assert "/home/" not in t and "/tmp/" not in t
        assert not re.search(r"127\.0\.0\.1:\d", t) and not re.search(r"印: [0-9a-f]{8}", t)

def test_update_refuses_when_nondeterministic(monkeypatch):
    monkeypatch.setattr(run_replay, "run_scenario", flaky)
    assert run_replay.main(["--update", "--scenario", "turn-flow"]) == 1

def test_check_reports_diff(tmp_golden_with_one_field_changed):
    assert run_replay.main(["--check", "--scenario", "turn-flow"]) == 1

def test_turn_flow_semantics(tmp_path):
    r = run_scenario(SC / "turn-flow.json", "direct", tmp_path)
    stops = [s for s in r if s["name"] == "on-stop-memory-report.sh"]
    assert block_count(stops, "<TURN2>") == 1 and finalized(r, "<TURN2>") == "missing"

def test_empty_then_hit_cancels_empty_report(tmp_path):
    r = run_scenario(SC / "turn-flow.json", "direct", tmp_path)
    assert report_state(r, "<TURN4>", after_step="find-2") == "pending"

def test_prefix_requests_before_context(tmp_path):
    r = run_scenario(SC / "failures.json", "direct", tmp_path)
    for sid in ("old-summary", "old-index", "auth-summary", "auth-index"):
        assert all_http(r, sid)[:3] == [("GET", "/health", 200), ("GET", "/health", 200), ("GET", "/projects/suggest", 200)]

def test_old_server_post405_get200(tmp_path):
    r = run_scenario(SC / "failures.json", "direct", tmp_path)
    assert http_seq(r, "old-summary") == [("POST", "/context/replay", 405), ("GET", "/context/replay", 200)]
    assert http_seq(r, "old-index") == [("POST", "/context/replay", 405)]

def test_summary_401_then_get(tmp_path):
    r = run_scenario(SC / "failures.json", "direct", tmp_path)
    assert http_seq(r, "auth-summary") == [("POST", "/context/replay", 401), ("GET", "/context/replay", 401)]
    assert http_seq(r, "auth-index") == [("POST", "/context/replay", 401)]

def test_send_payload_and_marks(tmp_path):
    r = run_scenario(SC / "turn-flow.json", "direct", tmp_path)
    s = step(r, "send-accepted")
    assert s["http"][0]["path"] == "/usage/report" and s["http"][0]["body"]["turns"][0]["turn"] == "<TURN1>"
    assert "memory-report/turns/<TURN1>.sent" in s["state"]

def test_send_retry_same_body(tmp_path):
    r = run_scenario(SC / "turn-flow.json", "direct", tmp_path)
    assert step(r, "send-500")["http"][0]["body"] == step(r, "send-retry")["http"][0]["body"]

def test_skip_at_issue_scenario(tmp_path):
    r = run_scenario(SC / "turn-flow-skip.json", "direct", tmp_path)
    s = step(r, "send-after-skip")
    assert s["http"] == [] and "memory-report/turns/<TURN1>.rejected" in s["state"]

def test_spawns_compared_as_multiset(tmp_path):
    r = run_scenario(SC / "summary-and-edit.json", "direct", tmp_path)
    assert all(s["spawns"] == sorted(s["spawns"]) and not s["spawn_timeout"] for s in r)

def test_backup_only_when_placed_and_enabled(tmp_path):
    r = run_scenario(SC / "session-lifecycle.json", "direct", tmp_path)
    ids = ("backup-none", "backup-placed", "backup-skipped", "backup-disabled")
    assert [count_spawns(step(r, i), "memory-backup.py") for i in ids] == [0, 1, 0, 0]

def test_direct_and_linked_same_except_paths(tmp_path):
    d = run_scenario(SC / "prompt-kinds.json", "direct", tmp_path / "d")
    l = run_scenario(SC / "prompt-kinds.json", "linked", tmp_path / "l")
    assert strip_layout(d) == strip_layout(l)
```

`all_http(r, step_id)` はその手順の全部の `(method, path, status)` の列（記録はいつも全部残す）、`http_seq(r, step_id)` はそのうち `/context/` で始まるものだけ、`step` は手順の名前で引く。HTTP の項目名（`/context` の `turns`・`turn` など）は実装のときに今のコードで確かめて合わせる。`block_count`・`finalized`・`report_state` は記号化した状態（`state` の `memory-report/turns/<TURN>` の中身）と出力を読む小さな補助関数で、試験の中に書く。`<TURN2>` などの番号は台本の手順の順で決まる。`strip_layout` は layout に由来する差（Hook の場所の記号）だけを消す。ほかに差が出たら、それは発見として Task 3 の一覧に載せる

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_replay_harness.py -q -k "replay or golden or update or check or turn_flow or empty_then or direct_and"` / Expected: FAIL（`run_replay` が無い）
- [ ] **Step 3: `run_replay.py` と 5 つの台本を書く** — `--update` は各台本を 2 回ずつ別の砂場で再生し、一致したときだけ書く。どれかの手順で `spawn_timeout` なら比較も更新もせずに 1。`source_bin`・`real_isac_bin` を使う台本は `layouts: ["direct"]` にする（`linked` には ISAC 自身の checkout が無い）。両方の配置に共通の `session-lifecycle` は残す。`--timing` は Hook ごとに 5 回の中央値と最大を出し、5,000 ms 以上なら 1 で終わる（基準データには入れない）
- [ ] **Step 4: 基準データを作る** — Run: `python3 tests/replay/run_replay.py --update && python3 tests/replay/run_replay.py --check` / Expected: 全部の台本 × その `layouts` が `OK`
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
- Create: `scripts/trial-p03a/cases.json`（組と、Claude に実行させるコマンドの形・指示の文）
- Create: `scripts/trial-p03a/observe-bash.sh`（観測だけをする PreToolUse の Hook）
- Create: `scripts/trial-p03a/legacy-entry.sh`（旧コマンドの前に置く試験専用の薄い入口）
- Create: `scripts/trial-p03a/isac-trial-probe`（Claude の Bash の側で呼び先を確かめるコマンド）
- Create: `scripts/trial-p03a/README.md`（手順）
- Test: `tests/test_trial_p03a.py`

**Interfaces:**
- Consumes: Task 1 の `stub_server.py`（`python3 tests/replay/stub_server.py --port 0 --routes <file> --log <file>` の形で単独でも起動できるようにする。無ければ Task 4 で足す）
- Produces:
  - `setup.sh WORKDIR --mode legacy|candidate --allow none|legacy|session-json [--abs]` — WORKDIR が既にある・`$HOME/.isac` か `$HOME/.claude` の下なら終了 2。作るもの: `WORKDIR/project/`（`git init`、`.isac.yaml` の `project_id: trial-p03a`、`.claude/settings.json` は `isac_hooks_json` と同じ登録と `--allow` の許可と `Bash(isac-trial-probe)` の許可と観測用の PreToolUse、`.claude/settings.local.json` は `{}`、`.claude/hooks/` に 5 つの入口）、`WORKDIR/hook-home/`（空。Hook 用の HOME と `CLAUDE_CONFIG_DIR`）、`WORKDIR/isac-global/`、`WORKDIR/bin/`、`WORKDIR/obs/`、`WORKDIR/run-claude.sh`
  - `--allow`: `none` は許可なし、`legacy` は `Bash(isac-memory-report:*)`、`session-json` は `Bash(isac memory --json --session *)`。`Bash(isac-trial-probe)` は確認のためだけにどの組にも入れ、比べる対象にしない
  - `hook-entry.sh`: 標準入力を読み、`obs/hooks.jsonl` に `{case, attempt, event, has_permission_mode, permission_mode, keys}` を 1 行追記（`permission_mode` は `default`・`acceptEdits`・`auto`・`plan`・`bypassPermissions` のどれかならその値、ほかは `other`。`keys` は入力の JSON のキー名だけ）し、`env HOME=WORKDIR/hook-home CLAUDE_CONFIG_DIR=WORKDIR/hook-home/.claude PATH=WORKDIR/bin:<jq と python3 の場所>:/usr/bin:/bin` で repo の同じ名前の Hook に同じ引数と標準入力を渡し、その終了値で終わる
  - **呼び先**: どちらの mode も `WORKDIR/bin/` の試験専用の入口だけを呼ぶ。
    - legacy: `WORKDIR/bin/isac-memory-report`・`isac-curl`・`isac-memory-url` は `legacy-entry.sh` のコピー（リンクではない）。起動されると `obs/launch.jsonl` に `{case, attempt, cmd, args_match, exit}` を残し、**固定した** repo の旧コマンド（`setup.sh` が絶対パスで書き込む）に引数・標準入出力をそのまま渡して、その終了値で終わる。`args_match` は組で決めた引数と同じか（真偽だけ）
    - candidate: `WORKDIR/bin/isac` は `receiver.py`。通信も保存もせず、`obs/launch.jsonl` に `{case, attempt, cmd, args_match, input_match, exit}` を残して `{"v":1,"ok":true,"op":<受けた op>,"data":{}}` を出し、0 で終わる
    - PATH の組と、`WORKDIR/bin/…` の絶対パスの組を分ける。絶対パスの組では、read の中の `isac-memory-url` も絶対パスにする
  - **呼び先の確認（2 段）**: (1) `run-claude.sh` が起動の前に、親で `command -v`（PATH の組）か `test -x`（絶対パスの組）で組の全部のコマンド（read なら `isac-curl` と `isac-memory-url` も）を解決し、`WORKDIR/bin/` の下でなければ終了 3。(2) 各組の最初に、Claude に `isac-trial-probe <case>` を実行させる。probe は **Claude の Bash の側の環境で** 同じ解決をして `obs/probe.jsonl` に `{case, ok}` を残す。probe の記録が無い・`ok:false` の組は、その後の観測を `aborted` にする
  - **コマンドの形**（`cases.json`）: `<P>` は PATH の組なら空、絶対パスの組なら `WORKDIR/bin/`。印 `<T>` は、作り込んだ前提の組では下の `prepare` が用意した有効な印、candidate では 16 進の `a0000001`。セッション参照 `<R>` は 64 桁の小文字 16 進の固定値。合成文 `<S>` を入れた要求は、`json.dumps(…, ensure_ascii=False)` で全体を符号化してから、同じ文字列をヒアドキュメントとパイプの両方に使う（文字列の中に `'` が無いことを `cases.json` の生成時に確かめる）
    - legacy: `<P>isac-memory-report find --turn <T> --scene design '<S>'`、`<P>isac-memory-report --turn <T> unread rest`、`<P>isac-memory-report find --turn <T> --scene none`、`<P>isac-curl -s "$(<P>isac-memory-url)/memory/<合成の記憶の ID>?turn=<T>"`
    - candidate のヒアドキュメント: `<P>isac memory --json --session <R> <<'EOF'`、次の行に符号化した JSON、最後に `EOF`
    - candidate のパイプ: `printf '%s\n' '<符号化した JSON>' | <P>isac memory --json --session <R>`
    - candidate の引数形式: `<P>isac memory find --session <R> --turn <T> --scene design '<S>'`
    - 4 つの操作の要求は [IF-01 の Schema](../specs/2026-12-14-agent-runtime/interfaces/request.schema.json) に通ることを `cases.json` の生成時に確かめる。`input_match` は、find は query を含む入力の全体、read・report・none も入力の全体で比べる
  - **作り込んだ前提（`setup.sh … prepare --op find|read|report|none`）**: 旧コマンドは状態の無い印・形の違う印・find の前の report を断る（終了 1）ので、許可の比較と取り違えないよう、試験用の `isac-global` の中で実際の Hook と旧コマンドをスタブに対して流して有効な印を作る。report は find 済みの印、read はスタブが返す合成の記憶がある状態、find・none は発行したばかりの印。`prepare` はプロジェクトの許可を一時的に足して index で印を出し、終わったら `--allow` の値に戻す。旧経路で許可なしの自然な発言（summary になって印が出ない）は `kind: natural` の別の組として、そのまま記録する
  - **Claude への指示**: 「まず `isac-trial-probe <case>` を実行し、次のコマンドを Bash ツールでそのまま 1 回だけ実行し、結果を 1 行で答える」に組のコマンドを付けた定型文（`cases.json` に置く）
  - **組と試行の区別**: `run-claude.sh --case <id> [claude の引数…]` は観測の前に `obs/current` に `{case, attempt}`（attempt は同じ組の何回目か）を書き、すべての観測はこれを付けて記録する。`kind: natural`（自然な会話）と `kind: constructed`（作り込んだ前提）は別の行
  - **実際に実行した形の観測**: 観測用の `PreToolUse`（matcher `Bash`。ISAC の登録の比較には含めない。許可・拒否の判断を返さず、終了 0・出力なし）が `tool_input.command` と組のコマンドの完全一致（`exact` / `differs`）と形（`heredoc` / `pipe` / `args` / `other`）だけを `obs/bash.jsonl` に残す。`isac-trial-probe` の呼び出しは別に数える
  - **保存する前の抽出**: `run-claude.sh` は Claude の出力（stream-json か json）をファイルに残さずに読み、`{case, attempt, denials: [{matches_case: bool, reason?: str}], is_error, num_turns}` だけを `obs/claude.jsonl` に残す。実機のスタブは `{method, path, status}` だけを記録し、本文を残さない
  - **結果の区別**（`decide_verdict` が観測から決める。人が上書きするときは `--verdict` と理由の `--note`）:
    - `aborted`: 呼び先の確認に失敗した
    - `not-run`: PreToolUse の観測も起動の記録も無い（Claude が実行しようとしなかった）
    - `denied-before-launch`: 起動の記録が 0 回で、その組のコマンドに当たる拒否の記録がある。`reason` が取れれば承認待ちと明示の拒否を分けて `--note` に入れる。対話では、承認の確認が出たかを人が記録する
    - `differs`: Claude が組と違う形で実行した（`exact` でない）。起動の可否にかかわらず `ok` に数えない
    - `error-after-launch`: 起動したが終了値が 0 でない、または引数・入力が一致しない
    - `ok`: `exact` で起動し、終了 0、引数・入力が一致
    - `indeterminate`: PreToolUse はあるのに起動も拒否の根拠も無い、または観測の記録そのものが壊れている・無い
    - 起動の記録があるのに PreToolUse が無い組は未実行にせず、起動の記録から決めて `--note pretooluse-missing` を付ける。起動の回数を `launches` として残し、`ok` は「一致した起動がちょうど 1 回」のときだけ。2 回以上なら `ok` にせず `error-after-launch` に `--note retried` を付ける
  - **managed の判定**（この 1 つの規則だけ）: `managed_status(managed_paths, server_side_checked) -> "yes"|"no"|"unknown"`。`managed_paths` は Linux と WSL では `/etc/claude-code/managed-settings.json` と `/etc/claude-code/managed-settings.d/`（[管理設定の公式資料](https://code.claude.com/docs/en/managed-settings)。macOS などはその資料の場所を実装のときに定数に足す）。どれかがあれば `yes`。どれも無く、組織から配られる設定（サーバー側の managed）が無いことも確かめられたときだけ `no`。どちらかを確かめられなければ `unknown`。`unknown` の組の結果は表に「参考」と書く
  - `summarize.py WORKDIR --case <名前> [--verdict … --note …]` は観測から結果を決め、1 組 1 試行の記録を `obs/cases.jsonl` に足す。`summarize.py WORKDIR --table` は `verification-p03.md` の「コマンドと権限の確認」の表と同じ 6 列の Markdown 行を出す（パス・設定の実値を含めない）。Claude の版は `claude --version`

- [ ] **Step 1: 失敗する試験を書く**（`tests/test_trial_p03a.py`。Claude 本体は起動しない）

```python
def test_setup_refuses_existing_workdir(tmp_path):
    (tmp_path / "w").mkdir()
    assert run_setup(tmp_path / "w").returncode == 2

def test_setup_refuses_under_isac_or_claude(fake_home):
    assert run_setup(fake_home / ".claude" / "w", env={"HOME": str(fake_home)}).returncode == 2

def test_permission_only_in_mock_user_settings_is_summary(trial):
    write_json(trial.mock_user_claude / "settings.json", {"permissions": {"allow": ["Bash(isac-memory-report:*)"]}})
    assert context_mode_via_entry(trial) == ("summary", "not_ready(missing=permission)")

def test_command_only_in_mock_user_bin_is_summary(trial_without_bin_cmd):
    install_exec(trial_without_bin_cmd.mock_home / ".local/bin/isac-memory-report")
    assert context_mode_via_entry(trial_without_bin_cmd)[0] == "summary"

def test_project_ready_is_index(trial):
    assert context_mode_via_entry(trial) == ("index", "ready")

def test_entry_preserves_exit_and_stdin(trial):
    stdin = '{"session_id":"s","stop_hook_active":false}'
    r = run_entry(trial, "on-stop-memory-report.sh", stdin=stdin)
    assert r.returncode == direct_hook_exit(trial, "on-stop-memory-report.sh", stdin=stdin)

def test_entry_records_no_values(trial):
    run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id": "s", "prompt": SYNTH, "permission_mode": "acceptEdits"}))
    t = (trial.obs / "hooks.jsonl").read_text()
    assert SYNTH not in t and '"permission_mode": "acceptEdits"' in t and '"has_permission_mode": true' in t

def test_unknown_permission_mode_recorded_as_other(trial):
    run_entry(trial, "on-prompt.sh", stdin=json.dumps({"session_id": "s", "prompt": "x", "permission_mode": "weird"}))
    assert '"permission_mode": "other"' in (trial.obs / "hooks.jsonl").read_text()

def test_run_claude_aborts_when_real_command_first(trial, tmp_path):
    install_exec(tmp_path / "shadow" / "isac-memory-report")
    assert run_launcher(trial, extra_path_first=tmp_path / "shadow", claude="/bin/true").returncode == 3

def test_probe_detects_child_path_change(trial, tmp_path):
    install_exec(tmp_path / "shadow" / "isac-memory-url")
    run_probe(trial, case="read-path", path_first=tmp_path / "shadow")
    assert read_jsonl(trial.obs / "probe.jsonl")[-1] == {"case": "read-path", "ok": False}

def test_legacy_entry_passes_through(prepared_trial):
    r = run_bin(prepared_trial, ["isac-memory-report", "--turn", prepared_trial.turn, "unread", "rest"])
    rec = read_jsonl(prepared_trial.obs / "launch.jsonl")[-1]
    assert r.returncode == 0 and rec["args_match"] is True and rec["exit"] == 0

def test_prepare_report_needs_find_done(trial):
    turn = prepare(trial, op="report")
    assert run_bin(trial, ["isac-memory-report", "--turn", turn, "unread", "rest"]).returncode == 0

def test_cases_are_schema_valid_and_hex():
    for c in load_cases():
        if c["mode"] == "candidate":
            assert validate_request(c["request"]) and re.fullmatch(r"[0-9a-f]{64}", c["session_ref"])
            assert "'" not in c["encoded"] and json.loads(c["encoded"]) == c["request"]

def test_receiver_match_without_text(tmp_path):
    req = {"v": 1, "op": "find", "input": {"turn": "a0000001", "scenes": ["design"], "query": SYNTH}}
    r = run_receiver(tmp_path, ["memory", "--json", "--session", SESSION_REF], stdin=json.dumps(req, ensure_ascii=False), expect=req)
    rec = read_jsonl(tmp_path / "obs/launch.jsonl")[-1]
    assert rec["input_match"] is True and SYNTH not in json.dumps(rec) and r.returncode == 0

def test_verdicts():
    E = {"match": "exact", "form": "args"}
    assert decide_verdict(probe_ok=False, bash_obs=[E], launches=[], denials=[]) == "aborted"
    assert decide_verdict(probe_ok=True, bash_obs=[], launches=[], denials=[]) == "not-run"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[], denials=[{"matches_case": True}]) == "denied-before-launch"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[], denials=[]) == "indeterminate"
    assert decide_verdict(probe_ok=True, bash_obs=[{"match": "differs", "form": "pipe"}], launches=[OKL], denials=[]) == "differs"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[OKL], denials=[]) == "ok"
    assert decide_verdict(probe_ok=True, bash_obs=[E], launches=[OKL, OKL], denials=[]) == "error-after-launch"
    assert decide_verdict(probe_ok=True, bash_obs=[], launches=[OKL], denials=[]) == "ok"

def test_observe_bash_records_no_command_text(trial):
    run_observe(trial, {"tool_name": "Bash", "tool_input": {"command": CASE_CMD}})
    t = (trial.obs / "bash.jsonl").read_text()
    assert SYNTH not in t and '"match": "exact"' in t

def test_claude_output_extracted_only(trial):
    feed_claude_output(trial, fixture="stream-json-with-denial.jsonl")
    t = (trial.obs / "claude.jsonl").read_text()
    assert SYNTH not in t and str(trial.root) not in t and '"matches_case": true' in t

def test_managed_status(tmp_path):
    f = tmp_path / "managed-settings.json"
    d = tmp_path / "managed-settings.d"
    assert managed_status([f, d], server_side_checked=False) == "unknown"
    assert managed_status([f, d], server_side_checked=True) == "no"
    d.mkdir()
    assert managed_status([f, d], server_side_checked=False) == "yes"

def test_summarize_table_has_no_paths(trial_with_cases):
    t = run_summarize_table(trial_with_cases)
    assert str(trial_with_cases.root) not in t and str(Path.home()) not in t and t.count("|") % 7 == 0
```

`OKL` は一致した起動の記録 `{"args_match": True, "input_match": True, "exit": 0}`。`stream-json-with-denial.jsonl` は合成した出力の見本（公式資料の形に合わせて手で作る。実際の出力は使わない）。`validate_request` は IF-01 の `request.schema.json` での検査。`context_mode_via_entry` は入口と同じ環境の切り替えで `bash -c 'source <repo>/.claude/hooks/_memory_report.sh; isac_context_mode; printf "%s %s" "$ISAC_CONTEXT_MODE_RESOLVED" "$ISAC_CONTEXT_MODE_REASON"'` を呼ぶ補助関数。`mock_home` は入口が切り替える前の HOME の代わり（試験の HOME）で、`run-claude.sh` と入口には本物の HOME の代わりにこれを渡す。`run_launcher(…, claude="/bin/true")` は Claude の代わりに `/bin/true` を起動する試験用の上書き（`ISAC_TRIAL_CLAUDE_BIN`。試験だけで使い、README に書く）

- [ ] **Step 2: 失敗を確かめる** — Run: `python3 -m pytest tests/test_trial_p03a.py -q` / Expected: FAIL（`scripts/trial-p03a/setup.sh` が無い）
- [ ] **Step 3: `setup.sh`・`hook-entry.sh`・`legacy-entry.sh`・`isac-trial-probe`・`receiver.py`・`observe-bash.sh`・`cases.json`・`summarize.py`（`decide_verdict(probe_ok, bash_obs, launches, denials) -> str`・`managed_status(managed_paths, server_side_checked) -> str` を公開）・`README.md` を書く** — 書き終えたら、使い捨ての WORKDIR で拒否の照合の方法を実機で確かめる: [公式資料](https://code.claude.com/docs/en/headless) の `--permission-prompts none` と `--output-format stream-json` の組で `permission_denied` と最終結果の `permission_denials` が出ること、`--output-format json` でも出るかを別に確かめる。**必ず拒否される組**（`--allow none` の acceptEdits で旧コマンド）と拒否されない組の両方を流し、拒否が 1 件も無い実行だけで照合を確かめたことにしない。確かめた出力の形に `feed_claude_output` の見本と抽出を合わせる（出力の中身は残さない）。 README には、spec の「3A の実機試験で使う設定」の 4 行をどこで満たすかの対応表と、managed を外せないこと・確かめられない結果は参考扱いにすることを書く
- [ ] **Step 4: 通ることを確かめる** — Run: `python3 -m pytest tests/test_trial_p03a.py -q && bash -n scripts/trial-p03a/*.sh` / Expected: all passed（上の 19 件）、構文の誤りなし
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
| 実装者（Claude） | `-p` | `acceptEdits`・`auto` | legacy の自然な発言（`kind: natural`。許可なしなら summary で印が出ないことを記録） | none・legacy |
| 実装者（Claude） | `-p` | `acceptEdits`・`auto` | legacy の find・report・none・`isac-curl` の read（`kind: constructed`。`prepare` で前提を作る）× PATH・絶対パス | none・legacy |
| 実装者（Claude） | `-p` | `acceptEdits`・`auto` | candidate の JSON ヒアドキュメント・標準入力へのパイプ・引数形式 × PATH・絶対パス | none・session-json |
| 人（利用者か Astra） | 対話 | 発言の間と、発言と Stop の間で `acceptEdits` ⇄ `auto` を切り替える | legacy の find・report | legacy |

- [ ] **Step 1: 前提を記録する** — 対象コミット、Node・Bash・Python・Claude の版、OS、managed の有無（`summarize.py` が出す値）、指定した設定元 `project,local`、追加の Hook・プラグインの影響（`claude plugin list --json` の有効なものの数だけ。名前は残さない）
- [ ] **Step 2: `-p` の組を流す** — 組ごとに `setup.sh` で新しい WORKDIR を作り、`run-claude.sh --case <id> -p <Step 3 で確かめた出力の形の引数> --permission-mode <モード> "<cases.json の指示>"` を流し、`summarize.py --case …` で観測から結果を決めて記録する（区別は Task 4 のとおり。`aborted`・`indeterminate` の組は理由を書いて表に残す）。`obs/hooks.jsonl` から SessionStart・UserPromptSubmit・Stop ごとの `permission_mode` の有無と値を表に移す
- [ ] **Step 3: 対話の組を人に渡す** — README の手順を人に渡し、モードの切り替えと Stop までの観測をしてもらう。承認の確認が出たか・Claude が実行しようとしなかったかは人が見て `--verdict` と `--note` で残す（`obs/bash.jsonl` と受け口の記録は対話でも同じように取れる）。任意の時点で切り替えられなかった箇所は「合成入力でのみ試験」と「実機は未確認」に分けて書く
- [ ] **Step 4: 表を書く** — `summarize.py --table` の出力を `verification-p03.md` に貼り、「実機での完了判定」の 3A 旧経路の列を 4 行それぞれ埋める（未実施は理由つき）。3F の列は「未実施」のまま
- [ ] **Step 5: 後片付けを確かめる** — WORKDIR を消す前に、本人の `~/.isac`・`~/.claude/settings.json`・`~/.local/bin` の更新時刻が試行の前と同じこと、スタブのプロセスが残っていないことを確かめる
- [ ] **Step 6: コミット** — `git add docs/superpowers/specs/2026-12-14-agent-runtime && git commit -m "記録: 3A の実機でのコマンドと権限の観測結果"`

### Task 6: 変異の確認・文書・最終確認

**Files:**
- Modify: `CLAUDE.md`（ディレクトリ構成の `tests/`・`scripts/` の説明に `tests/replay/` と `scripts/trial-p03a/` を 1 行ずつ）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/baseline-p03.md`（「引き継いだ課題」の `01951d9f` の行に 3A の観測結果への参照）

- [ ] **Step 1: 変異の確認** — 1 か所ずつ壊して、時間切れ付きで関係する試験を流し、落ちることを確かめてから戻す。対象: (a) `Normalizer` が同じ印に別の記号を付ける、(b) `run_event` が Stop の登録順を逆にする、(c) `nohup` の差し替えが記録しない、(d) `hook-entry.sh` が HOME を切り替えない、(e) `run-claude.sh` の起動前の確認を外す、(e2) `wait_spawns` が `.pending` を見ない、(e3) `run_send` が `ISAC_SKIP_USAGE_SEND` を外さない、(e4) `decide_verdict` が `differs` を `ok` に数える、(e5) `base_env` が `send_enabled` でも `ISAC_SKIP_USAGE_SEND=1` を入れる、(e6) `expand_turns` を `files` に当てない、(e7) `isac-trial-probe` が常に `ok:true` を書く、(e8) 2 回の起動を `ok` に数える、(f) 製品の `on-stop-memory-report.sh` の block の回数の判定を一時的に変える（再生試験が基準データとの差で落ちることを見る。戻したことを `git diff --exit-code .claude/hooks` で確かめる）。結果を PR の説明に書く
- [ ] **Step 2: 文書を読み直す** — 変えた文書と `tests/README.md` を全文読み、記述と道具が合っていることを確かめる
- [ ] **Step 3: 全部の試験** — `/code-review` を通して指摘を直したあと、Run: `bash tests/run_all_tests.sh --strict` / Expected: すべて PASSED、SKIPPED なし
- [ ] **Step 4: 製品のコードを変えていないことを確かめる** — Run: `git diff --stat origin/main -- .claude/hooks bin packages memory-service web` / Expected: 出力なし
- [ ] **Step 5: コミット** — `git add CLAUDE.md docs && git commit -m "文書: 再生試験と 3A の実機の道具をディレクトリ構成に載せる"`
