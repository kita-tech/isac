# 記憶の使われ方の記録 段階 1（索引の注入・報告のコマンド・Stop のフック）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 発言ごとに記憶の「見出し＋ID」の索引を注入し、Claude に `isac-memory-report` で取捨選択を報告させ、Stop のフックで報告を強制して手元に残す（送信は段階 2）。

**Architecture:** `on-prompt.sh` が `/context` の結果を索引にして注入し、発言ごとの印（ターンの印）と見せた ID を手元の状態ファイルに書く。`bin/isac-memory-report` が印と照らして報告を検査し、手元に書く。新しい Stop のフック `on-stop-memory-report.sh` が、その発言の報告の有無を見て、無ければ 1 回だけ止め、報告の状態（reported・forced・missing）を決めて手元に残し、全文を読んだ記憶を `exclude_ids` の覚え書きに足す。状態ファイルの読み書きは共通の `_memory_report.sh` に集める。

**Tech Stack:** Bash（macOS の bash 3.2 でも動く書き方。`_injected.sh` と同じ制約）、jq、Claude Code のフック（UserPromptSubmit・Stop・SessionStart）

**Spec:** [docs/superpowers/specs/2026-12-09-memory-usage-tracking-design.md](../specs/2026-12-09-memory-usage-tracking-design.md)（この計画は「1. 索引の注入」「2. 報告のコマンド」「3. Stop のフック」「書き方の確かめ方」と「段階」の 1 を作る）

## Global Constraints

- フックは 5 秒以内に終わる（CLAUDE.md 禁止事項）。Stop のフックの登録は `timeout: 5`。
- フック・コマンドは失敗してもセッションを止めない（状態ファイルが読めない・壊れている・セッション ID が危険なら、何もせず 0 で終わる）。ただし `isac-memory-report` の検査の誤りは終了コード 1。
- 自動要約のワーカー（`ISAC_AUTO_SUMMARY_WORKER=1`）の中では、注入・報告の要求・検査をしない。
- 状態は `${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/memory-report/` に置き、ディレクトリは umask 077 で作る（本人だけが読める）。
- 状態に残すのは ID・印・区分・時刻・プロジェクト ID だけ。プロンプトや返答の本文、報告の理由は残さない。
- `context_mode` は `~/.isac/config.yaml` の `context_mode`（`index` か `summary`、既定 `index`）。環境変数 `ISAC_CONTEXT_MODE` が設定より優先（`auto_summary_enabled` と `ISAC_AUTO_SUMMARY` と同じ関係）。知らない値は `index`。
- 段階 1 では Memory Service に何も足さない・送らない。`/context` の呼び方（層・予算・しきい値）も変えない。
- シェルでの JSON は `printf '%s\n' "$VAR" | jq`（CLAUDE.md「シェルでの JSON 処理」）。Memory Service は `isac_curl`。

## Review Focus

1. **前の発言の印が残ったまま次の Stop が来る**（索引が 0 件の発言・`isac status` の発言・Memory Service が落ちていた発言）→ その発言では検査しない。Task 2・4 で「最新の印を空にする」を確かめる。
2. **別のフックが Stop を止めたあとの 2 回目の Stop**（`stop_hook_active` が true だが自分は止めていない）→ 報告があれば reported、無ければ missing（2 回止めない）。Task 4。
3. **Claude が印を書き写し間違える・古い印で呼ぶ**→ コマンドが「知らない印」と、正しい呼び方を出す。Task 3。
4. **同じ発言で報告を 2 回呼ぶ**（直して呼び直す）→ 後の方で上書き。Task 3。
5. **記憶の ID に索引の外の値・記号が混ざる**（`../x`、空白、`;`）→ 形の検査で断り、ファイル名に使わない。Task 1・3。

---

### Task 1: 状態の共通関数 `_memory_report.sh`

**Files:**
- Create: `.claude/hooks/_memory_report.sh`
- Test: `tests/test_hooks.sh`（新しい節「報告の状態」）

