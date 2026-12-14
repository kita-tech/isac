# 3A の実機試験の道具

[Phase 3 の受け入れ試験](../../docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md) の「3A の実機試験で使う設定」と「コマンドと権限の確認」を、ログイン済みの Claude で確かめるための道具。旧コマンドが実行できるかと、候補の書き方（`isac memory …`）が試験用の同じ名前の受け口まで届くかを、組ごとに記録する。新しいコマンドの成否や、引数の形を採るかどうかはここでは決めない。

製品のコード（`.claude/hooks/`・`bin/`・`packages/`・`memory-service/`・`web/`）は変えない。本人の `~/.isac`・`~/.claude`・`~/.local/bin`・シェルの起動ファイルには書かない。本人の HOME で `isac install` / `isac update` を実行しない。

## ファイル

| ファイル | 役目 |
|---|---|
| `setup.sh` | WORKDIR を作る。`prepare` で旧経路の作り込んだ前提（有効な印）を作る |
| `hook-entry.sh` | 試験プロジェクトの `.claude/hooks/<元の名前>` に置く入口の雛形。Hook の実行時だけ HOME・`CLAUDE_CONFIG_DIR`・PATH を替えて repo の同じ名前の Hook を呼ぶ |
| `legacy-entry.sh` | `WORKDIR/bin/` の旧コマンド（`isac-memory-report`・`isac-curl`・`isac-memory-url`）の前に置く薄い入口 |
| `receiver.py` | 候補の `isac` と同じ名前の受け口（通信も保存もしない） |
| `observe-bash.sh` | 観測だけをする PreToolUse の Hook（実際に実行した形を残す） |
| `isac-trial-probe` | Claude の Bash の側で呼び先を確かめるコマンド |
| `run-claude.sh` | `WORKDIR/run-claude.sh` の雛形。呼び先を確かめ、スタブを起動して Claude を起動する |
| `summarize.py` | 観測から結果を決めて残し、受け入れ表の行を出す |
| `cases.json` | 組と、Claude に実行させるコマンドの形・指示の文（`trial_lib.py write-cases` で作り直す。jsonschema が要る） |
| `trial_lib.py` | 共通の部分（組の表・組の始め方・出力の抽出・結果の決め方・managed の判定・prepare） |

## spec の 4 行をどこで満たすか

| spec の対象 | 満たす場所 |
|---|---|
| Claude 本体（普段の HOME とログインのまま、`--setting-sources project,local`。試験用の `settings.json` と `settings.local.json` だけ） | `run-claude.sh` は HOME を替えずに `claude --setting-sources project,local` を試験プロジェクトで起動する（対話でも `-p` でも同じ）。`setup.sh` は `project/.claude/settings.json`（`isac_hooks_json` と同じ登録・`--allow` の許可・`Bash(isac-trial-probe *)`・観測用の PreToolUse）と `settings.local.json`（`{}`）だけを作る。認証情報はコピーもリンクもしない |
| ISAC の試験用 Hook（同じ名前の入口。Hook の実行時だけ HOME と `CLAUDE_CONFIG_DIR` を空の場所に、PATH を試験用 bin とツールの場所に） | `hook-entry.sh` の写しを 5 つ（`on-session-start.sh`・`on-auto-summary.sh`・`on-prompt.sh`・`post-edit.sh`・`on-stop-memory-report.sh`）置く。`HOME=WORKDIR/hook-home`・`CLAUDE_CONFIG_DIR=WORKDIR/hook-home/.claude`・`PATH=WORKDIR/bin:<jq・python3・curl の場所>:/usr/bin:/bin` で repo の Hook に同じ引数と同じ標準入力を渡し、終了値をそのまま返す。模擬の本人の設定・`~/.local/bin` だけに許可・旧コマンドがある組で summary になることを `tests/test_trial_p03a.py` が確かめる |
| ISAC の状態と通信（`ISAC_GLOBAL_DIR` は一時の場所、`MEMORY_SERVICE_URL` はループバックのスタブ、`ISAC_MEMORY_API_KEY` を引き継がない、更新の確認・バックアップ・要約・報告の送信を止める） | `run-claude.sh` が試行プロセスとその子にだけ `ISAC_GLOBAL_DIR=WORKDIR/isac-global`・スタブの URL・`ISAC_SKIP_UPDATE_CHECK=1`・`ISAC_SKIP_BACKUP=1`・`ISAC_SKIP_USAGE_SEND=1`・`ISAC_AUTO_SUMMARY=0` を渡し、`ISAC_MEMORY_API_KEY`・`ISAC_CONTEXT_MODE` を外す。スタブは `{method, path, status}` だけを `obs/stub.jsonl` に残す |
| 試験専用の同じ名前のコマンド（試行プロセスの PATH の先頭だけ。呼び先を確かめられなければ中断） | `WORKDIR/bin/` にだけ置く（旧コマンドは `legacy-entry.sh` の写し、候補は `receiver.py` の写し。リンクではない）。`run-claude.sh` が起動の前に親で `command -v` か `test -x` で確かめ（違えば終了 3）、各組の最初に Claude に `isac-trial-probe <組>` を実行させて Claude の Bash の側でも確かめる（記録が無い・`ok:false` なら `aborted`） |

