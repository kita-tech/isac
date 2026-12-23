# 実装の検証と次の Claude セッションへの引き継ぎ

[目次](README.md) · [テスト設計ガイド](../../../TEST_DESIGN_GUIDE.md) · [現行のテスト手順](../../../../tests/README.md)

## この資料の例を検査する

[操作例](examples/operations.json) の各要素は独立した試験。`schemaValid` は静的な要求の形式だけを表す。たとえば `report-overlap` は形式上有効で、ID の重複を Runtime が拒否する。`exit` は CLI の終了値。エラー文の完全一致を必須にせず、code・retryable と機密情報が出ないことを確認する。

このディレクトリで、Python と JSON Schema Draft 2020-12 対応の `jsonschema` がある場合に実行できる。アプリの依存には追加しない。

```bash
python3 - <<'PY'
import json, re
from pathlib import Path
from jsonschema import Draft202012Validator as Validator

def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))

def validator(name):
    schema = load(f"interfaces/{name}.schema.json")
    Validator.check_schema(schema)
    return Validator(schema)

request, response = validator("request"), validator("response")
cases = load("examples/operations.json") + load("examples/operations-turn.json")
assert cases and len({c["name"] for c in cases}) == len(cases)
exit_codes = {
    2: {"INVALID_INPUT", "CONFIG", "UNSUPPORTED"},
    3: {"AUTH", "DENIED", "NOT_FOUND"},
    4: {"UNAVAILABLE", "RATE_LIMITED"},
    5: {"CONFLICT", "FILTER_FAILED", "INVALID_RESPONSE", "WRITE_UNKNOWN", "INTERNAL"},
}
for c in cases:
    assert request.is_valid(c["request"]) == c["schemaValid"], c["name"]
    output = c["response"]
    response.validate(output)
    assert output["ok"] == (c["exit"] == 0), c["name"]
    if output["ok"]:
        assert output["op"] == c["request"]["op"], c["name"]
        if output["op"] == "find":
            for key in ("report_required", "seen_count"):
                assert (key in output["data"]) == ("turn" in c["request"]["input"]), c["name"]
    else:
        assert output["error"]["code"] in exit_codes[c["exit"]], c["name"]
        assert output["error"]["retryable"] == (c["exit"] == 4), c["name"]
        if "reason" in output["error"]:
            assert c["request"]["op"] in ("find", "read", "report", "none") and "turn" in c["request"]["input"], c["name"]
        if "report_required" in output["error"]:
            assert c["request"]["op"] == "find" and "turn" in c["request"]["input"], c["name"]
by_name = {c["name"]: c["response"] for c in cases}
for name, count, required in [("hit", 0, True), ("seen", 2, True), ("empty", 0, False),
                              ("empty-after-hit", 0, True)]:
    data = by_name["turn-find-" + name]["data"]
    assert data["seen_count"] == count and data["report_required"] is required and not data["truncated"], name
    assert bool(data["scene"] or data["extra"]) == (name == "hit"), name
hit = by_name["turn-find-hit"]
for invalid in (-1, 0.5, True, "0", None):
    assert not response.is_valid({**hit, "data": {**hit["data"], "seen_count": invalid}})
assert not response.is_valid({**hit, "data": {k:v for k,v in hit["data"].items() if k != "seen_count"}})
single = by_name["find-one"]
assert not response.is_valid({**single, "data": {**single["data"], "seen_count": 0}})
locked = by_name["turn-find-locked"]["error"]
assert locked["code"] == "CONFLICT" and locked.get("reason") == "LOCK_TIMEOUT"
assert locked["retryable"] is False and "report_required" not in locked
for changes in ({"code": "AUTH"}, {"reason": "unknown"}, {"retryable": True}, {"report_required": False}):
    assert not response.is_valid({"v": 1, "ok": False, "error": {**locked, **changes}})
for closed in ("turn-find-closed", "none-closed"):
    assert "reason" not in by_name[closed]["error"]
for name, recorded, pending in [
    ("none-before-find", True, False), ("none-after-find", False, True), ("none-after-report", False, False)
]:
    data = by_name[name]["data"]
    assert data["recorded"] is recorded and data["report_required"] is pending, name
for name, pending in [("first", False), ("pending", True), ("reported", False)]:
    err = by_name["turn-find-timeout-" + name]["error"]
    assert err["code"] == "UNAVAILABLE" and err.get("report_required") is pending, name
runs = load("examples/turns.json")
expected_flags = {"empty-then-hit": [False, True], "retry-pending": [True, True],
                  "retry-after-report": [True, False, False], "offline": [False],
                  "none-after-find": [True, True]}
assert expected_flags.keys() <= {r["name"] for r in runs}
assert runs and len({r["name"] for r in runs}) == len(runs)
for r in runs:
    assert r["steps"] and all(b in ("find", "report") for b in r["expect"]["blocks"]), r["name"]
    if r["name"] in expected_flags:
        flags = r["expect"]["reportRequired"]
        assert len(flags) == sum(s.get("op") in ("find", "none") for s in r["steps"]), r["name"]
        assert all(type(v) is bool for v in flags) and flags == expected_flags[r["name"]], r["name"]
    issued = set()
    for step in r["steps"]:
        if "turn" in step:
            assert re.fullmatch("[0-9a-f]{8}", step["turn"]), r["name"]
            if step.get("event") == "user_message":
                assert step["turn"] not in issued, r["name"]
                issued.add(step["turn"])
            else:
                assert step["turn"] in issued, r["name"]
    if "turn" in r["expect"]:
        assert r["expect"]["turn"] in issued, r["name"]
    expected = r["expect"]
    if expected.get("latest") is not None:
        assert expected["latest"] in issued, r["name"]
    if "lastError" in expected:
        assert by_name[expected["lastError"]]["error"] == locked, r["name"]
    if "lastFind" in r["expect"]:
        data = r["expect"]["lastFind"]
        response.validate({"v": 1, "op": "find", "ok": True, "data": data})
        assert "report_required" in data, r["name"]
        if r["name"] in ("seen-only", "empty-after-hit"):
            op = "turn-find-seen" if r["name"] == "seen-only" else "turn-find-empty-after-hit"
            assert data == by_name[op]["data"]
scenarios = {r["name"]: r for r in runs}
for name, calls in [("before-find", 0), ("after-find", 2), ("after-error", 1), ("then-recovered", 0)]:
    e = scenarios["locked-" + name]["expect"]
    assert e["lastError"] == "turn-find-locked" and e["findCalls"] == calls, name
for name in ("lock-owner-crash", "lock-owner-crash-drain"):
    r = scenarios[name]
    assert [s["lockOwner"] for s in r["steps"] if "lockOwner" in s] == ["hold", "kill"], name
    assert r["expect"]["lockTimeouts"] == 1 and r["expect"]["received"] == 1, name
for reason in ("startup", "clear"):
    reported = scenarios[reason + "-reported"]["expect"]
    blocked = scenarios[reason + "-blocked"]
    assert (reported["blocks"], reported["status"], reported["injected"]) == ([], "reported", [])
    assert (blocked["expect"]["blocks"], blocked["expect"]["status"]) == (["report"], "forced")
    assert {"flush": True, "expectReceived": 0} in blocked["steps"]
for reason in ("compact", "resume"):
    assert scenarios[reason + "-late-report"]["expect"]["injected"] == (["m1"] if reason == "resume" else [])
for reason in ("startup", "clear", "compact", "resume"):
    e = scenarios[reason + "-before-stop"]["expect"]
    assert e["blocks"] == ([] if reason in ("startup", "clear") else ["report"]), reason
for name, mode, calls in [
    ("unwritable-todos", "todos", 1), ("index-405", None, 1), ("summary-405", "summary", 2),
    ("index-401", None, 2), ("summary-403", None, 1), ("identity-unknown", None, 1),
    ("status-index", None, 1), ("status-summary", "summary", 1), ("status-summary-unavailable", "summary", 1),
    ("status-index-no-source", None, 0), ("status-unauthorized", None, 0), ("summary-notification", None, 0)
]:
    e = scenarios[name]["expect"]
    assert (e["mode"], e["contextCalls"], e["blocks"], e["latest"]) == (mode, calls, [], None), name
for name in ("status-index", "status-summary", "status-index-no-source", "status-unauthorized"):
    assert scenarios[name]["expect"]["statusCalls"] == 1, name
for name in ("status-summary-unavailable", "status-prefix", "status-multiline", "status-args", "summary-notification"):
    assert scenarios[name]["expect"]["statusCalls"] == 0, name
for name in ("index-401", "summary-403", "status-unauthorized"):
    assert scenarios[name]["expect"]["identityCached"] is False, name
index = scenarios["index-review"]["expect"]
assert index["reviewCount"] == 1 and scenarios["summary-review"]["expect"]["reviewIds"] == ["m1"]
assert index["seen"] == [] and index["injected"] == index["todoIds"] == ["t1"]
assert scenarios["index-review-empty"]["expect"]["reviewCount"] == 0
assert scenarios["index-review-unknown"]["expect"]["reviewCount"] is None
batch = scenarios["usage-batch"]
body = batch["expect"]["usageBody"]
issued = [s["turn"] for s in batch["steps"] if s.get("event") == "user_message"]
assert set(body) == {"turns"} and len(body["turns"]) == len(issued) == 4
turns = {t["turn"]: t for t in body["turns"]}
assert set(turns) == set(issued)
for turn, (status, mid, outcome) in zip(issued, [
    ("reported", "m1", "used"), ("forced", "m2", "skipped"),
    ("missing", None, None), ("interrupted", "m3", None)
]):
    assert turns[turn] == {
        "turn": turn, "session_id": "s1", "project_id": "demo",
        "shown_at": "2026-12-14T00:00:00Z", "status": status,
        "scenes": ["design"] if mid else [],
        "matched": [{"memory_id": mid, "scenes": ["design"]}] if mid else [],
        "items": [{"memory_id": mid, "outcome": outcome}] if outcome else [],
    }, turn
print(len(cases), "operation examples,", len(runs), "scenario structures passed")
PY
```