**Interfaces:**
- Produces（どれも `source` して使う。ID・印・セッションの形が合わなければ何もしない）:
  - `isac_report_dir` → 状態のディレクトリのパスを出す
  - `isac_report_new_turn` → 8 文字の小文字 16 進の印を出す（`/dev/urandom` から）
  - `isac_report_save_turn <sid> <turn> <project_id> <id>...` → `turns/<turn>.json` に `{"turn","session_id","project_id","ids":[...],"created_at"}` を書き、`sessions/<sid>` に印を書く（最新の印）
  - `isac_report_clear_latest <sid>` → `sessions/<sid>` を消す
  - `isac_report_latest <sid>` → 最新の印を出す（無ければ何も出さず 1）
  - `isac_report_turn_ids <turn>` → その印で見せた ID を 1 行ずつ出す（無ければ 1）
  - `isac_report_write <turn> <status> <use_csv> <skip_csv> <unread_csv>` → `turns/<turn>.report.json` に `{"turn","status","use":[],"skip":[],"unread":[],"reported_at"}` を書く（上書き）
  - `isac_report_read <turn>` → 報告の JSON を出す（無ければ 1）
  - `isac_report_prune` → 7 日を超えた `turns/*`・`sessions/*` を消す
- 形: 印 `^[0-9a-f]{8}$`、セッション ID と記憶の ID は `_injected.sh` と同じ `^[A-Za-z0-9_-]{1,128}$`、status は `reported|forced|missing`。

- [ ] **Step 1: 失敗するテストを書く** — `tests/test_hooks.sh` に節を足し、`ISAC_GLOBAL_DIR` を一時ディレクトリにして関数を直接呼ぶ。確かめること:
  - `save_turn s1 abcd1234 isac m1 m2` の後、`latest s1` が `abcd1234`、`turn_ids abcd1234` が `m1`・`m2`
  - ディレクトリの権限が `700`
  - 危険なセッション ID（`../x`・空白入り・129 文字）・印（`ABCD1234`・`abc`・`abcd12345`）・記憶の ID（`a/b`・`a;b`）では、ファイルを作らない／その ID を書かない
  - `write abcd1234 forced "m1" "" "m2"` の後、`read abcd1234 | jq -c '[.status,.use,.skip,.unread]'` が `["forced",["m1"],[],["m2"]]`。2 回目の `write` で上書き
  - `clear_latest s1` の後、`latest s1` が 1 を返す
  - `new_turn` が `^[0-9a-f]{8}$` に合い、2 回呼んで違う値
  - `prune` が 8 日前の `touch -d` したファイルを消し、今日のものを残す
- [ ] **Step 2: 流して落ちることを確かめる** — Run: `bash tests/test_hooks.sh 2>&1 | grep -E "報告の状態|FAIL"` / Expected: 節の項目が FAIL（ファイルが無い）
- [ ] **Step 3: `.claude/hooks/_memory_report.sh` を書く** — `_injected.sh` の書き方に倣う（関数は常に 0、`latest`・`turn_ids`・`read` だけ無いときに 1、umask 077 のサブシェル、bash 3.2）。JSON は `jq -n` で作る。
- [ ] **Step 4: 流して通ることを確かめる** — Run: 同上 / Expected: 節の項目がすべて PASS
- [ ] **Step 5: Commit** — `git add .claude/hooks/_memory_report.sh tests/test_hooks.sh && git commit -m "フック: 記憶の報告の状態を手元に覚える共通関数"`

### Task 2: 索引の注入（`on-prompt.sh`）

**Files:**
- Modify: `.claude/hooks/on-prompt.sh`（`_injected.sh` を読む所の後に `_memory_report.sh` を読む。`INJECTED_NOW` から最後の出力までを `context_mode` で分ける）
- Test: `tests/test_hooks.sh`（既存の on-prompt・注入の覚え書きのテストは `ISAC_CONTEXT_MODE=summary` を付けて今の形のまま通す。索引の節を足す）

