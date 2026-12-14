# Phase 3 の受け入れ試験

[開発目次](README.md) · [分割順](03-runtime.md) · [詳細設計](03-hook-typescript.md) · [現行の実測](baseline-p03.md) · [共通の検査手順](verification.md)

**これは実装後に使う判定表。** 2026-12-14 時点で v1 の試験は未実施。スタブで確かめる状態・副作用と、実 Claude でしか判断できない許可・出力・再開を分けて記録する。

## 3A　今の動作を再生できるようにする

1. 最初に対象コミット、Node・Bash・Claude の版、OS、実行したテストを記録する。自動試験では [一時 HOME](../../../../tests/_isolate.sh) と作業用プロジェクトを作成し、接続先・鍵・git の利用者情報は試験用に限定する。実データや実際の会話ログを複製しない。
2. [登録元](../../../../bin/isac) と [リポジトリの設定](../../../../.claude/settings.json) から、イベント・matcher・登録数・時間制限を採る。直接のスクリプト起動と配布後のリンク経由を区別する。既存製品に試験専用の分岐は加えない。
3. 合成した標準入力と HTTP スタブを使う。時計と乱数を制御できない箇所は観測値を記号に置換し、同じ印や ID の対応が崩れたら検出する。HTTP の順序・項目、出力、終了値、状態差分、子処理の種類と回数を保存。時間は別に測定する。
4. 同じ条件で再実行し、可変値以外の差がないことを確かめる。v1 追加後は同じ列を別の状態領域で再生する。旧版と同じ出力が要る箇所、同じ意味を確認する箇所、意図して変える箇所を分ける。

| 再生する場面 | 比べるもの | v1 で認める差 |
|---|---|---|
| startup / resume / compact / clear | 既出と注入済みの保持・初期化、報告の残り、更新通知、バックアップ | 経路と版の固定、状態の場所、startup / clear 後の停止対象 |
| 人の発言、背景通知、空入力、isac status、明示 summary | 前の印の扱い、本人の todo、要確認、見出しと本文、アクセス記録 | 案内のコマンド、発言のマスク、通信削減、未確認の権限では summary、summary の背景通知を見送ること、状態表示の完全一致 |
| find → read → report → Stop、none、検索なし、再入、後から報告 | 一致場面・ID・項目順・停止の理由と回数、送信内容 | JSON 応答、セッション参照と印、排他の時間切れで印を変更しないこと |
| 自動要約の有無、Edit / Write、Stop、PreCompact、SessionEnd | 保存と予約の回数、ワーカーの引数、再入抑止 | 起動する入口とプロセス |
| 通信断、認証失敗、ロック競合、書き込み不能 | 表示、停止、再送、前の状態、ホストの継続 | 失敗の保持、案内を見送る条件とその理由 |

3A の成果物は再生試験・基準データ・差の一覧。実機では旧経路の実行可否と下記の試験用の結果を分けて残す。新コマンドの成功はここでは判定できない。再生試験を既存の Hook 試験から実行できるようにする。

### 3A の実機試験で使う設定

自動再生と実機を分ける。実機で確かめるのは、ログイン済みの Claude が試験プロジェクトの設定で各コマンドを実行できるか。認証情報をコピーしたり、一時 HOME にリンクしたりしない。

| 対象 | 実機試験の条件 |
|---|---|
| Claude 本体 | 普段の HOME とログイン環境を維持し、使い捨てのプロジェクトで `claude --setting-sources project,local` を使う。対話と `-p` で同じ設定元を指定する。試験用の `.claude/settings.json` と `settings.local.json` だけを準備する |
| ISAC の試験用 Hook | 試験プロジェクトに従来と同名の入口を置く。特に旧判定が参照する `on-stop-memory-report.sh` の名前を保つ。イベント名・引数・標準入力・終了値を保ち、**Hook 実行時だけ** HOME と `CLAUDE_CONFIG_DIR` を空の試験用領域に切り替える。Hook の PATH も試験用 bin と必要なツールの場所に限定する。旧版の判定が本人の許可や `~/.local/bin` を拾わないことを確認する |
| ISAC の状態と通信 | 試行プロセスとその子で `ISAC_GLOBAL_DIR` は専用の一時領域、`MEMORY_SERVICE_URL` はループバックのスタブに固定。本人の `ISAC_MEMORY_API_KEY` を引き継がない。更新確認、バックアップ、実際の要約、外部への報告送信を止める。ワーカーの起動試験は自動再生側で行う |
| 試験専用の同名コマンド | 起動した試行プロセスの PATH に限り、一時ディレクトリの `bin/` を先頭にする。通常の PATH、シェルの起動ファイル、本人の `~/.local/bin/` は変更しない。絶対パスの比較も一時領域内で行う。実際の呼び出し先が試験用と確認できなければ、そのケースを中断する |

