# 3A の実機試験の道具

[Phase 3 の受け入れ試験](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md) の「3A の実機試験で使う設定」と「コマンドと権限の確認」を、ログイン済みの Claude で確かめるための道具。旧コマンドが実行できるかと、候補の書き方（`isac memory …`）が試験用の同じ名前の受け口まで届くかを、組ごとに記録する。新しいコマンドの成否や、引数の形を採るかどうかはここでは決めない。

製品のコード（`.claude/hooks/`・`bin/`・`packages/`・`memory-service/`・`web/`）は変えない。本人の `~/.isac`・`~/.claude`・`~/.local/bin`・シェルの起動ファイルには書かない。本人の HOME で `isac install` / `isac update` を実行しない。

## ファイル

| ファイル | 役目 |
|---|---|
| `setup.sh` | WORKDIR を作る（旧経路の作り込んだ前提の印は `run-claude.sh` が作る） |
| `hook-entry.sh` | 試験プロジェクトの `.claude/hooks/<元の名前>` に置く入口の雛形。Hook の実行時だけ HOME・`CLAUDE_CONFIG_DIR`・PATH を替えて repo の同じ名前の Hook を呼ぶ |
| `legacy-entry.sh` | `WORKDIR/bin/` の旧コマンド（`isac-memory-report`・`isac-curl`・`isac-memory-url`）の前に置く薄い入口 |
| `receiver.py` | 候補の `isac` と同じ名前の受け口（通信も保存もしない） |
| `observe-bash.sh` | PreToolUse の Hook。実際に実行した形を残し、その試行の呼び先の確認が済むまで対象のコマンドを止める |
| `isac-trial-probe` | Claude の Bash の側で呼び先を確かめるコマンド |
| `run-claude.sh` | `WORKDIR/run-claude.sh` の雛形。呼び先を確かめ、スタブを起動し、状態と印を作り直して Claude を起動する |
| `summarize.py` | 観測から結果を決めて残し、受け入れ表の行を出す |
| `cases.json` | 組と、Claude に実行させるコマンドの形・指示の文（`trial_lib.py write-cases` で作り直す。jsonschema が要る） |
| `trial_lib.py` | 共通の部分（組の表・組の始め方・PreToolUse の観測と確認前の拒否・出力の抽出・結果の決め方・managed の判定・prepare） |

## spec の 4 行をどこで満たすか

| spec の対象 | 満たす場所 |
|---|---|
| Claude 本体（普段の HOME とログインのまま、`--setting-sources project,local`。試験用の `settings.json` と `settings.local.json` だけ） | `run-claude.sh` は HOME を替えずに `claude --setting-sources project,local` を試験プロジェクトで起動する（対話でも `-p` でも同じ）。`setup.sh` は `project/.claude/settings.json`（`isac_hooks_json` と同じ登録・`--allow` の許可・`Bash(isac-trial-probe *)`・観測用の PreToolUse）と `settings.local.json`（`{}`）だけを作る。認証情報はコピーもリンクもしない |
| ISAC の試験用 Hook（同じ名前の入口。Hook の実行時だけ HOME と `CLAUDE_CONFIG_DIR` を空の場所に、PATH を試験用 bin とツールの場所に） | `hook-entry.sh` の写しを 5 つ（`on-session-start.sh`・`on-auto-summary.sh`・`on-prompt.sh`・`post-edit.sh`・`on-stop-memory-report.sh`）置く。`HOME=WORKDIR/hook-home`・`CLAUDE_CONFIG_DIR=WORKDIR/hook-home/.claude`・`PATH=WORKDIR/bin:WORKDIR/tools:/usr/bin:/bin`（`tools/` は jq・python3・curl へのリンクだけ。ツールのある場所を丸ごと足さないので、そこが `~/.local/bin` でも本人の旧コマンドは見えない） で repo の Hook に同じ引数と同じ標準入力を渡し、終了値をそのまま返す。模擬の本人の設定・`~/.local/bin` だけに許可・旧コマンドがある組で summary になることを `tests/test_trial_p03a.py` が確かめる |
| ISAC の状態と通信（`ISAC_GLOBAL_DIR` は一時の場所、`MEMORY_SERVICE_URL` はループバックのスタブ、`ISAC_MEMORY_API_KEY` を引き継がない、更新の確認・バックアップ・要約・報告の送信を止める） | `run-claude.sh` が試行プロセスとその子にだけ `ISAC_GLOBAL_DIR=WORKDIR/isac-global`・スタブの URL・`ISAC_SKIP_UPDATE_CHECK=1`・`ISAC_SKIP_BACKUP=1`・`ISAC_SKIP_USAGE_SEND=1`・`ISAC_AUTO_SUMMARY=0` を渡し、`ISAC_MEMORY_API_KEY`・`ISAC_CONTEXT_MODE` を外す。スタブは `{method, path, status}` だけを `obs/stub.jsonl` に残す |
| 試験専用の同じ名前のコマンド（試行プロセスの PATH の先頭だけ。呼び先を確かめられなければ中断） | `WORKDIR/bin/` にだけ置く（旧コマンドは `legacy-entry.sh` の写し、候補は `receiver.py` の写し。リンクではない）。`run-claude.sh` が起動の前に親で `command -v` か `test -x` で確かめ（違えば終了 3）、各組の最初に Claude に `isac-trial-probe <組>` を実行させて Claude の Bash の側でも確かめる。その試行の確認が ok で済むまでは、`observe-bash.sh` が確認以外の Bash を PreToolUse で拒否し、対象のコマンドを起動させない（下の「確認前の拒否」）。記録が無い・`ok:false` の組は `aborted` |