**Interfaces:**
- Consumes: Task 1 の `isac_report_new_turn`・`isac_report_save_turn`・`isac_report_clear_latest`
- Produces: 索引の注入の文（Task 5 で文面を直す）。見出し `## 📇 記憶の索引`、各行 `- <見出し> (id: <ID>)<印>`、その後に鉄則・読み方・報告の呼び方。読み方は `isac-curl "<MEMORY_URL>/memory/{id}?turn=<印>"`、報告は `isac-memory-report --turn <印> use <ID>... skip <ID>... unread <ID>...`

- [ ] **Step 1: 失敗するテストを書く**（テスト用の Memory Service に、見出し付きの記憶と見出しの無い記憶を入れる。見出しの無い記憶は `/import` で入れる）
  - 既定（`ISAC_CONTEXT_MODE` なし）の出力に `## 📇 記憶の索引` と `(id: <ID>)` があり、本文の語が出ない
  - 出力の印（`--turn ([0-9a-f]{8})`）が状態の `sessions/<sid>` と一致し、`turns/<印>.json` の `ids` が索引の ID と同じ並び
  - 全文の読み方の URL に `?turn=<印>` が付く
  - 見出しの無い記憶は、要約（無ければ本文）の先頭 80 文字と `（見出しなし）` で出る
  - `source: auto-summary` の記憶に `（AI要約）`、要確認の記憶に `⚠️要確認: <理由>` が付く（今の印をそのまま使う）
  - todo は今の「関連する自分の未完了タスク」の節で全文のまま出て、索引の ID に入らない。todo の ID は注入の覚え書き（`context-injected`）に足される
  - 索引の記憶の ID は、注入した時点では注入の覚え書きに足されない
  - 索引が 0 件（todo だけ・何も一致しない）なら索引の節も報告の呼び方も出ず、`sessions/<sid>` が消える（前の発言の印が残っていても）
  - `ISAC_CONTEXT_MODE=summary` と `config.yaml` の `context_mode: summary` では今の出力のまま、状態を書かない。`ISAC_CONTEXT_MODE=index` は `config.yaml` の `summary` に勝つ。知らない値は索引
  - `ISAC_AUTO_SUMMARY_WORKER=1` では何も出さない（今のまま）
  - セッション ID が無い入力では、索引は出すが報告の呼び方を出さず、状態も書かない（Stop で照らせないため）
- [ ] **Step 2: 流して落ちることを確かめる** — Run: `bash tests/test_hooks.sh 2>&1 | grep -E "索引|FAIL"` / Expected: 索引の項目が FAIL、既存の項目は PASS
- [ ] **Step 3: `on-prompt.sh` を直す** — `context_mode` は `on-auto-summary.sh` の `config_value` と同じ読み方。索引の行は `jq` で `[.global_knowledge[]?, .team_knowledge[]?, .project_decisions[]?, .project_recent[]?]` から作る（今の層の順）。見出しの代わりの文は前後の空白と改行を除いてから 80 文字で切る。summary の経路は 1 行も変えない。
- [ ] **Step 4: 流して通ることを確かめる** — Run: `bash tests/test_hooks.sh` / Expected: 全体が PASS（`on-prompt.sh 2 回で 4 秒未満` の時間のテストも含む）
- [ ] **Step 5: Commit** — `git commit -m "フック: 記憶を見出し＋ID の索引で注入する（context_mode。既定は索引）"`

### Task 3: 報告のコマンド `bin/isac-memory-report`

**Files:**
- Create: `bin/isac-memory-report`（実行権限付き。`_memory_report.sh` を `~/.isac/hooks/` → ソースの `.claude/hooks/` の順で探して読む）
- Modify: `bin/isac`（`~/.local/bin` へのリンクの一覧に足す・`isac_permissions_json()` の `allow` に `Bash(isac-memory-report:*)` を足す）
- Test: `tests/test_cli.sh`（新しい節）