これは例の整合性の検査。機能が実装されたら、同じ要求を実際の CLI に渡して確かめる。`find-one / find-empty / read-review` は対応するスタブ応答、`read-denied` は別プロジェクトの記憶を返す 200（クライアント側のスコープ判定で `DENIED`）、`read-not-found` は 404、`find-timeout` は期限超過、`save-lost-response` は保存後の切断。`report-local / report-overlap` は m1 を提示した未確定ターン、`report-closed` は確定後のターンで実施する。

[ターン付きの操作の例](examples/operations-turn.json) は Phase 3 の追加分。[既存の契約テスト](../../../../packages/test/contract.test.ts) は operations.json の 20 件を単発で流し、report は一律 `UNSUPPORTED` として検査している。3B では既存の単発試験を残し、report の 3 例を有効なセッションでも実行する。

- 追加例は `none-no-session` 以外、正しい `--session` を付け、印 `abcd1234` の未確定状態から開始。`*-closed` は確定済み。`none-after-find` は m1 を表示済みで未報告、`none-after-report` はその後に use で報告済み。`none-before-find` は候補なし。
- `turn-find-hit` は `find-one` と同じ応答。`turn-find-seen` は m1 と m2 が既出で、scene に両方、extra にも m1 が来る。`turn-find-empty` と `turn-find-empty-after-hit` は両配列が空。後者では同じ印で先に m1 を表示し use で報告済み。表示 ID、`seen_count`、`report_required` を照合する。
- `turn-find-locked` は排他の時間切れ。通信前と通信後の再取得のどちらでも同じエラーを返す。
- `turn-find-timeout-*` は初回（first）、m1 の提示後で未報告（pending）、m1 を use で報告済み（reported）の状態で、HTTP スタブを時間切れにする。
- `turn-read-*-provisional` は `read-review` のサービス応答に `provisional:true` と `session_id`（own は s1、other は s2）を加える。入力で拒否する例と確定済みの例は HTTP 0 件。
- 上のスクリプトは操作の Schema、要求と応答の対応、シナリオの名前・印の参照などを調べる。状態遷移と副作用を実際に再生するのは [Phase 3 の試験](verification-p03.md)。