## 手順

```bash
# 1. WORKDIR を作る（WORKDIR は無い場所。~/.isac・~/.claude の下は断る）
bash scripts/trial-p03a/setup.sh /tmp/p03a-legacy-none --mode legacy --allow none
#    候補の組: --mode candidate --allow none|session-json。絶対パスの組は --abs を足した別の WORKDIR にする

# 2. 試験プロジェクトを信頼する（人が 1 回だけ。下の「信頼」）
cd /tmp/p03a-legacy-none/project && claude --setting-sources project,local   # 信頼の確認で受け入れて、すぐ終える

# 3. 旧経路の作り込んだ前提を作る（--mode legacy だけ。組を流す前に、その操作ごとに 1 回）
bash scripts/trial-p03a/setup.sh /tmp/p03a-legacy-none prepare --op find   # find|read|report|none

# 4. 組を流す（-p。拒否の照合には --permission-prompts none と stream-json を使う）
/tmp/p03a-legacy-none/run-claude.sh --case find-path -p --permission-mode acceptEdits \
    --permission-prompts none --output-format stream-json --verbose
#    対話なら -p を付けない。指示の文が標準エラーに出るので貼り付ける。承認の確認が出たかは人が --note に書く

# 5. 結果を決めて残す（managed のサーバー側の設定が無いことを /status で確かめたら --server-managed-checked）
python3 scripts/trial-p03a/summarize.py /tmp/p03a-legacy-none --case find-path
#    人が上書きするとき: --verdict denied-before-launch --note approval-prompt-shown

# 6. 受け入れ表の行を出す（パス・設定の実値は入らない）
python3 scripts/trial-p03a/summarize.py /tmp/p03a-legacy-none --table
```

組の ID は `cases.json` にある。旧経路は `find|read|report|none` に `-path`・`-abs`（WORKDIR の `--abs` と合わせる）、自然な会話は `natural`。候補は `find-heredoc-path`・`find-pipe-path`・`find-args-path`・`read-heredoc-path` のように、操作・書き方・パス種別の順。`--allow` は WORKDIR ごとに 1 つなので、許可なしと限定の許可は別の WORKDIR で流す。

使い終わった WORKDIR は消してよい（観測は端末の中だけに置き、共有する表には `--table` の行だけを書く）。

## 信頼

Claude Code 2.1.346 の `-p` では、一度も信頼していない試験プロジェクトの `.claude/settings.json` の `permissions.allow` が無視される（標準エラーに「Ignoring N permissions.allow entry … this workspace has not been trusted」と出る。2026-12-14 に確認 ✅）。このままでは `isac-trial-probe` も拒否されて、どの組も `aborted` になり、許可ありと許可なしを比べられない。手順 2 のとおり、人が対話で一度だけ信頼してから流す。信頼は本人の `~/.claude.json` に残る（道具は書かない）。

`run-claude.sh` は起動の前に、その信頼を読むだけで確かめて `obs/runs.jsonl` の `workspace_trusted` に残す。信頼を確かめられない組は、`summarize.py` が `workspace-untrusted`（または `workspace-trust-unknown`）を付け、表で「参考」にする。

## 記録（WORKDIR/obs/）

| ファイル | 中身 |
|---|---|
| `current` | 今の組 `{case, attempt}`（`run-claude.sh` が観測の前に書く。attempt は同じ組の何回目か） |
| `runs.jsonl` | 試行ごとの `{case, attempt, launcher, permission_mode_arg, workspace_trusted}` |
| `hooks.jsonl` | Hook の入口ごとの `{case, attempt, event, has_permission_mode, permission_mode, keys}`（値は残さない。`keys` はキー名だけ） |
| `bash.jsonl` | PreToolUse ごとの `{case, attempt, match, form}`。`isac-trial-probe` は `{case, attempt, probe: true}` |
| `probe.jsonl` | `{case, ok}` |
| `launch.jsonl` | 旧コマンドの入口 `{case, attempt, cmd, args_match, exit}`、受け口 `{…, input_match}` |
| `claude.jsonl` | Claude の出力からの抽出 `{case, attempt, denials: [{matches_case, reason?}], is_error, num_turns}` |
| `stub.jsonl` | スタブへの要求 `{method, path, status}` |
| `cases.jsonl` | `summarize.py` が足す 1 組 1 試行の記録 |