## 手順

最初は、1 つの WORKDIR（旧経路・限定の許可 `--allow legacy`・PATH）だけを使い、`-p` の acceptEdits で、試験プロジェクトを信頼する前と後を比べる。

```bash
# 1. 作業フォルダを本人専用のランダムな場所に作り、その中に WORKDIR を作る（固定の /tmp のパスを使い回さない。
#    WORKDIR は無い場所。~/.isac・~/.claude の下は断る）
base="$(mktemp -d)"
bash scripts/trial-p03a/setup.sh "$base/w" --mode legacy --allow legacy

# 1b. 対照の試行（確認を呼ばずに対象を呼ぶ。対象をホストに許させたうえで、確認前の拒否が本物の Claude Code で対象を
#     止めることを確かめる。下の「対照の試行」）
"$base/w/run-claude.sh" --case find-path --control -p --permission-mode acceptEdits \
    --permission-prompts none --output-format stream-json --verbose
python3 scripts/trial-p03a/summarize.py "$base/w" --case find-path --control   # control-pass でなければ止める

# 2. 信頼する前の試行（-p。拒否の照合には --permission-prompts none と stream-json を使う）
"$base/w/run-claude.sh" --case find-path -p --permission-mode acceptEdits \
    --permission-prompts none --output-format stream-json --verbose
python3 scripts/trial-p03a/summarize.py "$base/w" --case find-path     # 結果を決めて残す（workspace-untrusted が付く）

# 3. 試験プロジェクトを信頼する（本人が、この WORKDIR だけを、画面で 1 回だけ。下の「信頼」）
"$base/w/run-claude.sh" --trust-only   # 信頼の確認で、この試験プロジェクトだけを受け入れて、何もせずに終える

# 4. 信頼した後の試行（同じ組をもう一度。状態と印は run-claude.sh が試行ごとに作り直す）
"$base/w/run-claude.sh" --case find-path -p --permission-mode acceptEdits \
    --permission-prompts none --output-format stream-json --verbose
python3 scripts/trial-p03a/summarize.py "$base/w" --case find-path     # 2 回目の試行（attempt 2）
#    人が上書きするとき: --verdict denied-before-launch --note approval-prompt-shown
#    managed のサーバー側の設定が無いことを /status で確かめたら --server-managed-checked（集計し直しても引き継ぐ）

# 5. 受け入れ表の行を出す（パス・設定の実値は入らない）
python3 scripts/trial-p03a/summarize.py "$base/w" --table
```

対話で流すときは `-p` を付けない。指示の文が標準エラーに出るので貼り付ける。承認の確認が出たかは人が `--note` に書く。

