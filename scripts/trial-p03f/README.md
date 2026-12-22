# Phase 3F の限定試行

人が操作する実機用の手順。Claude の起動・ログイン・信頼の設定・権限モードの切り替えは自動試験に含めない。実機の承認結果は未確認。普段のプロジェクトやチームの記憶を使わず、合成の発言だけを使う。Claude 自体はサービスに接続し、会話履歴が残りうる。記憶の通信先だけをループバックに限定する。

## 準備

Bash、Node 24 以上、Python 3.11 以上、Git、jq、試行用 Claude Code を用意する。リポジトリのルートから、普段の接続設定を外した専用シェルで実行する。TMPDIR は親にプロジェクト設定がない場所を選ぶ。setup は実パスの上位に .git、.claude、CLAUDE.md、.isac.yaml などがあれば中止し、専用の project で Git を初期化する。

```bash
unset MEMORY_SERVICE_URL ISAC_MEMORY_API_KEY ISAC_V1_TRIAL_PROFILE ISAC_RUNTIME ISAC_SKIP_USAGE_SEND
(cd packages && npm ci && npm run build)
trial=$(TMPDIR=/tmp bash scripts/trial-p03f/setup.sh) || exit 1
printf '%s\n' "$trial"
"$trial/setup.sh" --serve &
server=$!
```

設定済み URL は `http://127.0.0.1:1` からポート 65535 までの表記だけを受け付け、それ以外は起動前に終了 1。環境変数のポートは使わない。試行ごとに空きポートを取る 3A のスタブを使う。`$trial/url` ができてから進む。再開まで同じサーバーを保つ。サーバーが止まったらその試行も止める。

