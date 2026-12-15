# Phase 3C Claude Adapter と通信 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude の Hook 入力（SessionStart・UserPromptSubmit・Stop）を IF-02 のイベントに変換する Claude Adapter を作る。Adapter は 3B の `handle` に、本人・`/context`・状態表示・マスクの差し替え口を本物の通信で渡し、Effect を Claude への出力に戻す。ターン付きの CLI（`--session`）も試験用の入口で `executeTurn` につなぐ。[受け入れ表の 3C](../specs/2026-12-14-agent-runtime/verification-p03.md#3cclaude-adapter-と通信) と「3B からの引き継ぎ（3C）」を、合成した入力・HTTP スタブ・試験用のマスクで満たす。

**Architecture:** `packages/adapters/claude/src/` に Adapter を置く（[03-hook-typescript.md §8](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#8-確定した判断2026-12-14) で確定）。
- 入力の変換（`input.ts`）と設定の解決（`config.ts`）は、Claude の生 JSON を Runtime に渡さない境界。
- 通信（`transport.ts`・`identity.ts`・`context.ts`）は、接続の時間切れ・本人のキャッシュ・通信失敗のキャッシュ・`/context` の本文と応答の変換を受け持つ。
- 試行条件（`trial.ts`）は、権限モードなどの組から `turnCommands` と組の識別子を、発言時と Stop 時にそれぞれ計算する。
- 状態表示（`status.ts`）は、固定の `status` を別のプロセスグループで同期的に起動し、期限で止めて回収する。
- 本体（`hook.ts`）は上をつなぎ、`handle` を呼んで出力（`render.ts`）を返す。
- ターン付き CLI（`packages/cli/src/turn.ts`）は `--session` を読み、起点から設定を解決して `executeTurn` を呼ぶ。

3C も試験専用。Adapter とターン付き CLI は関数として試験から呼ぶ。プロセスでの確認は、試験が esbuild で一時ディレクトリに束ねた試験用の入口で行う。`build.mjs` の生成物と配布は 3F で行う（[03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)）。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:http`・`node:child_process`。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [03-runtime.md](../specs/2026-12-14-agent-runtime/03-runtime.md) §1・§2・§4（B5〜B9）
- [03-hook-typescript.md](../specs/2026-12-14-agent-runtime/03-hook-typescript.md) §3（状態表示の呼び出し・ターン付きの案内を出す条件）・§4（通信と時間・キャッシュ）・§5（経路の選択と固定の 5）・§6（計測方法）
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（IF-02。ホストの機能と入力・状態の所有者・Stop が対象にできる印・発言時の案内）
- [interfaces/operations.md](../specs/2026-12-14-agent-runtime/interfaces/operations.md)（IF-01。Phase 3 で追加する呼び方・接続と対象の解決）
- [verification-p03.md「3C」と「3B からの引き継ぎ（3C）」](../specs/2026-12-14-agent-runtime/verification-p03.md#3cclaude-adapter-と通信)
- [replay-p03a.md](../specs/2026-12-14-agent-runtime/replay-p03a.md)（§3 の分け方、「v1 で意図した状態の差（find-locked 以降）」）

## 前提

- **基準:** `origin/main` の `edcbb7f`（#207 のマージ。Phase 3B を含む）。
- **3B の状態:** `packages/runtime/src/turn/` に状態遷移・永続化・排他・ターン付き操作・`handle`・利用報告の組み立てがある。`handle` の差し替え口（`HandlePorts`）は試験と再生の世界（`packages/test/fixtures/scenario-world.ts`）だけが実装している。配布版の CLI（`dist/cli.mjs`）は `--session` を `INVALID_INPUT` で断る。
- **Astra の #207 の承認で受けた引き継ぎ 2 件**（`~/.cache/isac-reviews/pr207-d19e937.xzeXL4l2/` の review.md・probe.ts）:
  1. A の clear の 2 段目が鍵の混雑で時間切れ → 同じ sessionId で、本人と鍵の指紋が違う B が startup か clear → A に戻す。今は経路あたり 1 件の `pendingReset`（`handle.ts` の `renewRoute`）が B 宛てに置き換わり、A の表示の履歴のリセットが失われる（probe の出力: B の startup・clear の後は A の世代 0、seen_count 1、m1 が出ない。B が無い場合と B の人の発言だけの場合は世代 1、seen_count 0、m1 が出る）。Adapter が本人の変化を経路の更新の前に断る場合も、「A に戻して m1 がまた出る」まで試験する。同じ経路で別の sessionRef の再利用を許すなら、リセットの予定を sessionRef ごとに持つ。
  2. CLI を公開する前に、同じ 8 桁で別の発行になった印の `CONFLICT` の文を「この印は確定済みです」から「操作開始時と異なる印です」に変える（本文は今までどおり返さない）。
- **前のフェーズからの制約:** 3B の制約（Node 24 以上、`node:sqlite` の排他、鍵は経路 → 本人 → セッションの順、`withLocks` を入れ子にしない、期限は `ctx.lock.now` の時計）。実際の発言は送らない（合成した入力と試験用のマスク）。利用者の Hook は 3F まで切り替えない（既定は legacy）。

## 範囲と範囲外

| 範囲（3C） | 範囲外（担当） |
|---|---|
| SessionStart・UserPromptSubmit・Stop の変換と `handle` の呼び出し、出力の組み立て | PostToolUse・PreCompact・SessionEnd、送信役の起動、バックアップ（3D。3C の Adapter は `enqueue` を差し替え口に渡すだけ） |
| 本人のキャッシュ・通信失敗のキャッシュ・接続の時間切れ・`/context`・互換 GET・URL の上限の判定 | TypeScript のマスク（3E。3C は差し替えたマスクだけ。既定のマスクを持たない） |
| 状態表示の子の起動・停止・回収（試験用の受け口のスクリプトで確かめる） | 本物の `bin/isac status` の標準入力の受け口、`$ISAC_GLOBAL_DIR/bin/isac`（振り分け）、`hook.mjs`・`turn.mjs` の生成と配布、Hook の登録の読み取り、確認記録のファイル、非常停止（3F） |
| 試行条件の組と `turnCommands` の計算、印への組の識別子の記録 | SessionStart の接続表示・更新通知（3F。決めること 12） |
| `probeLockSupport` を呼ぶ時期 | 実機の Claude での確認（3F） |
| legacy の基準データとの再生比較（発言・Stop・ターン付き操作の手順） | 編集・要約・バックアップの手順の比較（3D） |

## 決めること（Astra のレビューで確定）

仕様が決めていない点。各項目に推奨・代わりの案・決め方が違った場合に変わることを書く。**仕様の文書は変えていない。** Astra の判断の後、Task 12 で IF-01・IF-02・verification-p03.md に写す。

1. **同じ sessionId での本人の変化**（引き継ぎ 1・3B からの引き継ぎ「本人の変化」）
   - **推奨:** 経路は、最初にその経路を使った sessionRef に結ぶ（経路の 1 段目で `route.sessionRef` が null なら `ctx.session.ref` を入れる）。Adapter は、経路が結ばれていればその参照を `ctx.session.ref` にする。`ports.binding()` は今の本人を返すので、本人が違えば `handle` の既存の照合（`bindingFits`）で外れ、案内・印・停止はない。診断には `reason:"DENIED"` を 1 件残す。経路の区切り（1 段目）は本人の照合より先に行う（IF-02）ので、B の発言でも Stop の対象は外れる。リセットの予定は常に結ばれた参照宛てになるので、A に戻ると当たる。あわせて、経路が別の参照に結ばれているときは `renewRoute` がリセットの予定をその参照以外の宛てに書き換えないようにする（Adapter の誤りへの備え。probe.ts の形の呼び出しでも A の予定が残る）。ターン付き CLI は、A の参照と B の鍵なら鍵の指紋の不一致で `DENIED`（終了 3）。鍵が同じで `/me` の本人だけが変わった場合は、新しい本人のキャッシュがあれば本人も照らして `DENIED` にする。
   - **代わりの案:** 同じ経路で別の参照を使い続けることを許す（経路の `sessionRef` を新しい本人に付け替える）。
   - **違えば変わること:** 経路の `pendingReset` を sessionRef ごとの表（`pendingResets: Record<sessionRef, id>`）にし、経路の形の検査・`display-reset-other-ref` の試験・Task 2 と Task 8 の期待値を変える。A の古い印は Stop の対象に戻らないことを別に試験する。
2. **鍵の付け替え（同じ本人で鍵だけを替えた）**
   - **推奨:** 印の発行の排他の中で、保存した照合値と今の照合値が、接続先・起点・agent・projectId・本人で一致し、鍵の指紋か teamId だけが違うときは、照合値を今の値に付け替えて発行する。開いた印があっても付け替える。付け替えた後は、古い鍵のターン付き CLI は `DENIED`、新しい鍵で古い印への遅延報告を受ける。sessionRef は鍵を含まない（IF-02）ので、参照は変わらない。Stop・summary の記録では付け替えない（次の発行まで Stop は止めない）。
   - **代わりの案:** (b) 開いた印が無いときだけ付け替え、あれば印を発行しない（開いた印が確定・期限切れになるまで、最長 8 日は案内なし）。(c) 付け替えず、そのセッションでは以後 v1 の印を出さない。
   - **違えば変わること:** Task 2 の `rebind-*` と Task 8 の `key-rotation-*` の期待値。(b) では「開いた印があると案内なし」の試験を足す。
3. **`probeLockSupport` を呼ぶ時期**（3B からの引き継ぎ）
   - **推奨:** SessionStart の startup で、判定のキャッシュ（`state/runtime/v1/lock-support.json`）が無い・`locksDir` の realpath か `st_dev` が違う・前回が `ok:false` のときだけ呼ぶ。期限は段階ごとに 400 ms（合計で 1,500 ms 以内）。ほかのイベントでは呼ばず、キャッシュの `ok:true` と realpath・`st_dev` の一致を読むだけ（別プロセスを起動しない）。キャッシュが合わない・`ok:false` なら、そのイベントでは v1 を始めない（`handle` を呼ばず、出力も通信もしない。legacy に回さない）。
   - **代わりの案:** startup のたびに呼ぶ。install / update でだけ呼ぶ（3F）。
   - **違えば変わること:** Task 8 の `probe-timing` と、プロセスの時間の試験（Task 10）の SessionStart の時間。
4. **本人と通信失敗のキャッシュの置き場と境界**
   - 値は仕様の初期案のとおり: `/me` の結果は 5 分、通信の失敗は 30 秒、接続の時間切れは 1 秒（[03-hook-typescript.md §4](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#キャッシュ初期案6-の実測で調整する)）。
   - **推奨:** 置き場は `state/runtime/v1/cache/identity-<sha256(JSON.stringify([url, keyFingerprint, projectId]))>.json` と `cache/offline-<sha256(JSON.stringify([url, keyFingerprint]))>.json`（0600）。排他を取らず、一時ファイルから置換する（最後に書いた方が残る。助言用の値なので）。境界は 8 日と同じく「ちょうどで期限切れ」（`now - fetchedAt >= 300_000`、`>= 30_000`）。取得時刻が未来・形が違う・読めないファイルは期限切れとして扱い、例外にしない。
   - **違えば変わること:** Task 4 の `identity-ttl`・`offline-ttl` の境界の値。
5. **Stop での本人の照合**
   - **推奨:** Stop では HTTP を使わない。期限が切れていても、キャッシュに残る本人で照合する（report・none と同じく、ローカルの状態だけを変えるため）。401 / 403 でキャッシュを捨てた後、またはキャッシュが無いときは本人不明として、止めず確定もしない。
   - **代わりの案:** 期限が切れていれば Stop でも `/me` を呼ぶ（Stop の通信が 1 回増え、オフラインの間は Stop で確定しない）。
   - **違えば変わること:** Task 7 の `stop-identity-*` と、Task 4 の通信の数の表。
6. **状態表示の子の起動と停止**（仕様で決まっていること: `detached:true, shell:false`、同期で待つ、`unref()` を使わない、期限切れでグループに SIGTERM → 100 ms → SIGKILL、`GIT_TERMINAL_PROMPT=0`、グループが空になったことを `process.kill(-pgid, 0)` の ESRCH で確かめる）
   - **推奨:** 起動先は `$ISAC_GLOBAL_DIR/bin/isac`、引数は `status` だけ。標準入力に 1 行の JSON `{"v":1,"url","project_id","auth":"key"|"anonymous","api_key","remaining_ms"}` を渡す。環境は `PATH`・`HOME`・`LANG`・`LC_ALL` と `GIT_TERMINAL_PROMPT=0` だけ（`ISAC_MEMORY_API_KEY`・`MEMORY_SERVICE_URL` を渡さない）。終了 0 なら成功で標準出力を表示用に保留、終了 3 なら認証の失敗、それ以外（入口で終了 2 を含む）は表示を省く。完了は「先頭のプロセスの終了」かつ「標準出力の EOF」。期限は呼び出しの期限から終了の余裕 300 ms を引いた時刻。止めた後の EOF は 200 ms まで待つ。標準出力は 64 KiB を超えたら表示を省く（切り詰めて出さない）。本物の `bin/isac` の受け口は 3F（3C は `bin/` を変えず、試験用のスクリプトで確かめる）。
   - **違えば変わること:** Task 6 の受け口のスクリプトと期待値。3C で `bin/isac` を変えるなら、`.claude/hooks`・`bin/`・`memory-service/` を変えないという範囲の確認（Task 12）を見直す。
7. **試験用の入口と生成物**
   - **推奨:** Adapter は `runHook(name, io)`、ターン付き CLI は `runTurnCli(argv, io)` の関数にする。`build.mjs` には足さず、`dist/cli.mjs` は今までどおり `--session` を `INVALID_INPUT` で断る。プロセスでの試験は、試験用の入口（`packages/test/fixtures/hook-test-main.ts`）を esbuild で一時ディレクトリに束ねて起動する（製品のコードに試験用の分岐を入れない）。`packages/adapters/claude/src` は、今のうちに `buildhash.ts` の対象と `tsconfig.json` の `include` に足す。
   - **代わりの案:** `dist/hook.mjs`・`dist/turn.mjs` を 3C で作る（配布しない）。ハッシュの対象への追加を 3F にする。
   - **違えば変わること:** Task 3・Task 10 のファイルと、`buildhash.test.ts` の期待値。
8. **試行条件の組と確認記録**
   - **推奨:** 3C は型と照合だけを作る。組（`ComboKey`）は `permissionMode`（Hook の入力の `permission_mode`）・案内のコマンドの書き方（`heredoc` か `pipe`）・入口の表記（`path` か `absolute`）。確認記録（`TrialRecord`）は差し替え口から受け取り、ファイルの形・置き場・Claude の版などの残りの項目は 3F で決める。`turnCommands` は `ISAC_V1_TURN_CLI=1`・確認記録に今の組がある・Stop の登録がある・入口がある、のすべてのときだけ true。印には発行時の組の識別子（`comboId`、16 桁）を残し、Stop では今の組がその識別子と同じときだけ止める。違えば `turnCommands:false` と同じ扱い（報告ありは確定、なしは missing）。
   - **違えば変わること:** Task 5 の型と、Task 2 の `TurnRecord.combo`。
9. **セッションの起点の保存**
   - **推奨:** `SessionState` に任意の `origin`（起点の実体パス）を足す（形式は v1 のまま。無い状態も読める）。ターン付き CLI は、参照からセッションを読み、今の作業場所がその起点の下にあることを確かめてから、起点で設定を解決する（[03-hook-typescript.md §5 の 5](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#経路の選択と固定)）。
   - **代わりの案:** `state/runtime/refs/<sessionRef>` の索引（3F の経路の記録）を 3C で先に作る。
   - **違えば変わること:** Task 1 の状態の形と Task 9 の解決の順。
10. **時間の配分**（Hook 全体は 5 秒以内。仕様の初期案から割り振る）
    - **推奨:** 呼び出しの期限は起動から 4,500 ms（出力と終了に 500 ms を残す）。接続の確立は 1,000 ms。`/me` は 1,000 ms まで。到達の確認の `/health` は 500 ms まで。index の `/context` は `min(3,000, 残り − 600)` ms（legacy の `CONTEXT_WAIT=3`）。summary の `/context` は `残り − 600` ms、互換 GET は `残り − 300` ms。
    - **違えば変わること:** Task 4・Task 10 の時間の期待値。
11. **`owner` の送り方**
    - **推奨:** legacy と同じく `git config user.email`（期限 300 ms、`GIT_TERMINAL_PROMPT=0`）を使う。ただし、本人が匿名か共有の管理者キー（`/me` の `is_shared_admin_key`）のときだけ取得して送る。個人を特定できる鍵では、サーバーが `owner` を使わない（CLAUDE.md の技術的決定事項）ので、git の子を起動しない。
    - **代わりの案:** legacy どおり毎回取得して送る。
    - **違えば変わること:** Task 4 の本文の試験と、Task 11 の再生比較で `owner` を意図した差にするかどうか。
12. **SessionStart の範囲**
    - **推奨:** 3C の SessionStart は、状態の遷移（`session_started`）と、決めること 3 の排他の確認だけ。HTTP は使わない（本人は最初の発言で取る）。接続表示・更新通知は 3F、バックアップは 3D。再生比較では SessionStart の標準出力を範囲外の一覧に入れる。
    - **違えば変わること:** Task 7・Task 11 の範囲の一覧。
13. **案内の文とコマンドの書き方**
    - **推奨:** 案内の文の定数は `render.ts` の 1 か所に置き、ヒアドキュメントとパイプの 2 つの書き方を出せるようにする。どちらを出すかは確認記録の組で決まり、記録に無い書き方は出さない（その場合は `turnCommands:false` で summary）。文の最終の確定は 3F の実機の確認の後。
14. **接続の時間切れの実装**
    - **推奨:** Adapter 用の fetch を `node:http`・`node:https` で作り、接続の確立（1,000 ms）と応答の待ちを別に区切る。keep-alive を使わない（`agent:false`）。リダイレクトは今の `createClient` と同じく失敗にする。依存は増やさない。
    - **代わりの案:** 標準の `fetch` に全体の期限だけを付ける（接続の確立を区別できず、応答の無い接続先では `/context` の期限まで待つ）。
    - **違えば変わること:** Task 4 の `transport-*` の試験。

## Global Constraints

- **変えないもの**: 既存の Hook（`.claude/hooks/`）、`bin/`、Memory Service の REST と DB（`memory-service/`）、legacy の再生の基準データ（`tests/replay/golden/`）。単発の `find/read/save` の出力の形。`dist/cli.mjs` の引数（`--session` は今までどおり `INVALID_INPUT`、「使える引数は --json と --agent だけです」）。
- **利用者に配らない**: `build.mjs` の生成物を増やさない。利用者の Hook の登録を変えない（既定は legacy）。
- **実際の発言を送らない**: 試験の発言は合成した文だけ。マスクは試験用（`SYNTH-SECRET-[0-9a-f]{8}` を `[MASKED:test]` に置き換える）。Adapter は既定のマスクを持たず、差し替え口が無ければ v1 を始めない。
- **試験の隔離**: 一時ディレクトリを `HOME` と `ISAC_GLOBAL_DIR` にする。本人の `~/.isac`・`~/.claude`・`~/.codex`・`~/.local/bin` に触れない。接続先はループバックのスタブか偽の fetch だけ。別プロセスの試験は、終わりに子・孫が残っていないことを確かめる。
- **Node と依存**: Node は 24 以上。runtime・Adapter の依存は増やさない。
- **3B の決まりを保つ**: 鍵は経路 → 本人 → セッションの順でだけ取る。`withLocks` を入れ子にしない。通信・子処理の前にすべての鍵を放す。全体の期限は `ctx.lock.now` の時計で見る。状態の場所・形（`$ISAC_GLOBAL_DIR/state/runtime/v1/`、ディレクトリ 0700・ファイル 0600）は 3B のまま（足すのは任意の項目だけ）。
- **Hook の決まり**: どの失敗でも終了 0。標準出力は Claude に見せる文か Stop の JSON だけ（診断を混ぜない）。入力が読めなければ出力しない。`ISAC_AUTO_SUMMARY_WORKER=1` なら何もしない。全体で 5 秒以内（呼び出しの期限は起動から 4,500 ms。決めること 10）。
- **入力の判定**:
  - session_id は `^[A-Za-z0-9_-]{1,128}$`。合わなければ何もしない。
  - 背景の通知は、発言が `<task-notification>` か `Another Claude session sent a message` で始まるもの（legacy の `on-prompt.sh` と同じ）。index でも summary でも、通信・案内・状態表示は 0 回で、前の印に触れない。
  - 状態表示は、CR・LF を含まず `/^[ \t]*isac[ \t]+status[ \t]*$/i` に一致する人の発言だけ。
- **通信の値**:
  - 通常の index は `POST /context/{project_id}` 1 回。本人の再確認が要るときは `/me`（鍵なしなら `/health`）を足して 2 回まで。
  - `/context` の本文: `query`（マスクした後に先頭 20,000 コードポイント）、`max_tokens`（`MEMORY_MAX_TOKENS`。既定 2,000、1〜100,000 に丸め、数字以外は 2,000。legacy と同じ）、`session_id`（Claude の session_id）、`exclude_ids`（`injected` の新しい方から 500 件。空なら送らない）、index だけ `record_access:false`、`owner`（決めること 11）。
  - 互換 GET は summary の POST が 405 のときだけ 1 回。全パラメーターを含むエンコード済みの絶対 URL が UTF-8 で 2,048 バイト以下のときだけ送る。404・401・403・5xx・時間切れでは送らない。
  - 401 / 403（`/me`・`/context`・互換 GET・状態表示のどれでも）は本人のキャッシュを捨て、以後の通信をしない。エラーの本文を出力に出さない。405 は通信の失敗として保持しない。
- **エラーの文**: 同じ 8 桁で別の発行になった印は `CONFLICT`「操作開始時と異なる印です」（本文を返さない）。確定済みの印は今までどおり「この印は確定済みです」、期限切れは「この印は期限切れです」。
- **診断に残してよいもの**: 操作名・段階・理由・件数だけ。印・本人・パス・検索語・本文・鍵・URL を残さない。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. Hook の標準入力が想定外の形（JSON でない、`prompt` が文字列でない、1 MiB を超える、UTF-8 でない、`session_id` が無い）→ 終了 0・出力なし・状態も通信も変わらない（Task 3 `input-malformed`）。
2. `/context` が 200 でも本文の形が違う（層が配列でない、`my_todos` の行に `id` が無い）→ 両方式で案内なし・印なし（index で「到達した」とみなして印を出さない。Task 4 `context-invalid-body`）。
3. 本人のキャッシュのファイルが壊れている・取得時刻が未来・別のプロセスが書き換え中 → 期限切れとして扱い、例外にせず、1 回だけ取り直す（Task 4 `identity-cache-corrupt`）。
4. 状態表示の子が大量に出力する（1 MiB）・バイナリを出す → 表示を省き、期限内に回収する（Task 6 `status-output-cap`）。
5. `CLAUDE_PROJECT_DIR` が無い・ディレクトリでない・リンク切れ → v1 を始めず、終了 0・出力なし（Task 3 `origin-missing`）。

## 作業単位と検証の分け方

| 単位 | Task | 単独で確かめる方法 |
|---|---|---|
| Runtime の手直し | 1・2 | 3B の試験の書き換えと追加。`handle`・`executeTurn` を直接呼ぶ |
| 入力と設定 | 3 | 合成した Hook の入力の表形式の試験 |
| 通信 | 4 | 偽の fetch と、ループバックの `node:http` のスタブ |
| 試行条件 | 5 | 純粋関数の表形式の試験 |
| 状態表示 | 6 | 試験用の受け口のスクリプトと、プロセスグループの確認 |
| Adapter の本体 | 7・8 | `runHook` と偽の fetch。一時領域の本物の状態と排他 |
| ターン付き CLI | 9 | `runTurnCli` と偽の fetch。操作例の照合 |
| プロセスでの確認 | 10 | 束ねた試験用の入口を別プロセスで起動し、時間・子・標準入出力を見る |
| 再生比較 | 11 | legacy の基準データと expectations.json に照らす |
| 文書と仕上げ | 12 | 文書の更新、変異の確認、全体の試験 |

## 受け入れ表との対応

| 受け入れ表・引き継ぎ（verification-p03.md） | Task |
|---|---|
| B5・B8 要確認の数え方・summary の印・todo だけ・該当なし・本人不明・復旧後に古い印で止めない | 7 |
| B6・B7 両方式の 405・401・403・本人不明、互換 GET の条件、GET の 401 / 403、index の 405 の次の発言 | 4・7 |
| B9 状態表示の条件（入口あり・なし・ソースだけ欠落）、文の一致、起動 1 回、出力の順、通信の分離 | 6・7 |
| B9 起動直前の設定の書き替え、認証失敗後の通信 0 件、TERM を無視する孫、5 秒以内 | 6・10 |
| index が使えない・Stop 未登録・実行可否が不明・summary の明示で印なし。背景通知。マスク・接続の失敗で前の印で止めない。試験用マスク | 5・7 |
| 発言時と Stop 時の権限モードの変更 | 2・7 |
| 通信の数（1 回、`/me` を足して 2 回）、owner・exclude_ids・session_id・max_tokens・record_access・todo、初回と継続 | 4・7 |
| 本人の保持期限の前後、401 / 403、接続不能の直後と期限後、明示検索は抑制されない、context だけ遅い・全体が無応答、5 秒未満 | 4・10 |
| 計測方法（通常・通知・遅延・オフライン、出力と終了、子と標準入出力が残らない） | 10 |
| 引き継ぎ: プロセスグループの ESRCH・`GIT_TERMINAL_PROMPT=0` | 6 |
| 引き継ぎ: `probeLockSupport` を呼ぶ時期 | 8（決めること 3） |
| 引き継ぎ: `replay-find-locked-chain` の差だけを状態の差として認める | 11 |
| 引き継ぎ: `--session` の CLI への接続 | 9 |
| 引き継ぎ: 本人の変化を `DENIED` として出す | 2・8・9（決めること 1） |
| 引き継ぎ: 鍵の付け替え | 2・8（決めること 2） |
| 引き継ぎ: `Todo`・`ContextItem` を `/context` の応答に合わせる | 4 |
| 引き継ぎ: 互換 GET の URL の上限は Adapter の `compatGet` | 4 |
| 引き継ぎ: detach・sessionStarted の前に event と ctx を照らす | 1 |
| 引き継ぎ: `identityCached` を本物の Adapter で確かめる | 8 |
| 引き継ぎ: summary の照合値の取り直しはキャッシュで、毎回の追加 HTTP にしない | 4・7 |
| 引き継ぎ: 書けなくする場所をそろえて legacy と比べる（R305 は「経路は書けて、セッションと予約に書けない」） | 11 |
| Astra #207 承認の引き継ぎ 1（本人の変化とリセットの予定） | 2・8 |
| Astra #207 承認の引き継ぎ 2（作り直された印の文） | 1 |

---

### Task 1: Runtime の手直し（文・状態の項目・event の照合）

**Files:**
- Modify: `packages/runtime/src/turn/turnops.ts`（`checkIssuance` の文）
- Modify: `packages/runtime/src/turn/model.ts`（`SessionState.origin?`、`TurnRecord.combo?`）
- Modify: `packages/runtime/src/turn/store.ts`（`checkSession` が新しい任意の項目を受ける）
- Modify: `packages/runtime/src/turn/handle.ts`（`dispatch` の先頭で event と ctx を照らす）
- Test: `packages/test/turnops.test.ts`・`packages/test/turn-find-race.test.ts`（文の書き換え）、`packages/test/turn-store.test.ts`・`packages/test/turn-handle.test.ts`（追加）

**Interfaces:**
- Produces:
  ```ts
  // model.ts（形式は v1 のまま。無ければ undefined）
  type SessionState = { /* 3B の項目 */ origin?: string };          // 起点の実体パス（決めること 9）
  type TurnRecord = { /* 3B の項目 */ combo?: string | null };       // 発行時の試行条件の組の識別子（決めること 8）
  // turnops.ts
  export const REISSUED_MESSAGE = "操作開始時と異なる印です";
  ```
- `dispatch` は、`event.sessionId !== ctx.session.httpSessionId` か `event.projectId !== ctx.session.projectId` なら、鍵を取らず ports も呼ばずに `{enqueue:[]}` を返す。

- [ ] **Step 1: 失敗する試験を書く・直す**
  - `turnops.test.ts` の `read-reissued・read-crossing-expiry` の 3 件（別の発言・別の発行時刻／発行時刻だけ／発言だけ）と作り直しの 1 件、`turn-find-race.test.ts` の `reissued-later`・`reissued-other-utterance` の期待の文を `"操作開始時と異なる印です"` にする。応答に `data` が無いことも確かめる。確定済みの印（operations-turn.json の 2 件）は「この印は確定済みです」のまま。
  - `store-optional-fields`（turn-store）: `origin` が文字列・無し、`combo` が文字列・null・無し → 読める。`origin` が数値、`combo` が数値 → 隔離。
  - `event-ctx-mismatch`（turn-handle）: sessionId か projectId が ctx と違う人の発言・startup・Stop → `rawState` が前後で同じ、ports の呼び出しは 0 回、鍵のファイルを作らない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 文は定数を使う。`checkIssuance` 以外の「確定済みです」は変えない。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 作り直された印の文を変え、状態に起点と組の項目を足し、event と ctx を照らす"`

### Task 2: Runtime の手直し（Stop での組の照合・鍵の付け替え・経路の結び付け）

**Files:**
- Modify: `packages/runtime/src/turn/transition.ts`（`issueTurn` に組）
- Modify: `packages/runtime/src/turn/handle.ts`（`HandleContext.combo`、`turnEnded`、`issue`、`renewRoute`）
- Test: `packages/test/turn-transition.test.ts`・`packages/test/turn-handle.test.ts`（追加）、`packages/test/turn-identity-switch.test.ts`（新規）

**Interfaces:**
- Consumes: Task 1 の `TurnRecord.combo`。
- Produces:
  ```ts
  // transition.ts
  function issueTurn(s: SessionState, turn: string, utterance: string, skipUsage: boolean, now: number, combo?: string | null): SessionState;
  // handle.ts
  type HandleContext = { /* 3B の項目 */ combo?: string | null };   // 今の試行条件の組の識別子（Task 5 の comboId）
  /** 付け替えてよいか: url・originHash・agent・projectId・principal が同じで、keyFingerprint か teamId だけが違う */
  function rebindable(stored: SessionBinding, current: SessionBinding): boolean;
  ```
- `turnEnded` が `onStop` に渡す `turnCommands` は `ctx.capabilities.turnCommands && (latest の印の combo ?? null) === (ctx.combo ?? null)`。
- `issue` は、保存したセッションが `sessionFits` に合わず `rebindable` なら、照合値を今の値に替えてから発行する（決めること 2）。`rebindable` でなければ今までどおり発行しない。
- `renewRoute` は、経路の `sessionRef` が null なら `ctx.session.ref` を入れる。経路が別の参照に結ばれていれば、startup / clear でもリセットの予定を書き換えない（前の予定を残す。決めること 1）。

- [ ] **Step 1: 失敗する試験を書く**
  - `combo-recorded`（turn-transition）: `issueTurn(..., "c1")` の印の `combo` が `"c1"`、省略なら `null`。
  - `combo-stop-mismatch`（turn-handle）: 組 `c1` で発行して検索した未報告の印に、`ctx.combo` が `c2`（別の確認済みの組）・`null`（モードの欠落）の Stop → block なし、印は `missing`、`latest` は null。続けて `c1` に戻した Stop → block なし・状態は変わらない。報告済みなら `reported` に確定。
  - `combo-stop-match`: 同じ組なら 3B と同じく 1 回だけ block。
  - `rebind-key-rotation`: 開いた印 `aaaa0001` があるセッションに、鍵の指紋だけが違う照合値で人の発言 → 新しい印を発行し、保存した `binding.keyFingerprint` が新しい値。古い指紋の `binding()` での `executeTurn` の report は `DENIED`、新しい指紋では `aaaa0001` への遅延報告が `recorded:true`。teamId だけが違う場合も付け替える。
  - `rebind-refused`: 本人・接続先・起点のどれかが違えば付け替えず、印を出さない。
  - `route-bound-at-boundary`: 新しい経路への人の発言の 1 段目の後、`route.sessionRef === ctx.session.ref`（summary でも）。
  - `pending-reset-kept-for-bound-ref`: 経路が A に結ばれていて A の予定があるとき、`ctx.session.ref` が B の startup / clear → 予定は A 宛てのまま、値も変わらない。
  - `identity-switch-pending-reset`（turn-identity-switch、Astra の probe.ts の 4 通りを再現）: A（`user:u1`・`fp1`）が m1 を見せて `commitShown`・報告 → A のセッションの鍵を別の接続で持って clear の 2 段目を時間切れにする → 放す → B（`user:u2`・`fp2`）の「なし／人の発言／startup／clear」→ A の人の発言と find。次の 2 通りで、どれも A の `displayGen:1`、`seen:[]`、`injected:[]`、find が m1 を返し `seen_count:0`。
    - B の `ctx.session.ref` が A の参照（決めること 1 の Adapter の渡し方）。B には案内・印が無く、B の Stop は `{enqueue:[]}`。
    - B の `ctx.session.ref` が B の参照（probe.ts と同じ呼び方）。経路が A に結ばれているので A の予定が残る。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`。`identity-switch-pending-reset` の startup・clear の場合が、修正前は `displayGen:0`・`seen_count:1` で落ちること。
- [ ] **Step 3: 実装する** — 既存の試験で、境界の後の `route.sessionRef` が null であることを前提にしたものがあれば書き換え、PR の説明に列挙する。`display-reset-other-ref` は前提の確認（「A 宛ての予定」）が変わる。B が先に発行して経路が B に結ばれているので、A の clear は予定を書き換えない。前提の確認を「予定は A 宛てに書き換わらない」に直し、B の `displayGen:0`・`seen:["m7"]`・`resetApplied` が無いことの確認はそのまま残す。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Stop で発行時の組を照らし、鍵の付け替えと経路の結び付けで本人の変化に備える"`

### Task 3: Adapter の骨組み（入力の変換と設定の解決）

**Files:**
- Create: `packages/adapters/claude/src/input.ts`
- Create: `packages/adapters/claude/src/config.ts`
- Modify: `packages/runtime/src/config.ts`（`CLAUDE_PROJECT` を `projectSource:"claude"` で表す選択肢）
- Modify: `packages/cli/src/buildhash.ts`（`["packages/adapters/claude/src", ".ts"]`）、`packages/tsconfig.json`（`include` に `adapters`）
- Test: `packages/test/claude-input.test.ts`、`packages/test/buildhash.test.ts`・`packages/test/config.test.ts`（追記）

**Interfaces:**
- Produces:
  ```ts
  // input.ts
  type ClaudeHookName = "SessionStart" | "UserPromptSubmit" | "Stop" | "PostToolUse" | "PreCompact" | "SessionEnd";
  type ParsedInput =
    | { kind: "event"; event: EventV1; permissionMode: string | null }
    | { kind: "skip"; reason: "invalid-input" | "invalid-session-id" | "unsupported-event" | "worker" };
  function parseHookInput(name: ClaudeHookName, stdin: string, o: { projectId: string; now(): number; env: NodeJS.ProcessEnv }): ParsedInput;
  function isNotification(prompt: string): boolean;
  function isStatusRequest(prompt: string): boolean;
  // config.ts
  type HookConfig = {
    origin: string; originHash: string; baseUrl: string; apiKey: string | null; keyFingerprint: string;
    projectId: string; projectSource: "local" | "claude" | "global"; globalDir: string; maxTokens: number;
    contextMode: "index" | "summary";
  };
  function resolveHookConfig(env: NodeJS.ProcessEnv, fs: ConfigFs, salt: (paths: StatePaths) => Buffer): HookConfig | { skip: "no-origin" | "config" };
  // runtime/src/config.ts
  function resolveConfig(env, cwd, fs, o?: { claudeProject?: boolean }): ResolvedConfig;   // projectSource に "claude" を足す
  ```
- 変換: UserPromptSubmit → `user_message`（`origin` は `isNotification` で決める。人の発言で `isStatusRequest` なら `statusRequested:true`）、Stop → `turn_ended`（`stop_hook_active`）、SessionStart → `session_started`（`source` が startup / resume / clear / compact 以外なら skip）。PostToolUse・PreCompact・SessionEnd は 3C では `unsupported-event`。`agent` は `"claude-code"`、`occurredAt` は `now()` の ISO。
- 設定: 起点は `CLAUDE_PROJECT_DIR` の実体パス、`originHash` はその SHA-256。プロジェクトは起点の `.isac.yaml` → `CLAUDE_PROJECT` → `default_project`。`contextMode` は `ISAC_CONTEXT_MODE` → `config.yaml` の `context_mode`、知らない値は `index`。鍵の指紋は 3B の `keyFingerprint(fingerprintSalt(paths), apiKey)`。

- [ ] **Step 1: 失敗する試験を書く**
  - `input-events`: 3 種類のイベントの代表の入力 → 期待の `EventV1`（`permission_mode` があれば `permissionMode`、無ければ null）。
  - `input-notification`: `<task-notification>…`・`Another Claude session sent a message…` → `origin:"notification"`。途中に含むだけなら human。
  - `input-status`: `isac status`・`ISAC STATUS`・`\tisac\tstatus  ` → `statusRequested:true`。`isac statuses`・`isac status --no-cache`・`例\nisac status`・`isac status\r` → 通常の発言。背景の通知では付けない。
  - `input-malformed`（Review Focus 1）: JSON でない・`prompt` が数値・`session_id` が無い・`session_id` が 129 文字や `../x`・UTF-8 でない → skip。
  - `input-worker`: `ISAC_AUTO_SUMMARY_WORKER=1` → `worker`。
  - `origin-missing`（Review Focus 5）: `CLAUDE_PROJECT_DIR` が無い・ファイル・リンク切れ → `{skip:"no-origin"}`。
  - `config-project-order`（config.test）: 起点の `.isac.yaml` が `CLAUDE_PROJECT` より優先、無ければ `CLAUDE_PROJECT`（`projectSource:"claude"`、`validateProjectId` で検査）、無ければ `default_project`。`claudeProject` を指定しない単発の解決は今までどおり。
  - `config-max-tokens`: 未設定 → 2,000、`"0"` → 1、`"100001"` → 100,000、`"abc"` → 2,000、`"0002"` → 2。
  - `config-context-mode`: 環境変数が設定より優先、`summary` 以外の値は `index`。
  - `buildhash-adapters`（buildhash.test）: `buildHashFiles` に `packages/adapters/claude/src/input.ts` が入る。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`npm run build` の後に既存の `cli.test.ts` も通ること（ハッシュの対象が増えても照合が合う）。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Claude の Hook の入力をイベントに変換し、起点から設定を解決する"`

### Task 4: 通信（接続・本人のキャッシュ・/context・互換 GET）

**Files:**
- Create: `packages/adapters/claude/src/transport.ts`
- Create: `packages/adapters/claude/src/identity.ts`
- Create: `packages/adapters/claude/src/context.ts`
- Modify: `packages/runtime/src/turn/model.ts`（`Todo`・`ContextItem` を `/context` の応答に合わせる）
- Modify: `packages/runtime/src/turn/handle.ts`（`ContextResult` に `{ kind: "invalid" }` を足す。扱いは失敗と同じ）
- Modify: `packages/runtime/src/turn/store.ts`（一時ファイルから置換する書き込みを `writeFileAtomic(path, text)` として公開）
- Test: `packages/test/claude-comm.test.ts`

**Interfaces:**
- Consumes: Task 3 の `HookConfig`。
- Produces:
  ```ts
  // transport.ts（決めること 14）
  function createTransport(o: { connectTimeoutMs: number; connect?: (opts: object) => import("node:net").Socket }): typeof fetch;
  // identity.ts（決めること 4・5）
  export const IDENTITY_TTL_MS = 300_000, OFFLINE_TTL_MS = 30_000, CONNECT_TIMEOUT_MS = 1_000;
  type Identity = { principal: string; teamId: string | null; sharedAdmin: boolean };
  type IdentityStore = {
    fresh(now: number): Identity | null; last(): Identity | null; save(i: Identity, now: number): void; drop(): void;
    offline(now: number): boolean; markOffline(now: number): void; clearOffline(): void;
  };
  function identityStore(paths: StatePaths, cfg: HookConfig): IdentityStore;
  function resolveIdentity(client: Client, store: IdentityStore, cfg: HookConfig, o: { now(): number; deadline: number; health(): Promise<{ authRequired: boolean } | null> })
    : Promise<{ kind: "ok"; identity: Identity; fetched: boolean } | { kind: "unknown" } | { kind: "auth-failed" }>;
  function toBinding(cfg: HookConfig, i: Identity): SessionBinding;   // principal は user:<user_id> か anonymous
  // context.ts
  function contextBody(o: { query: string; maxTokens: number; sessionId: string; owner: string | null; injected: string[]; mode: "index" | "summary" }): Record<string, unknown>;
  function parseContext(j: unknown): ContextResult;
  function compatUrl(baseUrl: string, projectId: string, q: { query: string; maxTokens: number; exclude: string[] }): string | null;  // 2,048 バイトを超えれば null
  ```
- `Todo` は `{ id: string; content: string }`、`ContextItem` は `{ id; content; headline: string | null; review_flag: string | null; abridged?: boolean }`。`parseContext` は `my_todos` を todo、`global_knowledge`・`team_knowledge`・`project_decisions`・`project_recent` を記憶にし、`review_flag:"needs_review"` の ID を重複なく `reviewIds` にする。どれかの層が配列でない・行の `id`・`content` が文字列でなければ `{kind:"invalid"}`。
- 本人: 鍵があれば `GET /me`。鍵が無ければ `GET /health` の `auth_required:false` のときだけ匿名。401 / 403 はキャッシュを捨てて `auth-failed`。接続できなければ `markOffline`、どこかで成功したら `clearOffline`。
- `/context` が時間切れのとき、この呼び出しの中で本人を取り直していれば到達済み。キャッシュの本人を使った場合は `/health` を 500 ms で 1 回だけ呼び、到達したかを決める（障害時の追加通信）。

- [ ] **Step 1: 失敗する試験を書く**（偽の fetch は要求の method・path・本文を記録する）
  - `comm-index-fresh`: 新しいキャッシュ → 要求は `[POST /context/demo]` だけ。本文は `query`（マスク後）・`max_tokens:2000`・`session_id:"s1"`・`record_access:false`。`injected` が空なら `exclude_ids` を送らない。
  - `comm-index-expired`: キャッシュの期限切れ → `[GET /me, POST /context/demo]`。2 回目の照合値はキャッシュから取る（HTTP は増えない）。
  - `comm-summary`: summary → `record_access` を送らない。`/context` の後の照合値の取り直しで HTTP は増えない（新しいキャッシュなら 1 回、期限切れなら 2 回）。
  - `comm-anonymous`: 鍵なし・期限切れ → `[GET /health, POST /context]`。`auth_required:true` で鍵なし → 本人不明で POST 0 回。
  - `identity-ttl`: 取得から 299,999 ms は使う（`/me` 0 回）、300,000 ms で取り直す。取得時刻が未来なら取り直す。
  - `identity-cache-corrupt`（Review Focus 3）: 途中で切れた JSON・形が違う → 例外なく 1 回だけ取り直して上書きする。
  - `offline-ttl`: 接続の失敗の後、29,999 ms までは自動の通信 0 回で案内なし、30,000 ms で試す。成功で失敗の記録を消す。
  - `auth-401-403`: `/me`・`/context`・互換 GET の 401 / 403 → キャッシュのファイルが消え、以後の要求 0 回、戻り値に本文を含めない。
  - `index-405-then-post`: index の 405 → GET 0 回、次の発言はまた POST する（失敗のキャッシュに入れない）。
  - `summary-405-compat`: summary の 405 → マスク後の同じ検索語で GET 1 回。404・401・403・500・時間切れの後の GET は 0 回。
  - `compat-url-limit`: 日本語・空白・予約文字（`&=#%+`）と他の引数を含め、URL が 2,047 / 2,048 / 2,049 バイト → GET 1 / 1 / 0 回。切り詰めて送り直さない。
  - `query-cut`: マスクには全文を渡し、マスク後の 20,001 コードポイントのうち先頭 20,000 を送る（サロゲートを分けない）。
  - `exclude-ids-500`: `injected` が 501 件 → 新しい方の 500 件、最古の 1 件は送らない。
  - `owner-only-when-unidentified`（決めること 11）: 匿名・共有の管理者キー → `owner` を送る（git の偽の差し替え口の値）、個人の鍵 → 送らず git の差し替え口も 0 回。
  - `context-invalid-body`（Review Focus 2）: 200 で `my_todos` が文字列 → `{kind:"invalid"}`。
  - `context-review-ids`: 4 層の要確認の ID を重複なく数え、`my_todos` の要確認は数えない。
  - `transport-connect-timeout`: 偽の接続が 1,000 ms 確立しない → `UNAVAILABLE`、応答の待ちとは別に区切る。keep-alive のソケットを残さない（試験の終わりに開いたハンドルが無い）。
  - 明示の操作が通信失敗の記録で止まらないことは、入口を持つ Task 9 の `explicit-ops-ignore-offline` で確かめる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — キャッシュの書き込みは `writeFileAtomic`。`Client` は 3B の `createClient` に `createTransport` を渡して作る（`/context` 用の要求は Adapter の `context.ts` が `transport` で直接送り、応答の検証を `parseContext` で行う）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 接続・本人のキャッシュ・/context・互換 GET を Adapter に足す"`

### Task 5: 試行条件と turnCommands

**Files:**
- Create: `packages/adapters/claude/src/trial.ts`
- Test: `packages/test/claude-trial.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type CommandStyle = "heredoc" | "pipe";
  type ComboKey = { permissionMode: string; style: CommandStyle; entry: "path" | "absolute" };
  type TrialRecord = { v: 1; combos: ComboKey[] };      // 3C は差し替え口から受け取る（ファイルの形は 3F）
  function comboId(k: ComboKey): string;                 // SHA-256(JSON.stringify([permissionMode, style, entry])) の先頭 16 桁
  type CapabilityInputs = {
    optIn: boolean;                   // ISAC_V1_TURN_CLI === "1"
    trial: TrialRecord | null; permissionMode: string | null; style: CommandStyle; entry: "path" | "absolute";
    entryPresent: boolean;            // 配布入口（3C は差し替え口）
    stopRegistered: boolean | null;   // Stop の登録（3C は差し替え口。null は不明）
    lockSupported: boolean; contextMode: "index" | "summary"; sessionId: boolean;
  };
  function capabilitiesFor(i: CapabilityInputs): { capabilities: Capabilities; mode: "index" | "summary"; combo: string | null };
  ```
- `turnCommands` は、`optIn`・`entryPresent`・`stopRegistered === true`・`lockSupported`・`permissionMode !== null`・確認記録に `{permissionMode, style, entry}` がある、のすべてのときだけ true。`mode` は `contextMode === "index"` かつ `turnEnd && turnCommands` のときだけ index、ほかは summary（明示の summary はいつも summary）。`combo` は `turnCommands` が true のときだけ値。
- `sessionStart`・`userMessage`・`turnEnd`（`stopRegistered === true`）・`contextInjection` は Claude の Hook で true。`blockCompletion` は true。`toolEvents`・`transcript` は 3D まで false。

- [ ] **Step 1: 失敗する試験を書く**
  - `trial-match`: 記録にある組 → `turnCommands:true`・`mode:"index"`・`combo` が `comboId` と同じ。
  - `trial-mode-missing`: `permissionMode:null` → false・summary・`combo:null`。
  - `trial-unknown-mode`: 記録に無いモード・書き方・入口の表記 → false。
  - `trial-optin-required`: `optIn:false` → false（記録があっても）。
  - `summary-explicit`: `contextMode:"summary"` → 条件がそろっても summary・`combo:null`。
  - `stop-unregistered`: `stopRegistered` が false・null → `turnEnd:false`・summary。
  - `entry-absent`・`lock-unsupported` → summary。
  - `combo-id-stable`: 同じ組で同じ値、項目の順を変えた入力でも同じ値、別の組で別の値、16 桁の小文字 16 進。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 試行条件の組から turnCommands と組の識別子を計算する"`

### Task 6: 状態表示の子（起動・停止・回収）

**Files:**
- Create: `packages/adapters/claude/src/status.ts`
- Create: `packages/test/fixtures/status/`（`ok.sh`・`auth.sh`・`source-missing.sh`・`grandchild.sh`・`term-ignore.sh`・`flood.sh`。合成の出力だけ）
- Test: `packages/test/claude-status.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type StatusRequest = { url: string; projectId: string; auth: "key" | "anonymous"; apiKey: string | null; remainingMs: number };
  type StatusResult = { ok: boolean; authFailed: boolean; output: string; pgid: number | null };
  function runStatusChild(file: string, req: StatusRequest, o: {
    deadline: number; now(): number; env: NodeJS.ProcessEnv;
    termGraceMs?: number /* 100 */; endMarginMs?: number /* 300 */; closeWaitMs?: number /* 200 */; maxOutputBytes?: number /* 65_536 */;
  }): Promise<StatusResult>;
  function statusEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;   // PATH・HOME・LANG・LC_ALL と GIT_TERMINAL_PROMPT=0 だけ
  ```
- 起動は `spawn(file, ["status"], { detached: true, shell: false, stdio: ["pipe", "pipe", "ignore"], env: statusEnv(...) })`。`unref()` は使わない。標準入力に決めること 6 の JSON を 1 行書いて閉じる。
- 完了は先頭のプロセスの `exit` と標準出力の `close` の両方。期限（`deadline - endMarginMs`）で、`process.kill(-pid, "SIGTERM")` → `termGraceMs` 後に残っていれば `process.kill(-pid, "SIGKILL")` → `close` を `closeWaitMs` まで待つ。起動の失敗・不正な PID ではシグナルを送らない。期限切れの出力は捨てる。

- [ ] **Step 1: 失敗する試験を書く**
  - `status-args-and-input`: 受け口が引数と標準入力をファイルに書く → 引数は `["status"]` だけ、標準入力は `{"v":1,"url":…,"project_id":"demo","auth":"key","api_key":…,"remaining_ms":…}`、環境に `GIT_TERMINAL_PROMPT=0` があり、`ISAC_MEMORY_API_KEY`・`MEMORY_SERVICE_URL` が無い。
  - `status-exit-codes`: 終了 0 → `ok:true` と出力、3 → `authFailed:true`・出力なし、2（ソースだけ欠落）→ `ok:false`・出力なし。
  - `status-grandchild`: 先頭の Bash がすぐ終わり、TERM を無視する孫が標準出力を開いたまま残る → 期限で止まり、戻った後に `process.kill(-pgid, 0)` が ESRCH、孫の PID も ESRCH。経過は期限 + 400 ms 以内。
  - `status-term-ignored`: 先頭が TERM を無視 → 100 ms 後に KILL、同じく ESRCH。
  - `status-spawn-fail`: 存在しないファイル → `ok:false`、`pgid:null`、シグナルを送らない（`process.kill` の差し替えで 0 回）。
  - `status-output-cap`（Review Focus 4）: 1 MiB の出力・NUL を含む出力 → 64 KiB を超えたら `ok:false`・出力なし、期限内に回収。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`claude-status.test.ts` を 10 回続けて流して 10 回とも通ること。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 状態表示の子をプロセスグループで起動し、期限で止めて回収する"`

### Task 7: Adapter の本体（runHook と出力）

**Files:**
- Create: `packages/adapters/claude/src/render.ts`
- Create: `packages/adapters/claude/src/hook.ts`
- Test: `packages/test/claude-hook.test.ts`

**Interfaces:**
- Consumes: Task 2〜6。
- Produces:
  ```ts
  type HookIo = {
    stdin: string; env: NodeJS.ProcessEnv; fs: ConfigFs;
    now(): number;                                  // 状態の時計
    clock(): number;                                // 期限の時計（ctx.lock.now）
    fetch: typeof fetch;                            // 試験は偽の fetch。既定は createTransport
    mask(text: string): Promise<string>;            // 必須。無ければ v1 を始めない
    random8(): string;
    trial(): TrialRecord | null; stopRegistered(): boolean | null; entryPresent(): boolean;
    style: CommandStyle; entry: "path" | "absolute";
    statusFile: string | null;                      // 状態表示の起動先（3C は試験の受け口）
    gitEmail(): Promise<string | null>;
    probe(locksDir: string): Promise<ProbeResult>;  // Task 8
    spawnBackground(kind: "usage"): void;           // 3D で送信役。3C は記録だけ
    diag(d: { op: string; reason: string; count: 1 }): void;
  };
  function runHook(name: ClaudeHookName, io: HookIo): Promise<{ stdout: string; exitCode: 0 }>;
  // render.ts
  export const RENDER = { /* 案内・Stop の理由・要確認の文の定数 */ };
  function renderIndex(g: Extract<Guidance, { mode: "index" }>, style: CommandStyle, entry: "path" | "absolute"): string;
  function renderTodos(g: Extract<Guidance, { mode: "todos" }>): string;
  function renderSummary(g: Extract<Guidance, { mode: "summary" }>, statusOutput: string | null): string;
  function renderBlock(b: { turn: string; reason: "find" | "report" }, sessionRef: string, style: CommandStyle, entry: "path" | "absolute"): string;  // {"decision":"block","reason":…}
  ```
- 流れ（UserPromptSubmit）:
  1. 入力の変換（Task 3）。skip・背景の通知なら、通信も `handle` も無しで出力なし。
  2. 設定・排他の判定のキャッシュ（決めること 3）・試行条件（Task 5）。
  3. `ctx.session`: 経路が結ばれていればその参照で、`principalKey` はそのセッションに保存した照合値（接続先・本人）から作る（読めなければ `handle` を呼ばない）。結ばれていなければ本人（新しいキャッシュか `/me`）から作る。本人が分からず経路も結ばれていなければ `handle` を呼ばない。`httpSessionId` は event の sessionId、`projectId` は設定のもの（Task 1 の照合と食い違わない）。
  4. ports: `binding()` は `resolveIdentity` → `toBinding`。`context` は Task 4。`compatGet` は summary だけ。`showStatus` は入口があるときだけで、本人不明・通信の抑制中・認証の失敗では起動しない。`mask` は `io.mask`。
  5. `handle` を呼び、Effect を出力にする。状態表示の出力は案内より先。summary で後から 401 / 403 が分かったら、状態表示の出力も捨てる。
  6. `enqueue` に `"usage"` があれば `spawnBackground("usage")`。
- Stop は、決めること 5 のとおりキャッシュの本人（期限切れでも）で照合し、HTTP を使わない。`ctx.combo` は今の組（Task 5）。
- SessionStart は決めること 12 のとおり。
- 案内の文には、`isac memory --json --session <ref> --agent claude-code`、印、find・read・report・none の例を、`style` の書き方で入れる。要確認の数は `GUIDANCE_TEXT.reviewNotice`（「関連する記憶に要確認が N 件あります」）。

- [ ] **Step 1: 失敗する試験を書く**（一時 HOME、偽の fetch、試験用のマスク）
  - B5〜B9 の表（events.md「発言時の案内」）の各行を `runHook` で 1 試験にする: `b5-unwritable-todos`（経路は書けて、セッションと予約に書けない → todo の t1 の行だけ、コマンドなし、続く Stop は出力なし）、`b5-no-todo`、`b5-identity-unknown`、`b6-index-405`、`b6-summary-405`、`b7-index-401`、`b7-summary-403`、`b8-index-review`（「関連する記憶に要確認が 1 件あります」、m1 の見出しと本文が標準出力に無い、`seen`・`injected`・`matched` に m1 が無い）、`b8-summary-review`（m1 の行に ⚠️要確認）、`index-review-unknown`（`/context` だけの時間切れで到達済み → 案内あり、要確認の文なし）。
  - `b9-status-*`: 入口あり（index は状態表示だけで `/context` 0 回・印なし、summary は状態表示の後にマスクと注入）、入口なし（summary・起動 0 回）、ソースだけ欠落（起動 1 回・表示なし・index は `/context` 0 回）。`ISAC STATUS`・タブ・前後の空白は一致、`isac statuses`・引数付き・複数行は通常の発言で起動 0 回。どの場合も起動は 1 回まで。出力は状態表示が先。summary の `/context` が 401 なら状態表示の出力も出さない。状態表示の 401 の後は `/context` 0 回。
  - `b9-status-config-rewrite`: 本人の取得の後、起動の直前に `config.yaml` の接続先とプロジェクトを書き替える → 受け口の標準入力は照合済みの値。
  - `notification-both-modes`: index・summary とも、HTTP 0 回・出力なし・状態表示 0 回、前の印の `latest` と経路の `stopTurn` は変わらない。
  - `new-message-failures-no-old-stop`: 印のある発言の後、新しい人の発言でマスクの失敗・接続の失敗 → 続く Stop は block なし。
  - `no-turn-conditions`: index が使えない（Task 5 の各条件）・summary の明示 → 印なし、Stop で止めない。
  - `mode-change-message`: 確認済み → 未確認のモード・`permission_mode` の欠落 → summary で印なし。別の確認済みのモード → その組で index。
  - `mode-change-stop`: `acceptEdits` で発行した未報告の印に、Stop の `permission_mode` が無い／未確認／別の確認済み（`auto`）→ block なし・`missing`。その後 `acceptEdits` に戻した Stop → block なし。報告済みなら `reported`。
  - `stop-identity-cache`（決めること 5）: キャッシュの期限が切れていても Stop は HTTP 0 回で block を返す。キャッシュを捨てた後は block も確定もない。
  - `comm-first-and-continued`: 新しいセッションの最初の発言（`/me` + POST）と、続く発言（POST だけ）。続く発言の `exclude_ids` に前の発言で見せた todo の ID。
  - `no-real-utterance`: 発言に `SYNTH-SECRET-0123abcd` を含める → 要求の本文・URL、状態のファイル、診断、標準出力のどこにも現れない（`[MASKED:test]` に替わっている）。
  - `mask-required`: `io.mask` が無い → `handle` を呼ばず、出力も通信もない。
  - `enqueue-usage`: 報告済みの印が次の人の発言で確定 → `spawnBackground("usage")` 1 回。`"summary"` は渡さない。
  - `deadline-overall`: 期限の時計を 4,500 ms 進めた状態で `/context` が戻る → 案内・印なし（summary も注入なし）。
  - `render-index-heredoc`・`render-index-pipe`・`render-block`: 定数どおりの文。Stop の出力は 1 行の JSON で `decision:"block"`、`reason` に `--session <ref>` と印。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Claude の Hook を handle につなぎ、案内と Stop の出力を組み立てる"`

### Task 8: 本人の変化・鍵の付け替え・排他の確認の時期（Adapter 経由）

**Files:**
- Modify: `packages/adapters/claude/src/hook.ts`（決めること 1・3 の実装）
- Modify: `packages/test/fixtures/scenario-world.ts`（`identityCached` を本物の本人のキャッシュで観測する切り替え）
- Test: `packages/test/claude-identity.test.ts`、`packages/test/turns-scenarios.test.ts`（追記）

**Interfaces:**
- Consumes: Task 2・4・7、3B の `probeLockSupport`。
- Produces: `World` に `adapterIdentity: boolean` の選択肢。真なら、`binding` と 401 / 403 の扱いを Task 4 の `identityStore` で行い、`identityCached` はキャッシュのファイルの有無で決める。

- [ ] **Step 1: 失敗する試験を書く**
  - `identity-switch-back-to-a`（引き継ぎ 1 を Adapter で）: A（鍵 A → `/me` が u1）が m1 を見せて報告 → A のセッションの鍵を別の接続で持ち、A の clear の 2 段目を時間切れにする → 放す → B（鍵 B → `/me` が u2）の「なし／人の発言／startup／clear」の 4 通り → 鍵 A に戻して人の発言 → `runTurnCli` の find。どれも find が m1 を返し `seen_count:0`、A の `displayGen:1`。B の発言は出力なし、B の Stop は出力なし、診断に `reason:"DENIED"` が 1 件。
  - `identity-switch-cli-denied`: A の参照と鍵 B のターン付き CLI → `DENIED`（終了 3）、HTTP 0 回。
  - `identity-same-key-other-principal`: 同じ鍵で `/me` が u1 → u2 に変わる → 発言は案内なし。u2 の新しいキャッシュがある状態のターン付き CLI の find → `DENIED`、HTTP 0 回。
  - `key-rotation-rebind`: 同じ本人で鍵を替える → 次の発言で印が出る。古い開いた印への遅延報告は新しい鍵の CLI で `recorded:true`、古い鍵の CLI は `DENIED`。
  - `key-rotation-team-change`: teamId だけ変わる → 付け替えて印が出る。team の記憶の read は今の `/me` の所属で照らす。
  - `probe-timing`: キャッシュが無い startup → `probe` 1 回。UserPromptSubmit・Stop → 0 回。キャッシュの realpath か `st_dev` が違う・前回 `ok:false` → 次の startup で 1 回。判定が `ok:false` → UserPromptSubmit は出力・通信・状態の変更なし。
  - `identity-cached-replay`: `index-401`・`summary-403`・`status-unauthorized` を `adapterIdentity:true` で再生 → `identityCached:false`（キャッシュのファイルが無い）。ほかの期待値も turns.json のまま。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — probe の子は 3B の `lock-holder.mjs` と同じ形の起動を Adapter 用に持つ（試験は差し替え口で数える）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 本人の変化を断り、鍵の付け替えと排他の確認の時期を Adapter で確かめる"`

### Task 9: ターン付き CLI（試験用の入口）

**Files:**
- Create: `packages/cli/src/turn.ts`
- Test: `packages/test/turn-cli.test.ts`、`packages/test/cli.test.ts`（変えないことの確認）

**Interfaces:**
- Consumes: Task 1・4、3B の `executeTurn`・`commitShown`。
- Produces:
  ```ts
  type TurnCliIo = CliIo & { mask(text: string): Promise<string>; fetch?: typeof fetch; now?(): number };
  type TurnCliResult = CliResult & { afterWrite?: () => Promise<void> };   // 標準出力の書き込みに成功した後だけ呼ぶ
  function parseTurnArgs(argv: string[]): { session: string; agent: "cli" | "claude-code" | "codex" | null };
  function runTurnCli(argv: string[], io: TurnCliIo): Promise<TurnCliResult>;
  ```
- 引数: `--json`（必須）、`--session <64 桁の小文字 16 進>` か `--session=<…>`（1 回だけ）、`--agent`（任意）。欠落・重複・形式違いは `INVALID_INPUT`（終了 2、HTTP 0 回）。
- 解決の順: 標準入力を読む → 参照のセッションを読む（無ければ 3B どおり `CONFLICT`「この印は発行されていません」、隔離なら `INTERNAL`）→ 今の作業場所の実体パスが `origin` の下か（違えば `DENIED`）→ 起点で設定を解決（`claudeProject:true`）→ `--agent` が無ければ保存した agent、あれば一致（違えば `DENIED`）→ `TurnContext` を作って `executeTurn`。期限は単発と同じ 10 秒（`LIMITS.timeoutMs`）。`me()` は Task 4 の `resolveIdentity`。本人の新しいキャッシュがあれば、`binding()` の照合に本人も入れる（決めること 1）。
- `shown` があれば `afterWrite` で `commitShown` を呼ぶ。

- [ ] **Step 1: 失敗する試験を書く**
  - `turn-cli-args`: `--json` なし、`--session` の重複、`--session` と `--session=` の重複、63 桁・大文字・65 桁、値の欠落 → `INVALID_INPUT`（終了 2）、HTTP 0 回。
  - `turn-cli-contract`: operations-turn.json の 21 件と operations.json の `report-local`・`report-overlap`・`report-closed` の 3 件を、`runHook` で発行した本物のセッションに対して `runTurnCli` で流す → `response` と `exit` が例どおり（メッセージは code・reason・retryable・report_required で比べる）、response.schema.json で検証。
  - `turn-cli-origin`: 起点の下のサブディレクトリ → 通る。起点の外 → `DENIED`。
  - `turn-cli-agent`: `--agent codex` → `DENIED`。省略 → `claude-code`。
  - `turn-cli-reissued-message`: find・read の通信中に同じ 8 桁で作り直す → `CONFLICT`「操作開始時と異なる印です」、`data` なし。
  - `turn-cli-commit-after-write`: `afterWrite` を呼ばない（書き込みの失敗）→ 次の find で同じ見出しが出る。呼ぶ → 出ない。
  - `turn-cli-save-unsupported`: save → `UNSUPPORTED`「save は単発で実行してください」、HTTP 0 回。
  - `explicit-ops-ignore-offline`（Task 4 から）: 通信失敗の記録がある間も find は通信し、成功で記録を消す。
  - `dist-cli-still-refuses-session`（cli.test の既存の `cli-none-unsupported`）: ビルドした `dist/cli.mjs` は `--session` を今までどおり `INVALID_INPUT` で断る。この試験を変えない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 標準入力の読み方と上限は `main.ts` の `readStdin` を共有する（関数を `main.ts` から切り出して両方で使う。`main.ts` の振る舞いは変えない）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: --session のターン付き CLI を試験用の入口で Adapter の状態につなぐ"`

### Task 10: プロセスでの確認（時間・子・標準入出力）

**Files:**
- Create: `packages/test/fixtures/hook-test-main.ts`（試験用の入口。`runHook` に試験用のマスク・確認記録・受け口を渡し、出力を書き切ってから終了する）
- Create: `packages/test/fixtures/stub-server.ts`（ループバックの `node:http` のスタブ。正常・`/context` だけ遅い・全体が無応答・停止中）
- Create: `packages/test/measure-hook.mjs`（計測。`npm test` には入れない）
- Test: `packages/test/claude-process.test.ts`

**Interfaces:**
- Consumes: Task 7・6。
- `hook-test-main.ts` は、`node <束ねた入口> claude <Event>` で起動し、標準入力から Hook の入力を読む。試験用の値は環境変数で渡すファイル（確認記録・受け口のパス）から読む。製品のコードには試験用の分岐を入れない。
- 試験は esbuild の API で、`hook-test-main.ts` を一時ディレクトリの 1 ファイルに束ねる。

- [ ] **Step 1: 失敗する試験を書く**（子には `ISAC_TEST_RUN=<uuid>` を付け、終わりに `/proc/*/environ` でその値を持つプロセスが残っていないことを確かめる。Linux だけ。macOS は ⚠️未検証として記録）
  - `process-normal`: 案内あり、終了 0、5,000 ms 未満。
  - `process-notification`: HTTP 0 回、出力なし。
  - `process-context-slow`: `/context` だけ 10 秒遅い → 本人は取得済みなので案内あり（todo・要確認なし）、5,000 ms 未満。
  - `process-unresponsive`: 接続は受けるが何も返さない → 案内なし、5,000 ms 未満。
  - `process-offline`: 閉じたポート → 案内なし。続けて 30 秒以内の 2 回目は HTTP 0 回。
  - `process-status-grandchild`: 状態表示の受け口が TERM を無視する孫を残す → Hook は 5,000 ms 未満で終わり、Hook の標準出力が閉じ、孫が残らない。
  - `process-exit-after-output`: 最後の出力のバイトから終了まで 300 ms 以内（keep-alive・タイマー・裏の子で待たない）。
  - `process-stop-block`: Stop の出力が 1 行の JSON。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`claude-process.test.ts` を 5 回続けて流して 5 回とも通ること。
- [ ] **Step 5: 計測する** — `node packages/test/measure-hook.mjs` で、通常・既出あり・通知・遅延・オフラインを、1 回の予備の後に各 20 回流す。中央値・最大値・経路別の HTTP の数・子の数・終了値を記録する。初回と継続を分ける。legacy は `python3 tests/replay/run_replay.py --timing` の値を並べる。マスクが試験用であることを明記し、3E で実際のマスクで測り直すと書く（Task 12 の記録）。
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: 束ねた入口を別プロセスで起動し、時間・子・標準入出力を確かめる"`

### Task 11: legacy の基準データとの再生比較

**Files:**
- Create: `packages/test/fixtures/replay-v1.ts`（`tests/replay/scenarios/*.json` を `runHook`・`runTurnCli` で流し、基準データの記号に置き換える）
- Create: `packages/test/replay-v1.test.ts`
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（「3C の v1 の再生の結果」の表）

**Interfaces:**
- Consumes: Task 7・9。読むのは `tests/replay/scenarios/*.json`・`tests/replay/golden/*.direct.json`・`tests/replay/expectations.json`（変えない）。
- 対象は、UserPromptSubmit・Stop の手順と、legacy の `isac-memory-report` の手順（v1 のターン付き操作に置き換える）。SessionStart は状態だけを比べる。
- 比べ方は expectations.json の class ごと。
  - exact: 記号に置き換えた後の完全一致。
  - semantic: 項目ごとの射影の一致。`http` は要求の method・path・数と、本文の `session_id`・`exclude_ids`・`max_tokens`・`record_access`。`stdout` は印の有無と数・見せた ID・要確認の印。`state` は印ごとの確定の区分・`seen`・`injected`。
  - intended: 比べない。ただし理由が、3A 表の「v1 で認める差」の語句、または replay-p03a.md の「v1 で意図した状態の差（find-locked 以降）」の行を引いていること。
- 状態の差として認めるのは、find-locked 以降の表の行だけ（3B からの引き継ぎ）。
- `steps[].v1` の指示（R112 の `statusCli:"source-missing"`、R287・R290 の `holdSessionLockThrough:"stop-locked"`）を再現する。できなければ試験を落とす。
- 書けなくする場所は、legacy の `unwritable-*` に合わせて「経路は書けて、セッションと予約に書けない」にする（3B からの引き継ぎ。R305 は todo だけ）。

- [ ] **Step 1: 失敗する試験を書く**
  - `replay-v1:<scenario>:<step>`: 対象の手順ごとに上の比べ方で一致。
  - `replay-v1-scope`: 比べない手順の一覧を明示し、両方向で照らす（一覧と、範囲外の Hook〔PostToolUse・PreCompact・SessionEnd・`on-auto-summary.sh`〕・SessionStart の標準出力・バックアップと送信役の起動の手順が一致）。一覧の理由は「3D」「3F（決めること 12）」のどちらか。どちらの側に足しても落ちる。
  - `replay-v1-directives`: `steps[].v1` の指示を持つ手順をすべて再現した。
  - `replay-v1-intended-reasons`: 比べなかった intended の行の理由が、認める差の語句か find-locked 以降の表の行を引いている。
  - `replay-v1-unwritable-alignment`: legacy の書けない手順と、v1 の書けない場所の対応。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 解釈できない手順・キー・指示は例外にする（黙って読み飛ばさない）。
- [ ] **Step 4: 文書を足す** — replay-p03a.md に、比べた手順の数（exact・semantic・intended ごと）と、範囲外にした手順と理由の表を書く。`python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py` が通ること。
- [ ] **Step 5: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: legacy の基準データと v1 の案内・Stop・ターン付き操作を比べる"`

### Task 12: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「3C の結果」、3D・3E・3F への引き継ぎ、193〜194 行目の文の記述）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/events.md`・`interfaces/operations.md`（Astra が確定した「決めること」を写す。作り直された印の文）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（進捗の 1 行）
- 読む: `CLAUDE.md`（ディレクトリ構成に `packages/` の説明が要るかを全文で確かめる）

- [ ] **Step 1: 結果を書く**（✅検証済 か ⚠️未検証 のラベルを付ける）
  - 基準コミット、Node の版（26 と 24 系）、追加した試験の数。
  - 通信の数の表（通常・期限切れ・匿名・405・401 / 403・オフライン、初回と継続）。
  - Task 10 の計測（試験用のマスクであること）。プロセスの試験の繰り返しの回数と結果。
  - 再生比較で比べた手順の数と、範囲外にした手順。
  - 決めることの各項目の確定の内容と日付（Astra の判断）。
  - verification-p03.md 193〜194 行目の「この印は確定済みです」「直していない」を、「操作開始時と異なる印です」（Astra #207 承認の引き継ぎ 2）に直す。
  - macOS は未検証。
- [ ] **Step 2: 後続のフェーズへの引き継ぎを書く**（下の表を verification-p03.md の各節に写す）。
- [ ] **Step 3: 変異の確認**（CLAUDE.md・docs/TEST_DESIGN_GUIDE.md「変異の確認」）。次の 9 か所を 1 つずつ壊し、関係する試験が時間切れ付きで落ちることを確かめてから戻す。
  1. `turnEnded` で組の比較を外す（`combo-stop-mismatch`・`mode-change-stop`）。
  2. `runStatusChild` でグループではなく先頭の PID にだけシグナルを送る（`status-grandchild`）。
  3. 本人のキャッシュの境界を `>=` から `>` にする（`identity-ttl`）。
  4. 互換 GET を index でも送る（`b6-index-405`・`index-405-then-post`）。
  5. `rebindable` で本人の違いも許す（`rebind-refused`・`identity-switch-back-to-a`）。
  6. `checkIssuance` の文を「この印は確定済みです」に戻す（`turn-cli-reissued-message` と Task 1 の書き換えた試験）。
  7. `afterWrite` を待たずに `commitShown` を呼ぶ（`turn-cli-commit-after-write`）。
  8. 成功しても通信失敗の記録を消さない（`offline-ttl`・`explicit-ops-ignore-offline`）。
  9. `renewRoute` で、経路が別の参照に結ばれていてもリセットの予定を書き換える（`pending-reset-kept-for-bound-ref`・`identity-switch-pending-reset` の B の参照の場合）。

  生き残った変異は試験を足すか理由を書き、結果を PR の説明に書く。
- [ ] **Step 4: 全体の試験** — `/code-review` で指摘を確かめ、直した後に `bash tests/run_all_tests.sh --strict` を流す。SKIPPED が 0 であること。
- [ ] **Step 5: 範囲の確認** — `git fetch origin && git log --oneline origin/main..HEAD` に 3C 以外のコミットが無いこと。`git diff --stat origin/main -- .claude/hooks bin memory-service tests/replay/golden` が空。`packages/scripts/build.mjs` に差分が無い（生成物を増やしていない）。
- [ ] **Step 6: コミットして PR を作る** — 説明には、verification.md「PR または次回セッションに残す項目」の 7 項目と、変異の確認の結果を書く。

## 後続のフェーズへの引き継ぎ

| 段階 | 引き継ぐこと |
|---|---|
| 3D | Adapter の `spawnBackground("usage")` を送信役の起動にする。PostToolUse・PreCompact・SessionEnd の変換と、要約用の登録との担当の分け方 |
| 3D | 送信の前の本人の照合（`/me`）は、Task 4 の `identityStore` を使い、キャッシュに頼らず必ず呼ぶ（03-hook-typescript.md §4） |
| 3E | Adapter の `io.mask` に TypeScript のマスクを入れる。互換 GET の URL の上限（2,047 / 2,048 / 2,049 バイト）を実際のマスクで試し直す。Task 10 の計測を実際のマスクで繰り返す |
| 3F | `hook.mjs`・`turn.mjs` の生成と配布。`$ISAC_GLOBAL_DIR/bin/isac status` の標準入力の受け口と、旧 CLI の判定（決めること 6）。確認記録のファイルの形と置き場（決めること 8）。Hook の登録の読み取り（`stopRegistered`・`entryPresent`）。案内の文の確定（決めること 13）。SessionStart の接続表示・更新通知（決めること 12）。`probeLockSupport` の配布時の動作 |
| 3F | 経路の索引（`state/runtime/refs/`）を作るなら、Task 9 の起点の解決（`SessionState.origin`）との関係を決める（決めること 9） |
| 3F | 実機の Claude で、対話中の権限モードの切り替えと `permission_mode` の届き方を確かめ、Task 5・7 の合成の試験と分けて記録する |

## 自己点検の記録

- 受け入れ表の 3C の 9 項目、3B からの引き継ぎの 13 項目、Astra の引き継ぎ 2 件は、すべて「受け入れ表との対応」で Task に結んだ。
- 型の名前: `HandleContext.combo`・`TurnRecord.combo`（Task 1・2）と `comboId`（Task 5）、`identityStore`・`resolveIdentity`（Task 4）を Task 7〜9 で同じ名前で使う。
- 仕様の文書は変えていない。決めることは Astra の判断の後に Task 12 で写す。