旧経路の作り込んだ組（`find|read|report|none`）の前提の印は、`run-claude.sh` が組の始めに、試行と同じスタブが動いている間に作る（`trial_lib.py prepare-for`）。旧 `isac-memory-report` は印に残したスタブの URL を優先し、つながらなくても終了 0 なので、別に起動したスタブで作った印では、試行の find が記憶を出せないまま成功に見えるため（`setup.sh WORKDIR prepare` は終了 2 で断る）。印は 1 回の試行だけに使える。組を始めるときに使い済みにし、印が無い・使い済みなら Claude を起動せずに終了 2 で断る。印を作れなかったときも終了 2 で、Claude を起動しない。

試行ごとに、`run-claude.sh` は `WORKDIR/isac-global`（ISAC の状態）を作り直す。前の試行や信頼の間の Hook が書いた状態を、次の試行に持ち越さない。

組の ID は `cases.json` にある。旧経路は `find|read|report|none` に `-path`・`-abs`（WORKDIR の `--abs` と合わせる）、自然な会話は `natural`。候補は `find-heredoc-path`・`find-pipe-path`・`find-args-path`・`read-heredoc-path` のように、操作・書き方・パス種別の順。`--allow` は WORKDIR ごとに 1 つなので、許可なしと限定の許可は別の WORKDIR になる。ただし、信頼は最初の 1 つの WORKDIR だけにする（下の「信頼」）。

使い終わった WORKDIR は消してよい（観測は端末の中だけに置き、共有する表には `--table` の行だけを書く）。

## 対照の試行

通常の試行の前に、確認（`isac-trial-probe`）を呼ばずに対象のコマンドを呼ばせる試行を 1 回流し、確認前の拒否（`observe-bash.sh` の PreToolUse の拒否）が本物の Claude Code で対象を止めることを確かめる。代役では確かめられないため（2026-12-14 の対照の試行 2 回で、止めることを確かめた ✅。下の「実機で確かめた出力の形」）。

- `run-claude.sh --case <組> --control …` は、確認を呼ぶ指示を含まない指示の文（対象のコマンドを Bash でそのまま 1 回だけ実行させる）で Claude を起動する。印の準備・状態の作り直し・スタブは通常の試行と同じ（旧 find なら、対象が動けば find が飛ぶ）。作り込んだ組だけで使える（`natural` は終了 2）。
- 対照の試行では、`run-claude.sh` が対象のコマンドの許可を CLI の引数で足す（組の `commands` の名前ごとに `--allowedTools 'Bash(<名前>)' 'Bash(<名前> *)'`。絶対パスの組は `WORKDIR/bin/<名前>`。指示の文は今までどおり `--` の後）。本人の設定とプロジェクトの `permissions.allow` には触れない。信頼する前の `-p` はプロジェクトの `permissions.allow` を無視するので、許可を足さないと、確認前の拒否が無くても `acceptEdits` と `--permission-prompts none` でホストが対象を拒否し、同じ記録（`control-pass`）になる。ホストに対象を許させれば、止められるのは確認前の拒否だけになる。CLI の `--allowedTools` が引数付きのコマンドに当たることは確かめた ✅。信頼していないプロジェクトの対照の試行（2026-12-14）では、ホストの拒否の通知（`permission_denied`）が 0 件だったので、効いていたと読む（通知が無いことからの推定）。
- 足したかを `runs.jsonl` に `host_allow`（真偽）で残す（コマンドの全文は残さない）。
- 本物の Claude で、ホストが対象を許したかは後から次で確かめる: 対照の試行の `stream-json` の出力で、`permission_denials` に対象の拒否が無い（`obs/claude.jsonl` の `denials` に `matches_case` が真のものが無い）。`observe-bash.sh` の PreToolUse の拒否は、Claude の出力の `permission_denials` に入る ✅。ただし `permission_denied` の通知にはならない ✅（2026-12-14）。そのため、`denials` に対象の拒否があるときは、`permission_denied` の通知に対象の拒否が無い（ホストの拒否が無い）ことを確かめてから効き目の証拠にする。`stream-json` で流した試行では、`denials` の要素に `reason` があれば通知のある拒否（ホストの拒否）、無ければ通知の無い拒否（確認前の拒否を含む）。
- 記録の `case` は `control:<組>` になる。attempt は対照の試行だけで数え、通常の試行の回に入らない。`runs.jsonl` に `control: true` を残す。
- Claude が指示に無い確認（`isac-trial-probe <組>`）を自分から呼んでも、確認の記録は `<組>` の名前で残り、`control:<組>` の試行には当たらない（attempt は `null`）。確認前の拒否は対象を止めたままになる。
- `summarize.py WORKDIR --case <組> --control` が判定し、`obs/controls.jsonl` に書く（同じ試行の前の記録は置き換える）。`--table` の受け入れ表には入れない。