`$trial/home/.isac` に配布版を置く。試験専用の印の発行器は `$trial/seed-turn.mjs` にだけ束ねる。試行中は一時 HOME を使い、設定元を project に限る。[3A の設定条件](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md#3a-の実機試験で使う設定)からの変更点は、Claude 本体も Hook と同じ一時 HOME を使い、その信頼状態を照合すること。本人の設定や認証ファイルをコピーしない。起動時は試行の配布入口と旧コマンドを PATH の先頭に置く。外部認証情報、XDG 設定、プロキシ、送信停止などは引き継がない。管理設定は有効なまま。プロキシ必須など、この条件で利用できない環境は未確認とする。起動前に専用プロジェクトと入口を点検し、初回は次の対話起動で人がログインと `$trial/project` の信頼を判断する。承認の待ちがあれば記録し、表示される「試行の記憶を調べ…」は後の通常試行用の例なので、初回は貼り付けず発言せずに終了する。

```bash
"$trial/run-claude.sh" --mode acceptEdits --entry path --permission none --style pipe
```

## 試行サーバーだけを更新する場合

試行用の `/usage/report` は、要求の各発言に対して `session_id` と `turn` の組と `accepted` を返す。以前の受け口は `session_id` を返さないため、HTTP が成功しても送信役が `HELD` と判定し、報告が `queued` のまま残る。送信先は発行時の URL に固定される。

1. 試行を中断し、Claude と送信役の終了を確認する。元の専用シェルで `old_url=$(<"$trial/url")` を控え、`http://127.0.0.1:ポート番号` であることと、`$server` がこの受け口の PID であることを確認する。
2. `kill "$server"`、`wait "$server"` の順で停止し、`$trial/url` が消えたことを確認する。残っていれば中止し、手で削除しない。
3. 修正済みリポジトリのルートから `cp scripts/trial-p03f/setup.sh tests/replay/stub_server.py "$trial/"` でこの 2 ファイルだけを更新する。初期配置はやり直さない。
4. `"$trial/setup.sh" --serve "${old_url##*:}" &` で起動し、直後に `server=$!` とする。引数は 1〜65535 の先頭ゼロなしの十進数で、127.0.0.1 だけで待ち受ける。使用中なら失敗する。プロセスが動作し、再作成された `$trial/url` が元と完全に一致するまでは再開しない。別ポートに切り替えない。
5. 次の SessionStart で送信役が再送した後、対象の報告が `sent` になったことを確認する。同じセッションにほかの未確定・未送信がなければ目印も消える。HTTP 件数だけで判定せず、記録には分類と件数だけを残す。

## 事前確認

確認記録を置かず、次の組を一つずつ試す。対話では表示された合成の指示を貼り付ける。非対話は末尾に `-p` を付け、指示を標準入力で渡す。承認を求められたらその場で記録し、許可を広げて続けない。

```bash
"$trial/run-claude.sh" --mode acceptEdits --entry path --permission limited --style pipe --probe
```

- 対話と非対話でそれぞれ `--mode acceptEdits|auto`、`--entry path|absolute`、`--permission none|limited`、`--style pipe|heredoc` を組み合わせる。同時に起動しない。
- 毎回、専用の `project/.claude/settings.json` だけを作り直す。none は allow なし。limited は選んだ入口の `memory --json --session * --agent claude-code` だけを対象にする。絶対パスは案内と同じ単一引用符で囲み、内部の引用符をエスケープする。規則の特殊文字を含むパスは拒否する。heredoc は末尾の `<<'EOF'` と本文のワイルドカード、終端の EOF まで指定する。pipe の printf、実体確認、ほかのコマンドに許可を足さない。引用や複数行の規則が実際に照合されるかは未確認。通らない場合はその組を対象外にする。標準入力の操作名を Bash の規則では絞れない。配布版が find・read・report・none を検査する。広い Bash 許可や承認の回避は使わない。
- 事前確認用の 2 会話に印を発行し、一方で find → read → report、他方で none を行う。案内には頼らない。Bash ツールの `command -v isac` とそのリンク先を人が確認し、Hook の `$trial/home/.isac/bin/isac` と比較する。絶対パス指定ではその実体も確認する。
- 非対話の `--probe -p` は stream-json をメモリ内で照合し、固定の分類だけを表示する。`path match` は Bash の実体が配布入口と一致、`denials 0` は最終結果に拒否なし。拒否は操作と理由の区分（例 `read denied asyncAgent`）だけを表示する。実行指示との不一致、結果の欠落、unknown、mismatch、拒否、異常終了があれば未確認とする。4 操作の ok も照合する。文字列または text ブロック配列に、操作名が一致する v1 の成功 JSON 1 行と、その前後どちらかに同じ操作の成功診断が最大 1 行ある場合だけ ok とする。実際の Claude が標準出力と標準エラーをどうまとめるかは未確認。拒否は同じ ID を 1 件とし、ID が欠けた場合は件数を unknown とする。生出力や標準エラーは保存しない。
- 人が操作ごとに `$trial/events.jsonl` に `{"op":"read","result":"denied"}` の形式で追記する。op は startup と 4 操作、result は pending（承認待ち）・denied（拒否）・ok（成功）。発言、本文、キー、Claude の生出力は書かない。非対話で特定できないものは未確認とする。

```bash
python3 scripts/trial-p03f/summarize.py "$trial"
```

操作別の観察数と送信先別の HTTP 件数は累計。組ごとの前後差を取る。発行時の本人・context の確認も含む。find は /context/demo/find、read は /memory/m1 を確認する。report と none は手元の状態で確かめ、HTTP 件数から成功を推測しない。事前確認の印には対応する Stop が来ないため、未確定のまま残りうる。送信の確認には別の新規会話を使う。別の組に進む前に集計と雛形を控える。

## 確認後の新規起動と再開

事前確認が更新する `$trial/trial-record.example.json` は原稿。4 操作がすべて承認なしで成功し、実体も一致した組だけを人が選ぶ。両方通れば PATH と pipe を優先する。操作ごとに確認した styles を書く。name は起動条件ごとに一意にし、claudeVersion は会話記録の版、managed は管理設定の適用有無、trusted は本人が確認した場合だけ true、confirmedAt は ISO 8601 で記入する。その他の欄も実測と照らす。原稿をそのまま有効にしない。全組の事前確認終了後、人が `$trial/home/.isac/state/runtime/trial-record.json` に確認済みの profiles だけを 0600 で配置する。

```bash
ISAC_V1_TRIAL_PROFILE=確認した名前 "$trial/run-claude.sh" --mode acceptEdits --entry path --permission limited --style pipe
```

実際に確認した引数で新規に始める。通常起動の案内は記録の entry と操作別 styles に従う。引数だけで記録の書式は変わらない。案内から検索・読み取り・報告または none と Stop の確定を確認し、同じ起動に `--resume 会話ID` を足して再開する。未確認なら名前を付けず summary のままにする。新規だけ戻す場合は `ISAC_RUNTIME=legacy` を付ける。

## 中止と終了

実サービスへの要求、秘密や本文の記録、同じ発言での再停止、停止中の送信、異なる版の印の送信、使用中の版の消失、従来の経路の変化に気づいたら直ちに中止する。広い許可が必要な環境は対象外。専用シェルで `export ISAC_GLOBAL_DIR="$trial/home/.isac"` を指定してから [非常停止と復帰](../../README.md#v1-の非常停止と復帰) を使う。停止中も `"$trial/home/.isac/bin/isac" runtime status` で確認できる。調査中は状態を保全する。最後に Claude と送信役が終了したことを確認し、`kill "$server"; wait "$server"` で受け口を止め、試行の環境変数を外す。不要になった一時ディレクトリだけを人が確認して片付ける。

## 初回と次回の比較、Step 6・9 の任意観測

既定は無効。合成の会話だけを使い、同時に複数の会話を開かない。既存の隔離試行では Claude と Hook の終了を待ち、専用シェルで `$trial` がその試行の実ディレクトリで、コピー先にリンクがないことを確認する。リポジトリのルートから次の 2 ファイルだけ更新する。新しい setup ではコピー済み。受け口・配置・確認記録は変更しない。

```bash
cp scripts/trial-p03f/observe.py scripts/trial-p03f/hook-entry.sh "$trial/"
```

有効にするには、専用ファイルを新規作成する。既存なら上書きせず中止する。所有者が自分で 0600、リンク数 1 の通常ファイルだけを使う。

```bash
(umask 077 && set -C && : > "$trial/observe.jsonl")
```

確認済みの組で新規起動し、同じ合成発言を 2 回、それぞれ Stop まで進める。終了後に `cat "$trial/observe.jsonl"` で完了順に読む。会話や印の識別子は残さないので、初回・次回は UserPromptSubmit の行順で区別する。Stop が複数あれば各行の block を確認する。別の組や再開はファイルを分ける。解除は Claude と Hook の終了後、未使用の名前へ `mv -n "$trial/observe.jsonl" "$trial/observed-1.jsonl"` とし、元の名前が消えたことを確かめる。

- UserPromptSubmit と Stop の version は子の標準入力を閉じる直前、versionAfter は子の終了後。試行 HOME の .claude/projects 直下で専用 project の絶対パスの英数字以外をハイフンにしたディレクトリと、入力の session_id に対応する jsonl だけを対象とする。末尾から空行を飛ばし、最初に version を持つ行を見る。missingPath はパスなし、missing はファイルや版の値なし、absent は版の行なし、invalid は解析不能、unsafe はパス不一致・リンク・読取拒否など、large は 1 MiB 超。取得できたときは指定名の一意な確認記録と比較し、match・different・unknown（比較先なし）に分ける。modePresent は permission_mode が文字列か、mode は同じ比較。index は v1 の印付き案内、block は Stop の停止指示の有無。
- Step 6 は各経路の新規会話で `isac status` を入力し、状態表示を含む標準出力全体の先頭・末尾の連続 LF 数（leadingLF・trailingLF）を比較する。要求の件数と表示内容の一致は別途確認する。
- Step 9 の Edit・Write は response が応答型、successFalse・isError が各失敗フラグ。文字列も failed に含む。Hook が来なかった操作は判定できない。
- shownUs は案内の最終バイトを中継した直後から、子の終了を待って同じ会話・参照・印の shown が true と確認できるまでの単調時計の経過マイクロ秒（小数切り捨て）。終了待ち・スケジューリング・読取時間を含み、転送前に記録済みの可能性もある。内部の書込所要時間やその上下限には使えない。確認できないときは省略する。
- 中継先の標準出力が閉じた場合（EPIPE）も、子の出力は最後まで読み、終了値を引き継ぐ。子は中継への書き込みに成功して shown を記録することがある。呼び手への転送に失敗した行では index・shown・shownUs など出力の判定項目を省く。
- 入出力の観測用コピーと各読取対象はそれぞれ 1 MiB まで。超過・中断・読取失敗では項目や行が欠けうる。観測用プロセスの起動と読み取りで本体の読み込み時刻も変わる。観測は本体の照合結果や初回の原因の証明にはならない。無効時にも再現性を確かめる。