**Interfaces:**
- Consumes: Task 1 の `isac_report_turn_ids`・`isac_report_write`
- Produces: コマンド `isac-memory-report --turn <印> [use <ID>...] [skip <ID>...] [unread <ID>...]`。成功は標準出力 `ok`・終了 0、`turns/<印>.report.json` を status `reported` で書く。誤りは標準エラーに直し方・終了 1・何も書かない。

- [ ] **Step 1: 失敗するテストを書く**（`ISAC_GLOBAL_DIR` を一時ディレクトリにし、Task 1 の関数で印 `abcd1234`・ID `m1 m2 m3` を用意）
  - `--turn abcd1234 use m1 skip m2 unread m3` → `ok`・0・報告の `use` が `["m1"]`
  - 区分の語は何度出てもよく、順も自由（`unread m3 use m1 unread` …）。区分の後の ID が 0 個でもよい
  - 漏れ（`use m1 skip m2`）→ 1、メッセージに `m3` と「どれかに入れて」
  - 索引に無い ID（`use m1 m9 ...`）→ 1、メッセージに `m9`
  - 同じ ID が 2 つの区分（`use m1 skip m1 ...`）→ 1
  - 同じ区分で同じ ID を 2 回（`use m1 m1`）は 1 回とみなす
  - `--turn` が無い・知らない印（`ffff0000`）・形の悪い印（`../x`）→ 1、メッセージに `isac-memory-report --turn <印>` の呼び方
  - 区分より前の ID（`--turn abcd1234 m1 use m2`）・知らない語（`used m1`）→ 1
  - 特殊文字の ID（`'a;b'`・`"a b"`・`../x`・空文字）→ 1、ファイルが増えない
  - 2 回目の成功で上書き
  - `isac update` が `~/.local/bin/isac-memory-report` のリンクを置く（今の `isac-curl` のテストに並べる）・`isac init` の許可に `Bash(isac-memory-report:*)` が入る
- [ ] **Step 2: 流して落ちることを確かめる** — Run: `bash tests/test_cli.sh 2>&1 | grep -E "isac-memory-report|FAIL"` / Expected: FAIL（コマンドが無い）
- [ ] **Step 3: `bin/isac-memory-report` を書き、`bin/isac` を直す** — `set -e`。引数を区分ごとに集め、`isac_report_turn_ids` の集合と比べる。誤りのメッセージは日本語で、最後に正しい呼び方の例（その印と、索引の ID を全部 `unread` に入れた形）を出す（Claude がそのまま直せるように）。
- [ ] **Step 4: 流して通ることを確かめる** — Run: `bash tests/test_cli.sh` / Expected: 全体が PASS
- [ ] **Step 5: Commit** — `git commit -m "isac-memory-report: 記憶の取捨選択の報告を検査して手元に残す"`

### Task 4: Stop のフック `on-stop-memory-report.sh`

**Files:**
- Create: `.claude/hooks/on-stop-memory-report.sh`
- Modify: `.claude/settings.json`・`bin/isac` の `isac_hooks_json()`（Stop に `on-stop-memory-report.sh`・timeout 5 を、`on-auto-summary.sh stop` の前に足す）、`.claude/hooks/on-session-start.sh`（`isac_report_prune` を `isac_injected_prune` の隣で呼ぶ）
- Test: `tests/test_hooks.sh`（新しい節）

**Interfaces:**
- Consumes: Task 1 の関数、`_injected.sh` の `isac_injected_add`
- Produces: 状態の `turns/<印>.report.json` の status が確定し（`reported`・`forced`・`missing`）、`turns/<印>.done` ができる（段階 2 の送信がこれを拾う）。止めるときの標準出力は `{"decision":"block","reason":"<文>"}`。

振る舞い（入力の `session_id`・`stop_hook_active`）:

