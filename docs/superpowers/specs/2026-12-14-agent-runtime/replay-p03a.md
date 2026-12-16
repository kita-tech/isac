# Phase 3A の再生試験の記録と差の一覧

[開発目次](README.md) · [受け入れ試験](verification-p03.md#3a今の動作を再生できるようにする) · [詳細設計](03-hook-typescript.md) · [分割順](03-runtime.md) · [IF-01](interfaces/operations.md) · [IF-02](interfaces/events.md)

**今の Hook（legacy）の動作を、合成した入力と HTTP スタブで再生して基準データに固めた。** この文書は、その基準データの各手順を、v1 でも同じ出力が要る（exact）、同じ意味を確かめる（semantic）、意図して変える（intended）に分ける（[受け入れ試験](verification-p03.md) 3A の 4）。再生で見つけた予想外の差と、[IF-01](interfaces/operations.md)・[IF-02](interfaces/events.md) に響くので 3B の前に反映するものも残す（[分割順](03-runtime.md) §2 の「再生で見つけた差は IF と試験例に反映してから 3B に進む」）。3A 統合後に [B1〜B9 の契約案](03-runtime.md#4-3a-の結果を受けた契約案) に合わせて比較条件を更新した。legacy の基準データはそのまま残した。

## 1. 対象と環境

2026-12-14 に記録した。製品のコードは `main` の `4b56e36` から変えていない（変えたのは `tests/` と文書だけ）。

| 項目 | 値 |
|---|---|
| 対象コミット | `56f189e`（基準データを作ったコミット。製品のコードは `4b56e36` と同じ） |
| OS | Ubuntu 26.04.1 LTS（WSL2、Linux 6.6.87.2、x86_64） |
| Bash | 5.3.9 |
| Python | 3.14.4（再生の道具） |
| Node | 26.14.0（手元にあるが、再生では使わない。Hook の PATH は `/usr/bin:/bin` に限る） |
| jq・git・perl | 1.8.1・2.53.0・5.40.1 |
| Claude Code | 2.1.346（記録だけ。自動の再生では Claude を起動しない） |

再生の条件は [tests/README.md](../../../../tests/README.md) の「再生試験」に書いた。要点は次のとおり。

- 一時 HOME・一時の `ISAC_GLOBAL_DIR`・一時のプロジェクト（`replay`）を毎回作る。環境変数は引き継がない。接続先はループバックのスタブだけで、鍵は使わない。git の利用者情報も試験用に固定する。
- 登録は [bin/isac](../../../../bin/isac) の `isac_hooks_json` と [リポジトリの設定](../../../../.claude/settings.json) から採り、両者が食い違えば止まる。手順ごとに、その時点で登録に合う Hook をすべて登録の順に動かす。
- 印・時刻・ポート・絶対パスは記号（`<TURN1>`・`<TIME>`・`<STUB>`・`<PROJECT>` など）に置き換える。同じ印が別の記号になる・別の印が同じ記号になるときは止まる。時間は基準データに入れない。
- Edit / Write の `file_path` は、砂場の下ではなく固定の場所（`$FIXED_PROJECT`、基準データでは `<FIXED_PROJECT>`）にする。`post-edit.sh` は親を含むパス全体でカテゴリを決めるので、砂場の下だと一時領域の名前（TMPDIR の末尾が `review` など）で `backend` が `ui` に変わった（Astra の追試）。分類の語を含む TMPDIR でも `--check` が通ることを試験が確かめる。
- 配置は 2 通り。direct はリポジトリの `.claude/hooks/` をそのまま置き、linked は `isac init` と同じく `*.sh` だけをプロジェクトにリンクする。

## 2. 流した試験

| 試験 | 結果 |
|---|---|
| `python3 -m pytest tests/test_replay_harness.py -q` | 69 passed（Task 6 で 1 件を足した後。`--strict` の全試験の中で通した） |
| `python3 tests/replay/run_replay.py --check`（7 場面、13 の場面×配置） | 13 件とも OK（約 85 秒） |
| `bash tests/run_all_tests.sh --hooks-only --strict`（再生試験を 1 件として含む） | PASSED 900・FAILED 0、`Hook Tests: PASSED`。再生試験は 1 件の PASS |
| 基準データを作ったときの `--update`（別々の砂場で 2 回流し、一致したときだけ書く） | 13 件とも 2 回が一致（Task 2） |

時間（`--timing`）はまだ測っていない。全部を 5 回流すと 7 分ほどかかるため。1 本の Hook で遅いのは、`/context` を 4 秒遅らせた発言（約 3 秒、curl の時間切れ）と、鍵を取れない find（約 2 秒）で、どちらも 5 秒より短い。

## 3. 分け方

[tests/replay/expectations.json](../../../../tests/replay/expectations.json) が元で、下の表はその写し（試験が一致を確かめる）。1 行が 1 つの手順の 1 項目。

| class | 意味 |
|---|---|
| exact | v1 でも同じ値が要る（終了値 0、出力が無いこと、送らない要求、ワーカーの引数など） |
| semantic | 同じ意味を確かめる。文やファイルの場所は変わってよいが、印の有無と回数・ID・確定の区分・送る中身は同じ |
| intended | 意図して変える。理由に、受け入れ試験 3A の表の「v1 で認める差」の語句か、[詳細設計](03-hook-typescript.md) の節を引く |

- 項目は `stdout`（Claude に出す文）・`http`（スタブが受けた要求の順と中身）・`state`（`state/` の中身）・`spawns`（裏で起こした子処理の種類と引数）・`exit`（終了値）。
- 項目が `*` の行は、その手順の既定。ほかの行が無い項目はすべて既定の class になる。手順ごとに既定がちょうど 1 つあり、既定と同じ class の行は置かない（試験が確かめる）。
- `state` はどの手順でも exact にしない。v1 は状態を `state/runtime/v1/` に置く（[IF-02](interfaces/events.md) の「状態の所有者」）ので、場所が必ず変わるため。
- 手順の名前は基準データの `step_id`。同じ手順で Hook が 2 本動く（例: Stop の `on-stop-memory-report.sh` と `on-auto-summary.sh stop`）ときは、両方をまとめて 1 つの手順として分ける。
- 分けるのは direct の基準データ。linked との差は 5 に書いた 1 つだけ。

合わせて 327 行（exact 115・semantic 118・intended 94）、手順は 105。

### v1 の再生で置き換える試験条件

`steps[].v1` は v1 の比較用の指示で、既存の再生処理は参照しない。3B / 3C で比較する側は、指示を再現できなければその試験を失敗にする。以下の条件と legacy の実測は `test_comparison_preconditions` で照合する。

- R112　`statusCli:"source-missing"` は配布した入口と固定版を残し、status に渡すソースだけを欠落させる。途中で summary に切り替わっていないことも確かめる。
- R287・R290　`holdSessionLockThrough:"stop-locked"` は旧 `.json.lock` を置く操作の代わりに、別プロセスで [v1 のロック](interfaces/events.md#排他と異常終了からの復旧) を取得し、取得完了を待って find を開始する。Stop が終了するまで保持し、成功・失敗とも最後に解放を確認する。Stop の前に解放する別ケースは `locked-then-recovered`。legacy の `find-locked` は POST 200 の後に失敗し、印を免除している。

## 4. 場面ごとの表

受け入れ試験 3A の表の行と、場面の対応は次のとおり。

| 3A の表の行 | 場面（`tests/replay/scenarios/`） |
|---|---|
| startup / resume / compact / clear | `session-lifecycle`（更新通知とバックアップも） |
| 人の発言、背景通知、空入力、isac status、明示 summary | `prompt-kinds`、`isac-status-direct`（direct だけ。本物の `bin/isac` を使う） |
| find → read → report → Stop、none、検索なし、再入、後から報告 | `turn-flow`、`turn-flow-skip`、`session-lifecycle` の find・report |
| 自動要約の有無、Edit / Write、Stop、PreCompact、SessionEnd | `summary-and-edit` |
| 通信断、認証失敗、ロック競合、書き込み不能 | `failures` |

### session-lifecycle

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R001 | `startup` | * | semantic | 接続状況の 1 行と記憶の報告の決まりを出し、既出と注入済みを初期化し、送信役を 1 回起こす。決まりの文のコマンドと「状態の場所」（3A 表 1 行目）、起動するファイルは変わってよい |
| R002 | `startup` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R003 | `startup` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R004 | `prompt-1` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R005 | `prompt-1` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R006 | `prompt-1` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R007 | `prompt-1` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R008 | `find-1` | * | semantic | 一致した場面・ID・順（scene → extra）と、出した見出しの既出への追加を同じ意味で確かめる（3A 表 3 行目）。find の要求は scenes・query・session_id |
| R009 | `find-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R010 | `find-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R011 | `report-1` | * | semantic | use・unread rest で候補を覆った報告を未確定の印に記録する |
| R012 | `report-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R013 | `report-1` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R014 | `report-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R015 | `stop-1` | * | exact | 止めない。出力も通信もしない |
| R016 | `stop-1` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R017 | `stop-1` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定し、最新の印から外す |
| R018 | `send-1` | * | exact | 出力も起動もせず終了 0 |
| R019 | `send-1` | http | semantic | 送信内容（3A 表 3 行目）: 同じ turn・status・scenes・matched・items を POST /usage/report で送る（IF-02「HTTP への変換」）。1 要求にまとめる順は変わってよい |
| R020 | `send-1` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。受理されたら送付済みにする |
| R021 | `resume` | * | semantic | resume は既出と注入済みを保つ。接続状況の 1 行・決まり・送信役の起動は startup と同じ。決まりの文のコマンドと「状態の場所」は変わってよい |
| R022 | `resume` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R023 | `resume` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R024 | `prompt-after-resume` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R025 | `prompt-after-resume` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R026 | `prompt-after-resume` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R027 | `prompt-after-resume` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R028 | `find-after-resume` | * | semantic | resume の後は既出の見出しを出さず、件数だけ知らせる。unread rest は既出の ID も覆う |
| R029 | `find-after-resume` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R030 | `find-after-resume` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R031 | `report-after-resume` | * | semantic | 既出だけの印にも unread rest で報告できる |
| R032 | `report-after-resume` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R033 | `report-after-resume` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R034 | `report-after-resume` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R035 | `stop-after-resume` | * | exact | 止めない。出力も通信もしない |
| R036 | `stop-after-resume` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R037 | `stop-after-resume` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R038 | `compact` | * | semantic | compact は 既出と注入済みを初期化する。接続状況・決まり・送信役の起動は startup と同じ |
| R039 | `compact` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R040 | `compact` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R041 | `prompt-after-compact` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R042 | `prompt-after-compact` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R043 | `prompt-after-compact` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R044 | `prompt-after-compact` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R045 | `find-after-compact` | * | semantic | 初期化の後は同じ記憶の見出しをまた出す |
| R046 | `find-after-compact` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R047 | `find-after-compact` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R048 | `report-after-compact` | * | semantic | 初期化の後の印に報告を記録する |
| R049 | `report-after-compact` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R050 | `report-after-compact` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R051 | `report-after-compact` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R052 | `stop-after-compact` | * | exact | 止めない。出力も通信もしない |
| R053 | `stop-after-compact` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R054 | `stop-after-compact` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R055 | `clear` | * | semantic | clear は 既出と注入済みを初期化する。接続状況・決まり・送信役の起動は startup と同じ |
| R056 | `clear` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R057 | `clear` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R058 | `prompt-after-clear` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R059 | `prompt-after-clear` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R060 | `prompt-after-clear` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R061 | `prompt-after-clear` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R062 | `find-after-clear` | * | semantic | 初期化の後は同じ記憶の見出しをまた出す |
| R063 | `find-after-clear` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R064 | `find-after-clear` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R065 | `report-after-clear` | * | semantic | 初期化の後の印に報告を記録する |
| R066 | `report-after-clear` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R067 | `report-after-clear` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R068 | `report-after-clear` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R069 | `stop-after-clear` | * | exact | 止めない。出力も通信もしない |
| R070 | `stop-after-clear` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R071 | `stop-after-clear` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R072 | `startup-again` | * | semantic | 2 回目の startup も既出と注入済みを初期化する。この手順の直前の印は確定済み。未確定の印がある startup は update-none で比較する |
| R073 | `startup-again` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R074 | `startup-again` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R075 | `prompt-after-startup` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R076 | `prompt-after-startup` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R077 | `prompt-after-startup` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R078 | `prompt-after-startup` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R079 | `update-none` | * | semantic | 更新を確かめられないときは 1 行の要約に unknown を出す |
| R080 | `update-none` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R081 | `update-none` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R318 | `update-none` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R082 | `update-source-dir` | * | semantic | 更新通知（3A 表 1 行目）: .source_dir から更新があると分かれば、要約の代わりに更新通知を出す |
| R083 | `update-source-dir` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R084 | `update-source-dir` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R319 | `update-source-dir` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R085 | `update-source-bin` | * | semantic | 更新通知: プロジェクトの bin/isac と .git から更新があると分かれば、更新通知を出す |
| R086 | `update-source-bin` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R087 | `update-source-bin` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R320 | `update-source-bin` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R088 | `backup-none` | * | semantic | バックアップの道具が無ければバックアップを起こさない（送信役は起こす） |
| R089 | `backup-none` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R090 | `backup-none` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R321 | `backup-none` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R091 | `backup-placed` | * | semantic | 道具（memory-backup.py）があり、ISAC_SKIP_BACKUP=1 も memory_backup_enabled: false も指定が無ければ Python を 1 回起こす。24 時間は起動の条件ではなく、Python の中で Docker を呼ぶかの条件（24 時間の境界は台本では試さず、backup-age で試す）。「起動する入口とプロセス」は v1 の SessionStart に移る（03-hook-typescript.md §3 の担当表） |
| R092 | `backup-placed` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R093 | `backup-placed` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R322 | `backup-placed` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R094 | `backup-skipped` | * | semantic | ISAC_SKIP_BACKUP=1 なら起こさない |
| R095 | `backup-skipped` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R096 | `backup-skipped` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R323 | `backup-skipped` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |
| R097 | `backup-disabled` | * | semantic | memory_backup_enabled: false なら起こさない |
| R098 | `backup-disabled` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R099 | `backup-disabled` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R324 | `backup-disabled` | state | intended | 「startup / clear 後の停止対象」（B1）。未報告の印を開いたまま停止対象から外す。後続の startup でも戻さない |

### prompt-kinds

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R100 | `human` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R101 | `human` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R102 | `human` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R103 | `human` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R104 | `notification` | * | exact | 背景通知では何も出さず通信もしない（IF-02 遷移表 user_message） |
| R105 | `notification` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。前の印に触れない |
| R106 | `human-2` | * | semantic | 印を 1 つ出し、未報告の前の印を最新から外す。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R107 | `human-2` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R108 | `human-2` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R109 | `human-2` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R110 | `empty` | * | exact | 空の発言では何も出さず通信もしない（IF-02 遷移表 user_message） |
| R111 | `empty` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。印を作らない |
| R112 | `status` | * | exact | index で status 用ソースだけが無い（legacy はプロジェクトの bin/isac、v1 は .source_dir が指す bin/isac）。v1 の配布入口とターン用の版はある。出力も HTTP もなし |
| R113 | `status` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。印を作らない |
| R114 | `summary-1` | * | semantic | 要確認・本人の todo・見出しと本文を注入し、注入した ID を覚える。読み方の案内のコマンドは変わってよい |
| R115 | `summary-1` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の 3 で POST /context だけにする。本文の session_id・exclude_ids・max_tokens は同じ値を保つ |
| R116 | `summary-1` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R117 | `summary-2` | * | semantic | 同じセッションで注入した ID を exclude_ids で外す |
| R118 | `summary-2` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の 3 で POST /context だけにする。本文の session_id・exclude_ids・max_tokens は同じ値を保つ |
| R119 | `summary-2` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |

### isac-status-direct

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R120 | `status-index` | * | exact | index の isac status は CLI の出力をそのまま出し、印も /context も出さない（IF-02 遷移表 user_message） |
| R121 | `status-index` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。印を作らない |
| R122 | `status-summary` | * | semantic | summary の isac status は CLI の出力の後に要約の注入を続ける |
| R123 | `status-summary` | http | intended | 「通信削減」（3A 表 2 行目）。isac status の 3 要求は同じで、後の注入は POST /context だけになる（03-hook-typescript.md §4） |
| R124 | `status-summary` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |

### turn-flow

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R125 | `prompt-1` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R126 | `prompt-1` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R127 | `prompt-1` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R128 | `prompt-1` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R129 | `find-hits` | * | semantic | 一致した場面・ID・順（scene → extra）と、出した見出しの既出への追加を同じ意味で確かめる（3A 表 3 行目） |
| R130 | `find-hits` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R131 | `find-hits` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R132 | `read` | * | semantic | 本文を返す |
| R133 | `read` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の read は id・type・content・headline などを投影して返す |
| R134 | `read` | http | exact | GET /memory/{id}?turn=<印> を同じに送る（IF-01 の read） |
| R135 | `read` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R136 | `report-1` | * | semantic | use・unread rest の報告を記録する |
| R137 | `report-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R138 | `report-1` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R139 | `report-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R140 | `stop-1` | * | exact | 止めない。出力も通信もしない |
| R141 | `stop-1` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R142 | `stop-1` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R143 | `send-accepted` | * | exact | 出力も起動もせず終了 0 |
| R144 | `send-accepted` | http | semantic | 送信内容（3A 表 3 行目）: 同じ turn・status・scenes・matched・items を送る（IF-02「HTTP への変換」）。1 要求にまとめる順は変わってよい |
| R145 | `send-accepted` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。受理されたら送付済みにする |
| R146 | `prompt-2` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R147 | `prompt-2` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R148 | `prompt-2` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R149 | `prompt-2` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R150 | `stop-2a` | * | exact | 通信も起動もしない |
| R151 | `stop-2a` | stdout | semantic | 停止の理由と回数（3A 表 3 行目）: 同じ印で 1 回だけ block し、find を求める。理由の文のコマンドは変わってよい |
| R152 | `stop-2a` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。止めたことを印に残す |
| R153 | `stop-2b` | * | exact | 止めない。出力も通信もしない |
| R154 | `stop-2b` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R155 | `stop-2b` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。止めた後も報告が無ければ missing で確定する |
| R156 | `prompt-3` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R157 | `prompt-3` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R158 | `prompt-3` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R159 | `prompt-3` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R160 | `find-none` | * | semantic | --scene none は空報告を記録する |
| R161 | `find-none` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。v1 は IF-01 の none 操作（recorded・report_required）に変わる |
| R162 | `find-none` | http | exact | none は HTTP 0 件（IF-01 の none） |
| R163 | `find-none` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R164 | `stop-3` | * | exact | 止めない。出力も通信もしない |
| R165 | `stop-3` | spawns | semantic | 送信役を 1 回起こす。「起動する入口とプロセス」（3A 表 4 行目）は変わってよい |
| R166 | `stop-3` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。空報告を reported で確定する |
| R167 | `send-rejected` | * | exact | 出力も起動もせず終了 0 |
| R168 | `send-rejected` | http | semantic | 送信内容（3A 表 3 行目）: reported と missing の印を 1 要求で送る（IF-02「HTTP への変換」）。1 要求にまとめる順は変わってよい |
| R169 | `send-rejected` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。拒否された印は再送しない |
| R170 | `prompt-4` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R171 | `prompt-4` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R172 | `prompt-4` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R173 | `prompt-4` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R174 | `find-1` | * | semantic | 一致なしでは空報告を記録し、報告を求めない |
| R175 | `find-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。初回で一致なしなら seen_count が 0、report_required が false |
| R176 | `find-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R177 | `find-2` | * | semantic | 0 件の後に候補が見つかると空報告を取り消す（IF-02 表示予算の表） |
| R178 | `find-2` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R179 | `find-2` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R180 | `report-late` | * | semantic | 最新でない未確定の印にも報告を書ける（後から報告） |
| R181 | `report-late` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R182 | `report-late` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R183 | `report-late` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R184 | `prompt-5` | * | semantic | 後から来た報告を、次の発言の始めに確定してから新しい印を出す。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R185 | `prompt-5` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R186 | `prompt-5` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R187 | `prompt-5` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R188 | `send-500` | * | exact | 出力も起動もせず終了 0 |
| R189 | `send-500` | http | semantic | 送信内容（3A 表 3 行目）: 同じ確定内容を送る（IF-02「HTTP への変換」）。1 要求にまとめる順は変わってよい |
| R190 | `send-500` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。500 なら送らなかったものとして残す |
| R191 | `send-retry` | * | exact | 出力も起動もせず終了 0 |
| R192 | `send-retry` | http | semantic | 送信内容（3A 表 3 行目）: 前と同じ確定内容をそのまま送り直す（IF-02「HTTP への変換」）。1 要求にまとめる順は変わってよい |
| R193 | `send-retry` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。次の送信で送り直し、受理で送付済みにする |

### turn-flow-skip

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R194 | `prompt-1` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R195 | `prompt-1` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R196 | `prompt-1` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R197 | `prompt-1` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R198 | `find-1` | * | semantic | 一致した場面・ID・順を同じ意味で確かめる |
| R199 | `find-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R200 | `find-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R201 | `report-1` | * | semantic | skip の報告を記録する |
| R202 | `report-1` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R203 | `report-1` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R204 | `report-1` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R205 | `stop-1` | * | exact | 止めない。出力も通信も起動もしない（送信を止めた設定） |
| R206 | `stop-1` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R207 | `send-after-skip` | * | exact | 送信を止めた印は送らない（HTTP 0 件） |
| R208 | `send-after-skip` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。送らなかった印を残さない |

### summary-and-edit

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R209 | `off-edit` | * | exact | 出力も起動もしない |
| R210 | `off-edit` | http | intended | 「通信削減」（3A 表 2 行目）。/health・/projects/suggest はプロジェクト解決を通信から切り離して減る（03-hook-typescript.md §4 の 1）。/store の本文は受け入れ試験 3D の項目を同じ意味で確かめる |
| R211 | `off-edit` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。編集の保存では状態を変えない |
| R212 | `off-write` | * | exact | 出力も起動もしない |
| R213 | `off-write` | http | intended | 「通信削減」（3A 表 2 行目）。Write も Edit と同じで、/store の前の確認が減る（03-hook-typescript.md §4 の 1） |
| R214 | `off-write` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。編集の保存では状態を変えない |
| R215 | `off-read` | * | exact | Read は matcher に合わず何も起動しない |
| R216 | `off-read` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R217 | `off-stop` | * | exact | 自動要約が無効ならワーカーを起こさない |
| R218 | `off-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R219 | `off-precompact` | * | exact | 自動要約が無効なら PreCompact でもワーカーを起こさない |
| R220 | `off-precompact` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R221 | `off-sessionend` | * | exact | 自動要約が無効なら SessionEnd でもワーカーを起こさない |
| R222 | `off-sessionend` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R223 | `on-edit` | * | exact | 自動要約が有効なら編集の保存は 0 回（03-hook-typescript.md §3 の PostToolUse） |
| R224 | `on-edit` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R225 | `on-write` | * | exact | 自動要約が有効なら Write の保存も 0 回 |
| R226 | `on-write` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R227 | `on-read` | * | exact | Read は matcher に合わず何も起動しない |
| R228 | `on-read` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R229 | `on-stop` | * | exact | Phase 3 も on-auto-summary.sh だけがワーカーを同じ引数で 1 回起こす（03-hook-typescript.md §3「登録の重複を防ぐ」） |
| R315 | `on-stop` | spawns | semantic | 「起動する入口とプロセス」（3A 表 4 行目）。ワーカーの場所や起動のしかたは変わってよい（配置でも変わる）。引数の --event・--session-id・--transcript・--project-dir の値と、起こす回数（1 回）は同じに保つ |
| R230 | `on-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R231 | `on-stop-active` | * | exact | stop_hook_active ではワーカーを起こさない（再入抑止） |
| R232 | `on-stop-active` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R233 | `on-precompact` | * | exact | PreCompact でワーカーを同じ引数で 1 回起こす（03-hook-typescript.md §3 の担当表） |
| R316 | `on-precompact` | spawns | semantic | 「起動する入口とプロセス」（3A 表 4 行目）。ワーカーの場所や起動のしかたは変わってよい（配置でも変わる）。引数の --event・--session-id・--transcript・--project-dir の値と、起こす回数（1 回）は同じに保つ |
| R234 | `on-precompact` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R235 | `on-sessionend` | * | exact | SessionEnd でワーカーを同じ引数で 1 回起こす（03-hook-typescript.md §3 の担当表） |
| R317 | `on-sessionend` | spawns | semantic | 「起動する入口とプロセス」（3A 表 4 行目）。ワーカーの場所や起動のしかたは変わってよい（配置でも変わる）。引数の --event・--session-id・--transcript・--project-dir の値と、起こす回数（1 回）は同じに保つ |
| R236 | `on-sessionend` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R237 | `worker-prompt` | * | exact | ワーカーの中（ISAC_AUTO_SUMMARY_WORKER=1）では案内しない（03-hook-typescript.md §3） |
| R238 | `worker-prompt` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R239 | `worker-edit` | * | exact | ワーカーの中では編集を保存しない |
| R240 | `worker-edit` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R241 | `worker-stop` | * | exact | ワーカーの中では止めず、ワーカーも起こさない |
| R242 | `worker-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R243 | `worker-precompact` | * | exact | ワーカーの中では PreCompact でもワーカーを起こさない |
| R244 | `worker-precompact` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R245 | `worker-sessionend` | * | exact | ワーカーの中では SessionEnd でもワーカーを起こさない |
| R246 | `worker-sessionend` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R247 | `worker-start` | * | exact | ワーカーの中では SessionStart で何も出さず起こさない |
| R248 | `worker-start` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |

### failures

| ID | 手順 | 項目 | class | 理由 |
|---|---|---|---|---|
| R249 | `prompt-ok` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R250 | `prompt-ok` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R251 | `prompt-ok` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R252 | `prompt-ok` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R253 | `down-prompt` | * | exact | つながらないと案内も印も出さない（03-hook-typescript.md §4 の 5） |
| R254 | `down-prompt` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。前の印を最新から外す |
| R255 | `down-stop` | * | exact | 印が無いので止めない |
| R256 | `down-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R257 | `old-summary` | * | semantic | 旧版のサーバー（POST が 405）でも要確認・todo・本文を注入する |
| R258 | `old-summary` | http | intended | 「通信削減」（3A 表 2 行目）。405 を受けたときだけ互換 GET を 1 回送る（03-hook-typescript.md §4 の 4）。前の /health×2・/projects/suggest は無くなる |
| R259 | `old-summary` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R260 | `old-index` | * | semantic | 405 のとき index は互換 GET に切り替えず、子処理も起動しない。印と案内の差は B6 に従う |
| R261 | `old-index` | stdout | intended | 「案内を見送る条件とその理由」。405 では index の案内を出さない（03-hook-typescript.md §4 の 4） |
| R262 | `old-index` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R263 | `old-index` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R325 | `old-index` | state | intended | 「案内を見送る条件とその理由」。405 では新しい印を作らず、接続不能の記録も作らない（B6） |
| R264 | `old-index-stop` | * | exact | 通信も起動もしない |
| R265 | `old-index-stop` | stdout | intended | 「案内を見送る条件とその理由」。405 の後で find を求めて止めない（B6） |
| R266 | `old-index-stop` | state | intended | 「案内を見送る条件とその理由」。405 で印を作らないため、停止済みの記録もない（B6） |
| R267 | `auth-summary` | * | exact | 401 では何も出さない |
| R268 | `auth-summary` | http | intended | 互換 GET は 405 のときだけ（03-hook-typescript.md §4 の 4、受け入れ試験 3E）。今は 401 の後にも GET を送る |
| R269 | `auth-summary` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R270 | `auth-index` | * | intended | 「案内を見送る条件とその理由」（3A 表 5 行目）。03-hook-typescript.md §4 の 5 で 401 / 403 では印も案内も出さず、POST /context 1 回だけ。今は印と案内を出す |
| R271 | `auth-index` | spawns | exact | 何も起動しない |
| R272 | `auth-index` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R273 | `auth-index-stop` | * | exact | 通信も起動もしない |
| R274 | `auth-index-stop` | stdout | intended | 「案内を見送る条件とその理由」（3A 表 5 行目）。401 では印を作らないので止めない（03-hook-typescript.md §4 の 5）。今は block する |
| R275 | `auth-index-stop` | state | intended | 「案内を見送る条件とその理由」。印が無いので止めた印も残らない（03-hook-typescript.md §4 の 5） |
| R276 | `slow-index` | * | semantic | /context の応答が遅くても時間内に案内を出し、todo は出さない（03-hook-typescript.md §4 の 5）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R277 | `slow-index` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R278 | `slow-index` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R279 | `slow-index` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R280 | `slow-index-stop` | * | exact | 通信も起動もしない |
| R281 | `slow-index-stop` | stdout | semantic | 停止の理由と回数（3A 表 3 行目）: 同じ印で 1 回だけ block し、find を求める。理由の文のコマンドは変わってよい |
| R282 | `slow-index-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。止めたことを印に残す |
| R283 | `prompt-lock` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R284 | `prompt-lock` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R285 | `prompt-lock` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R286 | `prompt-lock` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R287 | `find-locked` | * | semantic | いずれも見出しを出さず、送信役も起動しない。legacy の排他失敗は検索の POST が成功した後。HTTP と印の扱いは R327・R326 で比較する |
| R288 | `find-locked` | stdout | intended | 「JSON 応答」。v1 の排他の時間切れは CONFLICT と reason が LOCK_TIMEOUT。報告要否は付けない |
| R289 | `find-locked` | exit | intended | 「JSON 応答」（3A 表 3 行目）。IF-01「失敗の契約」で CONFLICT は終了 5（今は 0） |
| R326 | `find-locked` | state | intended | 「排他の時間切れで印を変更しないこと」（B4）。legacy は免除する。v1 は競合相手の印を変更しない |
| R327 | `find-locked` | http | intended | 「通信削減」（B4）。legacy は排他の前に検索 POST が 1 回。v1 は通信前から排他を取れないので 0 回。通信後の競合は locked-after-find で別に確認 |
| R290 | `stop-locked` | * | exact | legacy は find が印を免除したため停止しない。v1 は別プロセスが Stop 終了までセッションの排他を保持する。どちらも出力・通信・起動なしで終了 0 |
| R291 | `stop-locked` | state | intended | 「排他の時間切れで印を変更しないこと」。legacy は免除済み。v1 は未確定の印を保ち、停止済みにはしない |
| R292 | `before-unwritable` | * | semantic | 印を 1 つ出し、前の印を同じに扱う（報告があれば確定、無ければ最新から外す）。状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。意味は同じに確かめる |
| R293 | `before-unwritable` | stdout | intended | 「案内のコマンド」（3A 表 2 行目）が isac memory --json --session に変わる。03-hook-typescript.md §3 の UserPromptSubmit では index でも要確認を出す。印の有無と本人の todo は同じ |
| R294 | `before-unwritable` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R295 | `before-unwritable` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R296 | `find-before-unwritable` | * | semantic | 一致した場面・ID・順を同じ意味で確かめる |
| R297 | `find-before-unwritable` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 のターン付き find は見出しを JSON で返し、seen_count と report_required を返す |
| R298 | `find-before-unwritable` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R299 | `report-before-unwritable` | * | semantic | 書けなくする前の印に報告を記録する |
| R300 | `report-before-unwritable` | stdout | intended | 「JSON 応答」（3A 表 3 行目）。IF-01 の report は {turn, recorded:true} を返す（今は ok の 1 行） |
| R301 | `report-before-unwritable` | http | exact | report は HTTP 0 件（IF-01 の report。送るのは確定した後） |
| R302 | `report-before-unwritable` | exit | exact | 成功は終了 0（IF-01「失敗の契約」） |
| R303 | `stop-before-unwritable` | * | exact | 止めない。出力も通信も起動もしない（送信を止めた設定） |
| R304 | `stop-before-unwritable` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。報告を reported で確定する |
| R305 | `unwritable-prompt` | * | semantic | 印の保存に失敗したときは本人の todo だけを出す（B5）。印・報告の指示は出さず、書けない状態を変更しない |
| R306 | `unwritable-prompt` | http | intended | 「通信削減」（3A 表 2 行目）。03-hook-typescript.md §4 の目標どおり POST /context 1 回にする。本文の session_id・exclude_ids・max_tokens・record_access:false は同じ値を保つ |
| R307 | `unwritable-prompt` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R308 | `unwritable-stop` | * | exact | 状態に書けないときは止めない（IF-02: 永続化できなければ報告を強制しない） |
| R309 | `unwritable-stop` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。何も変えない |
| R310 | `unwritable-start` | * | semantic | 状態に書けなくても接続状況と決まりを出して終了 0。送信を止めているので送信役は起こさない |
| R311 | `unwritable-start` | http | intended | 「通信削減」（3A 表 2 行目）の裏側。03-hook-typescript.md §4 の 1–2 で /projects/suggest と /me の確認を SessionStart に移すので、要求の数と種類が変わる |
| R312 | `unwritable-start` | exit | exact | Hook は終了 0 でホストを続ける（03-hook-typescript.md §3、3A 表 5 行目の「ホストの継続」） |
| R313 | `restore-writable` | * | exact | 止めない。出力も通信も起動もしない |
| R314 | `restore-writable` | state | semantic | 状態の場所（3A 表 1 行目）は state/runtime/v1/ に変わる。書けるように戻した後、前の状態と同じ（3A 表 5 行目「前の状態」） |

### v1 で意図した状態の差（find-locked 以降）

3A の `failures` の `prompt-lock → find-locked → stop-locked → before-unwritable → find-before-unwritable → report-before-unwritable → stop-before-unwritable` を IF-02 のイベントに直した列を、[イベント列](examples/turns.json) の `replay-find-locked-chain` に置いた。legacy と同じく発言の作成時から送信を止める（`skipUsage:true`）。✅ 検証済（3B の [再生の試験](../../../../packages/test/turns-scenarios.test.ts) の `scenario:replay-find-locked-chain`。手順ごとの `latest`・印ごとの status と停止済み・送信待ちの数を `expect.states` で比べ、状態を変えない手順はファイルの中身の一致まで確かめる）。legacy の列は基準データ（`failures.direct.json`）の `state` から読んだ。印は legacy の `<TURN5>`・`<TURN6>` を、v1 では `abcd1234`・`efef1234` とする。

| 手順 | legacy | v1 | 理由（3A 表の語句） |
|---|---|---|---|
| `prompt-lock` | `<TURN5>` を出し、最新の印にする | `abcd1234` を出し、latest にする（open・停止済みでない） | 「状態の場所」だけが違う（意味は同じ） |
| `find-locked` | 検索の POST の後に鍵を取れず、`<TURN5>` を免除にして確定扱い（`.done`、送らない）にし、最新から外す | 通信の前に鍵を取れず、検索 0 回で `CONFLICT`・`LOCK_TIMEOUT`。状態は 1 バイトも変えない（`abcd1234` は open のまま latest） | 「排他の時間切れで印を変更しないこと」 |
| `stop-locked` | 免除済みなので何もしない | 別プロセスが Stop の終わりまで排他を持つので、Stop は鍵を取れず、停止も確定もしない（診断 1 件）。`abcd1234` は open・latest・停止済みでないまま | 「排他の時間切れで印を変更しないこと」 |
| `before-unwritable` | `<TURN6>` を出す。`<TURN5>` は免除済みのまま | `efef1234` を出す。`abcd1234` は報告が無いので確定せず、latest から外すだけ（open のまま残る） | 「排他の時間切れで印を変更しないこと」の続き。前の印の扱い（報告が無ければ最新から外す）は legacy と同じ |
| `find-before-unwritable` | `<TURN6>` に候補 2 件 | `efef1234` に候補 2 件。`abcd1234` は変わらない | 「JSON 応答」。状態の差は上の行から続く `abcd1234` だけ |
| `report-before-unwritable` | `<TURN6>` に use 1 件・unread rest | `efef1234` に同じ報告。`abcd1234` は変わらない | 「JSON 応答」 |
| `stop-before-unwritable` | `<TURN6>` を reported で確定。送信を止めているので送らない | `efef1234` を reported で確定し、送信禁止の印なので送信待ちに入れない（`queued` 0）。latest は null。`abcd1234` は open のまま | 「失敗の保持」。legacy は `<TURN5>` を確定扱いにしたが、v1 は未確定で残す |

後に続く書き込みの失敗と復旧でも、この差は残り続ける。✅ 検証済（同じ試験ファイルの、`replay-find-locked-chain` の続きを流す 2 件の試験）。

- `unwritable-prompt`・`unwritable-stop`: v1 で経路とセッションに書けないときは、前の停止対象を外したと確かめられないので、印も todo も出さず、`/context` も送らない。Stop も止めない。経路は書けてセッションと予約だけに書けないときは、印の保存の失敗として本人の todo だけを出す（B5。legacy の R305 の表示はこちらに当たる）。どちらの場合も `abcd1234`・`efef1234` の記録は変わらない。
- `restore-writable` の後: 状態は書けなくなる前と同じで、Stop も止めない。`abcd1234` は open のまま。
- その後、最後の更新から 24 時間を超えた巡回で、`abcd1234` を `interrupted` で確定する（送信禁止の印なので送らない）。legacy の `<TURN5>` は免除のまま確定扱いで、送る対象にならない。送信を止めない設定なら、v1 は `interrupted`・`matched:[]`・`items:[]` の 1 発言を送り、legacy は送らない。

3C の再生比較は、この表の差だけを認める。ほかの差は不具合として扱う。

## 5. 再生で見つけた予想外の差

計画や設計書から予想した動作と、今の Hook が違った所。基準データは今の動作のまま固めた。IF に響くものは 6 の表にも載せた。

| # | 場面・手順 | 今の動作 | 扱い |
|---|---|---|---|
| U1 | `summary-and-edit` の Stop・PreCompact・SessionEnd（direct と linked の差） | 要約のワーカーは、direct では `<PROJECT>/.claude/hooks/auto-summary-worker.py`、linked では `<GLOBAL>/hooks/auto-summary-worker.py` から起動する。`isac init` は `*.sh` だけをリンクし、`on-auto-summary.sh` は自分の隣にワーカーがあればそれを、無ければ `~/.isac/hooks` のものを使うため。基準データで direct と linked が違うのはこの 3 か所だけで、ほかの場面は同じ（`memory-report-send.sh` は `.sh` なのでリンク経由でもプロジェクトの場所から、`memory-backup.py` はどちらでも `<GLOBAL>/hooks` から起動する） | [詳細設計](03-hook-typescript.md) §5「ISAC 自身の checkout と worktree」の実ファイルとリンクの区別に当たる。起動先が変わってよいので R315–R317 で spawns を semantic にし、引数と回数は同じに保つ。3F で配置ごとに起動先を確かめる |
| U2 | `session-lifecycle` の SessionStart すべて | Memory Service につながり送信を止めていなければ、未送信の報告が無くても毎回送信役（`memory-report-send.sh`）を起こす。残りがあるかは送信役が決める | 詳細設計 §3 の担当表（SessionStart に起動）と合う。v1 でも回数は同じとし semantic |
| U3 | `update-none`、下記の追試 | startup・clear でも、未確定の最新の印（`memory-report/sessions/<sid>`）を消さない。消すのは既出と注入済みだけで、印は次の発言まで最新のまま残る | 6 の B1 |
| U4 | `find-after-resume` | resume の後の新しい印での find は、見出しを出さず「（ほか 2 件は、この会話で前に出した）」とだけ出す。`unread rest` はその既出の ID も覆う | 6 の B2 |
| U5 | `turn-flow` の `prompt-4`〜`find-2` | 「0 件の後に候補」は、同じセッションでは見出しが既出になって確かめられないので、別のセッション（`s2`）で流した。空の find が空報告を書き、候補のある find がそれを消す | IF-02 の表どおり。差ではなく台本の都合 |
| U6 | `send-rejected` | missing の印（`find` を呼ばず止めた後も報告が無い）も、報告の無い `status:"missing"` で送る。reported と missing の 2 発言を 1 要求で送り、断られると両方とも再送しない | 6 の B3 |
| U7 | `update-*` | 更新の確かめ方は 3 通り。`.source_dir` があり、手元の更新の覚え書きが別のコミットなら「Update available」を出し、1 行の要約を隠す。`.source_dir` が無くても、プロジェクトに `bin/isac` と `.git` があれば同じ。どちらも無ければ要約に `unknown` を出す。キャッシュが今のコミットと同じ（最新）の場合は、コミットが前もって決まらないので流していない | 設計書は更新通知の出し分けを書いていない。v1 でも同じ 3 通りを semantic で確かめる |
| U8 | `isac-status-direct`、`prompt-kinds` の `status` | index の `isac status` の発言は、CLI の出力を出して終わる（要求は `bin/isac` の `/health`・`/stats/replay`・`/search` だけ）。summary では CLI の後に通常の注入を続け、`/context` に `isac status` という語で問い合わせる。プロジェクトに `bin/isac` が無いと index は何も出さず送らない。summary は CLI の出力だけを省き、注入を続ける（下記の追試） | 6 の B9 |
| U9 | `auth-summary`・`auth-index` | summary で POST が 401 だと、互換の GET も送って 401 を受け、何も出さず標準エラーにも書かない。index では 401 でも印と案内を出し、次の Stop で止める | GET は R 表で intended（詳細設計 §4 の 4、受け入れ試験 3E で 405 のときだけ）。index の案内は intended（§4 の 5）。6 の B7 |
| U10 | `unwritable-prompt` | `state/memory-report` に書けないと、印の案内を出さないが本人の todo は出す（todo の覚え書きは別の場所なので書ける）。Stop・SessionStart は終了 0 で、書けるように戻すと状態は前と同じ | 6 の B5 |
| U11 | `find-locked` | 印の鍵（`turns/<印>.json.lock`）を取れないと、find は約 2 秒待って「記憶を出せなかった。このまま進めてよい」を出し終了 0。印は確定・送信しない印になり、最新から外れるので、次の Stop は何もしない。鍵のファイルは残る | 6 の B4 |
| U12 | `off-edit`・`off-write` | `/store` の `metadata.user` が `unknown`、`team_id` が空。砂場に git の `user.email` も `USER` も無いため | 砂場の都合。3D で本人の値を入れて確かめる |
| U13 | index のすべての発言 | index は `record_access:false` を送り、`my_todos` だけを出す。`project_decisions` の要確認は summary だけで出す | 詳細設計 §3 の UserPromptSubmit は「両モードで要確認を表示」。R 表で intended。6 の B8 |
| U14 | `old-index` | index で POST が 405（旧版のサーバー）でも、互換 GET に切り替えず、印と案内を出す（todo は出ない） | 6 の B6 |
| U15 | `off-edit`・`off-write` と index・summary の発言 | 編集の保存も発言と同じく、`/store`・`/context` の前に `/health` を 2 回と `/projects/suggest` を送る（プロジェクトの解決と疎通の確認） | 詳細設計 §4 の 1 で減らす。R 表で intended |
| U16 | SessionStart | 送るのは `/health` と `/auto-changes/summary` だけで、`/projects/suggest` は送らない | 詳細設計 §4 の 1 は入力間違いの確認を SessionStart に移す。v1 では SessionStart の要求が増える（R 表で intended） |

### 3A 統合後の追試

✅ 検証済（`05194d0` の製品コード）。2026-12-15 に追試を [再現用の試験](../../../../tests/test_replay_harness.py) に追加した。この PR のルートで次を実行する。`_recheck` が一時台本を作り、試験後に破棄できるようにしている。

```bash
python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py -k recheck
```

`05194d0` の [再生処理](../../../../tests/replay/run_replay.py) に既存の台本から次の手順だけを渡した。direct と linked の両方で結果は同じ。基準データを上書きせず、一時 HOME とスタブを使用した。

- U3 の `startup-again` と `clear` の直前はどちらも Stop 済み。基準データで未確定の印が残るのは `prompt-after-startup` の後の `update-none` 以降。別途 `session-lifecycle` の `startup → prompt-1 → find-1 → SessionStart → stop-1` を再生した。途中の SessionStart を `startup-again / clear / compact / resume` の各手順に替えると、いずれも同じ印が残り、Stop が 1 回止めた。
- U8 の `prompt-kinds` の `status` だけを `ISAC_CONTEXT_MODE=summary` で実行。プロジェクトに `bin/isac` がなくても、`/health` 2 回、`/projects/suggest` と `/context` 各 1 回、注入の出力あり。

次の 2 例は基準データにない追試。上記 14 件に含めた。v1 では [3A の差の表](verification-p03.md#3a今の動作を再生できるようにする) に従い、[イベント列](examples/turns.json) で比較する。

| 追試 | legacy の結果 | v1 で意図した差 |
|---|---|---|
| `prompt-kinds` の `notification` だけを summary で実行（両配置） | `/context` が 1 回、注入あり | 「summary の背景通知を見送ること」。`summary-notification` は通信・注入なし。R104 は index のまま |
| `isac-status-direct` の `status-index` に `isac statuses` と 2 行目の `isac status` を別々に入力（direct） | どちらも CLI を起動 | 「状態表示の完全一致」。`status-prefix` と `status-multiline` は CLI を起動しない |

## 6. 3B の前に反映するもの

以下は 3A で挙げた論点。[各項目への回答と試験例](03-runtime.md#4-3a-の結果を受けた契約案) を [IF-01](interfaces/operations.md)・[IF-02](interfaces/events.md) に反映した。

| # | 反映先 | 今の動作（5 の番号） | 決めること |
|---|---|---|---|
| B1 | IF-02「遷移表」の `session_started` | startup・clear でも未確定の最新の印を消さない（U3） | `session_started` で latest を外すか残すか。残すなら、次の発言までの Stop がその印で止めるかを書く |
| B2 | IF-01「Phase 3 で追加する呼び方」の find の応答、IF-02「表示予算と報告の有無」 | 既出だけが一致したとき、件数を「ほか N 件」で知らせる（U4） | 応答に既出の件数（例 `seen_count`）を入れるか。`report_required:true` だけでは、見出しが 0 件なのに報告が要る理由が AI に伝わらない |
| B3 | IF-02「HTTP への変換」と `examples/turns.json` | missing の印も `status:"missing"`・空の `matched`・`items` で送り、複数の発言を 1 要求にまとめる（U6） | missing・forced・interrupted の送り方の例を足す |
| B4 | IF-01「失敗の契約」と「報告要否の読み方」、IF-02「遷移表」の find 失敗 | 鍵を取れない find は、印を免除にして止めない（U11） | 排他の時間切れ（`CONFLICT`）で印を免除にするか。`error.report_required` を付けるか（今の IF は `CONFLICT` に付けない） |
| B5 | IF-02「遷移表」の `user_message` と「状態の所有者」 | 状態に書けないと印の案内は出さないが todo は出す（U10） | 書けないときに todo を出すか |
| B6 | IF-02「遷移表」の `user_message` | index で 405 でも印と案内を出す（U14） | 旧版のサーバー（405）を「到達不能」に含めるか |
| B7 | IF-02「遷移表」の `user_message` | 401 でも印と案内を出す（U9） | 新しい印を作らない条件（空の発言・index の isac status・マスク失敗・到達不能）に、詳細設計 §4 の 5 の 401 / 403 と本人不明を足す |
| B8 | IF-02「遷移表」の `user_message` | index は要確認を出さない（U13） | 詳細設計 §3 の「両モードで要確認を表示」に合わせ、index の案内に要確認を足す |
| B9 | IF-02「遷移表」の `user_message` | summary の `isac status` は CLI の出力の後に注入を続ける（U8） | summary の `isac status` の扱い（今は index だけを書いている）と、`isac status` を Hook が実行することを書く |

## 7. 基準データの作り直しと差の読み方

[tests/README.md](../../../../tests/README.md) の「再生試験」に書いた。`tests/test_hooks.sh` の最後に `run_replay.py --check` を 1 件として流す。

## 8. 実機で見つけた差

2026-12-14、[3A の実機試験の道具](../../../../scripts/trial-p03a/README.md) で、ログイン済みの Claude Code 2.1.346 を `-p` で動かして見つけたこと（対象コミット `c28d6cc`。組ごとの結果と前提は [受け入れ試験の「3A の実機の記録」](verification-p03.md#3a-の実機の記録2026-12-14)）。managed が unknown なので、どれも参考の扱い。実機の結果は再生（1〜7）の基準データとは分けて扱う。

| # | 見つけたこと | 扱い |
|---|---|---|
| J1 | 信頼していないプロジェクトでは、`-p` が project の `.claude/settings.json` の `permissions.allow` を無視する（標準エラーに件数が出る）。信頼した後は、同じ許可で旧コマンドが通る（同じプロジェクトの前後で確かめた）✅ | todo 01951d9f の原因の有力な説明。Phase 2 の試験プロジェクトが当時信頼されていなかったかは記録が無い ⚠️未確認（[現行の実測](baseline-p03.md#引き継いだ課題)）。3F の実機でも、信頼の有無を組の前提として記録する |
| J2 | PreToolUse の Hook の拒否（`permissionDecision: deny`）は対象を止める。その拒否は最後の result の `permission_denials` に入るが、`{"type":"system","subtype":"permission_denied"}` の通知にはならない ✅ | `permission_denials` だけでは、ホストの拒否と Hook の拒否を見分けられない。見分けるときは通知の有無も見る（道具の判定は今も通知に頼らない） |
| J3 | Hook の入力の `permission_mode` は、UserPromptSubmit と Stop にあり値は起動したモード（acceptEdits / auto）。SessionStart・SessionEnd には無い ✅ | 3C の「発言時と Stop 時に照合する」と合う。SessionStart の時点ではモードを知れない。対話でのモードの切り替えは実機で未確認 ⚠️ |
| J4 | acceptEdits では、許可に無い形（限定の許可 `Bash(isac-memory-report:*)` だけのときの read の `isac-curl`）は、起動する前に拒否された（`-p` では承認できる人がいないので `asyncAgent`）。auto では同じ形が実行された ✅ | 計画の限定の許可での結果で、`isac init` が配る許可（`isac-curl`・`isac-memory-url` を含む）での read は流していない ⚠️未確認。3F では、配布版の許可で 4 操作を流す |
| J5 | 指定と違う形の旧コマンドの起動が、多くの組で 1〜2 回ある（Stop の Hook に促された記憶の報告など） | 指定の書き方の判定には数えない（道具の `other-form-launches`）。3F で書き方を決めるときは、促された後の呼び方も見る |

## 9. 3C・3D の v1 の再生の結果

最初の比較は 3C の時点（2026-12-15）。3A の台本と direct の基準データを、v1 の Claude Adapter（`runHook`）とターン付きの操作（`runTurnCli`）で流して比べた（[packages/test/replay-v1.test.ts](../../../../packages/test/replay-v1.test.ts)。世界は [fixtures/replay-v1.ts](../../../../packages/test/fixtures/replay-v1.ts)、台本の補いは [fixtures/replay-v1-adapt.ts](../../../../packages/test/fixtures/replay-v1-adapt.ts)）。一時の HOME と `ISAC_GLOBAL_DIR`、台本のスタブ規則を返す偽の fetch（ループバックの外に出ない）だけを使い、この時点では台本・基準データ・`expectations.json` は変えていない ✅検証済（3D での変更は下の「3C で比べた数」の後の段落）。

### 3C で比べた数

| class | 比べた行（expectations.json の行） | 比べた項目（手順 × 項目） | 比べ方 |
|---|---|---|---|
| exact | 77 | 132 | v1 の印・参照を基準データの記号に置き換えた後の完全一致 |
| semantic | 78 | 133 | 射影の一致。出力は印の数・停止（どの印で、find か報告か）・本人の todo・注入した記憶の ID（summary は応答の見出しと本文に照らす）・要確認の数・状態表示の有無。HTTP は方法・パス・回数と本文の `session_id`・`exclude_ids`（集合）・`max_tokens`・`record_access`。状態はセッションごとの停止対象・`seen`・`injected`（集合）と、印ごとの確定の区分・停止・候補・合った場面・報告（`unread rest` は残りに展開）。spawns は起動の種類と回数 |
| intended | 79 | 81 | legacy とは比べず、行ごとの v1 側の期待値（`V1_EXPECT`）で確かめる。理由が 3A 表の「v1 で認める差」の語句か find-locked 以降の表を引くことも確かめる（詳細設計の節だけを引くのは、3A 表に当たる語句の無い R268 だけ認める） |

3C では 105 手順のうち 80 を流した。3D では summary-and-edit の 19 手順と送信役の 6 手順を加え、105 手順すべてを流す。台本と基準データは維持し、`expectations.json` は R091・R094・R097 の理由だけを訂正した。

- legacy が index で流した発言・Stop（`ISAC_CONTEXT_MODE` が summary でないもの）には、すべて試した組を補い、v1 でも index で流す（つながらない failures の down-prompt・down-stop、背景の通知・空の発言、isac-status-direct の status-index を含む）。補っていない発言は summary で流す。Hook が決めた mode は製品の `capabilitiesFor` に Hook と同じ入力を渡して記録し、handle を呼んだときの mode と同じことも確かめる。handle を呼ばないのは背景の通知と down-prompt（本人が取れない）だけ。

- 分け方の補正: R006（session-lifecycle の prompt-1 の http）と R327（failures の find-locked の http）は intended のまま、v1 側の値で確かめる。R006 は POST /context の本文（`query`・`max_tokens` 2000・`session_id`・`record_access:false`・`exclude_ids` を送らない）、R327 は HTTP 0 件。R008（find-1 の http）は semantic で、find の要求の `scenes`・`query`・`session_id` を legacy と照らし、次の手順が報告（R011）であることも確かめる。R290（stop-locked）は exact のまま、別プロセスが鍵を持った間の Stop が止めないことを確かめる。
- 状態の差を認めるのは「v1 で意図した状態の差（find-locked 以降）」の表の手順だけ。prompt-lock の印は v1 では open・停止なしのまま残る。
- 状態に書けない間（failures の unwritable-prompt から restore-writable の前まで）は legacy が状態を読めないので、legacy の `seen`・`injected` だけを使い、印と停止対象は v1 の前の手順から変わらないことを確かめる。v1 で書けなくするのは `sessions` と `principals`（予約）で、経路（`routes`）は書ける。legacy の `chmod` との対応は `UNWRITABLE_MAP` の 2 行だけ。
- `steps[].v1` の指示は再現する（R112 の `statusCli:"source-missing"` は受け口が終了 2 で何も出さず、summary に切り替わらない。R287・R290 の `holdSessionLockThrough:"stop-locked"` は別プロセスが v1 の鍵を find の前に取り、Stop の終わりまで持ち、最後に解放を確かめる）。知らない手順・キー・指示・環境変数・ファイルの操作は例外にする。
- 送信を止めた台本（`send_enabled` でない）は `ISAC_SKIP_USAGE_SEND=1` で流し、印はすべて `skipUsage`。turn-flow-skip と failures の stop-before-unwritable（R303）は `send:"skip"` で、usage の起動は 0 回。

### 台本を補ったもの

3A の台本は legacy が読まない項目を省いている。v1 は現在の応答の形を検証して足りなければ `INVALID_RESPONSE` にするので、台本に無い項目だけを補う（値は上書きしない。補う所が無い行は例外にする）。補う前の台本を v1 のクライアントに通すと落ち、補った後は通ることも確かめる。

| 補ったもの | 場所 | 理由 |
|---|---|---|
| 発言と Stop の入力の `permission_mode`（`acceptEdits`）と、試した組の記録 | failures・isac-status-direct・prompt-kinds・session-lifecycle・turn-flow・turn-flow-skip の、legacy が index で流した発言と Stop | v1 は試した組（許可のモード・書き方・入口）に当たるときだけ index にする。3A の台本は入力にモードを持たない |
| find の応答の見出しの `review_flag` | 台本全体と、failures の slow-index-stop・turn-flow の find-2 の find の応答 | v1 の find の応答の行は `review_flag` が要る |
| `/context` の応答の足りない層（空の配列）と、層の行・todo の行の `headline`・`review_flag`（null） | 台本全体と、該当する手順の POST /context | v1 は 4 層と行の `headline`・`review_flag` を要る。todo は消さずに残す（owner の規則は Task 6。owner を送らない 21 の手順でも、台本の todo が出る） |
| 互換 GET の応答の足りない層 | failures の old-summary | 405 の後の互換 GET も 4 層を要る（互換の読み方で `headline`・`review_flag`・`my_todos` は補う） |
| GET /memory の応答の `scope`・`scope_id`・`type`・`revision`・`review_flag`・`deprecated`・`provisional` | turn-flow の台本全体 | v1 の read は記憶の行の全項目を検証する |
| `isac-curl` の read をターン付きの read に置き換える | turn-flow の read | 呼び方の置き換え。v1 の read は印を持つ操作（IF-01） |

### 3D で比べないもの

| 手順・項目 | 理由 |
|---|---|
| isac-status-direct の status-index の stdout・http | 3F（本物の `bin/isac status` の受け口。計画の「範囲と範囲外」の表）。legacy は実際の CLI の出力と通信を出す。v1 は試験用の受け口で流し、状態（R121）・終了値・起動は比べる。status-summary も試験用の受け口で流す |
| SessionStart の stdout・http・exit（自動要約のワーカー内を除く） | 3F（決めること 12: 接続表示・更新通知・/projects/suggest）。送信役・バックアップの起動は 3D。状態と起動（spawns）を比べる |

owner の値は比べない。v1 は API キーで本人を決める（Task 6 の owner の規則）ので、送る値が legacy と同じとは限らないため。ヘッダーも比べない（基準データの `http` がヘッダーを記録しておらず、API キーの有無は試験の環境で決まるため）。

### 再生で見つけた差

| 手順・項目 | legacy | v1 | 扱い |
|---|---|---|---|
| turn-flow の prompt-5 の spawns（行は R184。`*` の semantic） | 起動なし | usage を 1 回 | legacy の `on-prompt.sh` は、後から来た報告を発言の始めに確定しても送信役を起こさず、次の Stop・SessionStart で送る。v1 は確定して送信待ちに入った印があればどのイベントでも起こす（受け入れ試験の「`Effect.enqueue`」）。**意図した差として承認（Astra 2026-12-16、PR #210 のレビュー）**。送信待ちになった時点で起こす IF-02 の `Effect.enqueue` に合い、早く起こしても送るのは確定済みの報告だけ。試験の比較条件（`ACCEPTED_DIFFS`）は、この手順の spawns だけを legacy `[]`・v1 `["usage"]` に固定し、ほかの値は、legacy と同じ（起動なし）でも落とす。この手順のほかの項目は今までどおり legacy と比べる。送信の対象でない印なら起動は 0 回 ✅検証済（`replay-v1-accepted-diffs`・`-exact`・`-skip`） |
| failures の unwritable-start の spawns（行は R310。`*` の semantic） | 起動なし | usage を 1 回 | 送信禁止（`ISAC_SKIP_USAGE_SEND=1`）でも v1 は SessionStart で手元の巡回と予約の掃除のために送信役を起こす。送信役の通信が 0 件であることは別の試験で確かめる。**意図した差として承認（2026-12-17、Astra 確認・利用者承認）**。状態の比較は維持する。 |

`ACCEPTED_DIFFS` は R184・R310 の spawns の 2 件だけ。両方とも legacy が起動なし、v1 が usage を 1 回だけ起動したときに限り通す。旧版での起動、新版での起動なし・二重起動・別種の起動は失敗にする。

`expectations.json` の R310 の理由（4 節の表も同じ）の「送信を止めているので送信役は起こさない」は、legacy の動きの説明。v1 はこの手順で、巡回のために usage を 1 回起こす（上の表の承認した差）。

再生の途中でエラーがあった手順は、比べ方や承認した差にかかわらず、比べる項目をすべて失敗にする（`43f7562`）。

summary の記憶は、v1 では見出しと本文を同じ行に出す（見出しが無ければ本文だけ）。3A の台本の `/context` の行には見出しが無いので、見出しを足した変種でも流し、見出しを落とした出力が比較で落ちることを確かめた ✅検証済。
