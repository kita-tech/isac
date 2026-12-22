# Phase 3 の受け入れ試験

[開発目次](README.md) · [分割順](03-runtime.md) · [詳細設計](03-hook-typescript.md) · [現行の実測](baseline-p03.md) · [共通の検査手順](verification.md)

**これは実装後に使う判定表。** 2026-12-17 時点で、3B は試験専用の実装の結果を [3B の結果](#3b-の結果2026-12-15)、3C は試験だけで使う Claude Adapter の結果を [3C の結果](#3c-の結果2026-12-15) に残した。3D は、試験だけで使う実装の結果を [`dcdeb46` 時点の結果](#3d-の結果dcdeb46-時点) と [Task 8 の統合後の結果](#3d-の結果task-8-の統合後2026-12-17) に残した。3E は、試験だけで使う実装の結果を [3E の結果](#3e-の結果2026-12-17) に残した。3F の v1 の試験は未実施。スタブで確かめる状態・副作用と、実 Claude でしか判断できない許可・出力・再開を分けて記録する。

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

### 3B の結果（2026-12-15）

3B は試験専用。`packages/runtime/src/turn/` に状態遷移・永続化・排他・ターン付き操作・イベント処理・利用報告の組み立てを置き、試験から直接呼んだ。配布版の CLI は `--session` を受け付けない（今までどおり `INVALID_INPUT`）。単発の CLI の変更は、`none` を `UNSUPPORTED`（終了 2）にしたことだけ。

**前提**　基準は `origin/main` の `bb0451f`（#206 のマージ。計画の基準 `471c9e1` の後に計画を足したもの）。OS は Linux（WSL2）。

| 項目 | 結果 |
|---|---|
| Node 26 | 開発は Node v26.14.0。最後のコードのコミット `e7147f7` の後、試験の強化 1 件を足して `cd packages && npm test` が 436 件すべて通過。全体のレビューと `/code-review` の指摘を直した後は 439 件すべて通過（失敗・todo・skip 0）。`bash tests/run_all_tests.sh --strict` もすべて成功 ✅検証済。[Astra レビュー（#207）の修正](#astra-レビュー207の修正) の後（コードの最後の変更はコメント 1 行を足した wave D）は 472 件すべて通過（失敗・todo・skip 0） ✅検証済。その後、文書の対応で試験を 2 件足して 474 件すべて通過 ✅検証済。`d077d6b`（その後は文書だけ）で `bash tests/run_all_tests.sh --strict` もすべて成功（API・権限・単体・Cloudflare・管理画面・フック・統合・Todo・CLI・Workflow、SKIPPED 0） ✅検証済。再レビュー（`f936e3e`）の A・B の修正の後、`92ddbf6` で 492 件すべて通過（失敗・todo・skip 0）、`--strict` もすべて成功（SKIPPED 0）、Astra の `recheck.sh 92ddbf6 \| check.py` は 26 件の結果で失敗 0 ✅検証済 |
| Node 24 | 独立した検査環境（HEAD を一時ディレクトリに取り出し、チェックサムを確かめた Node 24.0.0 / npm 11.3.0 で `npm ci && npm test`、一時 HOME、環境変数を空にして実行。コミット前の変更は含まない）で、`4333be9`（排他の追加後）268/268、`a722ccc`（排他の修正後）268/268、`e7147f7`（コードの完成後）436/436、`0a8f194`（全体のレビューの修正後）438/438、`68c43cf`（`/code-review` の修正後）439/439、どれも終了 0、失敗・skip・todo 0 ✅検証済。Astra レビュー（#207）の修正後は `378e488` で、Astra の検査（Node 24.0.0）が終了 0、472/472、skip・todo 0、SQLite の警告 0 件。`store-real-fsize` も Node 24 で通過 ✅検証済。文書と試験 2 件を足した後の `d077d6b` でも、同じ検査が終了 0、474/474、skip・todo 0 ✅検証済。ログに出る「ExperimentalWarning」の語はフィルタの試験の名前だけで、SQLite の警告そのものは出ていない ✅検証済。再レビューの修正の後の `92ddbf6` でも、同じ検査が終了 0、492/492、skip・todo 0、SQLite の警告 0 件 ✅検証済（予備試験で Node 24.0.0 が出した警告は、`installSqliteWarningFilter` で抑えられている）。PR の最終の HEAD での結果は PR の説明に書く |
| 追加した試験 | 222 件 → 439 件（+217）。新しい 7 ファイルで 213 件（状態遷移 23・永続化 8・排他 17・ターン付き操作 49・利用報告 5・イベント処理 40・イベント列の再生 71＝固定の 14 と、シナリオごとの 57）、既存の client と cli の試験に 4 件 ✅検証済。Astra レビュー（#207）の修正で 472 件（+33）。新しい 8 ファイルで 246 件（状態遷移 23・永続化 13・排他 21・ターン付き操作 52・利用報告 5・イベント処理 52・並行 find 9・イベント列の再生 71） ✅検証済。文書の対応で状態遷移に 2 件を足して 474 件 ✅検証済 |
| 鍵の試験の繰り返し | 排他の試験の中で、保持元の SIGKILL からの復旧を 5 回（各 100 ms 以内）、経路・本人・セッションの 3 組を同時に 15 回ずつ取り合う ✅検証済。排他の試験のファイル全体を 20 回続けて流し 20 回とも通過、イベント処理と再生の試験を 5 回続けて流し 5 回とも通過 ✅検証済。別プロセスの試験の後に子が残っていないことを、試験の終わりの `process.kill(pid, 0)` の ESRCH で確かめる ✅検証済 |
| 再生したシナリオ | [turns.json](examples/turns.json) の 63 件のうち 57 件を、一時領域の本物の状態と排他で再生した ✅検証済。`replay-find-locked-chain` は 3B で足した 1 件 |
| 再生しなかったシナリオ | `rollback-open-turn-only`・`rollback-open-turn-reported`・`rollback-open-turn-fresh`・`rollback-exact-24h`・`rollback-exact-8d`・`skip-at-creation` の 6 件。どれも切り戻し（`rollback`・`drain`）の手順を含み、3F の配布と切り戻しで確かめる。除外の一覧と「切り戻しの手順を含むもの」が一致することを試験で確かめる ✅検証済 |
| 経路にもセッションにも書けない | 経路とセッションのディレクトリを書けなくした発言では、印も todo も出さず、`/context` も送らず、状態は変わらない ✅検証済。経路だけ書けてセッションと予約に書けないときは本人の todo だけ（`mode:"todos"`） ✅検証済。**既知の限界（直していない）**: 両方が書けない発言の後に両方が直ってから Stop が来ると、前の発言の古い印で `block:{reason:"find"}` を返す。試験で観測した動きで（[停止対象](interfaces/events.md#stop-が対象にできる印) の限界どおり。試験は観測した結果を固定しているだけで、正しい動きとして検証済みにしない）。同じ仲間の条件（区切りの 1 段目で経路に書けず、2 段目でもセッションに書けない・鍵が混む。失敗で免除した印の Stop でセッションに書けない）は [停止対象](interfaces/events.md#stop-が対象にできる印) の既知の限界に書いた。コードを読んだ推定で、試験では再現していない ⚠️未検証。**3F で変えた**: 発言の世代の記録を書ける限り、古い印では止めない（[3F の結果](#3f-の結果第-1-段階2026-12-18)） |
| ロック用ファイルの量 | 見積もり: 1 セッションに 2 ファイル（セッションと経路の鍵）、本人ごとに 1 ファイル、どれも 0 バイト・0600。3B・3F とも自動では消さない ⚠️未検証（見積もり。0 バイト・0600 であることは試験で確かめた ✅検証済） |
| macOS | ⚠️未検証 |

**実装中に決めたこと**（計画・仕様に無い、または計画と違う点）

- `LockOptions` に `op` と `stage` を必須で、`diag` を任意で持たせた（仕様の診断に操作名と段階が要るため。計画の関数の形とは違う） ✅検証済（診断は失敗した 1 回の取得につき 1 件、を試験で確かめた）
- `Effect.enqueue` は IF-02 の型（`("usage" | "summary" | "backup")[]`）のまま。新しく確定して送信待ちに入った印が 1 件以上なら `["usage"]`。印の一覧は内部の `handleDetailed()` で返す ✅検証済
- handle の呼び出しの期限は、鍵の待ちと同じ時計（`ctx.lock.now`）で比べる。期限を過ぎたら印を発行せず、summary も注入しない（[events.md](interfaces/events.md) の全体の期限切れ） ✅検証済
- 空報告の印（候補が 0 件の find、または `none`）は、Stop・人の発言・startup・clear・24 時間の巡回で reported として確定し、送信待ちに入れる（[遷移表](interfaces/events.md#遷移表)）。検索の失敗による免除は確定も送信もしない。再生（Task 7）で見つけて `transition.ts` を直した ✅検証済
- 予約の掃除は、隔離した持ち主のセッションを「読めない」と扱い、予約を外さない（計画の「印がセッションに確実に無いときだけ外す」）。その予約は時刻でも外さないので残り続ける。手での片付けは 3F の見直しの対象 ✅検証済（外さないことを確かめた）。当初は持ち主のファイルが無いときだけ隔離を見ていたので、同じ参照で作り直すと隔離前の印の予約が外れた。Astra の指摘 6 で直し、作り直した後も隔離が残る間は外さない（`quarantine-recreate`）✅検証済
- 仕様に書かれていなかった選択 ✅検証済（どれも試験で固定した）:
  - 検索の前の report は CONFLICT。
  - セッションの状態が無ければ CONFLICT、隔離されていれば INTERNAL。
  - 検索の失敗で免除した印には、find・read・report・none が通信の前に CONFLICT。
  - 空報告で免除した印は find で開き直せる。その印への `none` は `recorded:false`。
  - 単発の `none` は要求の検証で `UNSUPPORTED`。
  - 空報告の印（候補 0 件の find の後で未確定）への report は受ける（[遷移表](interfaces/events.md#遷移表) の `report`「検索後かつ未確定の印にのみ記録」）。過去の発言で提示済みの ID を use / skip に書け、印は報告ありの未確定に戻り、Stop・区切り・巡回で items つきの reported（止めた後なら forced）に確定する。確定前は再提出できる。その後の `none` は報告を保つ（`recorded:false`）。`none` だけの印（検索前）への report は検索前の CONFLICT、失敗による免除への report は CONFLICT のまま。
- 取り直した後の find の失敗が、すでに免除した印に当たった場合は `report_required:false` を返す（[operations.md](interfaces/operations.md) の報告要否） ✅検証済
- 予約の保存からセッションの保存までは、経路・本人・セッションの鍵を放さない。変異の確認で、間で鍵を放しても既存の試験が通ったため、セッションの保存の時点で本人の鍵が取れないことを確かめる試験を足した ✅検証済

#### Astra レビュー（#207）の修正

2026-12-15、Astra が PR #207 の `54bdb3c` を確かめ、7 件の指摘と判断 2 件、引き継ぎを出した。指摘ごとに、再現の試験を先に足して修正前に落ちることを確かめ、直してから、直した行を戻すと落ちること（変異）を確かめた。Node v26.14.0。試験は 439 件 → 472 件（失敗・skip・todo 0） ✅検証済。文書の対応で 2 件を足して 474 件 ✅検証済。仕様の変更は [IF-01](interfaces/operations.md) と [IF-02](interfaces/events.md) に書いた。

| 指摘 | 足した試験 | 修正前の失敗 | 修正 | 変異（すべて落ちた ✅検証済） | コミット |
|---|---|---|---|---|---|
| 1　P1　同じプロセスの別の接続が鍵を外し、別プロセスが同時に取れる | turn-lock `lock-same-process-contender`（A が保持 → 別プロセス C は busy → 同じプロセスの B が待ちなしで LockTimeout → C はなお busy → A の解放後だけ C が取れる。鍵のファイルの inode が変わらないことも見る） | B の失敗の後に C が取れた（`acquired`） | 鍵のファイルは無いときだけ `"wx"`・0600 で作り、既にあれば開かずに SQLite に渡す | `"wx"` を `"a"` に戻す → この試験だけが落ちる | `812a1a9` |
| 3　P1　途中までしか書けなくても置換する | turn-store `store-short-write-resume`・`store-short-write-stuck`・`salt-short-write`・`store-real-fsize`、turn-lock `probe-cache-short-write`、turn-handle `issue-short-write`、turnops `report-short-write` | 本物のファイル上限（4,096 バイト）で 11,055 バイトの状態を書くと正常に戻り、次の読み込みで隔離された。0 バイトの書き込みでも成功で戻った。発行では index の案内が出て、報告は `recorded:true` を返した | 最後まで書いてから置換する（短い書き込みは書き足す）。書き切れなければ置換せず、一時ファイルを消して `INTERNAL`、前の状態を残す。発行は印を案内せず、報告は `INTERNAL`（終了 5）。塩は公開せず、判定のキャッシュは置かない | 戻り値を見ない → 7 件、書き足さずに投げる → 5 件、0 バイトを進んだとみなす → 5 件、一時ファイルを消さない → 状態 2 件・塩 1 件、判定のキャッシュを素の `writeSync` に戻す → 1 件 | `d286f54` |
| 2　P1　セッションの鍵だけが混むと前の印で Stop が止まる | turn-handle `boundary-session-contended`・`boundary-race`・`boundary-report-kept`・`boundary-route-unwritable`・`boundary-interleave` | 人の発言・startup・clear の後も経路の Stop の対象が前の印のまま。後の発言が割り込むと、前の処理が後の印を外して自分の印を出した。`boundary-report-kept`・`boundary-route-unwritable` は修正前も通る（守る性質の回帰） | 区切りを 2 段にした（[停止対象](interfaces/events.md#stop-が対象にできる印)）。この修正では Stop の処理を変えていない（B4 の Stop の時間切れの試験も通る） | 2 段目で経路を照らさない、stale での早期終了を外す、stale でもセッション側を当てる、startup / clear の stale でそのまま当てる・何もしない、1 段目でセッションの鍵も取る、経路に書けないとき目印を null にする | `a6b4756`、`8b3c82d` |
| 4　P1　summary で本人・発言を確かめられなくても古い案内を返す | turn-handle `summary-binding-recheck`・`summary-utterance-unconfirmed`・`summary-history-unsaved`・`summary-route-unreadable` | `/context` の間に本人を替えても案内が返った。区切りの経路の鍵を取れなくても案内が返った。`summary-history-unsaved` は修正前も通る（分け方の回帰） | POST・互換 GET の後に照合値を取り直す。履歴の記録を recorded / unsaved / stale / unverified に分け、前の 2 つだけ案内する | 再照合を外す、本人だけを比べる、区切りを記録できなくても返す、unsaved でも案内しない、鍵の時間切れ・発言の入れ替わり・経路の読み取りの例外を unsaved にする | `ceea060`、`8b3c82d` |
| 5　P2　鍵を待って全体の期限を過ぎても印・summary を返す | turn-lock `lock-deadline-after-wait`、turn-handle `deadline-after-lock-wait`、turnops `find-deadline-after-wait`・`find-deadline-uncontended` | 待った後の取得で時間切れにならなかった。index は印を保存して案内し、summary も案内した | 待った後に取れたときだけ、状態を変える前に全体の期限を見直す。待たずに取れる鍵は期限の後でも 1 回試せる | 待ったかを見ずに期限を見る、見直しを外す、summary の時間切れを成功扱いに戻す | `efb2bfc` |
| 6　P2　隔離後に同じセッションを作り直すと予約が消える | turn-handle `quarantine-recreate`（隔離した直後と作り直した後の両方） | 作り直した後の掃除で予約が 1 件外れた | 持ち主に隔離したファイルが残る間は、読めないと扱って掃除しない | 隔離を持ち主のファイルが無いときだけ見る形に戻す | `cf2324c` |
| 7　P2　同じ印の並行 find（判断 1） | turn-find-race `find-race-failure-first`・`success-first`・`both-fail`・`empty-success`・`stop-between`・`utterance-switch`・`finalized-or-replaced`・`failure-after-replaced` | 失敗が先だと後の成功が `CONFLICT`（免除済み）で候補 0 件。通信中に作り直された印にも結果を当てた。`success-first`・`both-fail` は修正前も通る | [IF-01](interfaces/operations.md) の開始時と取り直しの規則。失敗で免除した印が latest の Stop は latest だけを外す | 成功の取り直しで免除を断る、同じ発行の確認を外す、その期限・発行時刻・発言の比較をそれぞれ外す、Stop で latest を外さない | `93dd3fd` |
| 引き継ぎ　表示用の世代 | turn-find-race `pending-find-reset`（通信中に clear・compact・resume） | 通信中に clear が来ると、リセット後の世代で新しい `seen` に足した | find の開始時の世代を `shown` に載せる | 取り直し時の世代に戻す、`seen` の反映で世代を比べない、resume でも世代を進める | `378e488` |
| 引き継ぎ　塩の競合 | turn-store `salt-contest-ordered`（自分の一時ファイルの fsync の直後に先着の値を置く） | 修正前から通る（ソースは変えない） | — | `linkSync` を `renameSync` にする → 落ちる | `51cd056` |

- 既存の試験の書き換え: turn-transition の `stop-once`・`empty-report-finalize` の「失敗による免除で Stop は同じ状態を返す」を「block なし・latest だけ null」にした（指摘 7）。
- レビューで足したもの: 判定のキャッシュの一時ファイルは `"wx"` で作れたものだけを失敗時に消す（turn-lock `probe-cache-tmp-collision`。open の前に名前を決める形に戻すと落ちる ✅検証済）。`turnops.ts` の取り直しの確定済みの確認は、`applyFind` が状態を変えないときの `CONFLICT` と重なる防御とコメントした（wave D。コメントだけ）。
- 判断 2（`none` の要否）: コードは変えていない。[報告要否の表](interfaces/operations.md#報告要否の読み方) に 2 行足した。空報告済みの印への `none` が `recorded:false`（turn-transition `none-table`・`empty-report-finalize`）、以前の発言で見せた ID の明示報告の後の `none` が `recorded:false, report_required:false` で、Stop の後に `items` に used が残る（turn-transition `report-after-empty-find`） ✅検証済。候補 0 件の find による自動の空報告の後の `none` も、状態を変えず `recorded:false, report_required:false`（turn-transition `none-after-auto-empty-report`。applyNone の空報告済みの行を外すと、この試験と `none-table`・`empty-report-finalize` が落ちる） ✅検証済。
- 空の成功と失敗の順序: 失敗が先なら、空の成功で空報告の免除になる（`find-race-empty-success`）。空の成功が先なら、後の失敗は状態を変えず false を返す。どちらの順でも最後の状態が同じこと（turn-transition `empty-success-and-failure-order`。applyFindFailure の免除済みの行を外すと、この試験だけが落ちる） ✅検証済。
- `store-real-fsize` は `prlimit`（util-linux）を使う。無い環境（macOS など）では理由を出して skip する。この環境と ubuntu の CI にはあるので skip 0。macOS での結果と、そのとき `--strict` で失敗になるかは確かめていない ⚠️未検証。
- Astra の `recheck.sh 378e488`（git archive の展開先・一時 HOME、Node v26.14.0）の観測: process-lock は `busy → LockTimeout → busy → acquired`。boundary-human / startup / clear は経路の Stop の対象が外れ、Stop は止めない。find-failure-first は 1 本目 UNAVAILABLE・false、2 本目 find・true、状態は open・候補 [m1]、Stop は report で止める。find-success-first は find・true の後に UNAVAILABLE・true、同じ状態。find-both-fail はどちらも false、免除のまま、再試行は CONFLICT（要否なし）、Stop は止めない。zero-none は空の find の後の none が `recorded:false, report_required:false`、報告の後も同じ。quarantine-recreate は掃除が 2 回とも 0 件、別のセッションは同じ印を使えない。binding-index / summary / summary-get は案内なし・`injected` は空。deadline-index / summary は案内なし・latest なし。summary-clear-timeout は案内なし。pending-find-clear / compact は shown の世代が開始時の 0 で `seen` は空、pending-find-resume は `seen` に m1。short-write は読み直せる。real-short-write は `INTERNAL` で読み直せる。salt-contest は戻り値・保存とも先着の値。issued-route / session / success は、どれも 24 時間後の巡回で interrupted の同じ本文になる（[3D への引き継ぎ](#3b-からの引き継ぎ3d)） ✅検証済

##### 再レビュー（`f936e3e`）の A の修正

2026-12-15、Astra が `f936e3e` を再レビューし、2 項目（A・B）を出した。ここは A（印の期限と発行の照合を操作間でそろえる）の分。B（clear / startup で鍵の待ちが時間切れになると表示履歴のリセットが失われる）は別に直す。Node v26.14.0。試験は 474 件 → 481 件（失敗・skip・todo 0） ✅検証済。仕様の変更は [IF-01](interfaces/operations.md) の「開始時の規則」「印の有効期限」「通信後の取り直しの規則」と、[IF-02](interfaces/events.md) の「状態を更新するときの順序」・遷移表の期限切れの行・利用報告の保管期間に書いた。

| 指摘 | 足した試験 | 修正前の失敗 | 修正 | 変異（すべて落ちた ✅検証済） | コミット |
|---|---|---|---|---|---|
| A1　期限切れの印が巡回の前に再び使える | turnops `eight-days-expiry`（find・read・none・report を最後の更新から 8 日の 1 ms 前・ちょうど・1 ms 後で。巡回の `expired` と境界が同じことも見る）・`eight-days-late-report`、turn-find-race `expired-during-find`・`stop-after-expiry`、turn-transition `expired-turn-stop-and-boundary` | 足した 5 件がすべて落ちた（各試験の最初の失敗: `eight-days-expiry` はちょうど 8 日の find が通信 1 回、`eight-days-late-report` は提出からちょうど 8 日の report が成功、`expired-during-find` は期限の後の none が `recorded:true` で成功、`stop-after-expiry`・`expired-turn-stop-and-boundary` は検索前の期限切れの印で Stop が `block:find`）。read が本文を返し、none・report が更新日時を延ばし、延ばした後の find の成功が当たることは Astra の観測（`check26.log`） | 判定を `transition.ts` の `turnExpired`（最後の更新から 8 日以上）の 1 か所にし、巡回・操作の開始時・find の取り直し・Stop・区切りが使う。find・read・report・none は開始時に `CONFLICT`（通信 0 回・状態を変えない）。Stop は何もしない。区切りは確定せず `latest` だけ外す。破棄と件数は巡回だけ。24 時間の確定の基準（`DELAY_MS`）はそのまま | 開始時の期限の確認を外す → 3 件、境界を `>=` から `>` にする → 7 件（`sweep-expire`・`find-race-finalized-or-replaced` を含む）、Stop の確認を外す → 2 件、区切りの確認を外す → 1 件、find の取り直しで期限を見ない → 2 件 | `78369b9` |
| A2　read の通信後に同じ発行かを確かめない | turnops `read-reissued・read-crossing-expiry`（通信中に同じ 8 桁で作り直す（発言・発行時刻の両方、片方だけ）、期限をまたぐ、期限をまたいで巡回・同じ 8 桁で再発行）・`read-not-latest`（後の発言で最新でなくなっただけなら返す。並行 find の失敗で免除になったら返さない） | `read-reissued・read-crossing-expiry` は最初の場合（別の発言・別の発行時刻で作り直す）で本文を返して落ちた。`read-not-latest` は修正前も通る（守る性質の回帰） | read も開始時に発行時刻と発言を控え、取り直しで開始時の規則（確定済み・失敗による免除・期限切れ）と同じ発行かを確かめる。違えば本文なしで `CONFLICT`。並行 find の例外は read に広げない | 取り直しの発行の照合を外す・発言を比べない・開始時に控えず取り直し時の値と比べる → それぞれ `read-reissued・read-crossing-expiry` が落ちる。取り直しで状態を確かめない → `read-not-latest` が落ちる | `028cf9a` |

- 区切り（人の発言・startup・clear）でも期限切れの印を確定しないことにした。指摘は Stop だけを挙げていたが、同じ規則を全部の経路で使うため（[Hook の移行設計](03-hook-typescript.md) の「8 日以上なら確定・送信より先に期限切れとする」とも合う）。
- 期限切れの `CONFLICT` の文は、開始時も find・read の取り直しでも「この印は期限切れです」。取り直しで別の発行（同じ 8 桁で作り直された）なら「操作開始時と異なる印です」（3C で変更。下の行）。文は `eight-days-expiry`・`expired-during-find`・`find-race-finalized-or-replaced`・`read-reissued・read-crossing-expiry` で照合する（開始時・取り直しの期限切れの文を「確定済みです」に変えると、それぞれ 3 件・2 件が落ちる ✅検証済。修正 1 回目）。
- 作り直された開いた印に「この印は確定済みです」と返していた点は、3C で「操作開始時と異なる印です」に直した（[食い違い 4](03-hook-typescript.md#94-仕様の食い違い-8-件確定-astra-2026-12-15)。確定済み・期限切れの文は変えない。`turn-cli-reissued-message` ✅検証済）。
- Astra の `recheck.sh 028cf9a`（git archive の展開先・一時 HOME、Node v26.14.0）を `check.py` で判定: `26 results, 3 failed checks`。落ちたのは B の `display-after-clear busy=True`・`display-after-startup busy=True`・`clear-real-wait busy=True` だけで、A の `eight-days-find`・`eight-days-read`・`eight-days-none`・`eight-days-report`（どれも CONFLICT・通信 0 回・巡回の expired は前後とも 1）、`expired-during-find`（none も find も CONFLICT、候補なし）、`stop-after-expiry`（`{enqueue:[]}`）、`read-reissued`・`read-crossing-expiry`・`read-after-sweep-and-reissue`（CONFLICT・本文なし）は通った ✅検証済。probe.ts は変えずにそのまま動いた。
- verification.md の例の検査（41 件・63 件）も通過 ✅検証済。

##### 再レビュー（`f936e3e`）の B の修正

B（clear / startup で 2 段目の鍵の待ちが時間切れになると、表示の履歴のリセットが失われる）の分。Node v26.14.0。試験は 481 件 → 489 件（失敗・skip・todo 0） ✅検証済。仕様の変更は [IF-02](interfaces/events.md) の「Stop が対象にできる印」（区切りの 1 段目、「表示の履歴のリセットは 1 回だけ当てる」、2 段目の割り込み・時間切れ、表示の履歴のリセットの既知の限界）、遷移表の `session_started` の行、「表示予算と報告の有無」の世代の段落に書いた。

| 指摘 | 足した試験 | 修正前の失敗 | 修正 | 変異（すべて落ちた ✅検証済） | コミット |
|---|---|---|---|---|---|
| B　2 段目の時間切れでリセットが失われる | turn-handle `display-reset-pending`（clear・startup をセッションの鍵の待ち 30 ms で、clear を通常の 2 秒の待ちで。Stop は止めず、前の報告は Stop で reported に確定、次の発言の後の世代 1・`seen`/`injected` 空、次の find で m1 を見せて seen_count 0）・`display-reset-resume`（対照。世代 0、`seen`/`injected` に m1、次の find は見せない）・`display-reset-survives-utterance`（間の人の発言も時間切れでも経路の予定が残る）・`display-reset-applied-by`（印を出さない人の発言の 2 段目、区切りでセッションに書けなかった後の印の発行）・`display-reset-summary`（summary の注入の記録の前に当て、後の Stop でもう一度当てない）・`display-reset-once`（clear・startup の 2 段目が遅れて戻っても、後の発言の `seen` を消さず世代は 1）・`display-reset-fresh-session`（セッションが無いときの startup の後の最初の Stop で消さない）、turn-store `store-pending-reset`（省略・null・正しい形は読み、形が違えば隔離） | 修正前のソースに足した試験を当てて流すと、`pending`・`survives-utterance`・`applied-by`・`summary`・`once`・`store-pending-reset` の 6 件が落ちた（`pending` は最初の Stop で前の印が確定せず、`once` は後の発言の `seen` が空になった）。`resume`・`fresh-session` は修正前も通る（守る性質の回帰） | startup / clear の 1 段目で経路に `pendingReset`（セッションの参照とリセットごとの値）を記録し、人の発言の 1 段目は引き継ぐ。2 段目か、経路 → セッションの鍵を取る次の処理（人の発言の 2 段目・印の発行・summary の記録・Stop）が、セッションの `resetApplied` と違う間だけ `applyPendingReset`（startup / clear と同じ内容）を当てて値を残す。遅れた 2 段目は当て済みなら何もしない。セッションが無ければ当て済みで作る。鍵の順と 1 回の withLocks は変えていない | 人の発言の 1 段目で予定を引き継がない → 5 件（`boundary-race`・`survives-utterance`・`applied-by`・`summary`・`once`）、startup / clear の 2 段目を従来の当て方に戻す → 2 件（`boundary-race`・`once`）、Stop で当てない → `pending`、summary の記録で当てない → `summary`、印の発行で当てない → `applied-by`、人の発言の 2 段目で当てない → `applied-by`、`resetApplied` を見ない → 5 件（`boundary-race`・`pending`・`survives-utterance`・`summary`・`once`。`applied-by`・`fresh-session` を足す前に測った）、新しいセッションを当て済みにしない → `fresh-session`、経路の予定の形を検査しない → `store-pending-reset`（同時に `lock-file-path` も落ちたが、変異の道具がソースの隣に置いた控えのファイルを拾ったため） | `b7750c6` |

- 独立レビューの後の修正 1 回目: 生き残った 3 つの変異を落とす試験を turn-handle に足した（489 → 492 件 ✅検証済）。`display-reset-other-ref`（同じ sessionId で照合値が替わり参照が違うセッションに、前の参照宛ての予定を当てない。予定の参照の照合を外すと落ちる）、`display-reset-summary-enqueue`（summary の記録が予定を当てて確定した前の印を enqueue に返す。返さない変異で落ちる）、`display-reset-twice`（当て済みの予定の後の、もう一度の時間切れの clear で世代 2・`seen`/`injected` 空。1 段目で既にある予定を残す変異で落ちる）。修正前のコードでも通る（試験の強化だけ）。
- 既存の試験は書き換えていない。`boundary-race` の「startup / clear は表示の履歴を空にする」は、割り込んだ後の発言の 2 段目が予定を当てるので、そのまま通る。
- summary の注入の記録が予定を当てて前の印を確定した場合も、その印を送信待ちとして返すようにした（`recordSummary` の戻り値に enqueue を足した）。
- Astra の `recheck.sh b7750c6`（git archive の展開先・一時 HOME、Node v26.14.0）を `check.py` で判定: `26 results, 0 failed checks` ✅検証済。`display-after-clear`・`display-after-startup` は busy の有無とも `stopped:false, gen:1, seen:[], injected:[], firstStatus:reported, shown:[m1], seen_count:0`、`clear-real-wait` も同じ（診断は `session_started`・`write`・`LOCK_TIMEOUT`・1 件）。対照の `display-after-resume` は busy の有無とも `gen:0`、`seen`/`injected` は m1、`shown:[]`、`seen_count:1`。probe.ts は変えずにそのまま動いた。
- verification.md の例の検査（41 件・63 件）も通過 ✅検証済。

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
- 本物の `bin/isac status` の受け口との連携と、対応を確認できない旧 CLI にこの入力を渡さない試験は 3F に移した（[食い違い 3](03-hook-typescript.md#94-仕様の食い違い-8-件確定-astra-2026-12-15)）。3C は呼び出しの取り決めを試験用の受け口で確かめる。

### 3C の結果（2026-12-15）

試験だけで使う Claude Adapter（`packages/adapters/claude/`）とターン付き CLI の試験用の入口（`runTurnCli`）を作った。配布物（`build.mjs`・`dist/cli.mjs`・`bin/`・`.claude/hooks/`・`memory-service/`）と再生の golden は変えていない。確定した判断と仕様の変更は [03-hook-typescript.md §9](03-hook-typescript.md#9-phase-3c-で確定した判断2026-12-15)（決めること 15 項目・食い違い 8 件。どれも「確定（Astra 2026-12-15）」）。変えた仕様の節には「仕様の変更（3C、2026-12-15）」の印と理由を書いた（§3・§4、[IF-01](interfaces/operations.md#phase-3c-で決めたこと2026-12-15)・[IF-02](interfaces/events.md#phase-3c-で決めた区切りと-stop2026-12-15)）。

- **基準と環境**　基準 `edcbb7f`（origin/main）。Linux（WSL2）、Node v26.14.0。`packages` の `npm test` は 876 件すべて通過 ✅検証済（基準の 492 件から 384 件増。新しい試験ファイル 11 個で 322 件、既存のファイルで 62 件）。Node 24 は手元に無く流していない ⚠️未検証（PR の CI は Node 24 で流す）。macOS は流していない ⚠️未検証。
- **通信の回数**（HTTP のスタブで数えた ✅検証済。`claude-comm`・`claude-hook`・`claude-process`）

| 場合 | 初回の発言 | 続く発言 |
|---|---|---|
| 通常（index・本人のキャッシュが新しい） | `POST /context` 1 回 | 同じ |
| 本人のキャッシュが無い・期限切れ（5 分ちょうどで取り直す） | `GET /me` + `POST /context` の 2 回 | `POST` 1 回 |
| summary | `/me`（要るとき）+ `POST` 。追加の HTTP なし | `POST` 1 回 |
| 匿名（鍵なし） | `GET /health`（鍵なし）+ `POST`。`auth_required:true` なら `/health` だけで終える | `POST` 1 回 |
| `POST` が 405 | index は GET なし（次の発言はまた `POST`）。summary だけ互換 GET を 1 回。404・401・403・500・時間切れでは GET なし | — |
| 401 / 403 | `/me` なら `/me` だけ、`/context` なら `POST` だけで止め、キャッシュを無効にする。本文を出さない | 0 回 |
| オフライン（接続の確立の失敗） | 接続の試み 1 回 | 29,999 ms までは 0 回、30,000 ms で試す。明示の find・read は記録を無視して通信し、成功で記録を消す |
| 旧版（`00cc84f` と同じ形のスタブ） | summary は `/health` + `POST`（405）+ 互換 GET。index は GET 0 回 | — |
| SessionStart・Stop・report・none | 0 回 | 0 回 |

- **時間**（Task 13、`measure-hook.mjs`。各経路で予備 1 回の後に 20 回 ✅検証済）　マスクは試験用（3E の本物のマスクではない）。起動から終了までの中央値 / 最大: 通常の初回 70 / 77 ms、継続 67 / 70 ms、通知 52 / 54 ms、`/context` が 10 秒の遅延 3,070 / 3,074 ms（継続は `/health` 1 回を足して 3,067 / 3,072 ms、どれも案内あり）、オフラインの初回 60 / 66 ms・継続 55 / 58 ms、状態表示 81 / 84 ms、排他の判定あり（初回）101 / 104 ms。最悪の経路（状態表示の孫が出力を開いたまま TERM を無視）は最大 4,368 ms で、5,000 ms まで 632 ms 残る。起動から入口の関数までは中央値 41〜43 ms・最大 48 ms。どの経路でもプロセスグループは残らなかった。legacy の on-prompt.sh（中央値 196 ms）とは台本が違うので、並べて見るだけ。
- **プロセスの試験の繰り返し**　`claude-process`（14 件）は 5 回続けて通過、`claude-status` は時計のずれの修正の後に 12 回続けて通過、`claude-hook` は 3 回続けて通過 ✅検証済（Linux だけ）。
- **再生の比較**（[replay-p03a.md §9](replay-p03a.md#9-3c3d-の-v1-の再生の結果)）　105 手順のうち 80 手順を v1 で流し、exact 77 行・132 項目、semantic 78 行・133 項目、intended 79 行・81 項目が通った ✅検証済。`expectations.json` の行が認めていない差は 1 件（turn-flow の prompt-5 の spawns。R184）で、意図した差として承認された（Astra 2026-12-16）。
- **変異の確認**　17 の組で、変更した振る舞いを 1 か所ずつ壊し、関係する試験が時間切れ付きで落ちることを確かめてから戻した ✅検証済（結果は PR の説明）。生き残った 1 件（無効化の世代を置き換えも消しもできないとき、本体を消せれば成功と数える）には `revoke-body-deletable-only` を足して落ちるようにした。
- **3B からの引き継ぎ（3C）の扱い**　ESRCH でのグループの確認・`GIT_TERMINAL_PROMPT=0`（決めること 6）、`probeLockSupport` の時期（決めること 3）、本人の変化の `DENIED`（決めること 1）、鍵の付け替え（決めること 2）、`Todo`・`ContextItem` の形（`/context` の応答に合わせた）、互換 GET の URL の上限（`compatGet`。本物のマスクでの再試験は 3E）、summary の照合値の取り直し（キャッシュを使い、追加の HTTP なし）は 3C で扱った。`--session` の CLI は試験の中でだけつないだ（配布は 3F）。
- **最後の修正**（全体のレビューの後。試験を先に足して修正前に落ちることを確かめ、直してから、直した行を壊すと落ちることを確かめた ✅検証済。`npm test` は 884 件すべて通過、失敗・skip・todo 0 ✅検証済。試験の道具の守り（PID・PGID が 1 以下なら送らない、`process.kill` の差し替えを必ず戻す）、時間の上限を約 100 ms 緩めた 3 か所、root では chmod 000 の試験を skip する理由も足した）
  - Hook の入力の BOM: 先頭の U+FEFF 1 つだけを受ける（バイト列・文字列とも）。2 つ目・途中の BOM は不正な入力で何もしない ✅検証済（`hook-input-bom`）
  - 排他の判定: 期限で切られた判定・書く時点で期限を過ぎた判定は `lock-support.json` に書かない。最後の子の回収は 50 ms 以上待つ ✅検証済（`probe-deadline-no-cache`・`probe-final-kill-floor`）
  - 案内のコマンドに入れる sessionRef は 64 桁の小文字 16 進だけ（違えば案内も block も組まない） ✅検証済（`render-session-ref-shape`）
  - 区切りの前半で発言を記録できなかった（utterance が null）発言は、経路の値が null でも出力しない ✅検証済（`boundary-null-utterance`）
  - 状態表示の `ok` は、先頭の終了・EOF・グループの消滅を、どれも `endAt` までに観測したときだけ ✅検証済（`status-ok-only-by-end`）
  - Stop で経路が無い・壊れて隔離したときは、`onStop` を呼ばず、`ORIGIN_MISMATCH` の診断も残さない ✅検証済（`stop-route-not-ok`）。壊れた経路は隔離して今の起点で作り直す ✅検証済（`handle-corrupt-state`。2026-12-16 から、作り直した経路は起点を確かめるまで「仮」。下の「PR #210 のレビューの修正」）
- **/code-review（high）の 4 件の確認**（最後の修正の後。指摘ごとに本物の Hook（`runHook`）とターン付き CLI（`runTurnCli`）で場面を再現してから判断した。`npm test` は 889 件すべて通過、失敗・skip・todo 0 ✅検証済）
  - 1　本人が分からない find（キャッシュが期限切れで `/me` がつながらない）が免除も `report_required` も付けず、Stop が find を求めて止めていた → 直した。検索失敗と同じく免除して `report_required` を返す ✅検証済（`find-identity-unavailable-exempts`・`find-identity-unavailable-other-principal`。修正を戻すと両方落ちる）
  - 2　結ばれた 3B の形の経路は、本人のキャッシュが無いと復旧しない → 決めること 1・§9.3 の「休止。自動の復旧を前提にしない」のとおりで変えない（承認: Astra 2026-12-16）。試験で固定した ✅検証済（`legacy-route-dormant-without-cache`）
  - 3　鍵だけを替えた直後の Stop が止めない → 決めること 2・4・5 と IF-02 の「Stop が対象にできる印」のとおりで変えない（承認: Astra 2026-12-16。[§9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15)）。試験で固定した ✅検証済（`key-rotated-stop`）
  - 4　経路を読めない（EACCES）発言でセッション側も切り離さない → 決めること 1 の「確かめられない場合は、経路もセッションも変えず」のとおりで変えない（承認: Astra 2026-12-16）。読めるように戻った直後の Stop が前の印で 1 回止まることを既知の限界に足した ✅検証済（`route-unreadable-boundary`）
- **既知の限界**（決めること 4）　401 / 403 を受けて、無効化の世代のファイルを置き換えることも消すこともできないとき、その呼び出しは中止する（診断 `REVOKE_FAILED`、以後の通信 0 回、本文を返さない）。ただし、状態の置き場が書けるように戻るまで、ほかのプロセスは古い本人のキャッシュを使いうる。`cache/` だけが書けない場合は世代のファイルの置換で無効化が効く（`revoke-cache-dir-unwritable` ✅検証済）。

#### PR #210 のレビューの修正（2026-12-16）

Astra が `6b0504b` をレビューし、A〜D を直すまでマージ保留とした。修正は同じ日に再レビューを受け、A〜D は受け入れられた（[再レビューの修正](#pr-210-の再レビューの修正2026-12-16)）。決めた動きは [03-hook-typescript.md §9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15)、残る限界は [§9.6](03-hook-typescript.md#96-3c-の既知の限界)。`npm test` は Node 26 で流し、どれも失敗・skip は 0。追試は Astra のスクリプトの 26 判定で、修正前は 14 件が不一致だった。どの修正も、試験を先に足して修正前に落ちることを見てから直し、直した所を壊すと試験が落ちることを確かめた ✅検証済（試験を実装の後に足したものは、壊して落ちることだけを確かめた）。

| 修正 | コミット | `npm test` の件数 | 追試の不一致 |
|---|---|---|---|
| A　401・403 をヘッダーで決める | `579edf6` | 次の行とまとめて流した | 同左 |
| D1　旧い所属の印への report・none を断る | `b1a2e64` | 901 | 10 |
| C・D2　通信・鍵の待ちの間に設定・所属が変わったら、保存も出力もしない | `73e301d` | 914 | 6 |
| C・D2 の続き　区切りの後半・Stop のリセット・最初の `POST /context` | `a50f26d` | 918 | 6 |
| B　仮の経路 | `7337a37` | 1,000 | 0 |
| B の続き　プロジェクト・接続先・本人が違う、別の起点のセッションを探す | `b12947f` | 1,060 | 0 |
| B の続き　前半が経路に書けなかったときも探す | `66aac38` | 1,086 | 0 |
| R184 を正式な比較条件にする（試験だけ） | `c868340` | 1,088 | 0 |
| A の続き　400 以上はどれもヘッダーで決める | `686dd09` | 次の行とまとめて流した | 同左 |
| ターン付き操作の照合のたびに設定を解決し直し、本体を送る直前にも確かめる | `7f54894` | 1,101 | 0 |
| A の続き　600 以上の規格外の状態コードで落ちないようにする | `99e9571` | 1,128 | 0 |

- **期待を変えた既存の試験**　`b9-status-config-rewrite`: 子に渡す値は開始時のままだが、設定が変わったので表示は出さない（レビュー C）。`rebind-refused` の起点の行: 後半が先に見つけるので、診断の段階が `issue` から `before-request` になり、`/context` は 0 回。R184 の比較の試験は、承認された条件に書き直した。`transport-others-wait-end` は、本文を待つ応答を 200・201・299 だけにした（400・402・404・405・500 は `transport-error-by-header` に移した。`transport-auth-by-header` を広げて名前を替えた試験）。`turnops-stale-after-relock` と `turnops-identity-changed-during` は、送る直前の照合が増えたので、照合の回数の期待を 1 回増やした（結果の期待は同じ）。
- **`7f54894` で変わった動き**　本人が分からない find で、`/me` を待つ間に設定が変わっていたとき、免除をやめて `DENIED`（解決できなければ `CONFIG`）にした。追試の参考記録 `unknown-me-config-changed` は、免除（`exempt`）から `DENIED`・`open` に変わった。
- **Node 24.0.0 で見つけた試験の書き方の誤り**　製品コードの不具合ではない。ディレクトリを指すリンクを `rmSync` で消すと断られる（`274c1ef` で `unlinkSync` に変えた）。`t.test` が Promise を返さず、部分試験より先に後始末を数えていた（`6d2c67c` で、数えるのも最後の部分試験にした）。
- **最終の結果**　`187a126`（この後のコミットは、この記録だけ）。`npm test` は Node 26.14.0 と 24.0.0 のどちらも 1,129 件すべて通過、失敗・skip 0。`bash tests/run_all_tests.sh --strict` は全 10 種類が通過し、終了 0。追試は 26 判定すべて一致 ✅検証済。macOS は流していない ⚠️未検証。

#### PR #210 の再レビューの修正（2026-12-16）

Astra が `77a4d66` を再レビューした。**判定: A〜D の修正は受け入れ。R1〜R3（仮の経路の処理）を直すまで、マージと 3D は保留。** R1〜R3 の修正（`a364f66`）に対する再レビューは条件付き承認で、条件は期限の判定の抜け 1 件（下の「`a364f66` の再レビュー」）。Astra の手元では、Node 24.0.0 と 26.14.0 で `npm test` が各 1,129 件通過、前回の追試が 26 判定すべて一致。新しい追試は 22 判定のうち 14 件が不一致だった（R1 が 3、R2 の照合が 6・期限が 4、R3 が 1）。

- **R1**　経路が失われ、元のセッションが読めず、プロジェクトなども変わると、別の起点が経路を確定した → 会話の起点を経路と別の場所にも記録する。
- **R2**　残っているセッションを探し終えた後に、設定・本人と期限を見ずに経路とセッションを変えた → 変える前に確かめ直す。
- **R3**　仮の経路に残った clear の予定を Stop が当てた → 起点を確かめた処理だけが当てる。

決めた動きは [03-hook-typescript.md §9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15) の「仮の経路」「起点の記録」。Astra の判断は次のとおりで、書いた範囲より広げない。

| 確認したこと | Astra の判断（2026-12-16） |
|---|---|
| 本人の取得の失敗と設定の変更が重なった find | `DENIED`、印は open のままで承認。変更が無ければ `UNAVAILABLE` と免除、設定を解決できなければ `CONFIG` のまま |
| 両方の起点の有効なセッションが残った会話 | どちらも選ばず案内しないことを承認。自動の復旧・削除は求めない。3F で有効にする前に手順を残す |
| 元の記録が無い場合と読めない場合 | 起点を示す情報が一度も保存されず、残っているセッションも無いなら、新しい会話としてよい。読めない・壊れた・未知の形式のまま別の起点に渡すのは差し戻し（R1） |
| 保存の後・出力の直前に設定が変わって残る印、compact 中などに失われる表示のリセット | 3C の既知の限界として許容 |
| 探索の上限 500 ms | 維持 |

| 修正 | コミット | 実装の前に落ちた試験 |
|---|---|---|
| R1　起点の記録 | `6f16963` | 167 件 |
| R2　探索の後の確かめ直し | `ed35ae2` | 153 件 |
| R3　仮の経路の Stop と、遅れた後半 | `a0c5d48` | 17 件 |
| 前半と後半の間に別の起点が記録を書く場合（試験だけ） | `9cb1f66` | 実装の後に足した。後半の記録の照合を外すと 10 件落ちる |
| 後片付けを Node 24.0.0 でも効くようにする（試験だけ） | `de6efb6` | — |
| 独立したレビューの指摘　セッションを書く直前の読み書きを終えてから設定・本人を照らす | `954361a` | 105 件 |

- **`npm test`**　`de6efb6` では、Node 26.14.0 と 24.0.0 のどちらも 1,526 件すべて通過、失敗・skip 0 ✅検証済。`954361a` では、どちらも 1,670 件すべて通過、失敗・skip 0 ✅検証済。ほかのコミットの全件は記録していない。
- **独立したレビュー**（`77a4d66..de6efb6`。同じモデルの別の担当）　R1〜R3 の受け入れ条件を満たす。でたらめな順の操作 20,000 通りで違反 0 ✅検証済。Minor が 1 件: 確定した経路で、起点の記録の読み取りが設定・本人の照合とセッションの書き込みの間に入り、その間の変更を見落とす（発言・clear・Stop）。`954361a` で直し、未確定の経路・印の発行・summary の記録の同じ隙間も合わせて直した。
- **書いた後に変更が見つかったときに残るもの**（`954361a`）　どちらもセッションは変わらない。
  - 経路の確定を書く間に変わった: 経路は確定したまま（起点は確かめ終えている）。リセットは経路に残る。
  - 印の予約を書く間に変わった: 予約だけが残る（セッションの書き込みに失敗したときと同じ）。
- **期待や準備を変えた既存の試験**
  - `status-unauthorized` の全体の期限切れ: 期限が切れる時点を、イベントの前から状態表示の途中に移した（確かめる内容は同じ）。元の準備は起点が未確定で、R2 により状態表示も出さなくなるため。確定した経路での元の動きは `status-deadline-confirmed` を足して固定した。
  - `provisional-confirm-fails-*` と `provisional-confirm-fails-startup`: 後半の書き込みが記録 → 経路の 2 回になったので、失敗させる書き込みを 1 回目から 2 回目に移した。セッション・経路・出力の期待は同じ。
  - `still-valid-before-write`（`954361a`）: 後半の照合が 2 回に増えたので、偽を返し始めるのを 3 回目からにし、回数の期待を `[2, 3 か 2]` から `[2, 2, 3 か 2]` に変えた。結果の期待は同じ。
  - 経路を失わせる補助の関数 `lostRoute`: 既定で起点の記録も消す。前からある試験が、記録で止まらずに、セッションの照合と探索まで届くようにするため。
- **変異の確認**　23 件のうち 22 件で試験が落ちた ✅検証済（R1 が 13、探索を止める変異が 1、R2 が 6、R3 が 3）。探索を止めると 50 件落ちる。残る 1 件（仮で書いた自分の経路が失われた後の、遅れた後半の判定を外す）は、読める経路が無ければ当てる予定も無く、結果が変わらない。`954361a` では、足した照合を 1 つずつ外すなどの 9 件すべてで落ちた ✅検証済。
- **時間**　UserPromptSubmit の全体（同じプロセスの中・スタブのサービス、中央値を 2 回ずつ、`77a4d66` → `de6efb6`）は、確定した経路で 2.51・2.46 → 2.45・2.51 ms、初めての発言で 1.57・1.55 → 1.61・1.61 ms。記録の読み取りは 1 回約 0.01 ms（発言ごとに 2 回）、書き込みは約 0.06 ms（会話ごとに 1 回。WSL2 の ext4）。`954361a` の照合の追加で 1 発言あたり約 0.2 ms 増えた（`1701faf` → `954361a`。確定した経路で 2.47・2.50 → 2.64・2.69 ms、初めての発言で 1.62・1.66 → 1.86・1.98 ms）。
- **追試**　前回の追試は 26 判定すべて一致。新しい追試は 21 判定のうち 20 件が一致 ✅検証済（`de6efb6`・`954361a` とも）。22 でなく 21 なのは、R1 の修正で両方の起点の共存を作れなくなり、競合の 1 件が発生しないため。
  - 一致しない 1 件は `other-ref-unknown`。別の起点（O2）は求めどおり断る。追試は、壊れた・読めない場合と違い、未知の形式にした O1 のセッションを元に戻さずに O1 を続ける。O1 は使えない自分のセッションを隔離し、その発言だけは何も出さない。これは前からの決まりで、`handle-corrupt-state` が固定している。
  - 追試の写しで確かめた: 元に戻す処理を足すと 21 判定すべて一致、戻さずに O1 がもう 1 回発言しても 21 判定すべて一致。独立したレビューでも、元に戻せば一致することを確かめた ✅検証済。Astra も、追試の復旧処理に未知の形式を含めていなかった不備と確かめ、元の追試を直した（2026-12-16。製品の変更は不要）。
- **`a364f66` の再レビューの前の結果**　`5b2ab47`（この後のコミットは、この記録だけ）。`npm test` は Node 26.14.0 と 24.0.0 のどちらも 1,670 件すべて通過、失敗・skip 0。`bash tests/run_all_tests.sh --strict` は全 10 種類が通過し、終了 0。前回の追試は 26 判定すべて一致。新しい追試は 21 判定中 20 件が一致し、不一致は `other-ref-unknown` だけ（追試の写しに元のファイルの復旧を足すと 21 判定すべて一致） ✅検証済。macOS は流していない ⚠️未検証。

##### `a364f66` の再レビュー（2026-12-16）

**判定: 条件付き承認。** 下の期限の判定を直し、試験と CI が通れば、Astra のレビューは完了。マージは人が判断する。

- **確認事項への回答**
  - `other-ref-unknown` の不一致は、Astra の追試の復旧漏れ。元の追試を直した。製品の変更は不要。
  - 起点の記録が無く、参照の違う元のセッションも読めない場合の限界を、3C で承認。
  - 経路と起点の記録の両方が使えない会話は、案内を保留する方針を承認。3F の復旧手順では、記録だけを安易に消さず、同じ会話の経路とセッションを確かめ、復旧の根拠を失わないようにする。
- **直した 1 件（R2 の続き）**　起点の記録を書く間に探索の上限（500 ms）か全体の期限に達しても、経路を確定し、前の報告の確定と usage の起動まで進んでいた。経路を確定する前に期限も確かめる。書き終えた記録は残す。Astra のパッチ（修正 1 行と回帰試験 `record-deadline-*` 10 件）を確かめて当てた。試験だけを当てると 10 件すべて落ち、修正を当てると通る ✅検証済。
- **最終の結果**　`8d2a87d`（この後のコミットは文書だけ）。`npm test` は Node 26.14.0 と 24.0.0 のどちらも 1,680 件すべて通過、失敗・skip 0。Astra の追試は 3 つとも（26・21・18 判定）、両方の Node ですべて一致。`bash tests/run_all_tests.sh --strict` は全 10 種類が通過し、終了 0 ✅検証済。macOS は流していない ⚠️未検証。

### 3B からの引き継ぎ（3C）

- 状態表示のプロセスグループが空になったことを、`process.kill(-pgid, 0)` の ESRCH で確かめる。
- 状態表示の子に `GIT_TERMINAL_PROMPT=0` を渡す。
- `probeLockSupport` を呼ぶ時期を決める。初回の利用前と保存先の変更時を基本にし、発言のたびに別プロセスを起動しない。判定できなければ v1 を始めない。
- [replay-p03a.md](replay-p03a.md) の `replay-find-locked-chain` の差の表を、再生比較で認める唯一の状態の差として使う。
- `--session` の CLI への接続は、Adapter と一緒に試験の中で行う。利用者への配布は 3F。
- 本人の変化: 3B では sessionRef を本人から作るので、本人が替わると別のセッションに見え、`DENIED` ではなく CONFLICT・印なしになる。Adapter は今の `/me` から `ctx.session.ref` と `principalKey` を作り、本人の変化が `DENIED` として出るようにする。
- 鍵の付け替え: 保存した照合値は鍵の指紋を含むので、鍵を替えたセッションではもう印を発行しない。新しいセッションとして扱うか、開いた印が無ければ照合値を付け替えるかを決める。
- `model.ts` の `Todo`・`ContextItem` は最小の仮の形。`/context` の応答に合わせる。
- 互換 GET の URL の上限（2,048 バイト）の判定は、Adapter の `compatGet` に任せている。
- detach と sessionStarted は、`event.sessionId`・`projectId` を ctx と照らす前に `ctx.session.ref` のセッションを変える。Adapter は食い違いの無い ctx を渡す。
- 再生で本人情報のキャッシュを捨てる部分（`identityCached`）は、世界の模型が代わりにしている。本物の Adapter の動きで確かめる。
- summary は `/context` の後に照合値を取り直す（Astra 指摘 4）。3B では同じ `ports.binding()` を 2 回呼ぶ。3C で有効なキャッシュを使い、毎回の追加 HTTP にしない。
- v1 は経路とセッションの両方に書けないと、todo も `/context` も出さない。legacy の R305（todo だけ）に当たるのは「経路は書けて、セッションと予約に書けない」場合。比べるときは書けなくする場所をそろえる。

### 旧版の /context との互換性

2026-12-15、POST 導入直前の `00cc84f` の `memory-service/` を一時領域に展開し、Python 3.14.4・FastAPI 0.168.0・httpx 0.29.0 の TestClient で `main.app` に直接要求した。空の一時 DB、認証なし、合成した query を使用。`/context/replay` は POST が 405（Allow は GET）、GET が 200。これは旧実装 1 版のルートを確認した結果。旧版の全機能や v1 の動作は保証しない。

3C では同じ旧版の形を返すスタブで、summary が `/health` + `POST`（405）+ 互換 GET の 3 回で注入し、index は GET 0 回になることを確かめた（`old-service-summary`・`process-old-service-summary`・`compat-old-shape` ✅検証済。旧版の実物には接続していない）。

⚠️ 他の旧版・実運用の中継経由は未確認。3C で同じ旧版への接続を再現し、3F では対象の中継がある場合に合成した発言で状態コードとログの扱いを確かめる。404 / 401 / 403 / 5xx では互換 GET を行わない。

## 3D　編集、非同期処理、再送

- [編集](../../../../.claude/hooks/post-edit.sh) は自動要約が有効なら保存 0 回。無効で成功時だけ work・importance 0.3・build・hook:post-edit・分類・タグ・session_id・ファイル情報を照合する。除外ファイル、編集失敗、再入は保存 0 回。保存応答を失っても再送しない。
- 要約の二つの設定元、Stop の登録順の入れ替え、stop_hook_active、ワーカー内の呼び出し、バックアップの 24 時間境界を試す。登録数と実際の起動回数を別に数える。SessionStart の要約起動は 0 回。
- B3　3B の 4 発言で HTTP 本文を再確認し、受理と拒否が混在しても 1 発言ごとに照合する。送信禁止を作成時・送信時に別々に指定。報告 20 / 21 件、items 100 / 101 件、matched 500 / 501 件、要求のバイト上限、結果の欠落・順序逆転・一部拒否・422・受理後切断を試す。同じ印を分割せず、再送後もサーバーでの受理は一意。

### 3C からの引き継ぎ（3D）

- `spawnBackground("usage")` を、本物の送信役の起動にする。PostToolUse・PreCompact・SessionEnd を v1 に移す。
- 送信の前に `/me` を確かめ直し、本人が同じで、所属が印の所属と同じときだけ送る。違えば保留する。本人が分からなかった間に受けた報告も保留する。
- `/context` の 401・403 と、前の報告の確定が同じ発言で重なると、キャッシュは無効になり出力も無いが、usage の起動は 1 回頼まれる（区切りの後半で確定した後に 401・403 を受けるため。`/me` の 401・403 では後半に進まないので、確定も起動も無い。3C は起動のスタブなので、送信は観測していない）。3D では、その接続先の未送信分を保留し、同じ認証情報ですぐに送らないことを試験する（Astra の再レビュー 2026-12-16 でも引き継ぎとして確認）。
- 表示を確認できない印を集計に入れない（Astra 2026-12-16、再レビュー）。印を保存した後、出力の直前に設定が変わると、見せていない印が残る（[§9.6](03-hook-typescript.md#96-3c-の既知の限界) の「保存した後、出力の前に変わった場合」）。下の 3B からの引き継ぎの「発行を終えていない印」と合わせて扱う。

### 3B からの引き継ぎ（3D）

- 件数と形の検査は通るのに、サーバーで変換した後に `USAGE_MAX_REPORT_BYTES`（1,000,000）を超える本文がある。例: 4 場面、各発言に matched 500・items 100、8 桁の ID、20 発言で 777,591 バイトの本文が、変換後の上限で 422 になり、保存は 0 件。同じ本文の先頭 1 発言だけなら 200 で受理された（Astra の追試）。422 は発言ごとに切り分け、確定済みの本文は変えない（[usage.ts](../../../../memory-service/src/routes/usage.ts)）。
- 再生の flush は、確定した差分の取り出しを試験の側で作り直しており、送付済みの数（acked）も世界の模型が覚えている。本物の巡回の入口と送付済みの状態に置き換える。
- 一度も案内しなかった印（セッションの保存の直後の異常終了や、経路だけの書き込みの失敗）はセッションに残り、24 時間の巡回で `matched:[]` の interrupted として送られる。Astra の追試（経路の最後の保存だけ失敗・セッションの保存の直後に異常終了）では、次の人の発言を経て 24 時間と 1 ms 後の巡回と送信本文の組み立てで、正常に案内して中断した印と同じ interrupted の本文になった。**Astra の推奨どおり、発行を終えていない印は集計の対象外にする。** 送信の直前に最新の経路と比べるだけでは、正しく案内した過去の中断と区別できない。3D で発行の保存が終わったことを印で見分けられるようにしてから、送信を有効にする。
- 利用報告の本文: `Object.entries(matched)` は整数に見えるキーを先に並べ替える（500 件で切るとき、ID の形で残る件が変わりうる）。同じ出どころの重複は除いていない（サーバーは先に書いた方を使う）。

### 3D の結果（dcdeb46 時点）

対象は `dcdeb46`（`measure.log` の時間だけは `488a0dd`）。どれも**試験だけで使う**実装で、配布物・`bin/isac`・`.claude/hooks`・Memory Service のソース・再生の基準データ（`golden`・`scenarios`・`expectations.json`）は `origin/main`（`20cc093`）から変えていない。その後の `4929de4`（1 MiB を超える編集の入力の診断）の統合と再確認は、下の「`4929de4` での再確認」。仕様は [IF-02](interfaces/events.md#送信役と保留印3d) と [詳細設計 §10](03-hook-typescript.md#10-phase-3d-で確定した判断)。

**この時点で入っていなかった分**　この節は `dcdeb46` の時点の記録。登録の同時実行と再生比較（計画の Task 8）と変異 21 は、まだ含まない。その後の状況は [Task 8 の統合後の結果](#3d-の結果task-8-の統合後2026-12-17)。

**単体・通しの試験**　✅検証済。ホストの Node `26.14.0`・`24.24.0`・`24.0.0` で `packages/` の試験を流し、どれも 1,850 件が成功、失敗 0・取り消し 0・スキップ 0。一時 HOME と偽の `docker`・`claude` で隔離し、実物の呼び出しは 0 件。

**全体の試験**　✅検証済（`dcdeb46` の未変更の作業ツリー、`--strict` 相当の 11 分類がすべて PASSED。分類の SKIPPED は無い。Hook テストの中の Typo 検出の 1 件は、試験用の Memory Service に `isac` のプロジェクトが無いと飛ばす作りで、飛ばしている）。API 1,227、権限 48、Agent Drain 37、Memory Service の単体 237、Cloudflare 版の API 483・権限 44・固有の確認 13、管理画面の単体 188・通し 12、Workflow 67 と、Hook・統合・Todo・CLI。終了値は 0（開発の統括役の確認。ログには終了値と引数を残していない）。この時点では、Task 8 と `/code-review` の修正を入れた後にもう一度流すこととした。

**`4929de4` での再確認**　✅検証済。`dcdeb46` に、1 MiB を超える編集の入力の診断を統合した版。ホストの Node `26.14.0`・`24.24.0`・`24.0.0` で `packages/` の 1,855 件がすべて成功、失敗 0・取り消し 0・スキップ 0（増えた 5 件は入力の上限の試験）。全体の試験（`--strict`）の 11 分類はすべて PASSED（終了値 0 は開発の統括役の確認）。Hook テストの中の Typo 検出の 1 件は、上と同じ理由で飛ばしている。下の変異の確認と Hook の時間は、この版では取り直していない。

**実サービスとの確認**　✅検証済。`tests/test_agent_drain.py`。サービスは Node を `24.24.0` に固定した専用のコンテナ（`tests/docker-compose.agent-drain.yml`、ポート 8202）で、要求を送る前に版の一致を確かめる。サービスの版が指定と違えば HTTP 0 回で止まる（環境の不一致は、製品の試験の結果に数えない）。ホストは Node `26.14.0`、サービスは `24.24.0`。

| 試験 | 確かめたこと |
|---|---|
| `test_drain_usage_batch` | 4 発言が `GET /usage/daily` に反映され、送信役を 2 回動かしても件数が増えない |
| `test_drain_oversized` | 20 発言の本文が 422 で保存 0 件になり、1 発言ずつ送り直して反映される（POST は 1 + 20 回） |
| `test_drain_team_changed` | 所属が変わると、印の所属の分を送らない |
| `test_edit_store`・`test_edit_store_tags_without_warning` | 編集の記録が保存され、タグの警告が出ない（`a.ts`→`javascript`、`a.c`→`c`、`README`・未知の拡張子→`file-edit`） |

**HTTP の回数**　✅検証済（スタブと上の実サービス）。

| 起動するもの | 要求 |
|---|---|
| 送信役の本人の確認（`/me`。鍵が無ければ `/health`） | 1 回の起動で最大 1 回 |
| 送信役の `POST /usage/report` | 20 発言ごとに 1 回。20 発言の要求が 422 なら合わせて 21 回。500 などでは分割も再送もしない |
| 巡回だけの起動・送る候補が無い・`ISAC_SKIP_USAGE_SEND=1`・起点の本人のキャッシュが使えないか保留中 | 0 回 |
| 編集の記録 | `POST /store` が最大 1 回。`/me` は呼ばない |
| Stop・PreCompact・SessionEnd・SessionStart の Hook | 0 回 |

**変異の確認**　✅検証済。`dcdeb46` で 37 か所を 1 つずつ壊し、すべてで対象の試験が失敗した（壊す前と戻した後は成功）。番号は [3D の実装計画](../../plans/2026-12-16-agent-runtime-p03d.md) のもので、01〜20・22〜25 の枝番を含む。21 はこの版では未実施（下の「Task 8 の統合後の結果」で確かめた）。途中の版で 3 つ（06・09・18a）が生き残り、試験を足して解消した。`drain-unshown-stop-none` は 01 で、`edit-once` は 18a で落ちないが、同じ変異を別の試験が捕まえる。実サービスの試験には、本人の確認の省略・422 の切り分けの削除・手元への反映の削除など 6 つの変異を別に当て、すべて失敗した。

**Hook の時間**　`afterWrite`（表示の記録）を足した後に測り直した。`488a0dd`、Node `v26.14.0`、各 20 回、試験用のマスク、ローカルのスタブ、WSL2。中央値 / 最大値 ms。括弧は 3C の値。どれも終了 0、残ったプロセスグループ 0。`488a0dd` の後の 2 つのコミットは、試験の差し込み口（`drain.ts` の 3 行）と試験だけで、測り直していない。

| 場面 | 時間 | HTTP |
|---|---|---|
| 通常（初回） | 71 / 77（70 / 77） | `/me` 1 + `/context` 1 |
| 通常（継続） | 66 / 76（67 / 70） | `/context` 1 |
| 既出あり（summary） | 66 / 71 | `/context` 1 |
| 背景の通知 | 49 / 54（52 / 54） | 0 |
| 遅延（初回） | 3,071 / 3,079（3,070 / 3,074） | `/me` + `/context` |
| 遅延（継続） | 3,066 / 3,070 | `/context` + `/health` |
| オフライン（初回・継続） | 58 / 60、53 / 56（60 / 66、55 / 58） | 0 |
| 状態表示 | 79 / 83（81 / 84） | 0 |
| 状態表示（孫が TERM を無視） | 4,362 / 4,365（最大 4,368） | 0 |
| 鍵なし（継続） | 70 / 76 | `/context` 1 |
| 排他の判定あり（初回、判定のキャッシュなし） | 96 / 108（101 / 104） | `/me` + `/context` |

計測の設定は裏の起動を行わないので、送信役とバックアップを切り離して起こす時間は含まない ⚠️未計測。

**分かっている限界**

- **1 MiB（1,048,576 バイト）を超える Hook の入力は読まず、何も記録しない**（`dcdeb46` では診断も残らない。`4929de4` からは、PostToolUse だけ、入力の内容やパスを含まない `INPUT_TOO_LARGE` の診断を 1 件残す。自動要約のワーカーの中では残さない）。大きな内容の `Write` の編集の記録も残らない。legacy は大きさで切らない（旧版との差）。
- 編集の記録は、結果が分からなくても再送せず、接続に失敗しても通信失敗の記録を書かない。
- `shown` が付かなかった発行（出力の後の記録が鍵の時間切れなどで失敗）は、案内を見せていても送らない（少なく数える方を選ぶ）。
- 保留印の保証の限界は [詳細設計 §9.6・§10](03-hook-typescript.md#10-phase-3d-で確定した判断)。
- macOS は ⚠️未検証。実際の Claude の `Edit` / `Write` の `tool_response` の形と、標準出力の後の記録にかかる時間も ⚠️未検証。

### 3D の結果（Task 8 の統合後、2026-12-17）

Task 8（登録の同時実行と再生比較）は、`d3e3227` で `feat/agent-runtime-p03d` に統合した。そのあと、試験だけを 2 回直した。どちらも製品のソースは変えていない。

| コミット | 内容 |
|---|---|
| `d3e3227` | 登録の同時実行の試験（`claude-registrations.test.ts`）、3D のイベントの再生比較、`expectations.json` の R091・R094・R097 の理由の訂正、[replay-p03a.md](replay-p03a.md) の更新 |
| `3b150bf` | R310 の旧版の起動履歴を、2 つの Hook（`on-session-start.sh`・`on-auto-summary.sh session-start`）の分で照合する（`d3e3227` の試験は 1 つ分として比べていた） |
| `43f7562` | 再生の途中でエラーがあれば、比べ方や承認した差にかかわらず、その手順の比べる項目をすべて失敗にする |

**登録の同時実行**　✅検証済。`claude-registrations.test.ts` は、v1 の Hook と、隔離先にコピーした `on-auto-summary.sh`（ワーカーは引数を記録するだけの偽物）を一緒に動かし、登録の数・Hook の呼び出し・ワーカーの起動を別々に数える（`reg-stop`・`reg-compact-end`・`reg-start`・`reg-edit`・`reg-worker`・`reg-isolated`）。

**旧版との差**　`ISAC_SKIP_USAGE_SEND=1` の SessionStart では、legacy は送信役を起こさず、v1 は手元の巡回のために 1 回起こす（R310）。**人が、承認する差は R184 と R310 の 2 件に限ると決めた（2026-12-17、Astra 確認・利用者承認）。** どちらも spawns が「旧版 0 回・新版の usage 1 回」の場合だけを通し、ほかの値は失敗にする。状態の比較は変えない（[replay-p03a.md §9](replay-p03a.md#9-3c3d-の-v1-の再生の結果)）。

**単体・通しの試験**　✅検証済。`43f7562` で、ホストの Node `26.14.0`・`24.24.0`・`24.0.0` の `packages/` の試験が、どれも 1,891 件すべて成功、失敗 0・取り消し 0・スキップ 0。`3b150bf` でも同じ 3 つの版で 1,891 件すべて成功。

**変異の確認**　✅検証済。`43f7562` で、[3D の実装計画](../../plans/2026-12-16-agent-runtime-p03d.md) の 01〜17・23〜25 の 30 件と、18〜22 の 8 件（枝番を含む）を 1 つずつ当て、38 件すべてで試験が失敗した。壊す前と戻した後は、どちらの組も失敗 0。`drain-unshown-stop-none` は 01 で、`edit-once` は 18a で落ちないが、同じ変異を別の試験が捕まえる。

**全体の試験**　✅検証済。`43f7562` で `bash tests/run_all_tests.sh --strict` を流し、終了値 0、11 分類がすべて PASSED（版と終了値は開発の統括役の確認）。Hook テストの中の Typo 検出の 1 件だけは、試験用の Memory Service に `isac` のプロジェクトが無いため飛ばしている。

**`/code-review`**　`high` で `dcdeb46..d3e3227` を対象にし、統合を妨げる指摘はなかった。軽微な指摘 3 件（再生のエラーの検知・本文の整合・旧版の説明）は、`43f7562` とこの文書の更新で対応した。最終版への `/code-review` の再実行はしていない。

**未実施**　実サービスとの確認・HTTP の回数・Hook の時間は、上の `dcdeb46` 時点の節の値のままで、ここでは取り直していない。macOS と実際の Claude は ⚠️未検証。

### 3D からの引き継ぎ（3E）

- 編集の記録のマスクも本物にする（`/context` の発言と同じ差し込み口）。絶対パス全体を 1 回だけマスクしてから、ファイル名・ディレクトリ・分類を作る。
- ファイル名だけに当たる検出対象が無いかを確かめる（絶対パス全体のマスクでは、ファイル名単独の形に当たらないことがありうる）。

### 3D からの引き継ぎ（3F）

- `hook.mjs` に送信役の入口（`drain`・`drain --sweep-only`）を持たせ、配る版ごとに自分の形式を送る。
- 非常停止の確認を、巡回の前・`/me` の前・各 POST の前・編集の保存の前・裏の起動の前に足す。
- **有効にする前に必ず**: 見せていない印で Stop が 1 回止まる限界に対処する（3D は集計から外すだけ）。 → 第 1 段階で対処した（[3F の結果](#3f-の結果第-1-段階2026-12-18)）。
- `isac status` に、未送信・保留・破棄の件数を出す。`logs/runtime-usage.log` の後片付け、持ち主の無い・読めないセッションのファイルと `drain-hold/` の残りの掃除。
- 実際の Claude で `Edit` / `Write` の `tool_response` の形と、標準出力の後に `shown` を記録する時間を確かめる。

### 範囲外の気づき（3D）

- Memory Service を Node `24.0.0` で動かすと、利用報告が 500 になる（[sqlite.ts](../../../../memory-service/src/db/sqlite.ts)）。3D はサービスのソースを変えず、試験のサービスを `24.24.0` に固定した。別の issue で扱う。

## 3E　マスクと検索の差

- 合成した検出対象、複数行、改行の違い、全角と絵文字、長い入力、切り詰め位置をまたぐ値を両実装に通す。マスク後の本文と検出結果、時間切れ時の扱いを比べる。定義の配布漏れも失敗にする。
- index と summary の POST、summary の互換 GET、ターン付き find、編集保存で本文・URL・診断・状態に元の検出対象が出ない。失敗時は原文を送らず、発言なら案内・印・停止なし。POST を省いた場合と 401 / 403 / 5xx・時間切れでは GET は 0 回。
- 互換 GET はエンコード済み絶対 URL が 2,047 / 2,048 / 2,049 バイトのとき 1 / 1 / 0 回。日本語・空白・予約文字と他の引数を含めて測る。超過時の切り詰めや再送は 0 回。端末ログに URL を残さず、サーバーや中継に残り得る検索語の扱いを確認する。
- [検索評価](../../../EVAL_context.md) は同じ試験用データでマスク前後の ID と順位を比較。説明できない差を記録し、3C の時間計測を実際のマスク込みで繰り返す。

### 3C からの引き継ぎ（3E）

- `io.mask` を本物の TypeScript のマスクにする。互換 GET の URL の上限（2,047 / 2,048 / 2,049 バイト）を本物のマスクで試し直し、上の時間の計測（試験用のマスクで測った）を本物のマスクでやり直す。

### 3E の結果（2026-12-17）

[3E の実装計画](../../plans/2026-12-17-agent-runtime-p03e.md) の Task 1〜7 の実装と試験コードを作った。配布する入口には配線していない（3F）。基準は `aa27b32`。版は Node 26.14.0（Linux・WSL2。`packages/` の試験は 24.0.0 でも流した）。

**人の判断**（2026-12-17、ユーザー確定）

- **A**: 定義を外のファイルに移すと起こる「定義が無くて失敗する」のために、legacy の `post-edit.sh` の失敗時だけを直す（保存せず終了 0。成功時の動きと再生の基準データは変えない）。
- **B**: 検出対象の一部が残るときは `FILTER_FAILED` にして送らない。置き換えの結果は `sensitive-filter.sh` と同じにする。

**sh と TypeScript の違い**。置き換えの結果（`filtered`・`detected`・`masking_error`）は同じで、違うのは送るかどうかだけ。TypeScript は次の入力を送らない（sh は、検出対象の一部を残したまま `masking_error:false` を返す）。

| `residue` | 入力の形 |
|---|---|
| `overlap` | 先の置き換えが次の一致の頭を食う形。`Authorization: Bearer <JWT>`（payload と署名が残る）、`aws_secret`（40 文字ちょうど）の直後の GitHub のトークン、`secret_secret_…`、`AKIA…AKIA…`、区画が 4 つ以上の JWT |
| `budget` | 残りの検査の量が `16 × バイト数 + 4096` を超える形（`password=` の連続など）。調べ切れないので送らない |

**試験した内容**

| 対象 | 確かめたこと |
|---|---|
| `mask-golden.json` | 変更前の sh（`aa27b32`）の出力を基準にした。変更後の sh と TypeScript の両方が一致する。定義を隣に置いた配置でも、変更前の sh は単独で動く（定義を読まない） |
| `packages/test/mask-compat.test.ts`（16 件） | 両実装の一致、残りの検査と全位置の総当たりの一致、定義 38 件の当たり、切り詰め位置をまたぐ値、線形化した 3 パターンと変更前の形の一致、定義の欠落・不正、長さ 0 に一致する定義は失敗、sh の時間切れで送らない、定義ごとの悪い入力 1 MiB が 1,000 ms 未満 |
| `packages/test/claude-mask.test.ts`（18 件） | index・summary の POST、互換 GET、ターン付き find、送信役まで通した 1 発言、編集保存で、秘密値の 8 文字の断片が要求・診断・出力・ファイルに無い。失敗時は送らず案内・印・停止なし。POST を省いた場合・失敗で GET 0 回。マスクの後の期限超過で送らない。互換 GET は 2,047 / 2,048 / 2,049 バイトで 1 / 1 / 0 回 |
| `tests/test_hooks.sh`・`tests/test_cli.sh` テスト25 | 定義の欠落・不正で sh は終了 3・標準出力なし。2 段のリンク経由。`CDPATH` がある環境で相対パスで呼んでも定義を読む。`post-edit.sh` の失敗時は保存 0 件。`install`・`update`・`init` で定義が使える |

- 製品の変更: 発言のマスクに失敗したら、診断に `user_message MASK_FAILED` を 1 件残す。期限の試験のために `TurnCliIo.clock` を足した（`dist/cli.mjs` にはつながらない）。編集の記録は製品コードを変えずに通った。

**全体の試験とレビュー**　✅検証済。下の表の「統合版」は、基準に 3E の変更を入れたコミット前の版（`git diff --cached | git hash-object --stdin` が `05cea47f`）で、統括役が流した。

| 版 | 流したもの | 結果 |
|---|---|---|
| 統合版 | `bash tests/run_all_tests.sh --strict` | 11 分類がすべて成功。Hook テストの中の Typo 検出の 1 件は、試験用の Memory Service に `isac` のプロジェクトが無いため飛ばしている |
| 統合版 | `packages/` の `npm test`（Node 24.0.0・26.14.0） | どちらも 1,925 件成功、失敗 0・スキップ 0 |
| 統合版 | pytest（評価の道具） | 60 件成功 |
| 統合版 | `/code-review`（medium） | 実施 |
| CDPATH の修正後 | `packages/` の `npm test`（Node 26.14.0） | 1,925 件成功、失敗 0・スキップ 0 |
| CDPATH の修正後 | `bash tests/run_all_tests.sh --hooks-only` | 916 件成功、失敗 0。Typo 検出の 1 件と「コンテキストが空」の 1 件は飛ばしている |
| CDPATH の修正後（`09b2b4f9`） | `bash tests/run_all_tests.sh --strict` | 11 分類がすべて成功。Hook テストは 917 件成功、失敗 0。飛ばしたのは Typo 検出の 1 件だけ |
| CDPATH の修正後（`09b2b4f9`） | `packages/` の `npm test`（Node 24.0.0） | 1,925 件成功、失敗 0・スキップ 0 |

**レビューの後の修正**　`sensitive-filter.sh` は、`CDPATH` がある環境で相対パスで呼ぶと、`cd` が移動先を出力して定義のパスが壊れ、終了 3 になった（呼び出し元は保存しない）。`CDPATH= cd -P --` にした。回帰試験は、修正前にこの 1 件だけが失敗し、修正後に通ることを確かめた ✅検証済。

**変異の確認**　✅検証済（統合版に CDPATH の修正を足した版。[実装計画](../../plans/2026-12-17-agent-runtime-p03e.md) の Task 7 の 5 件）。1 件ずつ壊して時間制限付きで流し、指定の試験が失敗することを名前で確かめてから戻した。戻した後は差分が無く、上の表の「CDPATH の修正後」の 2 つが通った。

| # | 壊し方 | 失敗した試験 |
|---|---|---|
| 1 | `createMask` で `residue` を見ない | `residue-overlap`・`overlap-no-send`・`edit-overlap-no-send`（3 件） |
| 2 | `mask.ts` の latin1 の変換を外す | `ts-golden`・`residue-brute-equivalent`（2 件） |
| 3 | `handle.ts` で 20,000 コードポイントに切ってからマスクする | `mask-before-cut`（1 件） |
| 4 | `handle.ts` のマスクの `catch` で原文を使う | `mask-fail-closed-hook`・`overlap-no-send`・`new-message-failures-no-old-stop`・「マスク失敗: /context を送らず、案内なし」・`scenario:mask-failure-after-find`（5 件） |
| 5 | `post-edit.sh` でフィルターの失敗を「機密なし」にする | `test_hooks.sh` の「定義が無い」「定義が壊れている」「終了 3・出力なし」の 3 行 |

**時間**

| 対象 | 値 |
|---|---|
| 定義を読む sh の短い 1 行（10 回） | 変更前は中央値 215 ms・最大 215 ms、変更後は中央値 215 ms・最大 265 ms ✅検証済 |

`measure-hook.mjs` の 20 回の計測（各経路で予備 1 回の後）。Node v26.14.0、ローカルのスタブ、同じ端末で試験用のマスクと本物のマスクを続けて測った。中央値 / 最大値 ms ✅検証済。

| 経路 | 試験用のマスク | 本物のマスク |
|---|---|---|
| 通常（初回） | 70 / 78 | 72 / 93 |
| 通常（継続） | 65 / 70 | 66 / 71 |
| 既出あり（summary） | 63 / 70 | 63 / 68 |
| 背景の通知 | 49 / 52 | 49 / 51 |
| 遅延（初回） | 3,070 / 3,073 | 3,072 / 3,077 |
| 遅延（継続） | 3,064 / 3,073 | 3,068 / 3,076 |
| オフライン（初回） | 57 / 66 | 57 / 63 |
| オフライン（継続） | 53 / 55 | 54 / 58 |
| 状態表示 | 80 / 86 | 79 / 81 |
| 状態表示（孫が TERM を無視） | 4,362 / 4,384 | 4,362 / 4,368 |
| 鍵なし（継続） | 69 / 71 | 71 / 76 |
| 排他の判定あり（初回） | 94 / 106 | 95 / 103 |
| 20,000 文字の日本語の発言 | 68 / 72 | 73 / 78 |
| 900,000 バイトの残りのない入力 | 78 / 81 | 128 / 134 |
| 900,000 バイトの `password=` の連続 | 78 / 82 | 129 / 136（送らない。試験用は送るので、差は比べない） |
| 編集の記録 | 58 / 60 | 60 / 66 |

- どの経路も終了値 0、残ったプロセスグループ 0、最大値は 5,000 ms 未満。`/context`・`/store` の件数と案内の有無は期待どおりで、`password=` の連続は本物のマスクで `/context` 0 回・案内なし。
- 通常の 3 経路の中央値の差は 2 ms 以内。900,000 バイトの残りのない入力だけ 50 ms 増えた。
- 同じ入力を、別の計測で Node 26.14.0 の同じプロセスの中で測った（予備 1 回の後に 20 回。毎回、定義を読み直す）。`readFileSync`＋`JSON.parse`＋`parsePatterns` は中央値 0.135 ms・最大 0.450 ms、`maskDetailed` は中央値 39.801 ms・最大 45.402 ms で、`private_key` を検出し、残り（`residue`）は無かった ✅検証済。定義の読み込みよりマスクの処理がずっと大きい。別の計測なので、増えた 50 ms の全部は説明できない。

**検索の差**　✅検証済。使い捨ての試験用の Memory Service（`memory-service/docker-compose.test.yml`）に合成の記憶 23 件を入れ、合成の発言 45 件を原文とマスク後の 2 版で比べた（統合版）。比べられて終了 0、つながらない URL では終了 2。流し方は [EVAL_context.md](../../../EVAL_context.md) の「マスクの前後の検索の差」。

```bash
docker compose -p isac-memory-test -f memory-service/docker-compose.test.yml up -d --build --wait memory-test
(cd packages && node test/compare-mask-search.mjs --url http://127.0.0.1:8200)
docker compose -p isac-memory-test -f memory-service/docker-compose.test.yml down -v
```

版を流す順を入れ替えた 2 回の結果は一致し、対照（秘密なし 5 件）の差は 0 件（対照の基準の発言の `extra` は原文・マスク後とも 2 件）。差のあった発言は 40 件。件数は、ケースと ID の組の数。

| 検索 | タグの語 | 枠の入れ替わり | 消えた語 | 説明できない |
|---|---|---|---|---|
| `/context`（`injected`） | 48 | 54 | 5 | 0 |
| `/search` | 47 | 46 | 4 | 19 |
| `find` の `extra` | 5 | 5 | 1 | 0 |
| `find` の `scene` | 0 | 0 | 0 | 0 |

`/search` は一致した語を返さず、道具は `/context` に入った ID の語でしか分類できないので、19 件（14 ケース）が「説明できない」になる。統括役が、同じ合成データと Memory Service の順位の関数 `rankDetailed` で、14 ケースすべての前後の上位 5 件を再現し、一致した語から次のとおり説明した。`M16`〜`M20` は道具が付ける記憶の別名で、順に `token`・`password`・`masked`・API キー・`secret` の語を持つ。

| ケース | 説明できなかった差 | 一致した語（原文 → マスク後） |
|---|---|---|
| c31〜c34・c36・c39・c40 | `M16` が上位 5 件に入る（7 件） | なし → `token` が現れる |
| c07 | `M19` が 4 → 5 位、`M16` が外れる（2 件） | 語は同じ。`M18` が `masked` で上に入り、順位が下がる |
| c10 | `M16` が 4 → 5 位（1 件） | 語は同じ。`M18` が `masked` で上に入る |
| c09 | `M20`・`M19` が外れ、`M16` が入る（3 件） | `secret`・`key` が消え、`token` が現れる。`M18` が `masked` で入る |
| c15 | `M20` が 4 → 5 位、`M19` が外れる（2 件） | `M19` の `key` が消える。`M18` が `masked` で上に入る |
| c25 | `M19` が入る（1 件） | なし → `key` が現れる |
| c41 | `M20` が外れ、`M16` が入る（2 件） | `secret` が消え、`token` が現れる |
| c44（名前だけの誤検出） | `M20` が外れる（1 件） | `secret` が消える |

値やキー名の一部の語が置き換えで消え、`[MASKED:名前]` の語が現れることが原因。差をどこまで許すかは人が決める（未決定）。ケースごとの ID の表は、ここには写していない。

**残った制限**

- sh を使う経路は、検出対象の一部が残る形のまま（legacy の `post-edit.sh`、単発の CLI の `save`・`find`、`isac-todo`・`isac-later`・`isac-pr-review`、自動要約）。legacy の `post-edit.sh` は、成功時にも元のファイル名・ディレクトリを `content`・`headline`・`metadata` に送る。別の課題にする。
- END の無い秘密鍵は、見出しの行だけが置き換わり、本体が残る。
- `eval-context.py` は `GET /search` に発言の先頭 2,000 文字を渡すので、長い日本語の発言では URL が Node の上限（16,384 バイト）を超えて 431 になり得る。そのケースは、これまでは検索の結果が欠けたまま数えていたが、今後はエラーになる。計画どおり、検索語は短くしない。この作業では再現していない ⚠️未検証。
- マスクは名前・メールアドレス・内部のホスト名などを隠さない。互換 GET を使う旧版のサーバーや中継では、アクセスログに検索語が残り得る ⚠️未検証。
- 検索の差をどこまで許すかは、上の数値を見て人が決める（未決定）。
- Codex の権限プロファイルで `sensitive-filter.sh` だけを読み取り可にしている利用者は、定義ファイルの行を足すまで単発の `save`・`find` が `FILTER_FAILED` になる（README に書いた）。
- macOS（Bash 3.2・BSD の `readlink`・古い perl）、実データ、実際の Claude は ⚠️未検証。

### 3E からの引き継ぎ（3F）

- 配布する版に `sensitive-patterns.json` を置き、一覧とハッシュ（`buildhash.ts`）の対象に入れる。`hook.mjs`・`turn.mjs` はそのパスで `createMask` を作る。定義を消した版・変えた版の受け入れ試験（下の表）を行う。
- 配布した版が、ソースの sh と定義を読まないこと。
- `packages/test` の本物のマスクの差し込み（`maskDefinitions`）を、配布の入口の試験にも使う。
- 対象の中継がある場合は、互換 GET の状態コードとログを合成の発言で確かめる。

## 3F　配布、復帰、実機

| 操作 | 合格条件 |
|---|---|
| Node なし、23、24 以上。通常 init と `init --agent`、dry-run。macOS の Bash 3.2 で起動 | legacy と通常 init は Node 不要。既存の単発 CLI と明示 agent は Node 24 以上と新しいビルドが必要。dry-run は対象を変更せず外部通信なし |
| Adapter・マスク JSON・ビルド設定を一つずつ変更。入力一覧から一つ除外 | 各変更が新しい版に反映され、漏れは試験で検出。旧リンクを更新し、利用者の実ファイルは置換しない |
| 版 A で開始し、更新の途中で失敗させ、次に版 B の配置に成功。既存・新規・再開で両方を使う | 失敗時は A を維持。成功後も既存の Hook とターン付き CLI は A、新規は B。同時更新と後片付けで使用中の版を消さない |
| PATH の先頭を配布先、対応済みソース bin、変更前の bin に切り替える。下位ディレクトリと別の起点で実行 | 同じ起点なら対応済みの二つは同じ版へ到達。起点外からは拒否。旧 bin では実行できると誤認しない。引数順・等号形式・不正値も確認し、単発への誤転送や再帰なし |
| ソースの変更・ブランチ切替・移動・削除、古い dist、固定版の破損、記録片側の欠落 | 通常のリンク先にある配布済みの Hook とターン操作はソースなしで動く。単発と update は終了 2。新しいソースの `bash bin/isac install` から復旧できる。固定版の破損時は別の版・legacy への自動送信なし |
| 状態表示の Hook の入力（決めること 6 の取り決め）を本物の `$ISAC_GLOBAL_DIR/bin/isac status` で受ける。対応を確認できない旧 CLI | 照合済みの宛先・プロジェクト・認証方法だけを使い、設定や作業先を探し直さない。入力の不備なら通信しない。秘密値が引数・ログ・Git の子に出ない。旧 CLI にはこの入力を渡さず、表示を省く（3C は試験用の受け口で確かめた） |
| 新規を legacy に戻し、両形式の送信待ち、未確定だけ、24 時間の前後と 8 日の前後、送信不能を再現 | 形式ごとに担当が一つ。遅延報告を受け、期限どおりに確定・送信または破棄。期限を延ばさず、件数だけ残す。記録を読めない場合は削除しない |

### 3F の結果（第 1 段階、2026-12-18）

[3F の実装計画](../../plans/2026-12-17-agent-runtime-p03f.md) の Task 1・2（古い印で止めない・表示のリセットを失わない、読めない新しい形式の状態を上書きしない）の実装と試験コードを作った。基準は `36eb84e`。決めたことは [03-hook-typescript.md §12](03-hook-typescript.md#12-phase-3f-で確定した判断第-1-段階2026-12-17)。

| 項目 | 状態 |
|---|---|
| 型検査（`tsc --noEmit`） | 実装の担当が、作業ツリーで通ることを確かめた ✅検証済 |
| ビルドと試験（`npm ci && npm run build && npm test`） | ✅検証済。Node 26.14.0、npm test は timeout 600 で 1,966 件成功、失敗・スキップ 0 件 |
| Hook の再生 | ✅検証済。隔離した HOME で `python3 tests/replay/run_replay.py --check` が 13 件一致。基準データの変更なし |
| 変異の確認（5 件: `shown` の条件を外す・`promptGen` の比較を外す・世代の記録を設定の解決の後に移す・前の記録の退避を省く・`unknown-format` を `corrupt` として扱う） | ✅検証済。順に `unshown-turn-not-blocked`、`stale-after-unusable-message`（2 件）、`write-only-failure`、`store-unknown-format` で検出。各回 timeout 60 で失敗し、復元後に同じ試験が成功 |
| 実機・本番への接続 | 未実施 |

- 追加した主な試験: `turn-boundary`（世代の記録と退避、古い印・別の起点・表示のリセット・D15 の限界）、`turn-handle`・`turn-store`・`turnops`・`turn-cli`・`turn-drain`（未知の形式と壊れた形式の区別）。`claude-hook`・`claude-identity`・`turn-find-race`・`turns-scenarios` の試験用の入口は、本物の入口と同じく世代と `shown` を記録するようにした。
- 期待値を変えた試験: 経路が読めない・`.isac.yaml` が壊れた後の Stop、両方が書けない発言の後の Stop（古い印で止めなくなった）。案内を表示していない印の `missing`（`turn-shown` の `shown-after-finalize`。止めず、`send` は `none`）。版が 2 の状態（隔離せず、そのまま残すようになった）。
- 検証の担当の指摘を受けて直した分（上の試験で確認済み）:
  - 未知の形式の抑止を会話単位にした（Hook は `/me`・`/health` より前に判定する。セッションが読める版でも、経路・予約が版 2 なら CLI は `CONFIG`、送信役は飛ばす）。試験は `claude-identity`（`newer-format-before-me`）・`claude-edit`・`turn-store`・`turnops`・`turn-drain` に足した。
  - 起点別のリセットに合わせて期待値を変えた（`claude-identity`）: startup / clear のリセットは、経路に書けなくても世代の記録に残り、次の発言で当たる（`record-unusable-*`・`record-unwritable-*` の 16 件は表示の世代が 1）。起点 O1 の startup の後に別の起点が経路を取っても、O1 の次の発言で当たり、`exclude_ids` を送らない（`provisional-race-o1-startup-*` の 2 件）。版 2 のセッションが同じ参照にある起点違いは、起点の照合より先に D4 で終える（`owner-record-unknown-same-*`。`ORIGIN_MISMATCH` を残さない）。
  - 案内を表示した記録の無い印を前提にしていた試験 2 件を直した（`claude-hook` の `shown-not-called`、`turn-transition` の `report-after-empty-find`）。
  - 試験用の世代の記録は、知らない開始理由（`restart`）では進めない（本物の入口は startup・clear・compact だけで記録する。`turn-handle` の知らない理由の試験）。
- 静的レビューの指摘を受けて直した分（修正前の再現は未実施。修正後の試験・型検査は確認済み）:
  - 鍵を待つ間に本人の予約が版 2 になった場合に、Stop が block・保存し、summary の記録が履歴を保存して案内していた。鍵の中の判定を会話単位にした（区切りの前半・後半・compact / resume・summary の記録・Stop）。試験は `turn-handle`（`handle-unknown-format-race` の `summary/principal`、`handle-unknown-format-in-lock-principal`、`handle-unknown-format-first-half`）。
  - CLI は、セッションが読める版で経路・予約が版 2 のとき、鍵が混むと `CONFLICT` になっていた。鍵を取る前にも会話単位で見て `CONFIG` にした。試験は `turn-cli`（セッションの鍵を別の接続が持つ状態）。
- `handle-unknown-format` は、版 2 の経路と、index の経路から辿れる版 2 のセッション・予約では前半で拒否し、summary の経路から辿れないセッション・予約では後半で終了することを確認した。通信は増えず、内容・更新時刻は不変で隔離もない。
- `compact-reset-interrupted` は、別の発言が先にリセットして保存した seen・injected が消え、表示の世代が 2 回進むことを修正前に再現した。修正後は履歴と世代が保たれ、`compact-reset-write-failure` では記録失敗時にも印を保って履歴を消すことを確認した。
- 再レビュー後の回帰試験 ✅検証済。境界の本体と退避の不変、未知版と破損の混在、別参照への経路の切り替え、送信中の版変更、鍵競合中の `none` を確認した。境界の置換直前に同じ起点の compact を試すと、専用の鍵を取れず、先行処理の後に改めて記録したリセットは次の発言に引き継がれる。適用後に境界を失っても表示は消えない。
- 追加の変異確認 ✅検証済。破損本体の退避、専用の鍵の省略、発行時の検査の省略、送信後の検査の省略、本人キャッシュによる事前検査の省略をそれぞれ `boundary-corrupt-prev`、`boundary-serialized`、`handle-newer-pinned`、`drain-newer-apply`、`newer-format-before-me` で検出した。各回 timeout 60 で失敗し、復元して同じ試験が成功した。
- 下の引き継ぎのうち、古い印の停止・失われるリセット・未知の形式の経路の上書きは、この段階で対処した。世代も記録できないときの限界（D15）と復旧は [§12](03-hook-typescript.md#12-phase-3f-で確定した判断第-1-段階2026-12-17) に書いた。

### 3C からの引き継ぎ（3F）

- `hook.mjs`・`turn.mjs` を生成して配る。`hook.mjs` は、Hook の本体と同じ時計を `nodeProbe` に渡す（3C の試験用の入口は渡しているが、配布の入口はまだ無い）。
- 本物の `$ISAC_GLOBAL_DIR/bin/isac status` の標準入力の受け口と、対応を確認できない旧 CLI にこの入力を渡さない試験（決めること 6 の取り決め）。状態表示の index の標準出力と HTTP の比較は 3C の再生の範囲外で、ここで確かめる。
- 確認記録のファイルの形と、組の全体（版・許可・実際のパスなど）の識別（決めること 8）。Hook の登録の読み取り。案内の文の最終の確定（決めること 13）。
- SessionStart の接続表示・更新通知・`/projects/suggest`（決めること 12）。
- `probeLockSupport` の配布時の動作。キャッシュの一時ファイルの残りの掃除（世代のファイルは対象外）。
- 無効化をどこにも記録できなかった後の復帰（3C の既知の限界）。
- `state/runtime/refs/` の経路の索引を作るなら、`SessionState.origin` との関係を決める（決めること 9）。
- 実際の Claude で、対話中にモードを切り替えたときの `permission_mode` を確かめる。
- 3 つの要求が同じになること（R123）は、配布した入口で実際の Claude を動かす 3F でだけ確かめられる。再生で status-index の標準出力と HTTP を比べないのは、その手順だけ・3F までの扱い（承認: Astra 2026-12-16。状態・終了値・起動は比べている）。3F で本物の受け口と R123 を確かめて外す。
- **有効にする前に必ず**: 経路や `.isac.yaml` が使えるように戻った後の Stop が、前の印で 1 回止まる限界に対処する（[§9.6](03-hook-typescript.md#96-3c-の既知の限界)）。候補は、経路と起点ごとに独立した発言の世代を手元に持ち、印の発行時と Stop で照らす方式。別の起点を無効にしないこと、世代を記録できないときの限界も設計に書く。Stop と、経路や設定を使えない間の発言で HTTP を 0 回とする決まりは変えない。 → 第 1 段階で対処した（[3F の結果](#3f-の結果第-1-段階2026-12-18)）。
- **有効にする前に必ず**（Astra 2026-12-16、再レビュー）:
  - 案内が出なくなった会話を、診断し、新しい会話で再開し、元の記録を保ったまま復旧するまでの手順を書く。対象は、両方の起点のセッションが残った会話と、起点の記録が使えず経路も失われた会話（[§9.6](03-hook-typescript.md#96-3c-の既知の限界)。後者は R1 の修正で足した場合で、診断も残らない）。
  - 見せていない印で Stop が 1 回止まることに対処する（保存の後・出力の直前に設定が変わり、元に戻った場合）。 → 第 1 段階で対処した。
  - 失われた表示のリセット（compact 中の設定の変更など）の復旧の方針を決める。 → 第 1 段階で、起点別の記録に残す方式にした。記録できないときは、新しい会話を始める。
- 古いファイルの掃除と、会話が多いときの探索の時間の確認（Astra 2026-12-16、再レビュー）。掃除には `origins/` も含める。起点の記録は、その会話の経路とすべてのセッションを消すときに、経路の鍵の中で一緒に消す。使えないことを理由に消さず、記録だけを消さない（[§9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15) の「起点の記録」）。仮の経路を確定する前に `sessions/` の全ファイルを見るので（[§9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15) の「残っているセッションを探す」）、増えるほど遅くなる。1,000 件で、ページキャッシュがあるとき 10〜13 ms、無いとき 216〜249 ms（WSL2 の ext4）。500 ms までに終わらないと、その発言は案内なしになる。
- ターン付き CLI の本物の入口には `createTransport` を渡す（か、使わない応答の本文を `cancel()` する）。`runTurnCli` は、送り口を渡さないと `globalThis.fetch` を使う。400 以上の応答のコード（401 の `AUTH`・403 の `DENIED` など）は正しく返るが、読まなかった本文の接続が残り、本文が届き切らないと、期限の中断（find・read は最長 10 秒、`/me` は約 1 秒）までプロセスが終わらない。`fetch` だけの最小の例で、期限 3 秒なら約 3 秒後に終わり、本文を `cancel()` すればすぐに終わることを確かめた ✅検証済（Node 26）。
- macOS でのプロセスグループ・状態表示の回収・排他の試験。案内の文と確認記録の最終の形と合わせて、3F の担当でよい（承認: Astra 2026-12-16）。
- `hook.mjs`・`turn.mjs` の入口は、最初に `installSqliteWarningFilter()` を呼ぶ（Node 24 は `node:sqlite` を読むと標準エラーに ExperimentalWarning を出す。3C は `lock.ts` の `loadSqlite` と試験の入口で入れている。入口で先に入れておけば、ほかの経路が先に `node:sqlite` を読んでも警告が出ない）。
- 応答の本文の大きさの上限（候補）。Adapter の `transport.ts`（`node:http` の応答を `chunks` にためる）・`context.ts`（`/context` の `res.text()`）・`identity.ts`（`/me`・`/health` の `res.text()`）は、本文を上限なしで読む。中継やサービスの不具合で巨大な本文が返ると、Hook の時間とメモリを使い切りうる。上限（例: `/context` の予算に見合うバイト数）と、超えたときの扱い（失敗にして案内しない）を決める ⚠️未検証（コードを読んだだけ）。
- 新しい版が書いた経路（今の版には未知の形式）は、今の版が壊れたものとして隔離し、今の起点の仮の経路で上書きする（[03-hook-typescript.md §9.5](03-hook-typescript.md#95-実装で決めたこと3c2026-12-15) の「起点」）。§5 の「未知の形式は送信・停止せず終了 0」と違うので、版の固定（会話ごとに固定した版だけが経路を書く）でこの場合が起きないようにするか、読めない版の経路を上書きしない決まりを足す。 → 第 1 段階で、移動も上書きもしないようにした。

### 3B からの引き継ぎ（3F）

- ロック用ファイルは自動では消さない。増える量（[3B の結果](#3b-の結果2026-12-15) の見積もり）と、手で保守する必要があるかを見直す。install / update と既存の v1 は並行して動きうる。開いているファイルを消して同じパスに作り直すと、別々のファイルで双方が鍵を取れてしまう。IF-02 の「排他と異常終了からの復旧」を保つ。
- 隔離した持ち主のセッションに付いた予約は、時刻でも外さないので残り続ける。上のロック用ファイル・状態ファイルの管理の見直しに含める（ロック用ファイルを自動で消さない決まりは変えない）。3B では、隔離が残る間はその持ち主の予約をすべて掃除しない（同じ参照で作り直した後に新しく発行した印の予約も外れない）。隔離した時刻より前の `at` の予約だけを保留する案を検討する。
- `skip-at-creation` と切り戻しを含む 6 件のシナリオ（[3B の結果](#3b-の結果2026-12-15)）を再生する。
- `probeLockSupport` の配布時の動作を確かめる。
- 本人の予約の索引が壊れたときに、手元に残るセッションの状態から作り直す手順を決める（3B では、索引が隔離されている間はその本人の発行を止めるだけ）。
- 鍵の指紋の salt のファイルが不正な長さだと、その端末では以後ずっと INTERNAL になる。作り直し・修復の手順を決める。

### 範囲外の気づき

- [初期化](../../../../packages/init/src/main.ts) の `writeSync` の繰り返しは、0 バイトを返されると抜けない。3B の範囲外なので別の issue で扱う。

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

3F は [3A からの変更点](03-hook-typescript.md#3a-の実機条件からの変更)に従い、一時 HOME と project 設定だけを指定した。[対話](results-p03f.md#対話)（2.1.348）と[非対話](results-p03f.md#非対話)（版の独立照合なし）の事前確認は設定元・managed の影響が不明なため参考値。対話の PATH・限定許可・heredoc は初回の none に終端が欠け、所定書式での再確認は auto のみ。表の手動承認数は起動前の待ちを含まない。

| Claude の起動 | 3A 旧経路 | 3F 新しいコマンドの実行可否 | 新規・再開・切り戻し |
|---|---|---|---|
| 対話、acceptEdits | 未実施（人の担当。手順は README） | 限定許可の pipe 2 組は記憶 4 操作の手動承認 0、実体確認は手動。残る 6 組は各 4 操作とも手動承認後に成功 | 対象外。auto から切替時は案内・block なし |
| 非対話、acceptEdits | 参考（managed unknown）。信頼前は確認ごと許可が無視されて aborted。信頼後、限定の許可（legacy）・PATH で find・report・none・自然な会話は ok（自然な会話の ok は下の注記）、read は denied-before-launch（計画の限定の許可に read の形が無いため。導入先の `isac init` の許可での結果ではない）。許可なし・絶対パスは未実施（別のプロジェクトの信頼が要る） | 限定許可の pipe 2 組は記憶 4 操作成功、実体確認は拒否。残る 6 組は全件拒否 | 対象外（実体未確認） |
| 対話、auto | 未実施（人の担当。手順は README） | 8 組で記憶 4 操作と実体確認を自動許可。2.1.355 では PATH・限定許可・pipe の 1 組だけ再確認 | この 1 組で新規・再開とも確定。A で legacy への切戻し後に 3 件送信 |
| 非対話、auto | 参考（managed unknown）。信頼後、限定の許可（legacy）・PATH で find・read・report・none・自然な会話はすべて ok（read は許可に無い形も実行された。自然な会話の ok は下の注記）。許可なし・絶対パスは未実施（別のプロジェクトの信頼が要る） | 8 組で実体一致、記憶 4 操作成功、拒否 0 | 事前確認のみ。対象外 |

3A 旧経路の列の詳細は [3A の実機の記録](#3a-の実機の記録2026-12-14)。自然な会話の `ok` は、確認の後に観測した旧コマンドの起動がすべて終了 0 だったことだけを表す（`summarize.py` の定義。組のコマンドが無いので、書き方・拒否の有無・記憶を出せたかは見ていない）。自然な会話の acceptEdits では、検索の POST が 1 件、Bash の拒否（asyncAgent）が 2 件あり、全文取得の GET は 0 件だった。auto では拒否は 0 件、全文取得の GET は 1 件だった。自然な会話では対象のコマンドを指定していないため、拒否された操作は特定できない。実行できない組（許可なし）で summary になり停止要求が出ないことは、実機ではまだ確かめていない ⚠️未確認。

**完了の判定**　実 Claude で少なくとも一つの確認済み環境が新規・再開で index の検索から確定まで通り、切り戻し後も未送信分を処理できること。未確認の環境は有効化の対象から外す。結果には対象コミット、配布版、実行モード、再現手順、実際の差、未実施の理由を残す。既定化の判断は [Phase 6](06-evaluation.md) で行う。

**3F の判定結果（2026-12-22）**　✅ [Task 15 の完了条件を満たした](results-p03f.md#task-15-再確認後の復帰と完了判定2026-12-22)。対話 auto・PATH・限定許可・pipe で、配布版 B は Claude Code 更新後の版不一致で summary に退避し、2.1.355 用の再確認・記録配置後は新規 2 回目と再開直後に index で検索し、Stop で確定して送信した。[切戻し後の未送信 3 件の処理](results-p03f.md#a-での新規再開と切戻しb-への更新)は配布版 A で確認した。未確認の環境は有効化の対象外とし、既定は legacy、D8 の応答上限は 1 MiB を維持する。