| 最新の印 | 報告 | `<印>.blocked` | `stop_hook_active` | すること |
|---|---|---|---|---|
| 無い | - | - | - | 何もしない |
| ある | ある | 無い | どちらでも | status `reported` のまま確定 |
| ある | ある | ある | どちらでも | status を `forced` に書き換えて確定 |
| ある | 無い | 無い | false | `<印>.blocked` を作り、block を出す（印と索引の ID を入れた呼び方を reason に） |
| ある | 無い | どちらでも | true | status `missing` の報告を書いて確定（止めない） |

確定 = `.done` を作り、`use`・`skip` の ID を `isac_injected_add <sid>` に渡し、`isac_report_clear_latest <sid>`。

- [ ] **Step 1: 失敗するテストを書く**（Task 1 の関数で状態を用意し、フックに JSON を渡す）
  - 上の表の 5 行をそれぞれ確かめる（出力・status・`.done`・注入の覚え書きに入る ID が `use`・`skip` だけで `unread` は入らないこと・最新の印が消えること）
  - block の reason に、印・索引の ID・`isac-memory-report --turn` が入り、出力が `jq -e '.decision == "block"'` を通る
  - 確定した後にもう一度 Stop が来ても何もしない
  - `ISAC_AUTO_SUMMARY_WORKER=1`・入力が空・`session_id` が危険な値なら何もせず 0
  - 状態のディレクトリが書けない（`chmod 500`）でも 0 で終わり、block を出さない
  - 2 回の実行が合わせて 1 秒未満
  - `isac init` が作る settings.json の Stop に `on-stop-memory-report.sh` が `on-auto-summary.sh stop` より前に入る（`tests/test_cli.sh`）
- [ ] **Step 2: 流して落ちることを確かめる** — Run: `bash tests/test_hooks.sh 2>&1 | grep -E "Stop|FAIL"` / Expected: FAIL
- [ ] **Step 3: `on-stop-memory-report.sh` を書き、登録とプルーンを足す** — 先頭は `on-auto-summary.sh` と同じ（ワーカーの中なら終わる・stdin の JSON を読む）。`set -e` だが、関数の失敗は `|| true` で包み、block を出すのは状態が書けたときだけ（`.blocked` が書けなければ止めない。止め続けないため）。
- [ ] **Step 4: 流して通ることを確かめる** — Run: `bash tests/test_hooks.sh && bash tests/test_cli.sh` / Expected: 全体が PASS
- [ ] **Step 5: Commit** — `git commit -m "フック: Stop で記憶の報告を確かめ、無ければ 1 回だけ書き足させる"`

### Task 5: 強制の文（RED → GREEN）とセッションの始めの決まり

**Files:**
- Create: `scripts/trial-memory-report.py`（使い捨て。評価のケースを `claude -p` で流し、状態ファイルから報告の状態を数える）
- Modify: `.claude/hooks/on-prompt.sh`（索引の鉄則と呼び方の文面）、`.claude/hooks/on-session-start.sh`（索引のときだけ、決まりの文を出す）
- Test: `tests/test_trial_memory_report.py`（集計の関数だけ）、`tests/test_hooks.sh`（セッションの始めの文の有無）

**Interfaces:**
- Consumes: Task 2〜4 の全部
- Produces: 文面の確定。結果は設計書の末尾に追記する。

流し方（✅ 書き込みを防ぐ条件）:
- 記憶は本番に向けず、`isac web dev --from-prod` の練習用の Memory Service に向ける（本番の D1 の写し。`MEMORY_SERVICE_URL` はこのスクリプトが起動する `claude -p` にだけ渡す）。
- 使い捨ての git worktree で、`scripts/trial-memory-index.py` と同じ禁止の一覧（書き込みの形の `isac-curl`・`git`・`gh` など）に `Bash(isac-memory-report:*)` の許可を足して流す。`ISAC_AUTO_SUMMARY_WORKER` は付けない（付けるとフックが動かない）。`ISAC_GLOBAL_DIR` は一時ディレクトリにし、その下の状態ファイルを読む（`hooks/` には worktree の `.claude/hooks` をリンクする）。
- ケースは `~/.isac/eval/context-cases.json` のうち、索引が 1 件以上出るもの。会話の続きも見るため、セッションごとに `--resume` で順に流す。