## イベント列の読み方

[turns.json](examples/turns.json) は Phase 3 でテストランナーに読み込ませるシナリオ。IF-02 のイベントそのものとは用途が異なる。各ケースで状態と時計を初期化し、agent は claude-code、sessionId は s1、projectId は demo、index 準備済みとする。全機能を有効とし `capabilities` があればその項目だけ変更する。

- `event` は合成入力。`user_message` の turn は乱数の固定値を表し、後の省略時は最新の印を使う。`origin:notification` は作業中の背景通知で、印を発行しない。`turn_ended` は Stop、同じ発言での 2 回目以降は再入として扱う。
- `session_started.reason` は IF-02 の開始理由。`latest` を外す操作と印の破棄を区別し、遅延報告には明示した `turn` を使う。
- `op:find` は design を選択したときのスタブ結果。`scene` は design に一致、`extra` は場面外。`op:report` は IF-01 の報告入力に変換する。
- `mask:"error"` はその発言のマスク失敗。`contextCalls` は発言による /context の累計、`latest` は最後に Stop が参照できる印、`mode` は最終発言の guidance の種類。印の候補を渡しても、発行条件を満たさなければ保存しない。`lastFind` は最後の成功応答の data。
- `lockTimeout` はその手順だけで起こす排他の時間切れ。`before` は初回取得、`after` は通信後の再取得。`findCalls` は先行する成功分も含むケース全体の検索 HTTP の累計、`lastError` は最後の操作エラーと終了値を照合する [操作例](examples/operations-turn.json) の名前。
- `lockOwner:"hold"` は別プロセスが本物のセッションの排他を取得し、取得完了を通知するまで待つ。`"kill"` はその保持元だけを強制終了し、終了を待つ。`lockTimeouts` は操作単位の診断件数。`flush` の `expectReceived` はその時点での累計受理数。
- `context` の数値は POST の HTTP 状態、`compatGet` は互換 GET の状態。未指定なら POST は正常で GET は想定しない。`identity:"unknown"` は当該発言だけ本人照合失敗（次の Stop では照合可）、`identityCached` は当該発言直後に本人情報が有効かどうか。`issueWrite:"error"` は新しい印の保存だけを失敗させる。`mode:null` は guidance なし。
- `context:"review"` は `project_decisions` と `project_recent` に同じ要確認 m1、通常の記憶 m2、`my_todos` に要確認 t1 を返す合成応答。`todoIds` は表示した todo、`reviewCount` は index の件数（200 で該当なしは 0、`context:"timeout", reachable:true` なら応答が得られず null。todos モードで null の期待値は項目なしを表す）、`reviewIds` は summary で要確認と表示した記憶 ID の集合。`seen, injected` は出力成功後の集合。
- `text:"isac status"` は Adapter で `statusRequested:true` に変換する。`statusCli:"absent"` は配布入口の欠落、`"source-missing"` は配布入口ありで status 用ソースだけ欠落、数値は CLI が受けた HTTP 状態。接頭辞一致・複数行・引数付きは通常の発言とする。`statusCalls` は status 用の配布入口を起動した累計回数で、CLI 内の通信は `contextCalls` から除く。
- `expect.reportRequired` は find / none ごとの報告要否の順列。成功時は data、失敗時は error を読む。Stop の `turnCommands:false` はその時点で再判定した実行可否を表す。
- `skipUsage` はその時点から送信禁止設定を切り替える。作成時から禁止の分は送信待ちに入れない。`expired` は期限で破棄した件数。
- `op:none` は IF-01 の `none`（`{"v":1,"op":"none","input":{"turn":…}}`）に変換する。
- `rollback:"legacy"` は、以後の新しいセッションを legacy にする切り戻し（v1 の状態と送信待ちはそのまま残る）。`drain:"legacy"` は、legacy の SessionStart が記録の版の v1 の送信処理を起動したことを表す（[Hook の移行設計](03-hook-typescript.md) §5）。`queue` は試験の終わりに残った v1 の送信待ちと未確定ターンの数。`status:"open"` は、まだ確定していない（24 時間を超えていないので drain が触らない）ことを表す。
- `advanceHours` は試験時計を進める。`flush` は期限切れの確認と送信、`send` は送信結果を表す。明記のない送信は受理。`timeout-after-accept` は受理後に応答が失われたケース。
- `usage-batch` の初期時刻は `2026-12-14T00:00:00Z`。時計は `advanceHours` だけで進め、非同期送信の予約は最後の `flush` まで実行しない。`usageBody` は 1 回の `POST /usage/report` の本文。発言の順だけを無視し、`session_id, turn` の組で重複・欠落と全項目を照合する。実サービス相当の試験では案内時刻を試験日基準に置き換える。
- `expect.blocks` は停止理由の順序。`status` は指定された印（省略なら最初の印）の最終報告状態、null は免除または印なし。`received` はサーバーが保存した一意の発言数。追加の期待値は記載した項目だけ比較する。
- `expect.states` は手順ごとの状態で、手順と同じ数だけ並べる。各要素は `latest`、印ごとの `status` と `blocked`（`turns`）、送信待ちの印の数（`queued`）。`unchanged:true` の手順は状態のファイル（セッション・経路・予約）を 1 バイトも変えない。どの手順でも、その手順の対象でない印の記録は変わらない。`replay-find-locked-chain`（3A の `failures` の `find-locked` から `stop-before-unwritable` まで）で使う。