`run/` には照合用の値（組のコマンドの全文・印・スタブの URL）と指示の文を置く。これは端末の中だけで使い、共有しない。

## 結果の区別

`summarize.py` が観測から決める（`trial_lib.decide`）。

| 結果 | 条件 |
|---|---|
| `aborted` | 呼び先の確認に失敗した（probe の記録が無い・`ok:false`） |
| `not-run` | PreToolUse の観測も起動の記録も無い |
| `denied-before-launch` | 起動 0 回で、組のコマンドに当たる拒否がある。理由の区分が取れれば `reason=…` を注記に入れる |
| `differs` | 組と同じ形の実行が 1 つも無い（`exact` が無い）。起動しても `ok` にしない |
| `error-after-launch` | 起動したが、終了値が 0 でない・引数か入力が一致しない・一致した起動が 2 回以上（`retried`） |
| `ok` | `exact` で起動し、呼び先ごとに一致した起動がちょうど 1 回で終了 0。ほかに一致しない起動があれば `extra-launches=N` を付ける（Stop の Hook に促された報告など） |
| `indeterminate` | PreToolUse はあるのに起動も拒否の根拠も無い、または記録が壊れている |

起動の記録があるのに PreToolUse が無い組は、起動の記録から決めて `pretooluse-missing` を付ける。自然な会話（`natural`）は、組のコマンドが無いので、起動の有無と終了値だけで決める。

## 実機で確かめた出力の形（2026-12-14、Claude Code 2.1.346）

| 確かめたこと | 結果 |
|---|---|
| `--permission-prompts none` と `--output-format stream-json --verbose` | 拒否ごとに `{"type":"system","subtype":"permission_denied"}` が出て、`tool_name`・`tool_use_id`・`message`・`decision_reason`（文）・`decision_reason_type` を持つ。承認できる人がいないための拒否では `decision_reason_type` が `asyncAgent` ✅ |
| 最後の `{"type":"result"}` | `permission_denials` があり、要素は `{tool_name, tool_use_id, tool_input: {command, description}}`。理由は無い ✅ |
| `--output-format json` | `permission_denials` が出る（拒否があれば同じ形、無ければ `[]`）。`permission_denied` の通知は無いので理由の区分は取れない ✅ |
| 許可の規則 `Bash(isac-trial-probe *)` | 引数付きの `isac-trial-probe find-path` に当たる（`--allowedTools` で確認）✅ |
| Hook の入力の `permission_mode` | `-p` の acceptEdits で、UserPromptSubmit と Stop にあり、SessionStart・SessionEnd には無い ✅ |
| 規則による明示の拒否の `decision_reason_type` | ⚠️未確認（承認待ちとの区別は、この値を実機で確かめてから `--note` に書く） |

抽出は、組のコマンドと完全に同じかの真偽と、`decision_reason_type` の区分の名前だけを残す（コマンド・文・パスは残さない）。`run-claude.sh` は `-p` に指示の文を `--` の後に足す（`--allowedTools` などの可変長の引数に吸われないため）。

## managed

`--setting-sources` で user を外しても、組織の managed 設定は外れない。外したとはみなさない。`summarize.py` は次の 1 つの規則で `managed` を決める（`trial_lib.managed_status`）。

- managed の設定ファイルの場所（[公式資料](https://code.claude.com/docs/en/managed-settings)）のどれかがあれば `yes`。Linux と WSL は `/etc/claude-code/managed-settings.json` と `/etc/claude-code/managed-settings.d/`、macOS は `/Library/Application Support/ClaudeCode/` の同じ 2 つ
- どれも無く、組織から配られる設定（サーバー側の managed）が無いことも `/status` で確かめたとき（`--server-managed-checked`）だけ `no`
- どちらかを確かめられなければ `unknown`。`unknown` の組は表に「参考」と書き、index を有効にする根拠にしない

追加の Hook・プラグインの影響は `--extra-hooks none|present|unknown` で人が記録する。

## 注意

- `isac-trial-probe` は子のプロセスなので、Claude の Bash のシェルの別名・関数は見えない。別名で `isac` を上書きしている環境では、`bash.jsonl` と `launch.jsonl`（受け口に届いたか）で確かめる
- Hook の入口の記録は、登録ごとに 1 行になる（SessionStart と Stop は ISAC の登録が 2 つずつあるので 2 行ずつ）
- 候補（`--mode candidate`）の WORKDIR の bin には旧コマンドが無いので、旧版の判定（`isac_report_project_ready`）は summary になる。これは試験の前提で、候補の判定ではない
- `ISAC_TRIAL_CLAUDE_BIN` は Claude の代わりのコマンドを指定する。道具の試験（`tests/test_trial_p03a.py`）だけで使う
