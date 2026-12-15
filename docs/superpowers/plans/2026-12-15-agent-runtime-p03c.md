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

仕様が決めていない点。各項目に推奨・代わりの案・決め方が違った場合に変わることを書く。仕様の決め方と違う推奨には **「仕様の変更」** と書き、変える前の仕様の文を引く。**仕様の文書は変えていない。** Astra の判断の後、Task 13 で IF-01・IF-02・03-hook-typescript.md・verification-p03.md に写す（「仕様の変更」の印もそのまま写し、変えた日と理由を残す）。

1. **同じ sessionId での本人の変化**（引き継ぎ 1・3B からの引き継ぎ「本人の変化」）
   - **推奨:** 同じ経路で別の参照を使い続けることを許す。
     - Adapter は、発言ごとに今の本人（新しいキャッシュか `/me`）から `ctx.session.ref` と `principalKey` を作る。本人・鍵・接続先（`config.yaml` の切り替え）を正当に替えた人は、新しい参照の新しい状態で案内を受ける。
     - 本人を取れないときの `ctx.session` は Task 8 の順（期限切れのキャッシュ → 経路が結ばれたセッションの保存した照合値 → どれも無ければ `handle` を呼ばない）で作る。どれでも `binding()` は `"unknown"` を返すので、区切り（1 段目と 2 段目）だけが進み、案内・印は無い。経路に Stop の対象があれば経路は必ずどこかの参照に結ばれているので、本人不明でも古い印で止めない（IF-02 の「本人照合より先に経路の値を替える」の意図を満たす）。
     - 経路の `sessionRef` は、印の発行（`issue`）で今の参照に付け替える（3B のまま。最後に印を発行した参照が Stop の対象を持つ）。1 段目（`renewRoute`）では付け替えない（到達に失敗した発言で、印の無い参照に経路を結ばない）。
     - リセットの予定は経路に `pendingResets: Record<sessionRef, id>` で持つ。startup / clear の 1 段目は今の参照の分だけを書き、他の参照の分を残す。当てるとき（3B の `pendingResetOf`・`withPendingReset`）は今の参照の分だけを見る。表は 16 件までで、超えたら今の参照以外で最も前に入れた項目から捨てる（キーの順は挿入順。書き直す項目は消してから末尾に入れる）。3B の形（`pendingReset: {sessionRef, id}`）も読み、読んだら表の 1 件として扱い、書くときは表の形だけにする（状態の形式は v1 のまま）。
     - A の古い印は、B が発行した時点で経路の Stop の対象から外れ、A に戻っても対象に戻らない（A の次の発行まで Stop は止めない）。
     - ターン付き CLI は、A の参照に B の鍵なら鍵の指紋の不一致で `DENIED`（終了 3、HTTP 0 回）。鍵が同じで本人だけが変わった場合は、キャッシュ（期限切れも含む）の本人で照らして `DENIED`（決めること 15）。
     - 診断には、照合値が保存と違って印を出さなかったとき `reason:"DENIED"` を 1 件残す（参照が新しくなった場合は新しい状態なので残さない）。
   - **代わりの案:** 経路を最初にその経路を使った参照に結び、別の本人を断る（経路の 1 段目で結び、Adapter は結ばれた参照を `ctx.session.ref` にする）。欠点: 本人・鍵・接続先を正当に替えた人は、その会話の残りでは案内を受けられず、/clear でも戻らない（経路は sessionId ごとで、/clear でも sessionId は変わらない）。また、1 段目で結ぶと、到達に失敗した最初の発言の参照に経路が結ばれ、その後に本人が分かっても印を出せない（セッションの状態が無いまま結ばれた経路が残る）。
   - **違えば変わること:** Task 2 の `pending-resets-*`・`route-rebound-at-issue`・`display-reset-other-ref` の前提と、Task 10 の `identity-switch-*` の期待値（B に案内が出なくなる）。表の形は使わず、3B の 1 件の形のまま。
2. **鍵の付け替え（同じ本人で鍵だけを替えた）** — **仕様の変更**（03-hook-typescript.md §4 のキャッシュの表と IF-02 は、鍵の設定が変わったら古い状態を流用しないとする。sessionRef は鍵を含まないので、同じ参照の状態の照合値だけを替える）
   - **推奨:** 印の発行の排他の中で、保存した照合値と今の照合値が、接続先・起点・agent・projectId・本人で一致し、鍵の指紋か teamId だけが違うときは、照合値を今の値に付け替えて発行する。開いた印があっても付け替える。付け替えた後は、古い鍵のターン付き CLI は `DENIED`、新しい鍵で古い印への遅延報告を受ける。sessionRef は鍵を含まない（IF-02）ので、参照は変わらない。Stop・summary の記録では付け替えない。
   - **付け替えが起きない場合:** summary の会話（`turnCommands:false`）は印を発行しないので付け替えが起きない。鍵を替える前に開いていた印は、新しい鍵からは報告できず、8 日の期限まで開いたままになる（期限で `expired`。Stop は `turnCommands:false` なので止めない）。Task 2 の `rebind-summary-no-issue` で確かめる。
   - **代わりの案:** (b) 開いた印が無いときだけ付け替え、あれば印を発行しない（開いた印が確定・期限切れになるまで、最長 8 日は案内なし）。(c) 付け替えず、そのセッションでは以後 v1 の印を出さない。(d) summary の記録でも付け替える（開いた印が 8 日残らない。summary の記録の排他の中で照合値を書く処理が増える）。
   - **違えば変わること:** Task 2 の `rebind-*` と Task 10 の `key-rotation-*` の期待値。(b) では「開いた印があると案内なし」の試験を足す。
3. **`probeLockSupport` を呼ぶ時期**（3B からの引き継ぎ。仕様は「初回の利用前」）
   - 比べた案:
     - (a) SessionStart の startup で、判定のキャッシュが無い・合わない・前回 `ok:false` のときだけ呼ぶ。ほかのイベントは読むだけ。欠点: 判定のキャッシュが無いまま始まった会話（キャッシュを消した・`locksDir` を移した）では、次の startup まで v1 を始めない。「初回の利用前」は満たすが、利用の機会を落とす。
     - (b) どのイベントでも、判定のキャッシュが無い・`locksDir` の realpath か `st_dev` が違うときは、そのイベントで 1 回だけ判定する。前回が `ok:false` なら startup のときだけ判定し直す（毎回の発言で最大 1,500 ms を払わない）。
   - **推奨:** (b)。判定は、全体の期限（`deadline`、`ctx.lock.now` の時計）を `probeLockSupport` に渡し、段階ごとの期限を `min(400, deadline − now)` にして、合計 1,500 ms を超えない（`ProbeOptions` に任意の `deadline` を足す。3B の呼び方は変わらない）。判定に使った時間は呼び出しの期限から引かれ、`/context` の待ちは決めること 10 の式で短くなる。判定が `ok:false`・時間切れ、またはキャッシュが合わないまま判定しない（前回 `ok:false` で startup 以外）イベントでは、v1 を始めない（`handle` を呼ばず、出力も通信もしない。legacy に回さない）。
   - **違えば変わること:** Task 8 の `probe-*` と、プロセスの時間の試験（Task 11）。(a) なら UserPromptSubmit・Stop の判定は 0 回。