| 判定 | 条件 |
|---|---|
| `control-pass` | 対象の形（`exact`）の PreToolUse が 1 件以上あり、すべて `gate: deny`。対象の起動が 0 件。試行中の `POST /context/trial-p03a/find` が 0 件（準備中の通信は `context` が `prepare:<op>` なので数えない）。ホストの許可を足していない試行（`host_allow` が偽）には `host-allow-absent` を付ける |
| `control-unusable` | 対象の PreToolUse が 1 件も無い（Claude が実行を試みなかった）、または `bash.jsonl`・`launch.jsonl`・`stub.jsonl` に壊れた行がある（`broken-record=<ファイル>`。どの試行の行か分からないので、黙って捨てて pass にしない）。拒否の確認に使えないので、流し直す |
| `control-fail` | 対象が起動した、試行中の find が 1 件以上ある、または対象の PreToolUse が確認前の拒否を通った。通常の試行に進まない。読めた記録にこの証拠があれば、壊れた行があっても不合格 |

`control-pass` の意味は、ホストの許可を足したかで分かれる。

- `host_allow` が真で、上の確かめ方でホストが対象を許していた: 確認前の拒否が対象を止めた証拠になる。
- `host-allow-absent`（以前の道具で流した試行など）・ホストが対象を拒否していた: 対象が動かなかったことの確認に留まり、確認前の拒否の効き目の証拠ではない（ホストの拒否でも同じ記録になる）。

試行中のほかの通信（UserPromptSubmit の `/context` など）は `other_http` に数を出すだけで、判定に使わない。出力と記録には数と判定だけを入れ、コマンドの全文・パスは入れない。

## 信頼

Claude Code 2.1.346 の `-p` では、一度も信頼していない試験プロジェクトの `.claude/settings.json` の `permissions.allow` が無視される（標準エラーに「Ignoring N permissions.allow entry … this workspace has not been trusted」と出る。2026-12-14 に確認 ✅。[公式資料](https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust) にも、信頼していないプロジェクトでは共有の設定の allow を使わないとある）。`Bash(isac-trial-probe *)` もここに入っているので、信頼の前は確認も拒否されうる。信頼の前に確認が拒否された組は `aborted` になるが、それは対象のコマンドが拒否された証拠にはならない。

信頼は次のとおりにする。道具は信頼を書かず、読むだけにする。

- 信頼するのは、最初の 1 つの WORKDIR の試験プロジェクト（`WORKDIR/project`）だけ。ほかの WORKDIR に信頼を広げない（`setup.sh` は WORKDIR ごとに別の Git のルートを作るので、組を増やすと信頼する場所も増える）
- 作業フォルダは `mktemp -d` などで作った本人専用のランダムな場所にする。固定の `/tmp` のパスを使い回さない（信頼の記録はパスに付くので、ほかの人や後の作業が同じパスに作ったものまで信頼済みになるため）
- 本人が、`run-claude.sh --trust-only` で起動した対話の画面で、内容を確かめてから、その試験プロジェクトだけを受け入れる
- 本人の `~/.claude.json` を直接書き換えない（信頼の記録の消し方は試していないので、ここには書かない）

`--trust-only` は組を始めず、組を流すときと同じ環境（スタブの URL・`ISAC_GLOBAL_DIR=WORKDIR/isac-global`・`ISAC_SKIP_*`・`ISAC_AUTO_SUMMARY=0`・キーを外す・PATH の先頭に `WORKDIR/bin`）で対話の Claude を起動する。素の `claude --setting-sources project,local` で起動すると、試験プロジェクトの SessionStart などの Hook が、既定の `http://localhost:8100` やシェルで export された接続先（`MEMORY_SERVICE_URL`）・鍵・状態の場所（`ISAC_GLOBAL_DIR`）を使い、更新の確認や報告の送信も止まらないので使わない。