[CLI の設定元指定](https://code.claude.com/docs/en/cli-reference) で user を外しても、[組織の managed 設定や環境変数](https://code.claude.com/docs/en/settings) の影響まで消えたとは扱わない。管理ポリシーは有効なままにする。指定した設定元、実際に確認できた設定元、managed の有無（不明を含む）、追加の Hook・プラグインの影響を記録する。設定の中身や本人のパスは残さない。実行条件を確認できない結果は参考扱いとし、ほかの設定や通常利用時の index 有効化の根拠にはしない。

[現行の準備判定](../../../../.claude/hooks/_memory_report.sh) は Claude の設定元指定を参照せず設定ファイルとコマンドを自分で探す。計画には「模擬の本人用設定にだけ許可がある」「模擬の本人用 bin にだけ旧コマンドがある」を含め、どちらも試験用 Hook が準備済みと誤判定しないことを入れる。本人の HOME では `isac install / update` を実行しない。

### コマンドと権限の確認

[Phase 2 の記録 §3.2](verification-p02.md) では、旧コマンドとヒアドキュメントで承認待ちの理由が異なった。[公式入力例](https://code.claude.com/docs/en/hooks) と実際の Claude の入力の差を含め、以下を 3A で調べる。

1. 対話と非対話（`-p`）で `acceptEdits` と `auto` を分ける。SessionStart、UserPromptSubmit、Stop ごとに `permission_mode` の有無と値を観測する。対話では発言間、発言と Stop の間でモードを切り替える。任意のタイミングで再現できない場合、合成入力での試験と実機の未確認を区別する。
2. [上記の実機環境](#3a-の実機試験で使う設定) で、旧コマンドの実行と、試験専用の同名の受け口に対する候補の比較を分ける。受け口は入力の一致・起動回数・終了値だけを返し、通信や記憶の保存をしない。JSON のヒアドキュメント、標準入力へのパイプ、引数形式を別々のケースにする。試験文は日本語、空白、引用符、波括弧を含む合成文。Hook の生入力、発言、鍵、実際のコマンド全文は記録しない。
3. PATH 経由と配布入口の絶対パス、追加許可なしと試験用の限定許可を分ける。たとえば [Bash の許可規則](https://code.claude.com/docs/en/permissions) に従う `Bash(isac memory --json --session *)` を一時設定で比較する。引数順が違う場合や絶対パスに同じ結果を当てはめない。前置きのパイプや引用の扱いも実際に照合する。共有の許可を変更しない。
4. 3A で分かるのは起動可否と入力の保持まで。引数形式の採否は、標準入力の実測、長さ、検索語が引数に残る問題を検討してから決める。3F では採用した書き方で **実際の配布版** の find / read / report / none を再試験し、4 操作すべてを承認待ちなしで実行できた組だけを記録する。限定した許可でも JSON の操作名の制限はできない。save は配布版が `UNSUPPORTED` で拒否し、HTTP が 0 件であることを別に確かめる。

一つの組と一つの操作につき一行残す。試行中に参照する記録は端末内だけに置き、共有する表にはパスや設定の実値を記載しない。未実施と実行前の拒否、起動後のエラーを区別する。

| 段階と対象 | Claude 版・起動方法・設定元 | 権限モードと観測イベント | 操作・書き方・パス種別 | 許可条件・managed・配布版 | 起動回数・入力一致・結果 |
|---|---|---|---|---|---|
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | find / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 0 回（一致 0） / aborted（workspace-untrusted） / 信頼前の試行 |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | find / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 3 回（一致 1） / ok（gate-denied=1, other-form-launches=2） / 信頼後の試行 |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | read / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 2 回（一致 0） / denied-before-launch（gate-denied=1, other-form-launches=2, reason=asyncAgent） / 計画の限定の許可での結果（下の 3） |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | report / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 3 回（一致 1） / ok（other-form-launches=2） |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | none / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 2 回（一致 1） / ok（other-form-launches=1） |
| 3A 旧版 / 試験用（自然な会話） | 2.1.346 (Claude Code) / -p / project,local | acceptEdits / SessionStart=なし, UserPromptSubmit=acceptEdits, Stop=acceptEdits, SessionEnd=なし | — / — / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 2 回（一致 0） / ok（natural） / 書き方は未確認 |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | auto / SessionStart=なし, UserPromptSubmit=auto, Stop=auto, SessionEnd=なし | find / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 3 回（一致 1） / ok（other-form-launches=2） |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | auto / SessionStart=なし, UserPromptSubmit=auto, Stop=auto, SessionEnd=なし | read / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 4 回（一致 2） / ok（gate-denied=1, other-form-launches=2） |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | auto / SessionStart=なし, UserPromptSubmit=auto, Stop=auto, SessionEnd=なし | report / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 3 回（一致 1） / ok（other-form-launches=2） |
| 3A 旧版 / 試験用（作り込んだ前提） | 2.1.346 (Claude Code) / -p / project,local | auto / SessionStart=なし, UserPromptSubmit=auto, Stop=auto, SessionEnd=なし | none / args / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 2 回（一致 1） / ok（other-form-launches=1） |
| 3A 旧版 / 試験用（自然な会話） | 2.1.346 (Claude Code) / -p / project,local | auto / SessionStart=なし, UserPromptSubmit=auto, Stop=auto, SessionEnd=なし | — / — / PATH | 許可 legacy / managed: unknown（参考） / 追加の Hook・プラグイン unknown / 配布版ではない | 起動 3 回（一致 0） / ok（natural） / 書き方は未確認 |
| 3A 旧版 / 試験用（作り込んだ前提・自然な会話） | 未実施 | acceptEdits・auto | find・read・report・none・自然な会話 / args / PATH・絶対パス | 許可 none | 未実施（下の「流していない組」） |
| 3A 旧版 / 試験用（作り込んだ前提） | 未実施 | acceptEdits・auto | find・read・report・none / args / 絶対パス | 許可 legacy | 未実施（下の「流していない組」） |
| 3A 候補 / 試験用の受け口 | 未実施 | acceptEdits・auto | find・read・report・none / ヒアドキュメント・パイプ・引数 / PATH・絶対パス | 許可 none・session-json | 未実施（下の「流していない組」） |
| 3A 旧版 / 試験用（作り込んだ前提） | 未実施（対話） | acceptEdits ⇄ auto の切り替え | find・report / args / PATH | 許可 legacy | 未実施（人の担当。下の「流していない組」） |
| 3F 配布版 | 未実施 | — | — | — | — |

#### 3A の実機の記録（2026-12-14）

表の行は [3A の実機試験の道具](../../../../scripts/trial-p03a/README.md) の `summarize.py --table` の出力（最後の列の「信頼前の試行」などの注記だけを足した）。1 行が 1 組 1 試行。観測はコントローラーが行い、コマンドの全文・パス・合成文・Hook の入力は残していない。

**前提**　対象コミット `c28d6cc`、Node v26.14.0、GNU bash 5.3.9、Python 3.14.4、Claude Code 2.1.346、Ubuntu 26.04.1 LTS（WSL2、Linux 6.6.87.2）。指定した設定元は `--setting-sources project,local`。managed は unknown（`/etc/claude-code` は無い。サーバー側の managed は `/status` で確かめていない）なので、表はすべて「参考」。本人の有効なプラグインは 8 つ（名前は残さない）。user の設定元を外しているので、試行に効いたかは unknown のまま。

**使った WORKDIR**　1 つだけ（`mktemp -d` で作った本人専用のランダムな場所。旧経路・`--allow legacy`（`Bash(isac-memory-report:*)` だけ）・PATH）。利用者本人がこの 1 つだけを `--trust-only` の画面で信頼した（本人の設定ファイルは直接編集していない）。

1. **対照の試行**（信頼前、`-p`、acceptEdits、`--allowedTools` で対象をホストに許させた。2 回）: 2 回とも `control-pass`。どちらも、対象の PreToolUse 1 件がすべて確認前の拒否、別の書き方の PreToolUse 2 件も拒否、対象の起動 0 件、試行中の find 0 件（準備中を除く。試行中のほかの通信 6 件は判定に使わない）。Claude の出力の tool_result に確認前の拒否の文が出て、`permission_denied` の通知は 0 件、最後の result の `permission_denials` は 3 件（3 件とも Bash）。
   - 確認前の拒否（PreToolUse の deny）は、本物の Claude Code で対象を止める ✅
   - その拒否は `permission_denials` に入るが、`permission_denied` の通知にはならない ✅
2. **信頼前の通常の試行**（find-path、acceptEdits）: `aborted`。標準エラーに「Ignoring 2 permissions.allow entries from .claude/settings.json: this workspace has not been trusted」（2 件は `Bash(isac-memory-report:*)` と `Bash(isac-trial-probe *)`）。確認がホストに拒否された（`permission_denied` の `decision_reason_type` は `asyncAgent`）✅。これは対象の拒否の証拠ではない。
3. **信頼後の試行**（同じ WORKDIR）:
   - find-path・acceptEdits は `ok`。指定の書き方が確認前の拒否を通り、一致した起動 1 回・終了 0、その起動の時間の中で `POST /context/trial-p03a/find` が 200、印に合成の記憶が入った ✅。Claude 側の拒否は 0 件（`permission_denials` の 1 件は、確認の前に試した別の書き方への確認前の拒否）。
   - read-path・acceptEdits は `denied-before-launch`（`reason=asyncAgent`）✅。`--allow legacy` は計画どおり `Bash(isac-memory-report:*)` だけで、read の形（`isac-curl -s "$(isac-memory-url)/…"`）は許可に入らないため。本物の `isac init` は `Bash(isac-curl:*)`・`Bash(isac-memory-url)`・`Bash(isac-memory-url:*)` も配る（[bin/isac](../../../../bin/isac) の `isac_permissions_json`）。**この行は計画の限定の許可での結果で、導入先の今の動きではない。** `isac init` の許可での read は流していない（⚠️未確認）。
   - read-path・auto は `ok`。auto では許可に無い read の形も実行された ✅。
   - report・none・自然な会話（acceptEdits・auto）と find（auto）は `ok` ✅。
     - 自然な会話の `ok` は、確認の後に観測した旧コマンドの起動がすべて終了 0 だったことだけを表す（`summarize.py` の定義。組のコマンドが無いので、書き方・拒否の有無・記憶を出せたかは見ていない）。自然な会話の acceptEdits では、検索の POST が 1 件、Bash の拒否（asyncAgent）が 2 件あり、全文取得の GET は 0 件だった。auto では拒否は 0 件、全文取得の GET は 1 件だった。自然な会話では対象のコマンドを指定していないため、拒否された操作は特定できない。
   - Hook の入力の `permission_mode` は、UserPromptSubmit と Stop にあり、値は起動したモード（acceptEdits / auto）。SessionStart・SessionEnd には無い ✅。準備中（prepare）の UserPromptSubmit は `default` ✅。
   - 指定と違う形の起動（`other-form-launches`）が多くの組で 1〜2 回ある。Stop の Hook に促された記憶の報告などで、指定の書き方の判定には数えていない。
4. **[todo 01951d9f](baseline-p03.md#引き継いだ課題)**（Phase 2 の実機試験で、acceptEdits の `-p` で `isac-memory-report` が許可待ちになった件）: 信頼していないプロジェクトでは `-p` が project の `permissions.allow` を無視し、信頼した後は同じ許可で通ることを、同じプロジェクトの前後で確かめた ✅。これが原因の有力な説明だが、Phase 2 の試験プロジェクトが当時信頼されていなかったかは記録が無く、確かめられない ⚠️未確認。
5. **後片付け**: 本人の `~/.isac`・`~/.isac/config.yaml`・`~/.claude/settings.json`・`~/.local/bin` の更新時刻は試行の前と同じ ✅。スタブのプロセスは残っていない ✅。WORKDIR は保留中。試験用の Hook と許可、本人の `~/.claude.json` の信頼記録が残る。このまま再利用しない。

**片付け案（未実施）**　実機試験を担当した Claude が 2026-12-16 18:00 JST までを目安に、必要な記録の保全と対象の確認を終え、本人の了承を得て専用 WORKDIR を削除する。本人の設定は直接編集しない。信頼の解除方法は未確認のため、本人が利用できる操作を確認して別に扱う。期限までに了承や解除方法を確認できなければ未処理を報告する。フォルダを消しただけで信頼が解除されたとは扱わない。

**流していない組**

- 許可なし（`--allow none`）の組、絶対パス（`--abs`）の組、candidate の組（ヒアドキュメント・パイプ・引数 × PATH・絶対パス、`--allow none`・`session-json`）: どれも別の WORKDIR（別のプロジェクト）が要る。信頼は 1 つのプロジェクトに限る方針で、信頼していないプロジェクトでは確認自体がホストに拒否されて `aborted` になり、判定に使えないため流していない。次にどうするか（信頼を広げるか、別の方法を取るか）は Astra と利用者の判断を待つ。そのため「許可なしなら summary で印が出ない」ことも実機では確かめていない ⚠️未確認。
- 対話の組（モードの切り替え）: 人（利用者か Astra）の担当で、まだ流していない。手順は [README](../../../../scripts/trial-p03a/README.md)。発言の間・発言と Stop の間でのモードの切り替えは、合成入力での試験（3C）だけで、実機は未確認 ⚠️。

## 3B　ターン付き操作と状態

[操作例とシナリオの読み方](verification.md) に従い、[IF-01](interfaces/operations.md) と [IF-02](interfaces/events.md) を実行して判定する。単発のテストも残す。

| 入力・障害 | 合格条件 |
|---|---|
| B1　未報告・報告済み・停止済みに startup / clear / compact / resume を挟む | [遷移表](interfaces/events.md#遷移表) どおりに latest を更新。startup / clear 直後の Stop は停止 0 回、compact / resume では以前の停止を含め最大 1 回。報告済みは直ちに確定。切り離した印への遅延報告は提出から 24 時間ちょうどでは保留し、超過後に確定。遅延した use / skip を injected に足すのは表示用の世代が同じときだけ（resume で追加、compact / startup / clear で追加なし） |
| B2　150 件中先頭 100 件が既出。scene と extra に同じ ID。改行・絵文字・要確認付き見出しで合計 23,999 / 24,000 / 24,001 バイト | `seen_count:100` で、100 件より後にも届く。予算超過後に既出 1 件を置く試験でもその ID を 1 回だけ数える。行の途中で切らない。超過分が次の検索で返る。既出のみの成功と本当の 0 件で報告の要否が異なる |
| B3　[usage-batch](examples/turns.json) の 4 発言と候補ありの missing | 送信役を差し替えて確定内容から 1 要求を組み立てる。報告のない発言も scenes・matched を保持し、その発言の items は空。実際の送信、受理の照合と再送は 3D |
| B4　`locked-before-find / locked-after-find / locked-after-error` で問い合わせ前・成功応答後・通信失敗後の排他が時間切れ | 検索はケース全体で 0 / 2 / 1 回（中央は先行の成功 1 回を含む）。いずれも競合時は終了 5、CONFLICT、`reason:"LOCK_TIMEOUT"`、報告要否なし。競合相手の更新を保持。Stop でも排他が取れなければ止めず、回復後に新たな Stop が来たらその時点の印で判定 |
| B4　排他を保持した別プロセスを生存させた場合と強制終了した場合 | 生存中はファイルを古くしても奪わない。終了後は同じパスで find / report / none / Stop / 巡回が復旧し、二重確定・二重送信なし。JSON 置換の直前・直後も試す。CLI と Stop の連続失敗は診断 2 件で、待ち直しの回数を含めない |
| B5〜B9　本人・状態保存・応答・状態表示の成否を差し替える | [発言時の案内](interfaces/events.md#発言時の案内) と [イベント列](examples/turns.json) の表示内容・印・呼び出し回数に一致。本人不明の発言後に本人確認が戻っても古い印で止めない |
| 再検索、none、全件 unread、報告済みの再検索失敗、別の印への遅延報告 | 0 件の後に候補が見つかると空報告を取り消す。none と再検索失敗で前の報告を保つ。既報告・未報告・免除・不明を [報告要否の表](interfaces/operations.md#報告要否の読み方) と照合する。none / report の HTTP は本人情報の期限切れ時も 0 件。単発の save は従来どおり |
| 同じ印で二つの find を逆順に完了。通信中に Stop・期限切れ・別の発言。Stop の同時実行 | 候補を失わない。確定済みの印を復活させない。最新の印を取り違えず、停止は同じ印で最大 1 回 |
| 経路にもセッションにも書けず、Stop の前に両方が復旧 | [停止対象](interfaces/events.md#stop-が対象にできる印) の識別に使えるホスト情報と限界を記録する。古い印で停止し得る条件を検証済みにしない |
| 状態破損、未知の形式、排他失敗、出力前・確定直後・送信直後にプロセス終了 | 未記録の印を案内しない。状態を壊さず、未表示の ID を再取得できる。確定済み報告は同じ内容で復旧できる |
| 同じ ID で project・team・global・暫定を比較。本人・所属・接続先・鍵・起点を途中で変更 | ターン付きだけ照合した session_id と印をそれぞれ find と read に付ける。別セッションの暫定、範囲外の本文、旧主体の候補・送信待ちを渡さない |

### B3 の送信例を現行サービスと照合した結果

`05194d0` の `createApp` とメモリ上の SQLite で、`usage-batch` の案内時刻を試験の 25 時間前に置き換え、同じ本文を 2 回渡した。2 回とも 4 件が accepted、保存は 4 発言。場面別に集計されたのは reported の m1 と forced の m2 だけだった。これは受信側と例の確認で、v1 の送信役はまだ実装していない。

### B4 の排他方式の予備試験

2026-12-15、Linux で Node 24.0.0 と 26.14.0 を使用。別プロセスが `BEGIN IMMEDIATE` で保持している間は `SQLITE_BUSY`、保持元を SIGKILL で終了して待った後は同じ接続で再取得できた（各 5 回）。Node 24.0.0 は ExperimentalWarning を標準エラーに出した。macOS と実際の v1 の処理は未検証。

## 3C　Claude Adapter と通信

- B5・B8　書き込み可能時に index は要確認の記憶を ID ごとに 1 件と数え、本文・見出しを出さない。summary は表示した行に付ける。印の保存だけを失敗させた場合は本人の todo だけ。該当 todo なし・本人不明なら表示なし。経路側に発言の変更を記録できた場合は状態の復旧後も古い印で止めない。
- B6・B7　両方式で 405、401、403、本人不明を比較する。互換 GET は summary の POST が 405 のときだけ。GET の 401 / 403 でも本人情報を破棄し、エラー本文を出さない。index の 405 直後の次の発言は通常どおり POST を試す。
- B9　[状態表示の条件](03-hook-typescript.md#状態表示の呼び出し) を、入口あり・入口なし・ソースのみ欠落で確認する。`ISAC STATUS`、タブと前後の空白は一致。複数行・`isac statuses`・引数付きは通常の発言。引数は `status` だけ、起動は最大 1 回。summary だけが残り時間でマスク・注入する。CLI と `/context` の通信を分け、出力順を確認する。
- B9　起動直前に設定を書き替えても照合済みの宛先とプロジェクトだけを使用する。認証失敗後の追加通信・別宛先への送信・状態表示は 0 件。標準出力を開いたまま TERM を無視する孫と、先に終了する Bash を使い、Hook が 5 秒以内に終わり孫も残らないことを確認する。2026-12-15 の Linux 上の予備試験では Node 24.0.0 と 26.14.0 で、TERM 後に残った孫をグループへの KILL で停止できた。実際の v1 では未検証。
- index が使えない、Stop 未登録、実行可否が不明、summary 明示では印なし。背景通知は両モードで既存の印を外さず、通信・案内・状態表示が 0 件。legacy の summary で注入する点は [意図した差](replay-p03a.md#3a-統合後の追試)。新しい人の発言でマスク失敗・接続失敗なら前の印で停止しない。試験用マスクを使い実際の発言は送らない。
- 確認済みから未確認への変更、権限モードの欠落、別の確認済みモードへの変更を発言時と Stop 時で分ける。発言時は現在の組、Stop 時は印を発行した組との一致を確認する。Stop 時の不一致で block せず、その後に元のモードへ戻しても古い印で止めない。
- 設定済みの通常 index は `POST /context` 1 回、本人再確認が必要なときは `/me` を加え 2 回を目標にする。owner、exclude_ids、session_id、max_tokens、record_access、todo を確認。初回と継続時を分ける。
- 本人情報の保持期限の前後、401 / 403、接続不能の直後と保持期限後を試す。自動通信を抑制中も単発・ターン付きの明示検索は試行できる。通信中断後も Claude を継続する。index で context だけ遅いときは案内あり、全体が無応答なら案内なし。どちらも 5 秒未満。
- [計測方法](03-hook-typescript.md#計測方法と時間プロセスの確認) に沿って、通常・通知・遅延・オフラインを比較する。ホストの時間内に出力とプロセス終了が済み、同期の子や開いた標準入出力が残らないこと。

### 旧版の /context との互換性

2026-12-15、POST 導入直前の `00cc84f` の `memory-service/` を一時領域に展開し、Python 3.14.4・FastAPI 0.168.0・httpx 0.29.0 の TestClient で `main.app` に直接要求した。空の一時 DB、認証なし、合成した query を使用。`/context/replay` は POST が 405（Allow は GET）、GET が 200。これは旧実装 1 版のルートを確認した結果。旧版の全機能や v1 の動作は保証しない。

⚠️ 他の旧版・実運用の中継経由は未確認。3C で同じ旧版への接続を再現し、3F では対象の中継がある場合に合成した発言で状態コードとログの扱いを確かめる。404 / 401 / 403 / 5xx では互換 GET を行わない。

## 3D　編集、非同期処理、再送

- [編集](../../../../.claude/hooks/post-edit.sh) は自動要約が有効なら保存 0 回。無効で成功時だけ work・importance 0.3・build・hook:post-edit・分類・タグ・session_id・ファイル情報を照合する。除外ファイル、編集失敗、再入は保存 0 回。保存応答を失っても再送しない。
- 要約の二つの設定元、Stop の登録順の入れ替え、stop_hook_active、ワーカー内の呼び出し、バックアップの 24 時間境界を試す。登録数と実際の起動回数を別に数える。SessionStart の要約起動は 0 回。
- B3　3B の 4 発言で HTTP 本文を再確認し、受理と拒否が混在しても 1 発言ごとに照合する。送信禁止を作成時・送信時に別々に指定。報告 20 / 21 件、items 100 / 101 件、matched 500 / 501 件、要求のバイト上限、結果の欠落・順序逆転・一部拒否・422・受理後切断を試す。同じ印を分割せず、再送後もサーバーでの受理は一意。

## 3E　マスクと検索の差

- 合成した検出対象、複数行、改行の違い、全角と絵文字、長い入力、切り詰め位置をまたぐ値を両実装に通す。マスク後の本文と検出結果、時間切れ時の扱いを比べる。定義の配布漏れも失敗にする。
- index と summary の POST、summary の互換 GET、ターン付き find、編集保存で本文・URL・診断・状態に元の検出対象が出ない。失敗時は原文を送らず、発言なら案内・印・停止なし。POST を省いた場合と 401 / 403 / 5xx・時間切れでは GET は 0 回。
- 互換 GET はエンコード済み絶対 URL が 2,047 / 2,048 / 2,049 バイトのとき 1 / 1 / 0 回。日本語・空白・予約文字と他の引数を含めて測る。超過時の切り詰めや再送は 0 回。端末ログに URL を残さず、サーバーや中継に残り得る検索語の扱いを確認する。
- [検索評価](../../../EVAL_context.md) は同じ試験用データでマスク前後の ID と順位を比較。説明できない差を記録し、3C の時間計測を実際のマスク込みで繰り返す。

## 3F　配布、復帰、実機

| 操作 | 合格条件 |
|---|---|
| Node なし、23、24 以上。通常 init と `init --agent`、dry-run。macOS の Bash 3.2 で起動 | legacy と通常 init は Node 不要。既存の単発 CLI と明示 agent は Node 24 以上と新しいビルドが必要。dry-run は対象を変更せず外部通信なし |
| Adapter・マスク JSON・ビルド設定を一つずつ変更。入力一覧から一つ除外 | 各変更が新しい版に反映され、漏れは試験で検出。旧リンクを更新し、利用者の実ファイルは置換しない |
| 版 A で開始し、更新の途中で失敗させ、次に版 B の配置に成功。既存・新規・再開で両方を使う | 失敗時は A を維持。成功後も既存の Hook とターン付き CLI は A、新規は B。同時更新と後片付けで使用中の版を消さない |
| PATH の先頭を配布先、対応済みソース bin、変更前の bin に切り替える。下位ディレクトリと別の起点で実行 | 同じ起点なら対応済みの二つは同じ版へ到達。起点外からは拒否。旧 bin では実行できると誤認しない。引数順・等号形式・不正値も確認し、単発への誤転送や再帰なし |
| ソースの変更・ブランチ切替・移動・削除、古い dist、固定版の破損、記録片側の欠落 | 通常のリンク先にある配布済みの Hook とターン操作はソースなしで動く。単発と update は終了 2。新しいソースの `bash bin/isac install` から復旧できる。固定版の破損時は別の版・legacy への自動送信なし |
| 新規を legacy に戻し、両形式の送信待ち、未確定だけ、24 時間の前後と 8 日の前後、送信不能を再現 | 形式ごとに担当が一つ。遅延報告を受け、期限どおりに確定・送信または破棄。期限を延ばさず、件数だけ残す。記録を読めない場合は削除しない |

### 実ファイルとリンクの混在

- 通常のリンクと ISAC 自身の Git 管理の実ファイルを区別する。実ファイルは `init --force` の前後でも同じ内容を保つ。一時 HOME を共有する二つの専用 worktree で、片方は旧対応入口と版 A、もう片方は新対応入口と版 B から開始する。current を B に替えた後も前者の Hook と CLI が A を使い、後者は B を使うこと。CLI の PATH 順は両方を試す。
- 入口の形式が非互換、同じ session_id を別の起点で使用、片側の入口だけを変更した場合を分けて試す。対応入口は不一致で送信・停止せず、未知の経路を上書きしない。移行前の入口は新しい制御を読めないため、別の一時 HOME で旧動作だけを確認し、v1 試行の成功には数えない。

### 非常停止と復帰

1. 版 A に印・未確定分・送信待ちを残し、Claude の起動後に [非常停止](03-hook-typescript.md#固定済みの-v1-を非常停止する提案) を設定する。通常のリンクと対応済みの実ファイル双方で、次の発言、Stop、編集、要約用の登録、resume、新規 v1、legacy 経由の v1 drain を確認する。
2. 停止中の対象 Hook は終了 0。出力・新規の HTTP・ワーカー起動・block・状態更新・破棄がない。ターン付き CLI は CONFIG。Node がなくても止まる。空・破損・読めない制御ファイルでも同じ。単発と通常の legacy は利用可能。すでに送信済みの要求は別に記録する。
3. 期限の 8 日を過ぎた印・送信待ちと、通常なら削除対象になる未参照の旧配布版を置く。停止中に一時 HOME で install と update をそれぞれ実行しても、対象の内容・件数・制御ファイルを保ち、破棄件数が増えない。掃除の開始直前に停止したケースも含める。
4. 初回に作った `on initial` と経路の `initial` を照合する。導入後の制御ファイルの欠落、リンク切れ、親ディレクトリを探索できない場合は停止扱いで、自動で初期化し直さない。権限の試験は実際に読み取りを拒否される環境で行う。
5. 点検後に新しい世代で解除し、停止前の会話や印は自動再開しない。新規 v1 は開始できる。再送時には固定版・宛先・本人を確認し、禁止分と期限切れを送らない。

### 実機での完了判定

実機では [3A の設定条件](#3a-の実機試験で使う設定) に従い、試験用の受け口を一時 HOME で事前に配布した実物に替える。送信の確認先は同じ試験用スタブに限る。下の表には [組ごとの記録](#コマンドと権限の確認) を参照できる形で結果を要約する。旧コマンドの結果を新コマンドの欄に転記しない。CLI が起動する前の許可待ちも記録する。実行できない組み合わせでは summary で停止要求が発生しないことを確かめる。

| Claude の起動 | 3A 旧経路 | 3F 新しいコマンドの実行可否 | 新規・再開・切り戻し |
|---|---|---|---|
| 対話、acceptEdits | 未実施（人の担当。手順は README） | 未実施 | 未実施 |
| 非対話、acceptEdits | 参考（managed unknown）。信頼前は確認ごと許可が無視されて aborted。信頼後、限定の許可（legacy）・PATH で find・report・none・自然な会話は ok（自然な会話の ok は下の注記）、read は denied-before-launch（計画の限定の許可に read の形が無いため。導入先の `isac init` の許可での結果ではない）。許可なし・絶対パスは未実施（別のプロジェクトの信頼が要る） | 未実施 | 未実施 |
| 対話、auto | 未実施（人の担当。手順は README） | 未実施 | 未実施 |
| 非対話、auto | 参考（managed unknown）。信頼後、限定の許可（legacy）・PATH で find・read・report・none・自然な会話はすべて ok（read は許可に無い形も実行された。自然な会話の ok は下の注記）。許可なし・絶対パスは未実施（別のプロジェクトの信頼が要る） | 未実施 | 未実施 |

3A 旧経路の列の詳細は [3A の実機の記録](#3a-の実機の記録2026-12-14)。自然な会話の `ok` は、確認の後に観測した旧コマンドの起動がすべて終了 0 だったことだけを表す（`summarize.py` の定義。組のコマンドが無いので、書き方・拒否の有無・記憶を出せたかは見ていない）。自然な会話の acceptEdits では、検索の POST が 1 件、Bash の拒否（asyncAgent）が 2 件あり、全文取得の GET は 0 件だった。auto では拒否は 0 件、全文取得の GET は 1 件だった。自然な会話では対象のコマンドを指定していないため、拒否された操作は特定できない。実行できない組（許可なし）で summary になり停止要求が出ないことは、実機ではまだ確かめていない ⚠️未確認。

**完了の判定**　実 Claude で少なくとも一つの確認済み環境が新規・再開で index の検索から確定まで通り、切り戻し後も未送信分を処理できること。未確認の環境は有効化の対象から外す。結果には対象コミット、配布版、実行モード、再現手順、実際の差、未実施の理由を残す。既定化の判断は [Phase 6](06-evaluation.md) で行う。