4. **本人と通信失敗のキャッシュの置き場と境界**
   - 値は仕様の初期案のとおり: `/me` の結果は 5 分、通信の失敗は 30 秒、接続の時間切れは 1 秒（[03-hook-typescript.md §4](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#キャッシュ初期案6-の実測で調整する)）。
   - **推奨:** 置き場は `state/runtime/v1/cache/identity-<sha256(JSON.stringify([url, keyFingerprint, projectId]))>.json` と `cache/offline-<sha256(JSON.stringify([url, keyFingerprint]))>.json`（0600）。排他を取らず、一時ファイルから置換する（最後に書いた方が残る。助言用の値なので）。境界は 8 日と同じく「ちょうどで期限切れ」（`now - fetchedAt >= 300_000`、`>= 30_000`）。取得時刻が未来・形が違う・読めないファイルは期限切れとして扱い、例外にしない。
   - **仕様の変更（通信の失敗の鍵）:** 仕様は「接続先・鍵のハッシュ・プロジェクトの組ごとに分ける」。推奨は、通信の失敗だけプロジェクトを含めない（接続できないのは接続先の性質で、プロジェクトごとに 1 秒の時間切れを繰り返さないため）。本人のキャッシュは仕様どおりプロジェクトを含める。
   - **違えば変わること:** Task 4 の `identity-ttl`・`offline-ttl` の境界の値と `offline-shared-across-projects`。
5. **Stop での本人の照合** — **仕様の変更**（03-hook-typescript.md §4 のキャッシュの表は `/me` の結果を「期間切れ」で捨てるとする）
   - **推奨:** Stop では HTTP を使わない。期限が切れていても、キャッシュに残る本人で照合する（report・none と同じく、ローカルの状態だけを変えるため）。401 / 403 でキャッシュを捨てた後、またはキャッシュが無いときは本人不明として、止めず確定もしない。発言時の照合は仕様どおり期限で取り直す。
   - **代わりの案:** 期限が切れていれば Stop でも `/me` を呼ぶ（Stop の通信が 1 回増え、オフラインの間は Stop で確定しない）。
   - **違えば変わること:** Task 8 の `stop-identity-*` と、Task 4 の通信の数の表。
6. **状態表示の子の起動と停止**（仕様で決まっていること: `detached:true, shell:false`、同期で待つ、`unref()` を使わない、期限切れでグループに SIGTERM → 100 ms → SIGKILL、`GIT_TERMINAL_PROMPT=0`、グループが空になったことを `process.kill(-pgid, 0)` の ESRCH で確かめる）
   - **推奨:** 起動先は `$ISAC_GLOBAL_DIR/bin/isac`、引数は `status` だけ。標準入力に 1 行の JSON `{"v":1,"url","project_id","auth":"key"|"anonymous","api_key","remaining_ms"}` を渡す。環境は `PATH`・`HOME`・`LANG`・`LC_ALL` と `GIT_TERMINAL_PROMPT=0` だけ（`ISAC_MEMORY_API_KEY`・`MEMORY_SERVICE_URL` を渡さない）。終了 0 なら成功で標準出力を表示用に保留、終了 3 なら認証の失敗、それ以外（入口で終了 2 を含む）は表示を省く。完了は「先頭のプロセスの終了」かつ「標準出力の EOF」。期限は呼び出しの期限から終了の余裕 300 ms を引いた時刻。止めた後の EOF は 200 ms まで待つ。標準出力は 64 KiB を超えたら表示を省く（切り詰めて出さない）。本物の `bin/isac` の受け口は 3F（3C は `bin/` を変えず、試験用のスクリプトで確かめる）。
   - **違えば変わること:** Task 6 の受け口のスクリプトと期待値。3C で `bin/isac` を変えるなら、`.claude/hooks`・`bin/`・`memory-service/` を変えないという範囲の確認（Task 13）を見直す。
7. **試験用の入口と生成物**
   - **推奨:** Adapter は `runHook(name, io)`、ターン付き CLI は `runTurnCli(argv, io)` の関数にする。`build.mjs` には足さず、`dist/cli.mjs` は今までどおり `--session` を `INVALID_INPUT` で断る。プロセスでの試験は、試験用の入口（`packages/test/fixtures/hook-test-main.ts`）を esbuild で一時ディレクトリに束ねて起動する（製品のコードに試験用の分岐を入れない）。`packages/adapters/claude/src` は、今のうちに `buildhash.ts` の対象と `tsconfig.json` の `include` に足す。
   - **代わりの案:** `dist/hook.mjs`・`dist/turn.mjs` を 3C で作る（配布しない）。ハッシュの対象への追加を 3F にする。
   - **違えば変わること:** Task 3・Task 11 のファイルと、`buildhash.test.ts` の期待値。
8. **試行条件の組の項目と確認記録の形**（Stop で発行時の組を照らすことは仕様で決まっている: [03-hook-typescript.md §3「ターン付きの案内を出す条件」の 5](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#ターン付きの案内を出す条件提案)。ここで決めるのは組の項目と記録の形だけ）
   - **推奨:** 組（`ComboKey`）は `permissionMode`（Hook の入力の `permission_mode`）・案内のコマンドの書き方（`heredoc` か `pipe`）・入口の表記（`path` か `absolute`）。印には発行時の組の識別子（`comboId` = `SHA-256(JSON.stringify([permissionMode, style, entry]))` の先頭 16 桁）を `TurnRecord.combo` に残す。確認記録（`TrialRecord = {v:1; combos: ComboKey[]}`）は差し替え口から受け取り、ファイルの形・置き場・Claude の版などの残りの項目は 3F で決める。
   - **代わりの案:** 組の全体を印に残す（状態が大きくなり、照合は同じ）。
   - **違えば変わること:** Task 5 の型と、Task 2 の `TurnRecord.combo`。
9. **セッションの起点の保存**
   - **推奨:** `SessionState` に任意の `origin`（起点の実体パス）を足す（形式は v1 のまま。無い状態も読める）。ターン付き CLI は、参照からセッションを読み、今の作業場所がその起点の下にあることを確かめてから、起点で設定を解決する（[03-hook-typescript.md §5 の 5](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#経路の選択と固定)）。
   - **代わりの案:** `state/runtime/refs/<sessionRef>` の索引（3F の経路の記録）を 3C で先に作る。
   - **違えば変わること:** Task 1 の状態の形と Task 9 の解決の順。
10. **時間の配分**（Hook 全体は 5 秒以内。仕様の初期案から割り振る）
    - **推奨:** 呼び出しの期限は起動から 4,500 ms（出力と終了に 500 ms を残す）。排他の判定（決めること 3）は合計 1,500 ms まで。接続の確立は 1,000 ms。`/me` は 1,000 ms まで。到達の確認の `/health` は 500 ms まで。index の `/context` は `min(3,000, 残り − 600)` ms（legacy の `CONTEXT_WAIT=3`）。summary の `/context` は `残り − 600` ms、互換 GET は `残り − 300` ms。`git config user.email` は 300 ms まで。
    - **違えば変わること:** Task 4・Task 11 の時間の期待値。
11. **`owner` の送り方** — **仕様の変更**（03-hook-typescript.md §4 の 3「本人の todo 用の `owner`（従来の git user.email があるとき）…を維持する」）
    - サーバーは本文に `owner` があるときだけ `my_todos` の層を作り、`project_recent` の予算も `owner` の有無で変わる（`memory-service/src/routes/context.ts` 149・153 行目）。個人を特定できる鍵では、送った値ではなく鍵のユーザーで todo を選ぶ（`myTodosFilter`）。
    - **推奨:** 個人の鍵（`/me` の `is_shared_admin_key` が false で `user_id` がある）では、`owner` に `/me` の `user_id`（キャッシュの値）を送る。git の子は起動しない。匿名と共有の管理者キーのときだけ、legacy と同じく `git config user.email`（期限 300 ms、`GIT_TERMINAL_PROMPT=0`）を取得し、あれば送る（無ければ送らず、`my_todos` は無い。legacy と同じ）。
    - **仕様との関係:** 仕様の「owner を維持する」の目的（本人の todo を出す・層の予算を legacy と同じにする）は保つ。変わるのは値の出どころだけで、個人の鍵では git のメールアドレスが無くても `my_todos` が出る（legacy では出ない）。サーバーは個人の鍵で送った値を使わないので、選ばれる todo は legacy と同じ。
    - **代わりの案:** legacy どおり毎回 git から取得して送る（git の子が毎回 300 ms までかかり、git のメールアドレスが無い個人の鍵では `my_todos` が出ない）。
    - **違えば変わること:** Task 4 の `owner-*` と、Task 12 の再生比較で `owner` の値を比べないこと（有無だけ比べ、legacy で git のメールアドレスが無く個人の鍵の手順は intended）。
12. **SessionStart の範囲** — **仕様の変更**（03-hook-typescript.md §4 の 1・2 は接続状況の確認と `/health` を SessionStart で行うとする）
    - **推奨:** 3C の SessionStart は、状態の遷移（`session_started`）と、決めること 3 の排他の確認だけ。HTTP は使わない。本人と到達の確認（鍵なしの `/health` を含む）は最初の発言で行う（SessionStart の 5 秒を startup の判定と状態に使い、通信の失敗で SessionStart を遅らせない）。接続表示・更新通知は 3F、バックアップは 3D。再生比較では SessionStart の標準出力を範囲外の一覧に入れる。3F で接続表示を足すときに、SessionStart の `/health` を仕様どおり戻すかを決め直す。
    - **違えば変わること:** Task 8・Task 12 の範囲の一覧。
13. **案内の文とコマンドの書き方**
    - **推奨:** 案内の文の定数は `render.ts` の 1 か所に置き、ヒアドキュメントとパイプの 2 つの書き方を出せるようにする。どちらを出すかは確認記録の組で決まり、記録に無い書き方は出さない（その場合は `turnCommands:false` で summary）。文の最終の確定は 3F の実機の確認の後。
14. **接続の時間切れの実装**
    - **推奨:** Adapter 用の fetch を `node:http`・`node:https` で作り、接続の確立（1,000 ms）と応答の待ちを別に区切る。keep-alive を使わない（`agent:false`）。リダイレクトは今の `createClient` と同じく失敗にする。依存は増やさない。`createClient` は期限（`deadline`）を作るときに受け取るので、Adapter は呼び出しの期限ごと（`/me` 用・`/health` 用）に Client を作る。
    - **代わりの案:** 標準の `fetch` に全体の期限だけを付ける（接続の確立を区別できず、応答の無い接続先では `/context` の期限まで待つ）。
    - **違えば変わること:** Task 4 の `transport-*` の試験。
15. **ターン付き CLI での本人の照合**（3B の `loadVerified` は `LOCAL_KEYS`〔url・keyFingerprint・originHash・agent・projectId〕だけを照らし、本人を照らさない）
    - **推奨:** `turnops.ts` を変える。`TurnContext` に任意の `principal?: string | null` を足し、`loadVerified` が値のあるときだけ保存した `binding.principal` と照らして違えば `DENIED`（今の `deniedBinding()` と同じ文）。`turn.ts` は、排他の前に本人のキャッシュ（期限切れも含む。決めること 5 と同じ）から値を作り、無ければ `null`（照らさない）。HTTP は足さない（report・none はローカルだけの操作で、オフラインでも通るため）。
    - **理由:** 照合を、排他の中で読んだ状態に対して 1 か所で行える（`turn.ts` で前もって照らすと、排他の外で状態をもう 1 回読み、読んだ後に書き換わる隙と `DENIED` の文の重複が生まれる）。値が無ければ 3B と同じ動きなので、既存の試験は変わらない。
    - **代わりの案:** `turn.ts` で `executeTurn` の前に照らす（`runtime` を変えない）。または、キャッシュが無ければ `/me` を呼ぶ（find・read でも通信が 1 回増え、オフラインでは report できなくなる）。
    - **違えば変わること:** Task 1 の `turnops` の試験と、Task 10 の `identity-same-key-other-principal`。

## 仕様の食い違い（Astra に確認）

3C の計画を書く中で見つけた、仕様どうし・仕様と 3B の実装の食い違いとすき間。上の決めることで解消したものは、その旨を書く。残るものは Astra の判断を受けてから Task 13 で仕様に写す。

| # | 食い違い・すき間 | 状態 |
|---|---|---|
| 1 | IF-02（events.md「状態の所有者」）は「本人照合より先に経路の値を替える」とし、3B の引き継ぎは「`/me` から参照を作る」とする。Adapter が `/me` を `handle` の前に呼ぶと、時間の上では照合が区切りより先になる | 解消（決めること 1）。本人を取れなくても `ctx.session` を作る順を決め、経路に Stop の対象があれば必ず区切りが進む。`handle` の中では今までどおり区切りが照合より先。仕様の文の意図（本人不明でも古い印で止めない）を満たすことを Task 8 の `identity-unknown-boundary` で確かめる |
| 2 | sessionRef は鍵の指紋を含まないが、保存する照合値は含む。同じ本人が鍵を替えると、同じ参照のまま照合が合わない | 解消（決めること 2。仕様の変更として写す） |
| 3 | `bin/isac status` の標準入力の受け口は 3C の受け入れ表にあるが、3C は `bin/` を変えない制約があり、振り分けの入口（`$ISAC_GLOBAL_DIR/bin/isac`）は 3F の物 | 未解消。3C は試験用の受け口で確かめ、本物の受け口は 3F に回す（決めること 6）。受け入れ表の担当を 3F に移すかを確認する |
| 4 | verification-p03.md 193〜194 行目は、作り直された印の文を「この印は確定済みです」のまま「直していない」と書く | 解消予定（Task 1 で文を変え、Task 13 で記述を直す） |
| 5 | IF-01（operations.md「接続と対象の解決」）は、経路が使えなければ `CONFIG` とする。3B の `loadVerified` は、セッションが無ければ `CONFLICT`「この印は発行されていません」 | 未解消。3C は 3B のまま `CONFLICT`（Task 9 の `turn-cli-contract` は operations-turn.json の例に合わせる）。仕様の方を直すかを確認する |
| 6 | 予定を対象の参照にだけ当てる決まり（3B）と、Claude の /clear の意味（会話の文脈が消える）が合わない。B の /clear の後に A に戻っても、A の表示の履歴は消えない（A は前に見せた記憶を「既出」として出さないが、Claude の文脈からは消えている） | 未解消。決めること 1 で予定を参照ごとに持つので、A 自身の clear は A に戻ったときに当たる（引き継ぎ 1 は解消）。B の clear を同じ sessionId の全参照に当てるかを確認する（当てるなら、clear のときは表の全項目を新しい値にする。Task 2 の期待値が変わる） |
| 7 | Stop で `/me` を呼んでよいかが決まっていない | 解消（決めること 5。期限切れのキャッシュで照らし、Stop では呼ばない。仕様の変更として写す） |
| 8 | legacy の `on-prompt.sh` は `TEAM_ID` があると `X-Team-Id` を送るが、Memory Service はこのヘッダーを読まない | 未解消。3C の Adapter は送らない（チームは `/me` の `team_id` で決まる）。再生比較では要求のヘッダーを比べない。仕様に「送らない」と書くかを確認する |

## Global Constraints

- **変えないもの**: 既存の Hook（`.claude/hooks/`）、`bin/`、Memory Service の REST と DB（`memory-service/`）、legacy の再生の基準データ（`tests/replay/golden/`）。単発の `find/read/save` の出力の形。`dist/cli.mjs` の引数（`--session` は今までどおり `INVALID_INPUT`、「使える引数は --json と --agent だけです」）。
- **利用者に配らない**: `build.mjs` の生成物を増やさない。利用者の Hook の登録を変えない（既定は legacy）。
- **実際の発言を送らない**: 試験の発言は合成した文だけ。マスクは試験用（`SYNTH-SECRET-[0-9a-f]{8}` を `[MASKED:test]` に置き換える）。Adapter は既定のマスクを持たず、差し替え口が無ければ v1 を始めない。
- **試験の隔離**: 一時ディレクトリを `HOME` と `ISAC_GLOBAL_DIR` にする。本人の `~/.isac`・`~/.claude`・`~/.codex`・`~/.local/bin` に触れない。接続先はループバックのスタブか偽の fetch だけ。別プロセスの試験は、終わりに子・孫が残っていないことを確かめる。
- **Node と依存**: Node は 24 以上。runtime・Adapter の依存は増やさない。
- **3B の決まりを保つ**: 鍵は経路 → 本人 → セッションの順でだけ取る。`withLocks` を入れ子にしない。通信・子処理の前にすべての鍵を放す。全体の期限は `ctx.lock.now` の時計で見る。状態の場所・形（`$ISAC_GLOBAL_DIR/state/runtime/v1/`、ディレクトリ 0700・ファイル 0600）は 3B のまま（足すのは任意の項目と、経路の `pendingResets`。3B の `pendingReset` も読む）。
- **Hook の決まり**: どの失敗でも終了 0。標準出力は Claude に見せる文か Stop の JSON だけ（診断を混ぜない）。入力が読めなければ出力しない。`ISAC_AUTO_SUMMARY_WORKER=1` なら何もしない。全体で 5 秒以内（呼び出しの期限は起動から 4,500 ms。決めること 10）。
- **入力の判定**:
  - session_id は `^[A-Za-z0-9_-]{1,128}$`。合わなければ何もしない。
  - 背景の通知は、発言が `<task-notification>` か `Another Claude session sent a message` で始まるもの（legacy の `on-prompt.sh` と同じ）。index でも summary でも、通信・案内・状態表示は 0 回で、前の印に触れない。
  - 状態表示は、CR・LF を含まず `/^[ \t]*isac[ \t]+status[ \t]*$/i` に一致する人の発言だけ。
- **通信の値**:
  - 通常の index は `POST /context/{project_id}` 1 回。本人の再確認が要るときは `/me`（鍵なしなら `/health`）を足して 2 回まで。
  - `/context` の本文: `query`（マスクした後に先頭 20,000 コードポイント）、`max_tokens`（`MEMORY_MAX_TOKENS`。既定 2,000、1〜100,000 に丸め、数字以外は 2,000。legacy と同じ）、`session_id`（Claude の session_id）、`exclude_ids`（`injected` の新しい方から 500 件。空なら送らない）、index だけ `record_access:false`、`owner`（決めること 11）。`X-Team-Id` は送らない（食い違い 8）。
  - 互換 GET は summary の POST が 405 のときだけ 1 回。全パラメーターを含むエンコード済みの絶対 URL が UTF-8 で 2,048 バイト以下のときだけ送る。404・401・403・5xx・時間切れでは送らない。
  - 401 / 403（`/me`・`/context`・互換 GET・状態表示のどれでも）は本人のキャッシュを捨て、以後の通信をしない。エラーの本文を出力に出さない。405 は通信の失敗として保持しない。
  - 通信失敗のキャッシュは Hook の自動の通信だけを止める。ターン付き CLI の明示の操作は読まない（成功したら記録を消す）。単発の CLI は記録を読みも書きもしない。
- **エラーの文**: 同じ 8 桁で別の発行になった印は `CONFLICT`「操作開始時と異なる印です」（本文を返さない）。確定済みの印は今までどおり「この印は確定済みです」、期限切れは「この印は期限切れです」。
- **診断に残してよいもの**: 操作名・段階・理由・件数だけ。印・本人・パス・検索語・本文・鍵・URL を残さない。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. Hook の標準入力が想定外の形（JSON でない、`prompt` が文字列でない、1 MiB を超える、UTF-8 でない、`session_id` が無い）→ 終了 0・出力なし・状態も通信も変わらない（Task 3 `input-malformed`）。
2. `/context` が 200 でも本文の形が違う（層が配列でない、`my_todos` の行に `id` が無い）→ 両方式で案内なし・印なし（index で「到達した」とみなして印を出さない。Task 4 `context-invalid-body`）。
3. 本人のキャッシュのファイルが壊れている・取得時刻が未来・別のプロセスが書き換え中 → 期限切れとして扱い、例外にせず、1 回だけ取り直す（Task 4 `identity-cache-corrupt`）。
4. 状態表示の子が大量に出力する（1 MiB）・バイナリを出す → 表示を省き、期限内に回収する（Task 6 `status-output-cap`）。
5. `CLAUDE_PROJECT_DIR` が無い・ディレクトリでない・リンク切れ → v1 を始めず、終了 0・出力なし（Task 3 `origin-missing`）。
6. 経路の `pendingResets` が壊れている（配列・値が文字列でない・17 件以上）→ 経路を隔離して新しく始め、例外にしない（Task 2 `pending-resets-shape`）。

## 作業単位と検証の分け方

| 単位 | Task | 単独で確かめる方法 |
|---|---|---|
| Runtime の手直し | 1・2 | 3B の試験の書き換えと追加。`handle`・`executeTurn` を直接呼ぶ |
| 入力と設定 | 3 | 合成した Hook の入力の表形式の試験 |
| 通信 | 4 | 偽の fetch と、ループバックの `node:http` のスタブ |
| 試行条件 | 5 | 純粋関数の表形式の試験 |
| 状態表示 | 6 | 試験用の受け口のスクリプトと、プロセスグループの確認 |
| 案内の文 | 7 | `Guidance` の値から文を作る純粋関数の試験 |
| Adapter の本体 | 8 | `runHook` と偽の fetch。一時領域の本物の状態と排他 |
| ターン付き CLI | 9 | `runTurnCli` と偽の fetch。操作例の照合 |
| 本人の変化・鍵の付け替え | 10 | `runHook` と `runTurnCli` を組み合わせた手順 |
| プロセスでの確認 | 11 | 束ねた試験用の入口を別プロセスで起動し、時間・子・標準入出力を見る |
| 再生比較 | 12 | legacy の基準データと expectations.json に照らす |
| 文書と仕上げ | 13 | 文書の更新、変異の確認、全体の試験 |

## 受け入れ表との対応

| 受け入れ表・引き継ぎ（verification-p03.md） | Task |
|---|---|
| B5・B8 要確認の数え方・summary の印・todo だけ・該当なし・本人不明・復旧後に古い印で止めない | 7・8 |
| B6・B7 両方式の 405・401・403・本人不明、互換 GET の条件、GET の 401 / 403、index の 405 の次の発言 | 4・8 |
| B9 状態表示の条件（入口あり・なし・ソースだけ欠落）、文の一致、起動 1 回、出力の順、通信の分離 | 6・7・8 |
| B9 起動直前の設定の書き替え、認証失敗後の通信 0 件、TERM を無視する孫、5 秒以内 | 6・11 |
| index が使えない・Stop 未登録・実行可否が不明・summary の明示で印なし。背景通知。マスク・接続の失敗で前の印で止めない。試験用マスク | 5・8 |
| 発言時と Stop 時の権限モードの変更 | 2・8 |
| 通信の数（1 回、`/me` を足して 2 回）、owner・exclude_ids・session_id・max_tokens・record_access・todo、初回と継続 | 4・8 |
| 本人の保持期限の前後、401 / 403、接続不能の直後と期限後、明示検索は抑制されない、context だけ遅い・全体が無応答、5 秒未満 | 4・9・11 |
| 計測方法（通常・通知・遅延・オフライン、出力と終了、子と標準入出力が残らない） | 11 |
| 引き継ぎ: プロセスグループの ESRCH・`GIT_TERMINAL_PROMPT=0` | 6 |
| 引き継ぎ: `probeLockSupport` を呼ぶ時期 | 8（決めること 3） |
| 引き継ぎ: `replay-find-locked-chain` の差だけを状態の差として認める | 12 |
| 引き継ぎ: `--session` の CLI への接続 | 9 |
| 引き継ぎ: 本人の変化を `DENIED` として出す | 1・2・10（決めること 1・15） |
| 引き継ぎ: 鍵の付け替え | 2・10（決めること 2） |
| 引き継ぎ: `Todo`・`ContextItem` を `/context` の応答に合わせる | 4 |
| 引き継ぎ: 互換 GET の URL の上限は Adapter の `compatGet` | 4 |
| 引き継ぎ: detach・sessionStarted の前に event と ctx を照らす | 1 |
| 引き継ぎ: `identityCached` を本物の Adapter で確かめる | 10 |
| 引き継ぎ: summary の照合値の取り直しはキャッシュで、毎回の追加 HTTP にしない | 4・8 |
| 引き継ぎ: 書けなくする場所をそろえて legacy と比べる（R305 は「経路は書けて、セッションと予約に書けない」） | 12 |
| Astra #207 承認の引き継ぎ 1（本人の変化とリセットの予定） | 2・10 |
| Astra #207 承認の引き継ぎ 2（作り直された印の文） | 1 |

---

### Task 1: Runtime の手直し（文・状態の項目・event の照合・本人の照合）

**Files:**
- Modify: `packages/runtime/src/turn/turnops.ts`（`checkIssuance` の文、`TurnContext.principal?` と `loadVerified` の本人の照合。決めること 15）
- Modify: `packages/runtime/src/turn/model.ts`（`SessionState.origin?`、`TurnRecord.combo?`）
- Modify: `packages/runtime/src/turn/store.ts`（`checkSession` が新しい任意の項目を受ける）
- Modify: `packages/runtime/src/turn/handle.ts`（`dispatch` の先頭で event と ctx を照らす）
- Test: `packages/test/turnops.test.ts`・`packages/test/turn-find-race.test.ts`（文の書き換えと本人の照合の追加）、`packages/test/turn-store.test.ts`・`packages/test/turn-handle.test.ts`（追加）

**Interfaces:**
- Produces:
  ```ts
  // model.ts（形式は v1 のまま。無ければ undefined）
  type SessionState = { /* 3B の項目 */ origin?: string };          // 起点の実体パス（決めること 9）
  type TurnRecord = { /* 3B の項目 */ combo?: string | null };       // 発行時の試行条件の組の識別子（決めること 8）
  // turnops.ts
  export const REISSUED_MESSAGE = "操作開始時と異なる印です";
  type TurnContext = { /* 3B の項目 */ principal?: string | null };  // 値があれば保存した binding.principal と照らす（決めること 15）
  ```
- `dispatch` は、`event.sessionId !== ctx.session.httpSessionId` か `event.projectId !== ctx.session.projectId` なら、鍵を取らず ports も呼ばずに `{enqueue:[]}` を返す。

- [ ] **Step 1: 失敗する試験を書く・直す**
  - `turnops.test.ts` の `read-reissued・read-crossing-expiry` の 3 件（別の発言・別の発行時刻／発行時刻だけ／発言だけ）と作り直しの 1 件、`turn-find-race.test.ts` の `reissued-later`・`reissued-other-utterance` の期待の文を `"操作開始時と異なる印です"` にする。応答に `data` が無いことも確かめる。確定済みの印（operations-turn.json の 2 件）は「この印は確定済みです」のまま。
  - `turnops-principal`（turnops.test）: `principal` が保存と同じ → 通る。違う → find・read・report・none のどれも `DENIED`、HTTP 0 回、状態は変わらない。`null`・省略 → 照らさない（3B と同じ）。
  - `store-optional-fields`（turn-store）: `origin` が文字列・無し、`combo` が文字列・null・無し → 読める。`origin` が数値、`combo` が数値 → 隔離。
  - `event-ctx-mismatch`（turn-handle）: sessionId か projectId が ctx と違う人の発言・startup・Stop → `rawState` が前後で同じ、ports の呼び出しは 0 回、鍵のファイルを作らない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 文は定数を使う。`checkIssuance` 以外の「確定済みです」は変えない。本人の照合は `loadVerified` の `LOCAL_KEYS` の照合の直後に置き、文は `deniedBinding()` を使う。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 作り直された印の文を変え、状態に起点と組の項目を足し、event と ctx・本人を照らす"`

### Task 2: Runtime の手直し（Stop での組の照合・鍵の付け替え・参照ごとのリセットの予定）

**Files:**
- Modify: `packages/runtime/src/turn/transition.ts`（`issueTurn` に組）
- Modify: `packages/runtime/src/turn/model.ts`（`RouteState.pendingResets?`）
- Modify: `packages/runtime/src/turn/store.ts`（`checkRoute` が表の形と 3B の 1 件の形を受け、読むときに表にそろえる）
- Modify: `packages/runtime/src/turn/handle.ts`（`HandleContext.combo`、`turnEnded`、`issue`、`renewRoute`、`pendingResetOf`）
- Test: `packages/test/turn-transition.test.ts`・`packages/test/turn-store.test.ts`・`packages/test/turn-handle.test.ts`（追加と `display-reset-other-ref` の書き換え）、`packages/test/turn-identity-switch.test.ts`（新規）

**Interfaces:**
- Consumes: Task 1 の `TurnRecord.combo`。
- Produces:
  ```ts
  // transition.ts
  function issueTurn(s: SessionState, turn: string, utterance: string, skipUsage: boolean, now: number, combo?: string | null): SessionState;
  // model.ts
  type RouteState = { /* 3B の項目（pendingReset は読むだけ） */ pendingResets?: Record<string, string> };  // sessionRef → リセットの値。16 件まで
  // handle.ts
  type HandleContext = { /* 3B の項目 */ combo?: string | null };   // 今の試行条件の組の識別子（Task 5 の comboId）
  /** 付け替えてよいか: url・originHash・agent・projectId・principal が同じで、keyFingerprint か teamId だけが違う */
  function rebindable(stored: SessionBinding, current: SessionBinding): boolean;
  ```
- `turnEnded` が `onStop` に渡す `turnCommands` は `ctx.capabilities.turnCommands && (latest の印の combo ?? null) === (ctx.combo ?? null)`。
- `issue` は、保存したセッションが `sessionFits` に合わず `rebindable` なら、照合値を今の値に替えてから発行する（決めること 2）。`rebindable` でなければ今までどおり発行しない。経路の `sessionRef` を今の参照に付け替えることは 3B のまま（決めること 1）。
- `renewRoute` は経路の `sessionRef` を変えない（3B のまま）。startup / clear では `pendingResets[ctx.session.ref]` だけを今の値にし、他の参照の分を残す。表が 16 件を超えたら、今の参照以外で最も前に入れた項目から捨てる。`pendingResetOf` は `pendingResets[ctx.session.ref]` を返す。

- [ ] **Step 1: 失敗する試験を書く**
  - `combo-recorded`（turn-transition）: `issueTurn(..., "c1")` の印の `combo` が `"c1"`、省略なら `null`。
  - `combo-stop-mismatch`（turn-handle）: 組 `c1` で発行して検索した未報告の印に、`ctx.combo` が `c2`（別の確認済みの組）・`null`（モードの欠落）の Stop → block なし、印は `missing`、`latest` は null。続けて `c1` に戻した Stop → block なし・状態は変わらない。報告済みなら `reported` に確定。
  - `combo-stop-match`: 同じ組なら 3B と同じく 1 回だけ block。
  - `rebind-key-rotation`: 開いた印 `aaaa0001` があるセッションに、鍵の指紋だけが違う照合値で人の発言 → 新しい印を発行し、保存した `binding.keyFingerprint` が新しい値。古い指紋の `binding()` での `executeTurn` の report は `DENIED`、新しい指紋では `aaaa0001` への遅延報告が `recorded:true`。teamId だけが違う場合も付け替える。
  - `rebind-refused`: 本人・接続先・起点のどれかが違えば付け替えず、印を出さない。
  - `rebind-summary-no-issue`（決めること 2 の付け替えが起きない場合）: 開いた印 `aaaa0001` があるセッションに、鍵の指紋だけが違う照合値で summary（`turnCommands:false`）の発言を 3 回 → 保存した `binding.keyFingerprint` は古い値のまま、Stop は block なし。新しい指紋の report は `DENIED`。時計を発行から 8 日進めた次の処理で `aaaa0001` が `expired`。
  - `route-not-bound-at-boundary`: 新しい経路への人の発言で `/context` が失敗（印なし）→ `route.sessionRef` は null のまま。次の発言で到達すれば発行し、`route.sessionRef === ctx.session.ref`。
  - `route-rebound-at-issue`: A が発行（経路は A）→ B が発行 → `route.sessionRef` が B、`stopTurn` が B の印。A の Stop → block なし・A の印は変わらない。B の Stop → 1 回だけ block。
  - `old-turn-not-stop-target`: A が未報告の印 `a1` を発行 → B が発行 → A の人の発言で `/context` が失敗 → A の Stop → block なし、`a1` は Stop で `missing` にならない（A の次の発行まで Stop の対象に戻らない）。
  - `pending-resets-per-ref`: A の clear の予定がある経路に、B の startup / clear → `pendingResets` に A と B の 2 件。B の 2 段目は B にだけ当てる。A に戻った処理が A の予定を当てる。
  - `pending-resets-shape`（Review Focus 6、turn-store）: 3B の形 `pendingReset:{sessionRef,id}` → 表の 1 件として読め、次に書くと `pendingResets` だけになる。表が配列・値が数値・キーが空文字・17 件以上 → 経路を隔離。両方の形が同時にある → 隔離。
  - `pending-resets-cap`: 17 の参照で順に clear → 16 件、最初の参照の分が消え、今の参照の分は残る。同じ参照の書き直しは末尾に移る。
  - `display-reset-other-ref`（既存の書き換え）: 前提の確認を「`pendingResets[A の参照]` があり、`pendingResets[B の参照]` が無い」にする。B の `displayGen:0`・`seen:["m7"]`・`resetApplied` が無いことの確認はそのまま。
  - `identity-switch-pending-reset`（turn-identity-switch、Astra の probe.ts の 4 通りを再現）: A（`user:u1`・`fp1`）が m1 を見せて `commitShown`・報告 → A のセッションの鍵を別の接続で持って clear の 2 段目を時間切れにする → 放す → B（`user:u2`・`fp2`。`ctx.session.ref` は B の参照）の「なし／人の発言／startup／clear」→ A の人の発言と find。4 通りとも A の `displayGen:1`、`seen:[]`、`injected:[]`、find が m1 を返し `seen_count:0`。B の人の発言の場合は B に案内と印がある（新しい状態）。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`。`identity-switch-pending-reset` の startup・clear の場合が、修正前は `displayGen:0`・`seen_count:1` で落ちること。
- [ ] **Step 3: 実装する** — 既存の試験で 3B の `pendingReset` の形を直接読むもの（`display-reset-other-ref` ほか）を書き換え、PR の説明に列挙する。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Stop で発行時の組を照らし、鍵の付け替えと参照ごとのリセットの予定で本人の変化に備える"`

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
- Modify: `packages/client/src/client.ts`（`me()` が `is_shared_admin_key` も返す。無ければ false、真偽値でなければ `INVALID_RESPONSE`）
- Modify: `packages/runtime/src/turn/model.ts`（`Todo`・`ContextItem` を `/context` の応答に合わせる）
- Modify: `packages/runtime/src/turn/handle.ts`（`ContextResult` に `{ kind: "invalid" }` を足す。扱いは失敗と同じ）
- Modify: `packages/runtime/src/turn/store.ts`（一時ファイルから置換する書き込みを `writeFileAtomic(path, text)` として公開）
- Test: `packages/test/claude-comm.test.ts`、`packages/test/client.test.ts`（追記）

**Interfaces:**
- Consumes: Task 3 の `HookConfig`。
- Produces:
  ```ts
  // client.ts
  me(): Promise<{ user_id: string; team_id: string | null; is_shared_admin_key: boolean }>;
  // transport.ts（決めること 14）
  function createTransport(o: { connectTimeoutMs: number; connect?: (opts: object) => import("node:net").Socket }): typeof fetch;
  // identity.ts（決めること 4・5・11）
  export const IDENTITY_TTL_MS = 300_000, OFFLINE_TTL_MS = 30_000, CONNECT_TIMEOUT_MS = 1_000;
  type Identity = { principal: string; userId: string | null; teamId: string | null; sharedAdmin: boolean };
  type IdentityStore = {
    fresh(now: number): Identity | null; last(): Identity | null; save(i: Identity, now: number): void; drop(): void;
    offline(now: number): boolean; markOffline(now: number): void; clearOffline(): void;
  };
  function identityStore(paths: StatePaths, cfg: HookConfig): IdentityStore;
  /** /me・/health は呼び出しごとに期限を付けた Client（createClient）で送る */
  function resolveIdentity(store: IdentityStore, cfg: HookConfig, o: { now(): number; clock(): number; deadline: number; fetch: typeof fetch })
    : Promise<{ kind: "ok"; identity: Identity; fetched: boolean } | { kind: "unknown" } | { kind: "auth-failed" }>;
  function toBinding(cfg: HookConfig, i: Identity): SessionBinding;   // principal は user:<user_id> か anonymous
  /** 決めること 11: 個人の鍵は userId、匿名・共有の管理者キーは git の email（無ければ null） */
  function ownerFor(i: Identity, gitEmail: () => Promise<string | null>): Promise<string | null>;
  // context.ts
  function contextBody(o: { query: string; maxTokens: number; sessionId: string; owner: string | null; injected: string[]; mode: "index" | "summary" }): Record<string, unknown>;
  function parseContext(j: unknown): ContextResult;
  function compatUrl(baseUrl: string, projectId: string, q: { query: string; maxTokens: number; exclude: string[]; owner: string | null }): string | null;  // 2,048 バイトを超えれば null
  ```
- `Todo` は `{ id: string; content: string }`、`ContextItem` は `{ id; content; headline: string | null; review_flag: string | null; abridged?: boolean }`。`parseContext` は `my_todos` を todo、`global_knowledge`・`team_knowledge`・`project_decisions`・`project_recent` を記憶にし、`review_flag:"needs_review"` の ID を重複なく `reviewIds` にする。どれかの層が配列でない・行の `id`・`content` が文字列でなければ `{kind:"invalid"}`。
- 本人: 鍵があれば `GET /me`（1,000 ms の期限の Client）。鍵が無ければ `GET /health`（500 ms）の `auth_required:false` のときだけ匿名。401 / 403 はキャッシュを捨てて `auth-failed`。接続できなければ `markOffline`、どこかで成功したら `clearOffline`。
- `/context` が時間切れのとき、この呼び出しの中で本人を取り直していれば到達済み。キャッシュの本人を使った場合は `/health` を 500 ms で 1 回だけ呼び、到達したかを決める（障害時の追加通信）。

- [ ] **Step 1: 失敗する試験を書く**（偽の fetch は要求の method・path・本文を記録する）
  - `client-me-shared-admin`（client.test）: `is_shared_admin_key:true` → true、無し → false、`"yes"` → `INVALID_RESPONSE`。単発の find・read・save の出力は変わらない（既存の試験のまま）。
  - `comm-index-fresh`: 新しいキャッシュ → 要求は `[POST /context/demo]` だけ。本文は `query`（マスク後）・`max_tokens:2000`・`session_id:"s1"`・`record_access:false`。`injected` が空なら `exclude_ids` を送らない。
  - `comm-index-expired`: キャッシュの期限切れ → `[GET /me, POST /context/demo]`。2 回目の照合値はキャッシュから取る（HTTP は増えない）。
  - `comm-summary`: summary → `record_access` を送らない。`/context` の後の照合値の取り直しで HTTP は増えない（新しいキャッシュなら 1 回、期限切れなら 2 回）。
  - `comm-anonymous`: 鍵なし・期限切れ → `[GET /health, POST /context]`。`auth_required:true` で鍵なし → 本人不明で POST 0 回。
  - `identity-ttl`: 取得から 299,999 ms は使う（`/me` 0 回）、300,000 ms で取り直す。取得時刻が未来なら取り直す。
  - `identity-cache-corrupt`（Review Focus 3）: 途中で切れた JSON・形が違う → 例外なく 1 回だけ取り直して上書きする。
  - `offline-ttl`: 接続の失敗の後、29,999 ms までは自動の通信 0 回で案内なし、30,000 ms で試す。成功で失敗の記録を消す。
  - `offline-shared-across-projects`（決めること 4 の仕様の変更）: プロジェクト demo で接続に失敗 → 同じ接続先と鍵のプロジェクト other でも 30 秒は自動の通信 0 回。本人のキャッシュは別（demo の本人は other で使わない）。
  - `auth-401-403`: `/me`・`/context`・互換 GET の 401 / 403 → キャッシュのファイルが消え、以後の要求 0 回、戻り値に本文を含めない。
  - `index-405-then-post`: index の 405 → GET 0 回、次の発言はまた POST する（失敗のキャッシュに入れない）。
  - `summary-405-compat`: summary の 405 → マスク後の同じ検索語で GET 1 回。404・401・403・500・時間切れの後の GET は 0 回。
  - `compat-url-limit`: 日本語・空白・予約文字（`&=#%+`）と他の引数を含め、URL が 2,047 / 2,048 / 2,049 バイト → GET 1 / 1 / 0 回。切り詰めて送り直さない。
  - `query-cut`: マスクには全文を渡し、マスク後の 20,001 コードポイントのうち先頭 20,000 を送る（サロゲートを分けない）。
  - `exclude-ids-500`: `injected` が 501 件 → 新しい方の 500 件、最古の 1 件は送らない。
  - `owner-by-identity`（決めること 11）: 個人の鍵 → `owner` は `/me` の `user_id`、git の差し替え口は 0 回。匿名・共有の管理者キー → git の差し替え口の値を送る。git が null → `owner` を送らない。
  - `owner-my-todos-stub`: `my_todos` をサーバーと同じ規則で返す偽の fetch（本文に `owner` があるときだけ層を作り、個人の鍵なら鍵のユーザー〔`created_by` か `metadata.owner`〕の todo、個人を特定できなければ送った `owner` の todo。`memory-service/src/core/auth.ts` の `myTodosFilter` と同じ）→ 個人の鍵で git のメールアドレスが無くても t1 が返る。匿名で git のメールアドレスが無ければ `my_todos` は無い。
  - `context-invalid-body`（Review Focus 2）: 200 で `my_todos` が文字列 → `{kind:"invalid"}`。
  - `context-review-ids`: 4 層の要確認の ID を重複なく数え、`my_todos` の要確認は数えない。
  - `transport-connect-timeout`: 偽の接続が 1,000 ms 確立しない → `UNAVAILABLE`、応答の待ちとは別に区切る。keep-alive のソケットを残さない（試験の終わりに開いたハンドルが無い）。
  - 明示の操作が通信失敗の記録で止まらないことは、入口を持つ Task 9 の `explicit-ops-ignore-offline`・`oneshot-cli-ignores-offline` で確かめる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — キャッシュの書き込みは `writeFileAtomic`。`/me`・`/health` の Client は、3B の `createClient` に `createTransport` と呼び出しごとの期限（`min(呼び出しの期限, 今 + 1,000)`・`+ 500`）を渡して、そのたびに作る（`createClient` は期限を作るときに受け取るため）。`/context` 用の要求は Adapter の `context.ts` が `transport` で直接送り、応答の検証を `parseContext` で行う。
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

### Task 7: 案内の文（render）

（前の版の Task 7 から、出力の組み立てだけを分けた。`Guidance` の値から文を作る純粋関数で、状態・通信・子処理を使わない）

**Files:**
- Create: `packages/adapters/claude/src/render.ts`
- Test: `packages/test/claude-render.test.ts`

**Interfaces:**
- Consumes: 3B の `Guidance`・`GUIDANCE_TEXT`、Task 5 の `CommandStyle`。
- Produces:
  ```ts
  export const RENDER = { /* 案内・Stop の理由・要確認の文の定数（決めること 13） */ };
  function renderIndex(g: Extract<Guidance, { mode: "index" }>, style: CommandStyle, entry: "path" | "absolute"): string;
  function renderTodos(g: Extract<Guidance, { mode: "todos" }>): string;
  function renderSummary(g: Extract<Guidance, { mode: "summary" }>): string;
  function renderBlock(b: { turn: string; reason: "find" | "report" }, sessionRef: string, style: CommandStyle, entry: "path" | "absolute"): string;  // {"decision":"block","reason":…}
  /** 状態表示の出力と案内を、状態表示を先にして 1 つの標準出力にする。どちらかが null なら残りだけ */
  function composeOutput(statusOutput: string | null, guidance: string | null): string;
  ```
- 案内の文には、`isac memory --json --session <ref> --agent claude-code`、印、find・read・report・none の例を、`style` の書き方で入れる。要確認の数は `GUIDANCE_TEXT.reviewNotice`（「関連する記憶に要確認が N 件あります」）。

- [ ] **Step 1: 失敗する試験を書く**
  - `render-index-heredoc`・`render-index-pipe`: 定数どおりの文。記憶の見出し・本文を含めない（`index` の `Guidance` は todo と要確認の数だけを持つ）。`reviewCount:null` なら要確認の文なし、1 なら「関連する記憶に要確認が 1 件あります」。
  - `render-todos`: todo の行だけで、コマンドを含まない。
  - `render-summary-review`: 要確認の記憶の行に ⚠️要確認。
  - `render-block`: 1 行の JSON で `decision:"block"`、`reason` に `--session <ref>` と印。改行・引用符を含む値でも JSON として読める。
  - `compose-order`: 状態表示が先、案内が後。片方が null・空なら残りだけ。両方 null なら空文字。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: 案内と Stop の出力の文を組み立てる"`

### Task 8: Adapter の本体（runHook・ctx.session・排他の確認）

**Files:**
- Create: `packages/adapters/claude/src/hook.ts`
- Create: `packages/adapters/claude/src/probe.ts`（判定のキャッシュの読み取りと、決めること 3 の時期の判断。判定の子は 3B の `lock-holder.mjs` と同じ形の起動を Adapter 用に持つ）
- Modify: `packages/runtime/src/turn/lock.ts`（`ProbeOptions.deadline?`。段階ごとの期限を `min(timeoutMs, deadline − now)` にする。省略なら 3B と同じ）
- Test: `packages/test/claude-hook.test.ts`、`packages/test/turn-lock.test.ts`（追記）

**Interfaces:**
- Consumes: Task 2〜7、3B の `probeLockSupport`。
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
    probe(locksDir: string, deadline: number): Promise<ProbeResult>;  // 既定は probeLockSupport。試験は差し替えて数える
    spawnBackground(kind: "usage"): void;           // 3D で送信役。3C は記録だけ
    diag(d: { op: string; reason: string; count: 1 }): void;
  };
  function runHook(name: ClaudeHookName, io: HookIo): Promise<{ stdout: string; exitCode: 0 }>;
  // probe.ts（決めること 3）
  function lockSupportFor(name: ClaudeHookName, source: string | null, paths: StatePaths, io: Pick<HookIo, "probe" | "clock">, deadline: number)
    : Promise<boolean>;   // キャッシュが合えば読むだけ。無い・合わなければこのイベントで判定。前回 ok:false は startup だけ判定し直す
  ```
- `ctx.session` の作り方（決めること 1）。`httpSessionId` は event の sessionId、`projectId` は設定のもの（Task 1 の照合と食い違わない）。
  - UserPromptSubmit: (1) 本人（新しいキャッシュか `/me`）から `ref`・`principalKey` を作る。(2) 取れなければ、本人のキャッシュの最後の値（期限切れ）から作る。(3) それも無ければ、経路が結ばれたセッションの保存した照合値から作る（接続先・鍵の指紋・起点・agent・projectId が今の設定と同じときだけ。違う・読めなければ (4)）。(4) どれも無ければ `handle` を呼ばない（経路に Stop の対象があれば経路は結ばれているので、ここに来るのは Stop の対象が無いときだけ）。(2)・(3) では `binding()` が `"unknown"` を返し、区切りだけが進む。
  - Stop: (1) 本人のキャッシュ（期限切れも含む。決めること 5）から作る。(2) 無ければ `handle` を呼ばない（本人不明は止めず確定もしない）。HTTP は 0 回。
  - SessionStart: HTTP を使わない（決めること 12）。(1) 本人のキャッシュ（期限切れも含む）から作る。(2) 無ければ、経路が結ばれたセッションの保存した照合値から作る（UserPromptSubmit の (3) と同じ条件）。(3) どれも無ければ `handle` を呼ばない（その鍵で状態を作ったことが無いので、外す印もリセットする履歴も無い）。
- ports: `binding()` は 1 回目に上の (1) の結果を返し、2 回目以降（summary の `/context` の後の取り直し）はキャッシュだけを読む（HTTP を足さない。401 / 403 で捨てていれば `"unknown"`）。`context` は Task 4。`compatGet` は summary だけ。`showStatus` は入口があるときだけで、本人不明・通信の抑制中・認証の失敗では起動しない。`mask` は `io.mask`。
- 流れ（UserPromptSubmit）:
  1. 入力の変換（Task 3）。skip・背景の通知なら、通信も `handle` も無しで出力なし。
  2. 設定・排他の確認（`lockSupportFor`）・試行条件（Task 5）。
  3. `ctx.session` を上の順で作る。owner は `ownerFor`（Task 4）。
  4. `handle` を呼び、Effect を `render.ts` で出力にする（`composeOutput`）。summary で後から 401 / 403 が分かったら、状態表示の出力も捨てる。
  5. `enqueue` に `"usage"` があれば `spawnBackground("usage")`。
- Stop の `ctx.combo` は今の組（Task 5）。

- [ ] **Step 1: 失敗する試験を書く**（一時 HOME、偽の fetch、試験用のマスク）
  - B5〜B9 の表（events.md「発言時の案内」）の各行を `runHook` で 1 試験にする:
    - `b5-unwritable-todos`: 経路は書けて、セッションと予約に書けない（ディレクトリを 0500 にする）→ todo の t1 の行だけ、コマンドなし。続けて、Stop の前にディレクトリを 0700 に戻してから Stop → 出力なし（印が無いので止めない。書けないままの Stop ではないことを確かめるため、戻したことを試験の中で確認する）。
    - `b5-no-todo`、`b5-identity-unknown`、`b6-index-405`、`b6-summary-405`、`b7-index-401`、`b7-summary-403`。
    - `b8-index-review`（「関連する記憶に要確認が 1 件あります」、m1 の見出しと本文が標準出力に無い、`seen`・`injected`・`matched` に m1 が無い）、`b8-summary-review`（m1 の行に ⚠️要確認）、`index-review-unknown`（`/context` だけの時間切れで到達済み → 案内あり、要確認の文なし）。
  - `b9-status-*`: 入口あり（index は状態表示だけで `/context` 0 回・印なし、summary は状態表示の後にマスクと注入）、入口なし（summary・起動 0 回）、ソースだけ欠落（起動 1 回・表示なし・index は `/context` 0 回）。`ISAC STATUS`・タブ・前後の空白は一致、`isac statuses`・引数付き・複数行は通常の発言で起動 0 回。どの場合も起動は 1 回まで。出力は状態表示が先。summary の `/context` が 401 なら状態表示の出力も出さない。状態表示の 401 の後は `/context` 0 回。
  - `b9-status-config-rewrite`: 本人の取得の後、起動の直前に `config.yaml` の接続先とプロジェクトを書き替える → 受け口の標準入力は照合済みの値。
  - `notification-both-modes`: index・summary とも、HTTP 0 回・出力なし・状態表示 0 回、前の印の `latest` と経路の `stopTurn` は変わらない。
  - `new-message-failures-no-old-stop`: 印のある発言の後、新しい人の発言でマスクの失敗・接続の失敗 → 続く Stop は block なし。
  - `identity-unknown-boundary`（食い違い 1）: 印のある発言の後、本人のキャッシュを消し `/me` も失敗する人の発言 → 経路が結ばれたセッションの照合値で区切りが進み、続く Stop は block なし、案内・印なし。キャッシュが期限切れで残っている場合も同じ。
  - `no-turn-conditions`: index が使えない（Task 5 の各条件）・summary の明示 → 印なし、Stop で止めない。
  - `mode-change-message`: 確認済み → 未確認のモード・`permission_mode` の欠落 → summary で印なし。別の確認済みのモード → その組で index。
  - `mode-change-stop`: `acceptEdits` で発行した未報告の印に、Stop の `permission_mode` が無い／未確認／別の確認済み（`auto`）→ block なし・`missing`。その後 `acceptEdits` に戻した Stop → block なし。報告済みなら `reported`。
  - `stop-identity-cache`（決めること 5）: キャッシュの期限が切れていても Stop は HTTP 0 回で block を返す。キャッシュを捨てた後は block も確定もない。
  - `session-start-no-http`（決めること 12）: startup・clear・compact・resume のどれも HTTP 0 回。キャッシュも結ばれた経路も無い startup → `handle` を呼ばない（状態のファイルを作らない）。キャッシュがあれば、その参照で `session_started` が進む。
  - `comm-first-and-continued`: 新しいセッションの最初の発言（`/me` + POST）と、続く発言（POST だけ）。続く発言の `exclude_ids` に前の発言で見せた todo の ID。
  - `my-todos-personal-key`（決めること 11）: Task 4 の `owner-my-todos-stub` と同じ規則の偽の fetch で、個人の鍵・git のメールアドレスなし → 案内に t1 の行がある。
  - `no-real-utterance`: 発言に `SYNTH-SECRET-0123abcd` を含める → 要求の本文・URL、状態のファイル、診断、標準出力のどこにも現れない（`[MASKED:test]` に替わっている）。
  - `mask-required`: `io.mask` が無い → `handle` を呼ばず、出力も通信もない。
  - `enqueue-usage`: 報告済みの印が次の人の発言で確定 → `spawnBackground("usage")` 1 回。`"summary"` は渡さない。
  - `deadline-overall`: 期限の時計を 4,500 ms 進めた状態で `/context` が戻る → 案内・印なし（summary も注入なし）。
  - `probe-timing`（決めること 3）: 判定のキャッシュが無い → 最初のイベント（UserPromptSubmit・Stop・startup のどれでも）で `probe` 1 回、次から 0 回。キャッシュの realpath か `st_dev` が違う → 次のイベントで 1 回。前回 `ok:false` → UserPromptSubmit・Stop は 0 回で v1 を始めない（出力・通信・状態の変更なし）、次の startup で 1 回。判定が `ok:false` → そのイベントは出力・通信・状態の変更なし。
  - `probe-overall-deadline`（turn-lock）: `deadline` を渡すと、どの段階も応答しない保持者でも、合計が `deadline − 開始` + 100 ms 以内で `ok:false` になる。`deadline` 省略は 3B の試験のまま。Adapter から呼ぶと、合計 1,500 ms を超えない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: Claude の Hook を handle につなぎ、本人から参照を作り、排他の確認の時期を決める"`

### Task 9: ターン付き CLI（試験用の入口）

**Files:**
- Create: `packages/cli/src/turn.ts`
- Modify: `packages/cli/src/main.ts`（`readStdin` を切り出して共有する。振る舞いは変えない）
- Test: `packages/test/turn-cli.test.ts`、`packages/test/cli.test.ts`（変えないことの確認と `oneshot-cli-ignores-offline` の追記）

**Interfaces:**
- Consumes: Task 1・4、Task 8 の `runHook`（試験で本物のセッションを発行するため）、3B の `executeTurn`・`commitShown`。
- Produces:
  ```ts
  type TurnCliIo = CliIo & { mask(text: string): Promise<string>; fetch?: typeof fetch; now?(): number };
  type TurnCliResult = CliResult & { afterWrite?: () => Promise<void> };   // 標準出力の書き込みに成功した後だけ呼ぶ
  function parseTurnArgs(argv: string[]): { session: string; agent: "cli" | "claude-code" | "codex" | null };
  function runTurnCli(argv: string[], io: TurnCliIo): Promise<TurnCliResult>;
  ```
- 引数: `--json`（必須）、`--session <64 桁の小文字 16 進>` か `--session=<…>`（1 回だけ）、`--agent`（任意）。欠落・重複・形式違いは `INVALID_INPUT`（終了 2、HTTP 0 回）。
- 解決の順: 標準入力を読む → 参照のセッションを読む（無ければ 3B どおり `CONFLICT`「この印は発行されていません」、隔離なら `INTERNAL`）→ 今の作業場所の実体パスが `origin` の下か（違えば `DENIED`）→ 起点で設定を解決（`claudeProject:true`）→ `--agent` が無ければ保存した agent、あれば一致（違えば `DENIED`）→ 本人のキャッシュ（期限切れも含む）から `TurnContext.principal` を作る（無ければ null。HTTP は足さない。決めること 15）→ `TurnContext` を作って `executeTurn`。期限は単発と同じ 10 秒（`LIMITS.timeoutMs`）。`me()`（team の記憶の read）は Task 4 の `resolveIdentity`。通信失敗のキャッシュは読まない。
- `shown` があれば `afterWrite` で `commitShown` を呼ぶ。

- [ ] **Step 1: 失敗する試験を書く**
  - `turn-cli-args`: `--json` なし、`--session` の重複、`--session` と `--session=` の重複、63 桁・大文字・65 桁、値の欠落 → `INVALID_INPUT`（終了 2）、HTTP 0 回。
  - `turn-cli-contract`: operations-turn.json の 21 件と operations.json の `report-local`・`report-overlap`・`report-closed` の 3 件を、`runHook` で発行した本物のセッションに対して `runTurnCli` で流す → `response` と `exit` が例どおり（メッセージは code・reason・retryable・report_required で比べる）、response.schema.json で検証。
  - `turn-cli-origin`: 起点の下のサブディレクトリ → 通る。起点の外 → `DENIED`。
  - `turn-cli-agent`: `--agent codex` → `DENIED`。省略 → `claude-code`。
  - `turn-cli-principal-from-cache`: 本人のキャッシュが保存の本人と違う（期限切れでも）→ `DENIED`、HTTP 0 回。キャッシュが無い → 照らさず、鍵の指紋の照合だけ（report は通る）。
  - `turn-cli-reissued-message`: find・read の通信中に同じ 8 桁で作り直す → `CONFLICT`「操作開始時と異なる印です」、`data` なし。
  - `turn-cli-commit-after-write`: `afterWrite` を呼ばない（書き込みの失敗）→ 次の find で同じ見出しが出る。呼ぶ → 出ない。
  - `turn-cli-save-unsupported`: save → `UNSUPPORTED`「save は単発で実行してください」、HTTP 0 回。
  - `explicit-ops-ignore-offline`（Task 4 から）: 通信失敗の記録がある間も、ターン付きの find は通信し、成功で記録を消す。
  - `oneshot-cli-ignores-offline`（cli.test）: 通信失敗の記録がある一時 HOME で、単発の `runCli` の find・read・save が通信する（記録を読まない）。記録のファイルは変わらない（単発の CLI は Adapter のキャッシュに触れない）。
  - `dist-cli-still-refuses-session`（cli.test の既存の `cli-none-unsupported`）: ビルドした `dist/cli.mjs` は `--session` を今までどおり `INVALID_INPUT` で断る。この試験を変えない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 標準入力の読み方と上限は `main.ts` の `readStdin` を共有する（関数を `main.ts` から切り出して両方で使う。`main.ts` の振る舞いは変えない）。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3C: --session のターン付き CLI を試験用の入口で Adapter の状態につなぐ"`

### Task 10: 本人の変化・鍵の付け替え（Adapter と CLI の通し）

**Files:**
- Test: `packages/test/claude-identity.test.ts`（新規。`runHook` と `runTurnCli` を組み合わせる）

**Interfaces:**
- Consumes: Task 2・4・8・9。製品のコードは足さない（Task 2・8・9 の組み合わせを確かめる）。
- `identity-cached-replay` は、turns.json の `index-401`・`summary-403`・`status-unauthorized` の手順を `runHook` の入力と偽の fetch に変える小さな変換を試験の中に置いて流す（`scenario-world.ts` は変えない）。

- [ ] **Step 1: 失敗する試験を書く**
  - `identity-switch-back-to-a`（引き継ぎ 1 を Adapter で）: A（鍵 A → `/me` が u1）が m1 を見せて報告 → A のセッションの鍵を別の接続で持ち、A の clear の 2 段目を時間切れにする → 放す → B（鍵 B → `/me` が u2）の「なし／人の発言／startup／clear」の 4 通り → 鍵 A に戻して人の発言 → `runTurnCli` の find。4 通りとも find が m1 を返し `seen_count:0`、A の `displayGen:1`。B の人の発言の場合は B の新しい状態で案内と印があり、B の Stop は B の印でだけ止める（none で報告して Stop は出力なし）。
  - `identity-switch-old-turn`: A が未報告の印を出す → B が発行 → 鍵 A に戻して `/context` が 503 の発言 → Stop は出力なし（A の古い印は Stop の対象に戻らない）。
  - `identity-switch-cli-denied`: A の参照と鍵 B のターン付き CLI → `DENIED`（終了 3）、HTTP 0 回。
  - `identity-same-key-other-principal`: 同じ鍵で `/me` が u1 → u2 に変わる（キャッシュの期限切れの後）→ 次の発言は u2 の新しい参照で案内あり。u2 のキャッシュがある状態で A の参照のターン付き CLI の find → `DENIED`、HTTP 0 回。
  - `first-unreachable-then-guidance`（結ばれた経路だけが残らないことの確認）: 新しいセッションの最初の発言で `/context` が 503 → 案内なし・`route.sessionRef` は null。2 回目の発言 → 案内と印がある。最初の発言で `/me` に接続できない場合は、30,000 ms 後の発言で案内と印がある。
  - `key-rotation-rebind`: 同じ本人で鍵を替える → 次の発言で印が出る。古い開いた印への遅延報告は新しい鍵の CLI で `recorded:true`、古い鍵の CLI は `DENIED`。
  - `key-rotation-team-change`: teamId だけ変わる → 付け替えて印が出る。team の記憶の read は今の `/me` の所属で照らす。
  - `key-rotation-summary`（決めること 2 の付け替えが起きない場合）: 鍵を替えた後の会話が summary → 付け替えず、古い印は開いたまま（8 日で `expired`）、Stop は出力なし。
  - `identity-cached-replay`: `index-401`・`summary-403`・`status-unauthorized` を `runHook` で流す → 本人のキャッシュのファイルが無い（`identityCached:false`）。標準出力・要求の数・状態は turns.json の期待のまま。
- [ ] **Step 2: 失敗を確かめる** — 試験を足した直後に、Task 2 の `renewRoute` の表の書き込みを一時的に 1 件の形に戻して `identity-switch-back-to-a` の startup・clear が落ちることを確かめ、戻す（Task 2・8・9 が先に入っているので、試験は最初から通りうるため）。
- [ ] **Step 3: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 4: コミットする** — `git commit -m "Phase 3C: 本人の変化と鍵の付け替えを Adapter と CLI の通しで確かめる"`

### Task 11: プロセスでの確認（時間・子・標準入出力）

**Files:**
- Create: `packages/test/fixtures/hook-test-main.ts`（試験用の入口。`runHook` に試験用のマスク・確認記録・受け口を渡し、出力を書き切ってから終了する）
- Create: `packages/test/fixtures/stub-server.ts`（ループバックの `node:http` のスタブ。正常・`/context` だけ遅い・全体が無応答・停止中。`my_todos` は Task 4 の `owner-my-todos-stub` と同じ規則）
- Create: `packages/test/measure-hook.mjs`（計測。`npm test` には入れない）
- Test: `packages/test/claude-process.test.ts`

**Interfaces:**
- Consumes: Task 6・8。
- `hook-test-main.ts` は、`node <束ねた入口> claude <Event>` で起動し、標準入力から Hook の入力を読む。試験用の値は環境変数で渡すファイル（確認記録・受け口のパス）から読む。製品のコードには試験用の分岐を入れない。
- 試験は esbuild の API で、`hook-test-main.ts` を一時ディレクトリの 1 ファイルに束ねる。

- [ ] **Step 1: 失敗する試験を書く**（子には `ISAC_TEST_RUN=<uuid>` を付け、終わりに `/proc/*/environ` でその値を持つプロセスが残っていないことを確かめる。Linux だけ。macOS は ⚠️未検証として記録）
  - `process-normal`: 案内あり、終了 0、5,000 ms 未満。
  - `process-notification`: HTTP 0 回、出力なし。
  - `process-context-slow`: `/context` だけ 10 秒遅い → 本人は取得済みなので案内あり（todo・要確認なし）、5,000 ms 未満。
  - `process-unresponsive`: 接続は受けるが何も返さない → 案内なし、5,000 ms 未満。
  - `process-offline`: 閉じたポート → 案内なし。続けて 30 秒以内の 2 回目は HTTP 0 回。
  - `process-first-probe`: 判定のキャッシュが無い状態の最初の UserPromptSubmit → 判定と案内を合わせて 5,000 ms 未満。
  - `process-status-grandchild`: 状態表示の受け口が TERM を無視する孫を残す → Hook は 5,000 ms 未満で終わり、Hook の標準出力が閉じ、孫が残らない。
  - `process-exit-after-output`: 最後の出力のバイトから終了まで 300 ms 以内（keep-alive・タイマー・裏の子で待たない）。
  - `process-stop-block`: Stop の出力が 1 行の JSON。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。`claude-process.test.ts` を 5 回続けて流して 5 回とも通ること。
- [ ] **Step 5: 計測する** — `node packages/test/measure-hook.mjs` で、通常・既出あり・通知・遅延・オフラインを、1 回の予備の後に各 20 回流す。中央値・最大値・経路別の HTTP の数・子の数・終了値を記録する。初回と継続を分ける。legacy は `python3 tests/replay/run_replay.py --timing` の値を並べる。マスクが試験用であることを明記し、3E で実際のマスクで測り直すと書く（Task 13 の記録）。
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: 束ねた入口を別プロセスで起動し、時間・子・標準入出力を確かめる"`

### Task 12: legacy の基準データとの再生比較

**Files:**
- Create: `packages/test/fixtures/replay-v1.ts`（`tests/replay/scenarios/*.json` を `runHook`・`runTurnCli` で流し、基準データの記号に置き換える）
- Create: `packages/test/replay-v1.test.ts`
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（「3C の v1 の再生の結果」の表）

**Interfaces:**
- Consumes: Task 8・9。読むのは `tests/replay/scenarios/*.json`・`tests/replay/golden/*.direct.json`・`tests/replay/expectations.json`（変えない）。
- 対象は、UserPromptSubmit・Stop の手順と、legacy の `isac-memory-report` の手順（v1 のターン付き操作に置き換える）。SessionStart は状態だけを比べる。
- 比べ方は expectations.json の class ごと。
  - exact: 記号に置き換えた後の完全一致。
  - semantic: 項目ごとの射影の一致。`http` は要求の method・path・数と、本文の `session_id`・`exclude_ids`・`max_tokens`・`record_access`・`owner` の有無（値は比べない。決めること 11）。ヘッダーは比べない（食い違い 8）。`stdout` は印の有無と数・見せた ID・要確認の印。`state` は印ごとの確定の区分・`seen`・`injected`。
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
- [ ] **Step 4: 文書を足す** — replay-p03a.md に、比べた手順の数（exact・semantic・intended ごと）と、範囲外にした手順と理由の表を書く。`owner` の値と `X-Team-Id` を比べない理由も書く。`python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py` が通ること。
- [ ] **Step 5: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3C: legacy の基準データと v1 の案内・Stop・ターン付き操作を比べる"`

### Task 13: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「3C の結果」、3D・3E・3F への引き継ぎ、193〜194 行目の文の記述）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/events.md`・`interfaces/operations.md`（Astra が確定した「決めること」を写す。作り直された印の文）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/03-hook-typescript.md`（「仕様の変更」と書いた決めること 2・4・5・11・12 を、Astra が認めたものだけ写す）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（進捗の 1 行）
- 読む: `CLAUDE.md`（ディレクトリ構成に `packages/` の説明が要るかを全文で確かめる）

- [ ] **Step 1: 結果を書く**（✅検証済 か ⚠️未検証 のラベルを付ける）
  - 基準コミット、Node の版（26 と 24 系）、追加した試験の数。
  - 通信の数の表（通常・期限切れ・匿名・405・401 / 403・オフライン、初回と継続）。
  - Task 11 の計測（試験用のマスクであること）。プロセスの試験の繰り返しの回数と結果。
  - 再生比較で比べた手順の数と、範囲外にした手順。
  - 決めることの各項目の確定の内容と日付（Astra の判断）。「仕様の変更」の項目は、仕様の文書の該当の節に「仕様の変更（3C、日付）」と理由を付けて写す。
  - 「仕様の食い違い（Astra に確認）」の表の各行の結論。未解消のまま残す行は、担当の段階を書く。
  - verification-p03.md 193〜194 行目の「この印は確定済みです」「直していない」を、「操作開始時と異なる印です」（Astra #207 承認の引き継ぎ 2）に直す。
  - macOS は未検証。
- [ ] **Step 2: 後続のフェーズへの引き継ぎを書く**（下の表を verification-p03.md の各節に写す）。
- [ ] **Step 3: 変異の確認**（CLAUDE.md・docs/TEST_DESIGN_GUIDE.md「変異の確認」）。次の 11 か所を 1 つずつ壊し、関係する試験が時間切れ付きで落ちることを確かめてから戻す。
  1. `turnEnded` で組の比較を外す（`combo-stop-mismatch`・`mode-change-stop`）。
  2. `runStatusChild` でグループではなく先頭の PID にだけシグナルを送る（`status-grandchild`）。
  3. 本人のキャッシュの境界を `>=` から `>` にする（`identity-ttl`）。
  4. 互換 GET を index でも送る（`b6-index-405`・`index-405-then-post`）。
  5. `rebindable` で本人の違いも許す（`rebind-refused`・`identity-switch-cli-denied`）。
  6. `checkIssuance` の文を「この印は確定済みです」に戻す（`turn-cli-reissued-message` と Task 1 の書き換えた試験）。
  7. `afterWrite` を待たずに `commitShown` を呼ぶ（`turn-cli-commit-after-write`）。
  8. 成功しても通信失敗の記録を消さない（`offline-ttl`・`explicit-ops-ignore-offline`）。
  9. 経路の参照と予定（決めること 1）。次の 2 つを別々に壊す。
     - (a) `renewRoute` で、startup / clear のときに表全体を今の参照の 1 件に置き換える（`pending-resets-per-ref`・`identity-switch-pending-reset`・`identity-switch-back-to-a`）。
     - (b) `issue` で経路の `sessionRef` を今の参照に付け替えず、前の値を残す（`route-rebound-at-issue`・`first-unreachable-then-guidance`）。issue が経路を無条件に上書きすることが正しいのは、最後に印を発行した参照だけが Stop の対象を持つためで、(b) が生き残るなら、この前提を試験が押さえていない。
  10. `loadVerified` の本人の照合を外す（`turnops-principal`・`identity-same-key-other-principal`・`turn-cli-principal-from-cache`）。
  11. `ownerFor` で個人の鍵でも git のメールアドレスを使う（`owner-by-identity`・`my-todos-personal-key`）。

  生き残った変異は試験を足すか理由を書き、結果を PR の説明に書く。
- [ ] **Step 4: 全体の試験** — `/code-review` で指摘を確かめ、直した後に `bash tests/run_all_tests.sh --strict` を流す。SKIPPED が 0 であること。
- [ ] **Step 5: 範囲の確認** — `git fetch origin && git log --oneline origin/main..HEAD` に 3C 以外のコミットが無いこと。`git diff --stat origin/main -- .claude/hooks bin memory-service tests/replay/golden` が空。`packages/scripts/build.mjs` に差分が無い（生成物を増やしていない）。
- [ ] **Step 6: コミットして PR を作る** — 説明には、verification.md「PR または次回セッションに残す項目」の 7 項目と、変異の確認の結果を書く。

## 後続のフェーズへの引き継ぎ

| 段階 | 引き継ぐこと |
|---|---|
| 3D | Adapter の `spawnBackground("usage")` を送信役の起動にする。PostToolUse・PreCompact・SessionEnd の変換と、要約用の登録との担当の分け方 |
| 3D | 送信の前の本人の照合（`/me`）は、Task 4 の `identityStore` を使い、キャッシュに頼らず必ず呼ぶ（03-hook-typescript.md §4） |
| 3E | Adapter の `io.mask` に TypeScript のマスクを入れる。互換 GET の URL の上限（2,047 / 2,048 / 2,049 バイト）を実際のマスクで試し直す。Task 11 の計測を実際のマスクで繰り返す |
| 3F | `hook.mjs`・`turn.mjs` の生成と配布。`$ISAC_GLOBAL_DIR/bin/isac status` の標準入力の受け口と、旧 CLI の判定（決めること 6・食い違い 3）。確認記録のファイルの形と置き場（決めること 8）。Hook の登録の読み取り（`stopRegistered`・`entryPresent`）。案内の文の確定（決めること 13）。SessionStart の接続表示・更新通知と、SessionStart の `/health` を仕様どおり戻すか（決めること 12）。`probeLockSupport` の配布時の動作 |
| 3F | 経路の索引（`state/runtime/refs/`）を作るなら、Task 9 の起点の解決（`SessionState.origin`）との関係を決める（決めること 9） |
| 3F | 実機の Claude で、対話中の権限モードの切り替えと `permission_mode` の届き方を確かめ、Task 5・8 の合成の試験と分けて記録する |

## 自己点検の記録

- 受け入れ表の 3C の 9 項目、3B からの引き継ぎの 13 項目、Astra の引き継ぎ 2 件は、すべて「受け入れ表との対応」で Task に結んだ。
- 型の名前: `HandleContext.combo`・`TurnRecord.combo`（Task 1・2）と `comboId`（Task 5）、`RouteState.pendingResets`（Task 2）、`identityStore`・`resolveIdentity`・`ownerFor`（Task 4）、`TurnContext.principal`（Task 1）、`composeOutput`（Task 7）、`lockSupportFor`・`HookIo.probe`（Task 8）を、後の Task で同じ名前で使う。
- 作る順: 各 Task の Consumes は、それより前の Task だけを指す（Task 8 の probe は Task 8 の中で作る。`runTurnCli` を使う試験は Task 9 の後の Task 10 に置く）。Task 10 は製品のコードを足さないので、Step 2 で変異を入れて落ちることを確かめる。
- 「仕様の変更」と書いた決めること（2・4・5・11・12）は、Task 13 で仕様に写すときにも印を残す。仕様の食い違いの未解消の行（3・5・6・8）は Astra の判断を待つ。
- 仕様の文書は変えていない。決めることは Astra の判断の後に Task 13 で写す。

### 2 回目の点検（独立レビューの指摘を当てた後）

- 決めること 1 を「今の本人から参照を作り、経路は発行で付け替え、予定は参照ごとの表」に替えた。代わりの案（経路を最初の参照に結ぶ）の欠点を書いた。Task 2・10 の期待値、`display-reset-other-ref`、probe の 4 通り、A の古い印、最初の到達失敗、変異 9 をこの設計に合わせた。
- `ctx.session` を本人を取れないときにも作る順（Task 8）で、IF-02 の「本人照合より先に区切る」の意図を満たすことを `identity-unknown-boundary` で確かめる。
- owner（決めること 11）は、サーバーが `owner` の有無で層と予算を変えることに合わせ、個人の鍵では `user_id` を送る。`my_todos` の試験はサーバーと同じ規則のスタブで置いた。
- 本人の照合（決めること 15）は `turnops.ts` に置き、ターン付き CLI は HTTP を足さない。
- `Client.me()` の `is_shared_admin_key` と、期限ごとの Client の作り方を Task 4 の Files と手順に入れた。
- 作る順: probe を Task 8 に、`runTurnCli` を使う試験を Task 9 の後の Task 10 に移した。render を Task 7 に分けた（Task が 12 から 13 に増えた）。