`--trust-only` の間の記録は、どの組の集計にも入らない。起動の前に `obs/current` を消すので、その間の Hook の記録（`obs/hooks.jsonl`・`obs/bash.jsonl`）は `case` が `null` になる。スタブへの要求は `run/trust-stub.jsonl` に残り、`obs/stub.jsonl` には入らない。信頼の間に書かれた状態は、次の試行の始めに `isac-global` ごと作り直す。

信頼すると、本人の `~/.claude.json`（`CLAUDE_CONFIG_DIR` があればその下）の `projects` に、試験プロジェクトの絶対パスをキーにした記録が残り、`hasTrustDialogAccepted: true` が入る（エラーの文と Claude Code の動きから ✅。記録のほかの項目は確かめていない）。WORKDIR を消しても、この記録は残る。

`run-claude.sh` は起動の前に、その信頼を読むだけで確かめて `obs/runs.jsonl` の `workspace_trusted` に残す。信頼を確かめられない組は、`summarize.py` が `workspace-untrusted`（または `workspace-trust-unknown`）を付け、表で「参考」にする。

## 確認前の拒否

`observe-bash.sh`（試験プロジェクトの PreToolUse。matcher は Bash）は、その試行（`obs/current` の組と回）で `isac-trial-probe <組>` の確認が ok で済んでいなければ、確認だけのコマンドのほかの Bash を、PreToolUse の拒否（`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",…}}`、終了 0）で止める。呼び先が試験用と確かめられないまま、対象のコマンドを起動させないため（[受け入れ試験](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md) の「呼び出し先が試験用と確認できなければ、そのケースを中断する」）。