## 実装フェーズの検証

自動試験は一時 HOME と [tests/_isolate.sh](../../../../tests/_isolate.sh) を使用。Phase 3 のログイン済み Claude と試験用 Hook は [実機試験の設定](verification-p03.md#3a-の実機試験で使う設定) に従って環境を分ける。接続先は試験専用の `ISAC_TEST_URL` またはスタブとする。インストールや設定のテストでは既存ユーザーの設定、ホストの登録、普段使いの記憶を変更しない。共有 Docker ポートを使う試験は順番に流す。

| 対象 | 既存の実行例 | 追加する確認 |
|---|---|---|
| 1・2 | `bash tests/run_all_tests.sh --cli-only` | packages で build / test、契約例、Codex 実機の往復、初期化を 2 回 |
| 3 | `bash tests/run_all_tests.sh --hooks-only --strict` | [Phase 3 受け入れ表](verification-p03.md)、新旧 Hook のイベント再生、同時実行、停止回数、印・接続先の分離 |
| 4 | `bash tests/run_all_tests.sh --cli-only`（`packages/test/mcp-*.test.ts` と `tests/test_cli.sh` のテスト26）、`--pytest-only`（`tests/test_agent_roundtrip.py` の MCP の試験） | stdio のスタブで CLI との一致（`mcp-contract.test.ts`）、公開ツールの一覧、接続をまたぐ ID の拒否。試験用サービスで権限と途中の変更。実ホストは[計画の Task 7](../../plans/2026-12-22-agent-runtime-p04.md)（[結果](verification-p04.md)） |
| 5 | `bash tests/run_all_tests.sh --pytest-only` | 要約スタブ、会話ログの違い、ロック競合、再開、配布後の起動 |
| 6 | `bash tests/run_all_tests.sh` | [比較試験](06-evaluation.md)、旧経路への復帰、取りこぼしの点検 |

新しいテストの種類は [テストランナー](../../../../tests/run_all_tests.sh) と [CI](../../../../.github/workflows/test.yml) の両方に含める。コード変更時は [CLAUDE.md](../../../../CLAUDE.md) に従い、変更した挙動 3〜5 箇所を 1 箇所ずつ崩して試験の失敗を確認し、元に戻す。例として、場面の上限、二度目の Stop、宛先確認、書き込み許可、処理位置の更新順を選べる。PR 前にレビューと修正後の全体試験を行う。

## PR または次回セッションに残す項目

```text
対象フェーズ・基準コミット・実装した範囲
確定した設計と、提案のままの点
変更された IF・設定・互換条件
実行したコマンドと結果、未実施の理由
変異の確認結果、実際に使ったホストとバージョン
復帰手順と試験結果、残った状態・送信待ちの扱い
次のフェーズで最初に再現するケース
```