- [ ] **Step 1: 集計の関数のテストを書く** — `count_statuses(state_dir) -> dict[str, int]`（`turns/*.report.json` の status ごとの数と、`.done` の無い印の数）。テストは一時ディレクトリに作ったファイルで、`{"reported": 2, "forced": 1, "missing": 1, "unfinished": 1}` を確かめる。
- [ ] **Step 2: 流して落ちることを確かめ、関数とスクリプトを書き、通す** — Run: `python3 -m pytest tests/test_trial_memory_report.py -v` / Expected: PASS
- [ ] **Step 3: RED** — セッションの始めの決まりを出さず、鉄則の行も外した版（呼び方だけ）で流す。Claude が報告を飛ばした発言の返答・考えの記録から、飛ばした理由の言い回しを集める。結果（reported・forced・missing の数）を記録する。
- [ ] **Step 4: GREEN** — 集めた言い回しを「言い訳と現実」の表と赤信号にして `on-session-start.sh` の決まりに書き、鉄則の行を戻して流し直す。`reported` の割合が 9 割以上になるまで文を直す（直すたびに数を記録）。
- [ ] **Step 5: 決まりの文のテストを足す** — `context_mode` が索引のとき `on-session-start.sh` の出力に決まりの見出しがあり、`summary` のときに無い。Run: `bash tests/test_hooks.sh` / Expected: PASS
- [ ] **Step 6: 結果を設計書の末尾に追記し、Commit** — RED・GREEN の数、集めた言い回し、使ったモデル（記録に残す）を書く。`git commit -m "索引の報告: 強制の文を RED/GREEN で決め、結果を設計書に書く"`

### Task 6: 文書と全体のテスト

**Files:**
- Modify: `CLAUDE.md`（ディレクトリ構成に `_memory_report.sh`・`on-stop-memory-report.sh`・`bin/isac-memory-report`、コマンドの節の `isac update` のリンクの一覧、技術的決定事項に「注入は見出し＋ID の索引（`context_mode`）。報告は `isac-memory-report`、Stop で 1 回だけ強制。全文を読んだ記憶だけを `exclude_ids` に入れる」の 1 項目）、`docs/EVAL_context.md`（`eval-context.py` は `/context` の選び方を測るもので、索引の注入の後も使えること）、`.claude/hooks/on-session-start.sh` の先頭のコメント
- 関連文書は全文読む（CLAUDE.md「ドキュメントの更新」）: `docs/superpowers/specs/2026-12-05-context-precision-design.md`（`exclude_ids` の前提が変わる）、`docs/DESIGN_auto_summary.md`（Stop のフックの並び）、`tests/README.md`

- [ ] **Step 1: 文書を全文読み、上の箇所を直す**
- [ ] **Step 2: 変異の確認** — 次を 1 か所ずつ壊し、関係するテストが落ちることを確かめて戻す: 印の形の正規表現、漏れの検査、`stop_hook_active` の分岐、`unread` を覚え書きに入れない所、索引が 0 件で最新の印を消す所。結果を PR の説明に書く。
- [ ] **Step 3: `/code-review` を流し、指摘を直す**
- [ ] **Step 4: 全体のテスト** — Run: `bash tests/run_all_tests.sh` / Expected: 全部 PASS（SKIPPED があれば原因を探して流す）
- [ ] **Step 5: Commit と PR** — `git log --oneline origin/main..HEAD` でこの段階のコミットだけであることを確かめ、push して PR を作る（マージは人）。
