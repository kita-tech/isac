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
            assert ("report_required" in output["data"]) == ("turn" in c["request"]["input"]), c["name"]
    else:
        assert output["error"]["code"] in exit_codes[c["exit"]], c["name"]
        assert output["error"]["retryable"] == (c["exit"] == 4), c["name"]
        if "report_required" in output["error"]:
            assert c["request"]["op"] == "find" and "turn" in c["request"]["input"], c["name"]
by_name = {c["name"]: c["response"] for c in cases}
for name, required in [("hit", True), ("seen", True), ("empty", False)]:
    data = by_name["turn-find-" + name]["data"]
    assert data["report_required"] is required and not data["truncated"], name
    assert bool(data["scene"] or data["extra"]) == (name == "hit"), name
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
    if "lastFind" in r["expect"]:
        data = r["expect"]["lastFind"]
        response.validate({"v": 1, "op": "find", "ok": True, "data": data})
        assert "report_required" in data, r["name"]
        if r["name"] == "seen-only":
            assert data == by_name["turn-find-seen"]["data"]
print(len(cases), "operation examples,", len(runs), "scenario structures passed")
PY
```

これは例の整合性の検査。機能が実装されたら、同じ要求を実際の CLI に渡して確かめる。`find-one / find-empty / read-review` は対応するスタブ応答、`read-denied` は別プロジェクトの記憶を返す 200（クライアント側のスコープ判定で `DENIED`）、`read-not-found` は 404、`find-timeout` は期限超過、`save-lost-response` は保存後の切断。`report-local / report-overlap` は m1 を提示した未確定ターン、`report-closed` は確定後のターンで実施する。

[ターン付きの操作の例](examples/operations-turn.json) は Phase 3 の追加分。[既存の契約テスト](../../../../packages/test/contract.test.ts) は operations.json の 20 件を単発で流し、report は一律 `UNSUPPORTED` として検査している。3B では既存の単発試験を残し、report の 3 例を有効なセッションでも実行する。

- 追加例は `none-no-session` 以外、正しい `--session` を付け、印 `abcd1234` の未確定状態から開始。`*-closed` は確定済み。`none-after-find` は m1 を表示済みで未報告、`none-after-report` はその後に use で報告済み。`none-before-find` は候補なし。
- `turn-find-hit` と `turn-find-seen` の HTTP スタブは `find-one` と同じ応答。seen のみ既出集合に m1 がある。`turn-find-empty` は両配列が空のスタブ。成功時は表示する ID と `report_required` を両方照合する。
- `turn-find-timeout-*` は初回（first）、m1 の提示後で未報告（pending）、m1 を use で報告済み（reported）の状態で、HTTP スタブを時間切れにする。
- `turn-read-*-provisional` は `read-review` のサービス応答に `provisional:true` と `session_id`（own は s1、other は s2）を加える。入力で拒否する例と確定済みの例は HTTP 0 件。
- 上のスクリプトは操作の Schema、要求と応答の対応、シナリオの名前・印の参照などを調べる。状態遷移と副作用を実際に再生するのは [Phase 3 の試験](verification-p03.md)。

## イベント列の読み方

[turns.json](examples/turns.json) は Phase 3 でテストランナーに読み込ませるシナリオ。IF-02 のイベントそのものとは用途が異なる。各ケースで状態と時計を初期化し、agent は claude-code、sessionId は s1、projectId は demo、index 準備済みとする。全機能を有効とし `capabilities` があればその項目だけ変更する。

- `event` は合成入力。`user_message` の turn は乱数の固定値を表し、後の省略時は最新の印を使う。`origin:notification` は作業中の背景通知で、印を発行しない。`turn_ended` は Stop、同じ発言での 2 回目以降は再入として扱う。
- `op:find` は design を選択したときのスタブ結果。`scene` は design に一致、`extra` は場面外。`op:report` は IF-01 の報告入力に変換する。
- `mask:"error"` はその発言のマスク失敗。`contextCalls` は発言による /context の累計、`latest` は最後に Stop が参照できる印、`mode` は選んだ注入方式。印の候補を渡しても、発行条件を満たさなければ保存しない。`lastFind` は最後の成功応答の data。
- `expect.reportRequired` は find / none ごとの報告要否の順列。成功時は data、失敗時は error を読む。Stop の `turnCommands:false` はその時点で再判定した実行可否を表す。
- `skipUsage` はその時点から送信禁止設定を切り替える。作成時から禁止の分は送信待ちに入れない。`expired` は期限で破棄した件数。
- `op:none` は IF-01 の `none`（`{"v":1,"op":"none","input":{"turn":…}}`）に変換する。
- `rollback:"legacy"` は、以後の新しいセッションを legacy にする切り戻し（v1 の状態と送信待ちはそのまま残る）。`drain:"legacy"` は、legacy の SessionStart が記録の版の v1 の送信処理を起動したことを表す（[Hook の移行設計](03-hook-typescript.md) §5）。`queue` は試験の終わりに残った v1 の送信待ちと未確定ターンの数。`status:"open"` は、まだ確定していない（24 時間を超えていないので drain が触らない）ことを表す。
- `advanceHours` は試験時計を進める。`flush` は期限切れの確認と送信、`send` は送信結果を表す。明記のない送信は受理。`timeout-after-accept` は受理後に応答が失われたケース。
- `expect.blocks` は停止理由の順序。`status` は指定された印（省略なら最初の印）の最終報告状態、null は免除または印なし。`received` はサーバーが保存した一意の発言数。追加の期待値は記載した項目だけ比較する。

## 実装フェーズの検証

自動試験は一時 HOME と [tests/_isolate.sh](../../../../tests/_isolate.sh) を使用。Phase 3 のログイン済み Claude と試験用 Hook は [実機試験の設定](verification-p03.md#3a-の実機試験で使う設定) に従って環境を分ける。接続先は試験専用の `ISAC_TEST_URL` またはスタブとする。インストールや設定のテストでは既存ユーザーの設定、ホストの登録、普段使いの記憶を変更しない。共有 Docker ポートを使う試験は順番に流す。

| 対象 | 既存の実行例 | 追加する確認 |
|---|---|---|
| 1・2 | `bash tests/run_all_tests.sh --cli-only` | packages で build / test、契約例、Codex 実機の往復、初期化を 2 回 |
| 3 | `bash tests/run_all_tests.sh --hooks-only --strict` | [Phase 3 受け入れ表](verification-p03.md)、新旧 Hook のイベント再生、同時実行、停止回数、印・接続先の分離 |
| 4 | CLI の回帰試験 | stdio のスタブと実ホスト。公開ツールの一覧、接続をまたぐ ID の拒否 |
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