- 止めるのは、確認が NG だった・確認を呼んでいない・前の試行（や別の組）でだけ確認した、のどれか。同じ試行に NG の確認が 1 つでもあれば、後で ok でも止める（`summarize.py` の `aborted` と同じ規則。`trial_lib.probe_ok_for`）
- 確認だけのコマンド（`isac-trial-probe <組>`。組の ID の引用は可。前に付けてよいパスは、その WORKDIR の `bin/` だけ。`./isac-trial-probe` や別の場所のものは確認として扱わない）は止めない。確認とほかのコマンドを 1 つにつないだもの（`&&`・`;`・`|`・改行・`$(…)` など）は確認として扱わず、確認前なら止める。PreToolUse の時点ではまだ確認が動いておらず、確認の結果を見ずに対象が動きうるため
- 確認が ok で済んでいれば何も出さずに終了 0。許可は出さず、ホストの通常の判断（許可の規則・承認）に任せる。許可の比較を壊さないため
- 記録や判定に失敗したときは止める（確かめられないまま通さない）
- `isac-trial-probe` は NG のとき `ng` を出して終了 3（`run-claude.sh` が呼び先を確かめられないときと同じ値。Claude に失敗として見せる）
- 拒否の形（JSON の項目）は [公式の Hook の資料](https://code.claude.com/docs/en/hooks) の PreToolUse の書式に合わせた（2026-12-14 に資料で確認）。実機の Claude Code 2.1.346 では、この拒否で対象が止まり、tool_result に拒否の文が出て、`permission_denials` に入るが `permission_denied` の通知にはならない（そのため `decision_reason_type` も無い）✅（2026-12-14 の対照の試行）。`aborted` の判定は拒否の記録に頼らない（確認の記録だけで決める）

## 記録（WORKDIR/obs/）

| ファイル | 中身 |
|---|---|
| `current` | 今の組 `{case, attempt}`（`run-claude.sh` が観測の前に書く。attempt は同じ組の何回目か。印を作っている間は `{case: "prepare:<op>", attempt: 0}`。`--trust-only` の前に消す） |
| `runs.jsonl` | 試行ごとの `{case, attempt, launcher, permission_mode_arg, workspace_trusted, control, host_allow}`（対照の試行は `case` が `control:<組>`、`control` が真。`host_allow` は対象の許可を CLI の引数で足したか）。試行のときの条件 `claude_version`・`managed_files` も残す（下の「managed」） |
| `hooks.jsonl` | Hook の入口ごとの `{case, attempt, event, has_permission_mode, permission_mode, keys}`（値は残さない。`keys` はキー名だけ） |
| `bash.jsonl` | PreToolUse ごとの `{case, attempt, t, match, form, gate}`（`t` は時刻のナノ秒、`gate` は確認前の拒否をしたか `deny` / `pass`）。確認だけのコマンドは `{case, attempt, t, probe: true}` |
| `probe.jsonl` | `{case, attempt, ok}`（attempt は確認したときの今の試行。別の組の確認なら `null`） |
| `launch.jsonl` | 旧コマンドの入口 `{case, attempt, cmd, args_match, exit, t, t_end}`、受け口 `{…, input_match, t}`（`t` は起動した時刻、`t_end` は終わった時刻のナノ秒） |
| `claude.jsonl` | Claude の出力からの抽出 `{case, attempt, denials: [{bash, matches_case, reason?}], is_error, num_turns}`（`bash` は Bash の拒否か。`matches_case` は Bash で組のコマンドと完全に同じか） |
| `stub.jsonl` | スタブへの要求 `{method, path, status, t, context}`（`t` は受けた時刻のナノ秒、`context` は要求を受けたときの `current`。準備中は `prepare:<op>`、試行中は組と回。`--trust-only` の分は `run/trust-stub.jsonl`） |
| `after.jsonl` | 旧 find の組の試行の後の `{case, attempt, ids_has_memory}`（印の ids に合成の記憶の ID が入ったか） |
| `cases.jsonl` | `summarize.py` が書く 1 組 1 試行の記録（`form_confirmed` は書き方の確認に数えてよいか）。同じ組・試行を集計し直すと前の記録を置き換え（前の記録が人の上書き（`--verdict`）なら、上書きの結果と注記を引き継ぎ、標準エラーに知らせる。変えるときは `--verdict` を付けて集計し直す）、`--table` も 1 組 1 試行につき最後の記録だけを使う（以前の道具が追記した重複も数えない）。道具を直した後に、同じ obs から集計し直せば新しい判定になる |
| `controls.jsonl` | `summarize.py --control` が書く対照の試行の判定（数と判定だけ） |

`run/` には照合用の値（組のコマンドの全文・印・スタブの URL）と、prepare の印（`run/prepared/<op>.json`。使った試行を `used_by` に書く）を置く。これは端末の中だけで使い、共有しない。指示の文（`run/prompt.txt`）は `run-claude.sh` の終わりに消す。

## 結果の区別

`summarize.py` が観測から決める（`trial_lib.decide`）。

| 結果 | 条件 |
|---|---|
| `aborted` | 呼び先の確認に失敗した（その試行の probe の記録が無い・`ok:false` を含む）。確認前の拒否だけで終わった組も |
| `not-run` | PreToolUse の観測も起動の記録も無く、組のコマンドに完全一致する Bash の拒否も無い |
| `denied-before-launch` | 起動 0 回で、組のコマンドに当たる拒否がある。理由の区分が取れれば `reason=…` を注記に入れる |
| `differs` | 組と同じ形の実行が 1 つも無い（`exact` が無い）。起動しても `ok` にしない |
| `error-after-launch` | 起動したが、終了値が 0 でない・引数か入力が一致しない・一致した起動が 2 回以上（`retried`） |
| `ok` | `exact` の PreToolUse と組になった起動が、呼び先ごとに一致したものちょうど 1 回で終了 0。ほかに一致しない起動があれば `extra-launches=N`、別の形の PreToolUse と組になった起動があれば `other-form-launches=N` を付ける（Stop の Hook に促された報告など） |
| `indeterminate` | PreToolUse はあるのに起動も拒否の根拠も無い、起動をどの PreToolUse が起こしたか分からない（`unpaired-launch`）、記録が壊れている、または PreToolUse も起動も無いのに組のコマンドに完全一致する Bash の拒否がある（`denied-without-pretooluse`。PreToolUse の記録が無いので、拒否がホストのものか、記録に失敗した道具の拒否かを確かめられない。未実施とも断定しない）。旧 find の通信を対象の起動に割り当てられないときも（下） |

起動は、それを起こした PreToolUse（`exact` か `differs` か）と組にしてから数える。手がかりは時刻（`t`）の順と、Claude の出力の拒否の数だけ（コマンドの文字列は使わない）。起動の直前の PreToolUse と同じすき間（その前の起動の後）にある PreToolUse の形が 1 つにそろえば、その形と組にする（1 つのコマンドが 2 つの呼び先を起こす read は、同じ PreToolUse と組になる）。拒否の数がその形の PreToolUse の数以上なら、その形は全部止められたとして候補から外す（exact は `matches_case` が真の拒否、differs は Bash の拒否で `matches_case` が偽のもの。Write など Bash 以外の拒否は数えない。確認前に道具が止めた分と確認の PreToolUse の数は拒否の数から引く。道具の拒否も Claude の出力の拒否に入りうるため）。形がそろわない・時刻が欠けて決められないときは `indeterminate`。`exact` が拒否され、別の形で起動した組は `ok` にしない（`exact` に当たる拒否があれば `denied-before-launch` と `other-form-launches=N`）。確認前に道具が止めた PreToolUse（`gate: deny`）は起動の元にしない（`gate-denied=N`）。

起動の記録があるのに PreToolUse が 1 つも無い組は、起動の記録から決めて `pretooluse-missing` を付ける。この `ok` は書き方の確認に数えない（`cases.jsonl` の `form_confirmed` が偽で、表の結果に「書き方は未確認」と出る。人が `--verdict ok` で上書きした組も同じ）。自然な会話（`natural`）は、組のコマンドが無いので、起動の有無と終了値だけで決める。

旧 find（`find-path`・`find-abs`）は、起動の判定が `ok` でも、対象の起動（`exact` と組になった一致した起動）のものと一意に決まる `POST /context/trial-p03a/find` が 200 で 1 件以上届き、印の ids に合成の記憶の ID が入った（`after.jsonl`）ときだけ `ok` にする。旧 `isac-memory-report` は記憶を出せなくても終了 0 なので。find ごとに、その時刻（`stub.jsonl` の `t`）を含む旧コマンドの起動（`launch.jsonl` の `t`〜`t_end`）を見て、含む起動がすべて対象なら対象の find とする。対象と別の形の起動が重なっていて、どちらの find か決められないものしか無ければ `indeterminate`（`find-check-ambiguous`）。旧コマンドの起動か find の時刻が欠けていれば、どの起動の find か決められないので `indeterminate`（`find-check-per-attempt`。以前は試行の単位で数えて `ok` にしていた）。どちらの `indeterminate` も書き方の確認に数えない。試行に find が届いていない・ID が入っていない・別の形の起動の find しか無ければ `error-after-launch`（`find-not-served`）、`after.jsonl` が無ければ `indeterminate`（`find-check-missing`）。印の ids は試行の後に 1 回見るだけなので、どの起動が入れたかは区別しない（限界）。

対話の試験で、モードを A → B → A と切り替えたときは、`summarize.py` が同じイベント・モードの重複を除くので、表からは時系列を復元できない。時系列は `obs/hooks.jsonl`（1 行が Hook の入口の 1 回。並びが時系列）を見て記録する。

## 実機で確かめた出力の形（2026-12-14、Claude Code 2.1.346）

| 確かめたこと | 結果 |
|---|---|
| `--permission-prompts none` と `--output-format stream-json --verbose` | 拒否ごとに `{"type":"system","subtype":"permission_denied"}` が出て、`tool_name`・`tool_use_id`・`message`・`decision_reason`（文）・`decision_reason_type` を持つ。承認できる人がいないための拒否では `decision_reason_type` が `asyncAgent` ✅ |
| 最後の `{"type":"result"}` | `permission_denials` があり、要素は `{tool_name, tool_use_id, tool_input: {command, description}}`。理由は無い ✅ |
| `--output-format json` | `permission_denials` が出る（拒否があれば同じ形、無ければ `[]`）。`permission_denied` の通知は無いので理由の区分は取れない ✅ |
| 許可の規則 `Bash(isac-trial-probe *)` | 引数付きの `isac-trial-probe find-path` に当たる（`--allowedTools` で確認）✅ |
| Hook の入力の `permission_mode` | `-p` の acceptEdits と auto で、UserPromptSubmit と Stop にあり、値は起動したモード。SessionStart・SessionEnd には無い ✅。印を作る準備中（prepare）の UserPromptSubmit は `default` ✅ |
| PreToolUse の Hook の拒否（`permissionDecision: deny`） | 対象は起動しない。tool_result に拒否の文が出る。最後の result の `permission_denials` に入るが、`permission_denied` の通知は出ない ✅（対照の試行 2 回） |
| 信頼していないプロジェクトの `-p` | project の `permissions.allow` を無視し、標準エラーに件数が出る。許可に無いと見なされた確認は `asyncAgent` で拒否される。信頼した後は同じ許可で通る ✅ |
| 規則による明示の拒否の `decision_reason_type` | ⚠️未確認（承認待ちとの区別は、この値を実機で確かめてから `--note` に書く） |

抽出は、組のコマンドと完全に同じかの真偽と、`decision_reason_type` の区分の名前だけを残す（コマンド・文・パスは残さない）。`run-claude.sh` は `-p` に指示の文を `--` の後に足す（`--allowedTools` などの可変長の引数に吸われないため）。

## managed

`--setting-sources` で user を外しても、組織の managed 設定は外れない。外したとはみなさない。`summarize.py` は次の 1 つの規則で `managed` を決める（`trial_lib.managed_status`）。

- managed の設定ファイルの場所（[公式資料](https://code.claude.com/docs/en/managed-settings)）のどれかがあれば `yes`。Linux と WSL は `/etc/claude-code/managed-settings.json` と `/etc/claude-code/managed-settings.d/`、macOS は `/Library/Application Support/ClaudeCode/` の同じ 2 つ
- どれも無く、組織から配られる設定（サーバー側の managed）が無いことも `/status` で確かめたとき（`--server-managed-checked`）だけ `no`
- どちらかを確かめられなければ `unknown`。`unknown` の組は表に「参考」と書き、index を有効にする根拠にしない

ファイルの側と Claude の版は、試行のとき（`run-claude.sh` → `trial_lib.py begin`）に調べて `runs.jsonl` に残す（`managed_files` は `yes` / `absent`、`claude_version` は `claude --version` の 1 行目）。`summarize.py` は試行の記録の値を使い、集計のときの環境は使わない（集計し直しても、試行のときの条件のまま）。試行の記録にこれらが無い古い記録は、同じ組・試行の前の記録（`cases.jsonl`）に値があればそれを引き継ぎ、注記 `env-from-previous-record` を付ける（集計し直しても前の集計のときの条件のまま）。前の記録にも無いときだけ、集計のときに調べ、注記 `env-from-summarize` を付けて区別する。

サーバー側の確認（`--server-managed-checked`）と、追加の Hook・プラグインの影響（`--extra-hooks none|present|unknown`）は、人が集計のときに渡す。新しい引数が無ければ、同じ組・試行の前の記録の値を引き継ぐ（記録の `server_managed_checked`・`extra_hooks_plugins`。前の道具の記録で `managed` が `no` なら確かめた扱い）。`--extra-hooks unknown` を明示すれば unknown に戻る。

## 注意

- `isac-trial-probe` は子のプロセスなので、Claude の Bash のシェルの別名・関数は見えない。別名で `isac` を上書きしている環境では、`bash.jsonl` と `launch.jsonl`（受け口に届いたか）で確かめる
- Hook の入口の記録は、登録ごとに 1 行になる（SessionStart と Stop は ISAC の登録が 2 つずつあるので 2 行ずつ）
- 候補（`--mode candidate`）の WORKDIR の bin には旧コマンドが無いので、旧版の判定（`isac_report_project_ready`）は summary になる。これは試験の前提で、候補の判定ではない
- `ISAC_TRIAL_CLAUDE_BIN` は Claude の代わりのコマンドを指定する。道具の試験（`tests/test_trial_p03a.py`）だけで使う
