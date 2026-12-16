# Phase 3D 編集の記録・利用報告の送信・バックアップ 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 確定した利用報告を本物の送信役で送り、編集の記録を v1 の Hook で保存し、期限の来たバックアップを起動する。要約用の既存の登録と同時に動いても、各副作用を起こす担当を一つに保つ。

**Architecture:** 送信役は Hook とは別のプロセスで、Hook が標準入出力を切り離して起動する。`packages/runtime/src/turn/drain.ts` が巡回（24 時間の確定・8 日の破棄）と送信の順序を、`packages/adapters/claude/src/drain.ts` が設定・本人・通信を受け持つ。編集の記録は状態も排他も使わない独立した経路（`packages/runtime/src/edit.ts`）にする。印には「案内を標準出力に書けた」ことを残し、それが無い印は送らない。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:child_process`。依存は増やさない。

**計画の状態:** Astra のレビュー待ち。「決めること」の推奨は案で、確定していない。確定するまで実装を始めない。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [verification-p03.md「3D」と 3B・3C からの引き継ぎ](../specs/2026-12-14-agent-runtime/verification-p03.md#3d編集非同期処理再送)
- [03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)
- [03-hook-typescript.md](../specs/2026-12-14-agent-runtime/03-hook-typescript.md) §3（イベントの表・登録の重複を防ぐ）・§4（キャッシュ・時間と障害）・§5（切り戻しの 2〜4）・§9.6
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（遷移表・利用報告の規則・HTTP への変換）

## 前提

- **基準:** `origin/main` の `8271d42`（#210 のマージ。Phase 3C を含む）。
- **今あるもの:** `buildUsageRequests`（本文の組み立て）、`sweep`（1 セッションの巡回の計算）、`pruneReservations`。`sweep` を呼ぶ製品のコードはまだ無い。送信済みを表す状態も無く、再生の模型（`scenario-world.ts`）が覚えている。`HookIo.spawnBackground` は試験で記録するだけ。
- **計画の前に確かめた事実:**
  - ✅検証済: `Object.entries(matched)` は整数に見えるキーを先に並べる。`abcd1234, 12345678, 00000012, 2` の順に入れると `2, 12345678, abcd1234, 00000012` になる。記憶の ID は 16 進 8 桁なので、数字だけの ID は実際に起こる。
  - ✅検証済: 20 発言・matched 500・items 100・4 場面・8 桁の ID の本文は 777,651 バイト（Astra の追試の 777,591 とほぼ同じ）。1 発言だけなら、128 文字の ID と全 9 場面で matched 500・items 100（8 桁の ID）でも 123,381 バイト。
  - コードで確認: 本人のキャッシュと無効化の世代は（接続先・鍵の指紋・プロジェクト）の組ごと。通信失敗の記録は（接続先・鍵の指紋）ごと（`identity.ts` の `cacheFiles`）。
  - コードで確認: 無効にした本体は次の人の発言で消される（`sweepStaleBody`）。その後 `/me` に失敗すると、状態は `revoked` ではなく `absent` になる。
  - 公式文書で確認（code.claude.com/docs/en/hooks）: PostToolUse は "After a tool call succeeds"、失敗は別の `PostToolUseFailure`。同じイベントに合う Hook は並列に動く。Edit・Write の `tool_response` の形は確かめられなかった ⚠️未検証。

## 範囲と範囲外

| 範囲（3D） | 範囲外（担当） |
|---|---|
| 送信役（巡回・本人の再照合・送信・結果の反映）と起動 | `hook.mjs drain` の生成と配布、非常停止の確認、版ごとの drain、legacy と v1 の送信待ちの併存（3F） |
| 印の「案内を出せた」の記録と、送信の対象の判定 | 見せていない印での誤った停止への対処（3F） |
| PostToolUse（Edit / Write）の編集の記録 | 本物のマスク（3E。3D は試験用のマスク） |
| PreCompact・SessionEnd を受けて何もしないこと | 要約のワーカーの移植と起動の判断（Phase 5） |
| SessionStart からのバックアップと送信役の起動 | SessionStart の接続表示・更新通知・`/projects/suggest`（3F） |
| 送信・編集・要約・バックアップの再生の比較 | 古い状態ファイルの掃除、`isac status` への未送信・破棄の件数の表示（3F） |

## 決めること（Astra の判断待ち。推奨を先に書く）

1. **案内を出せたことの記録**（3B の「発行を終えていない印」、3C の「表示を確認できない印」）
   - **推奨:** `TurnRecord` に任意の項目 `shown?: true` を足す。index の案内を**標準出力に書き終えた後**に、入口が `afterWrite()` を呼んで記録する（ターン付き CLI の `afterWrite` と同じ形）。`shown` の無い印は送らない。発行の保存の途中で落ちた印、出力の直前に止めた印、書き込みに失敗した印のどれも `shown` が付かないので、2 つの引き継ぎを 1 つの項目で満たす。
   - ターン付きの find の成功・report・none を受理したときも `shown` を付ける。印を知らなければ呼べないので、案内が届いた証拠になる。`afterWrite` の排他が時間切れになった分もここで補える。
   - 巡回と Stop は今までどおり確定する（`send:"queued"`）。`shown` は送る直前に見る。確定の後に `shown` が付いた印は、次の送信の対象になる。付かないまま 8 日たてば破棄する。
   - **少なく数える側に倒れる:** 出力の後・記録の前に異常終了し、AI も操作しなかった印は、見せていても数えない。
   - **確かめたい点:** 見せていない印で Stop が誤って 1 回止まると（§9.6。3F で対処）、その理由の文で AI が印を知って操作しうる。この印は `shown` になり集計に入る。AI が実際に操作した印なので、入れてよいと考える。
2. **送信の結果の状態**
   - **推奨:** `send` の値に `"sent"`・`"rejected"` を足す。`v` は 1 のままにする（v1 の状態はまだ配っておらず、古い読み手がいないため）。反映では `updatedAt` を変えない（保管期限を延ばさないため）。送った印は 8 日の破棄まで残す（遅れた操作に `CONFLICT` を返すため）。
3. **送ってよい本人と認証情報**（3C の引き継ぎ: 再照合・401 / 403 の直後）
   - **推奨:** 次をすべて満たす印だけを送る。どれかが欠ければ保留し、照合値を書き換えない。
     1. 今の接続先・今の鍵の指紋・**その印のプロジェクト**のキャッシュが `fresh` か `expired`（`revoked`・`invalid`・`absent` は保留）
     2. 送信役がキャッシュに頼らず呼んだ `/me`（匿名なら `/health` の `auth_required:false`）の本人が、セッションの `binding.principal` と同じ
     3. その `/me` の所属が、印の `team` と同じ（`null` は所属なしとして比べる。項目が無い 3B の形だけ `binding.teamId` を使う）
     4. `binding.url` が今の接続先と同じ
   - 1 により、`/context` の 401・403 と前の報告の確定が同じ発言で重なっても、送信役は HTTP 0 回で終わる。次の人の発言で `/me` が通りキャッシュが戻るまで保留する。`absent` も保留にするのは、無効にした本体が掃除されると `absent` に見えるため。Stop（§9 決めること 5）と同じ条件になる。
   - 鍵の指紋の一致は求めない（同じ本人・所属で鍵を替えた人の分を送れるようにするため）。起点の一致も求めない（同じ本人の別プロジェクトの分も送る。legacy と同じ）。
   - `ISAC_SKIP_USAGE_SEND=1` の送信役は HTTP 0 回。作成時に禁止した印は `send:"skip"` のまま、どの送信役からも送らない。
4. **巡回の範囲**
   - **推奨:** 24 時間の確定と 8 日の破棄は、本人を問わず手元のすべてのセッションに行う（本人の確認が要るのは送信だけで、キャッシュが無効でも期限の処理は要るため）。8 日の破棄を先に見る。壊れた・未知の形式のセッションは**隔離せずに飛ばす**（`peekSession` で読む。別の版の形式を、この版の送信役が隔離しないため）。`pruneReservations` の持ち主の読み取りも同じにする。
   - 排他は 1 セッション 50 ms まで待ち、取れなければ飛ばして次へ進む。
5. **大きすぎる要求**（変換後の上限 1,000,000 バイト）
   - **推奨:** 送る前の見積もりはせず、422 を受けたら 1 発言ずつ送り直す。1 発言でも 422 なら `rejected`。サーバーの変換をこちらで写すと、サーバーを変えたときにずれるため。1 発言は上限よりずっと小さく（上の実測）、余分な要求は 1 回だけ。
   - 422 以外の失敗（401・403・404・405・413・429・5xx・時間切れ・形の違う 200）は、その回の送信を打ち切り、残りを保留する。401・403 はキャッシュも無効にする。
6. **結果の照合**
   - **推奨:** `results` を `session_id` と `turn` の組で照らす。送っていない組は無視し、結果の無い印は保留する。同じ組に accepted と rejected の両方があれば保留する。1 要求に同じ組を 2 つ入れない（後の方は次の回に残す）。
7. **送る順と量**
   - **推奨:** 古い順（今の `buildUsageRequests`）に 20 発言ずつ、送信役の期限（起動から 60 秒、1 要求 20 秒まで）の中で最後まで送る。1 回の起動で同じ印は 1 度だけ試す（422 の切り分けを除く）。legacy は新しい順に 20 件だけだが、上限で残る分が無くなるので順は結果に影響しない。
   - 送信役どうしの排他は置かない。同時に 2 つ動くと同じ要求が 2 回届きうるが、サーバーが最初の受理だけを残す。
8. **送信役を起こすとき**
   - **推奨:** 確定して送信待ちに入ったとき（3C のまま）と、SessionStart の 4 種すべて（legacy と同じ）。SessionStart では送信待ちの有無を Hook で調べない（全セッションを読むと 5 秒の予算を使うため）。送信役が調べ、対象が無ければ HTTP 0 回で終わる。SessionEnd・PreCompact・PostToolUse では起こさない。
9. **編集の記録を保存する条件**
   - **推奨:** PostToolUse で `tool_name` が `Edit` か `Write`。成功の根拠はイベント自体（失敗は別のイベント）。念のため `tool_response` が文字列、または `success:false`・`is_error:true` を含むなら保存しない。`tool_response` が無い入力は保存する（再生の台本にも無い）。
   - 自動要約の有効・無効は `ISAC_AUTO_SUMMARY`（空なら無視）→ `config.yaml` の `auto_summary_enabled` の**最初の行**。値が `1`・`true`・`yes` なら保存 0 回。要約の登録（`on-auto-summary.sh`）と同じ判定にし、二重の記録も記録漏れも出さない（legacy の `post-edit.sh` は同じキーが 2 行あると判定が割れる）。
   - 除外するファイル名は legacy と同じ。
10. **編集の記録の通信**
    - **推奨:** `POST /store` の 1 回だけ（legacy は `/health` 2 回と `/projects/suggest` を足した 4 回）。`/me` は呼ばない（手元の本人の状態を使わず、権限はサーバーが判定するため）。`revoked` と通信失敗の記録がある間は 0 回。送る直前に設定を解決し直し、変わっていれば 0 回。期限は 3 秒。401・403 ではキャッシュを無効にする。どの失敗でも再送せず、手元にも残さない。
    - マスクは**絶対パス全体に 1 回**掛け、ファイル名・拡張子・ディレクトリ・本文・見出し・分類は、すべてマスク後の値から作る（**仕様との差なし・legacy との差**: legacy はファイル名をマスクせずに送る）。マスクに失敗したら 0 回。
    - `metadata.user` は、キャッシュの本人が個人の鍵なら `user_id`、ほかは起点の git の email、無ければ `USER`、それも無ければ `unknown`（§9 決めること 11 と同じ考え方）。`metadata.team_id` はキャッシュの所属、無ければ空文字（legacy は設定ファイルの `team_id`）。
    - `metadata` が 2,048 バイトを超えるなら送らない（サーバーが 422 で断る値のため。診断に理由を残す）。
11. **バックアップの起動**
    - **推奨:** SessionStart の 4 種で、`memory_backup_enabled` が `false` でなく、`ISAC_SKIP_BACKUP` が `1` でなく、`$ISAC_GLOBAL_DIR/hooks/memory-backup.py` があるとき、`python3 <それ> --if-older-than-hours 24 --quiet` を 1 回起こす。24 時間の判定は今までどおり Python が行う。
    - legacy は `/health` が通ったときだけ起こす。3C で SessionStart を HTTP 0 回にしたので、この条件は外す（**仕様との差なし・legacy との差**）。コンテナが動いていなければ Python 側が何もしない。
    - 排他の判定や本人に関係なく起こす（印の状態を使わないため）。設定を解決できない・マスクの差し替え口が無い場合は、v1 を始めないので起こさない。
12. **破棄の記録**
    - **推奨:** 破棄が 1 件以上あった回だけ、`$ISAC_GLOBAL_DIR/logs/runtime-usage.log`（0600）に `{"at","reason":"expired","count"}` を 1 行足す。印・本人・パスは残さない。保留の件数は診断にだけ出す。表示と古いログの掃除は 3F。

## Global Constraints

- **変えないもの**: `.claude/hooks/`、`bin/`、`memory-service/`、`tests/replay/golden/`、`tests/replay/scenarios/`。単発の CLI の出力の形と、公開の save の入力（source・任意の metadata を足さない）。
- **利用者に配らない**: `packages/scripts/build.mjs` の生成物を増やさない。利用者の Hook の登録を変えない（既定は legacy）。送信役の入口は試験用に束ねる。
- **試験の隔離**: 一時ディレクトリを `HOME`・`ISAC_GLOBAL_DIR`・`ISAC_BACKUP_DIR` にする。本人の `~/.isac`・`~/.claude`・`~/.codex`・`~/.local/bin` に触れない。接続先は偽の fetch・ループバックのスタブ・試験用の Memory Service だけ。本物の `docker`・要約のワーカー・`claude` を起こさない（`PATH` の先頭に記録するだけの偽物を置く）。
- **3B・3C の決まりを保つ**: 鍵は経路 → 本人 → セッションの順。`withLocks` を入れ子にしない。通信・子の起動の前にすべての鍵を放す。期限は `lock.now` の時計、状態の時刻は `now`。
- **Hook の決まり**: どの失敗でも終了 0。標準出力は Claude に見せる文か Stop の JSON だけ。`ISAC_AUTO_SUMMARY_WORKER=1` なら、Hook も送信役も何もしない。全体で 5 秒以内、SessionEnd は 1.5 秒以内。
- **裏の子**: `detached:true`・`stdio:"ignore"`・`unref()`。鍵・本文・セッション参照を引数に入れない。起動の失敗は結果を変えない。
- **送る内容は変えない**: 確定した印の本文は、何度送り直しても同じ。分割送信・修正しての再送をしない。
- **診断・ログに残してよいもの**: 操作名・段階・理由・件数・日時だけ。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. 壊れた・未知の形式・読めないセッションが 1 つ混ざっている → 隔離も変更もせず飛ばし、ほかのセッションは送る（Task 3 `sweep-skips-unreadable`）。
2. 200 の本文が JSON でない・`results` が無い・配列でない → 1 件も送付済みにせず保留する（Task 2 `usage-response-shapes`、Task 4 `drain-malformed-200`）。
3. サーバーが受理した後、手元の排他が取れず反映できない → 次の回に同じ本文を送り、二重に数えない（Task 4 `drain-mark-locked`）。
4. 標準出力が閉じている（EPIPE）・書き込みの途中で落ちる → `shown` を付けず、Hook は終了 0（Task 1 `shown-epipe`）。
5. ファイル名に改行・引用符・絵文字・U+2028 が入る、拡張子が無い、パスの区切りをまたいで検出対象がある → 見出しは 80 コードポイント以内の 1 行で、元の値はどの項目にも出ない（Task 5 `edit-name-corpus`・`edit-mask-all-fields`）。

## 受け入れ表との対応

| 受け入れ条件・引き継ぎ | Task |
|---|---|
| 編集: 要約が有効なら 0 回、無効で成功時だけ保存、項目の照合 | 5・6 |
| 編集: 除外ファイル・失敗・再入は 0 回、応答を失っても再送しない | 5・6 |
| 要約の二つの設定元、登録順の入れ替え、`stop_hook_active`、ワーカー内 | 6・8 |
| バックアップの 24 時間境界、登録数と起動回数、SessionStart の要約起動 0 回 | 7・8 |
| B3: 4 発言の本文、混在した結果の照合、送信禁止を作成時・送信時に別々に指定 | 4 |
| B3: 報告 20 / 21、items 100 / 101、matched 500 / 501、バイト上限 | 4・9 |
| B3: 結果の欠落・順序逆転・一部拒否・422・受理後切断、受理は一意 | 4・9 |
| 3C: 本物の送信役の起動、PostToolUse・PreCompact・SessionEnd | 6・7 |
| 3C: `/me` の再照合、本人が分からなかった間の報告の保留 | 4 |
| 3C: `/context` の 401・403 と確定の重なり | 4・7 |
| 3B・3C: 発行を終えていない・表示を確認できない印 | 1 |
| 3B: 変換後の上限の 422 の切り分け | 4・9 |
| 3B: 再生の flush を本物の巡回と送付済みの状態に置き換える | 4 |
| 3B: `matched` の並び、`items` の重複 | 2 |

---

### Task 1: 案内を出せたことの記録

**Files:**
- Modify: `packages/runtime/src/turn/model.ts`・`transition.ts`・`store.ts`・`handle.ts`、`packages/adapters/claude/src/hook.ts`
- Modify: `packages/test/fixtures/hook-test-main.ts`（書き終えた後に `afterWrite` を待つ）・`scenario-world.ts`（案内の後に記録する）
- Test: `packages/test/turn-shown.test.ts`（新規）、`claude-hook.test.ts`・`claude-process.test.ts`（追加）

**Interfaces:**
- Produces:
  - `TurnRecord.shown?: true`（`isTurn` は「無い」か `true` だけを受ける。`false`・`null` は壊れた形）
  - `confirmGuidance(s: SessionState, turn: string, createdAt: string): SessionState` — 同じ発行の印に `shown` を付ける。違う・付いていれば同じオブジェクトを返す。`updatedAt` を変えない。確定済みの印にも付ける
  - `HandleResult.issued?: { sessionRef: string; turn: string; createdAt: string }`（`Effect` は変えない）
  - `recordGuidanceShown(ctx: Pick<HandleContext, "paths" | "lock" | "maxWaitMs" | "diag" | "deadline">, issued): Promise<boolean>` — セッションの鍵だけを取る
  - `runHook(...): Promise<{ stdout: string; exitCode: 0; afterWrite?: () => Promise<void> }>` — index の案内を出すときだけ `afterWrite` がある。例外を投げない

- [ ] **Step 1: 失敗する試験を書く**
  - `shown-after-write`: index の案内で、`runHook` から戻った時点では `shown` が無く、`afterWrite()` の後に `true`。`updatedAt`・`latest`・経路は変わらない
  - `shown-not-called`: `afterWrite` を呼ばなければ付かない。summary・todo だけ・Stop の block・出力なしでは `afterWrite` が無い
  - `shown-crash-stages`: 発行の予約の後・セッションの後・経路の書き込み失敗・出力の直前の設定の変更の 4 段階で、残った印に `shown` が無い
  - `shown-other-issue`: 同じ 8 桁で `createdAt` が違う印には付けない
  - `shown-after-finalize`: 先に Stop が `missing` で確定した印にも付き、状態は確定のまま
  - `shown-by-operation`: 見出しのある find・空の find・report・none の成功で付く。find の通信失敗・`CONFLICT`・`DENIED`・read では付かない
  - `shown-locked`: 別プロセスがセッションの鍵を持つと、時間切れの診断を 1 件残し、付かず、終了 0
  - `shown-epipe`（プロセス）: 読み手を先に閉じて起動すると、終了 0 で `shown` が付かない
  - `shown-shape`: `shown:false`・`null`・`"true"` は壊れた形として扱う
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`。Expected: 追加した試験が FAIL
- [ ] **Step 3: 実装する** — `applyFind`・`applyReport`・`applyNone` の成功の経路で `shown:true` を足す。入口は `process.stdout.write(out, cb)` の `cb` がエラー無しのときだけ `afterWrite` を待つ。鍵の待ちは 200 ms と呼び出しの期限の短い方
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS、skip 0
- [ ] **Step 5: コミット** — `Runtime: 案内を標準出力に書けた印に shown を残す`

### Task 2: 送信の本文・結果・Client

**Files:**
- Modify: `packages/runtime/src/turn/usage.ts`・`model.ts`・`store.ts`、`packages/client/src/client.ts`
- Test: `packages/test/turn-usage.test.ts`・`client.test.ts`（追加と期待の変更）

**Interfaces:**
- Consumes: Task 1 の `shown`
- Produces:
  - `TurnRecord.send: "none" | "queued" | "skip" | "sent" | "rejected"`
  - `buildUsageRequests` は `send === "queued"` かつ `shown === true` の印だけを扱う。`matched` は `candidates` の順に並べ、`candidates` に無いキーを後ろに足す。`items` は同じ `memory_id` の最初の 1 つだけ。1 要求に同じ（`session_id`, `turn`）を 2 つ入れない
  - `UsageRequest.refs: { sessionRef: string; turn: string; createdAt: string }[]`（`body.turns` と同じ順。送らない）
  - `type UsageResult = { turn: string; session_id: string; result: "accepted" | "rejected" }`
  - `matchUsageResults(req: UsageRequest, results: UsageResult[]): { ref: UsageRequest["refs"][number]; result: "accepted" | "rejected" | "held" }[]`
  - `applyUsageResult(s: SessionState, r: { turn: string; createdAt: string; result: "accepted" | "rejected" }): SessionState` — 同じ発行で `queued` のときだけ変える。`updatedAt` は変えない
  - `Client.reportUsage(body: { turns: UsageTurnBody[] }): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" }>` — 422 だけを `unprocessable` にし、ほかの失敗は今までどおり `IsacError`

- [ ] **Step 1: 失敗する試験を書く**
  - `usage-unshown-excluded`: `shown` の無い確定済みの 4 状態は本文に入らない
  - `usage-matched-order`: 候補 `["abcd1234","12345678","00000012"]` の順のまま並ぶ。501 件で、501 番目の候補だけが落ちる（数字だけの ID を混ぜる）
  - `usage-item-dup`・`usage-key-dup`: 重複の扱い
  - `usage-limits`: 発言 20 / 21 で要求 1 / 2、items 100 / 101・matched 500 / 501 で省略 0 / 1
  - `usage-match-results`: 逆順・欠落・知らない組・accepted と rejected の両方
  - `usage-apply-idempotent`: 2 回当てても同じ。別の発行・`skip`・`none` には当てない
  - `usage-response-shapes`: 200 で JSON でない・`results` が無い・配列でない・行の型が違う → 例外。422 → `unprocessable`。401・403・413・500・503 → 例外
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS。`shown` を足したために期待を変えた既存の試験を、PR の説明用に控える
- [ ] **Step 5: コミット** — `Runtime: 利用報告の結果の状態と、候補の順を保つ本文`

### Task 3: 手元の巡回

**Files:**
- Create: `packages/runtime/src/turn/drain.ts`
- Modify: `packages/runtime/src/turn/store.ts`（`listSessionRefs`）・`handle.ts`（`pruneReservations` の持ち主の読み取り）
- Test: `packages/test/turn-drain.test.ts`（新規）

**Interfaces:**
- Produces:
  - `listSessionRefs(p: StatePaths): string[]` — `<64 桁の 16 進>.json` だけ。ディレクトリが無ければ `[]`
  - `type DrainContext = { paths: StatePaths; now(): number; lock: HandleContext["lock"]; deadline: number; diag: LockDiag; skipUsage: boolean }`
  - `sweepSessions(ctx: DrainContext): Promise<{ finalized: number; expired: number; skipped: number }>`
  - 定数 `SWEEP_LOCK_WAIT_MS = 50`

- [ ] **Step 1: 失敗する試験を書く**
  - `sweep-boundaries`: 更新から 24 時間ちょうどは開いたまま、1 ms 後に確定。8 日の 1 ms 前は残り、ちょうどで消える。8 日を過ぎた未確定は、確定せずに消える
  - `sweep-no-extend`: 巡回・確定で印の `updatedAt` が変わらない
  - `sweep-skips-unreadable`: 壊れた JSON・`v:2`・読めないファイルを混ぜても、バイト列も場所も変わらず、`skipped` に数え、ほかは処理する
  - `sweep-locked-other`: 1 つの鍵を別プロセスが持っても、ほかのセッションを処理し、全体が 1 秒以内に終わる
  - `sweep-vs-report`: 鍵を待つ間に報告が届いた印は `reported` になり、`interrupted` で上書きしない
  - `prune-no-quarantine`: 持ち主が `v:2` のとき、予約を外さず隔離もしない
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — 鍵を取った後に `peekSession` で読み直し、`sweep` の結果が変わったときだけ `writeSession`
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Runtime: 全セッションの巡回（24 時間の確定と 8 日の破棄）`

### Task 4: 送信役

**Files:**
- Modify: `packages/runtime/src/turn/drain.ts`
- Create: `packages/adapters/claude/src/drain.ts`、`packages/test/fixtures/drain-test-main.ts`
- Modify: `packages/test/fixtures/scenario-world.ts`（`flush` を `drainUsage` に置き換え、`acked` を消す）
- Test: `packages/test/turn-drain.test.ts`・`claude-drain.test.ts`（新規）、`turns-scenarios.test.ts`

**Interfaces:**
- Consumes: Task 2 の `buildUsageRequests`・`matchUsageResults`・`applyUsageResult`・`Client.reportUsage`、Task 3 の `sweepSessions`、3C の `identityStore`・`resolveIdentity`（`force:true`）・`createTransport`・`resolveHookConfig`・`readLockSupport`
- Produces:
  - `type DrainPorts = { url: string; projectReady(projectId: string): boolean; identity(): Promise<Identity | null>; stillValid(): boolean; send(body: UsageRequest["body"]): Promise<{ kind: "ok"; results: UsageResult[] } | { kind: "unprocessable" } | { kind: "stop" }> }`
  - `drainUsage(ctx: DrainContext, ports: DrainPorts): Promise<{ finalized: number; expired: number; sent: number; rejected: number; held: number; requests: number }>`
  - `runDrain(io: DrainIo): Promise<void>`（`DrainIo` は `HookIo` のうち `env`・`fs`・`originFs`・`salt`・`now`・`clock`・`fetch`・`diag` と `appendLog(line: string): void`）
  - 定数 `DRAIN_DEADLINE_MS = 60_000`・`USAGE_REQUEST_MS = 20_000`

順序: 再入の確認 → 設定 → 排他の判定が `ok` と記録済みか（送信役は判定をしない）→ `sweepSessions` → 送信禁止なら終わり → 対象を集める → 無ければ終わり（HTTP 0 回）→ 通信失敗の記録があれば終わり → `/me` → 本人・所属で絞る → 20 発言ずつ送る。各要求の直前に `stillValid()` と、8 日の期限を見直す。結果は 1 セッションずつ鍵を取って反映する。最後に `pruneReservations`。

- [ ] **Step 1: 失敗する試験を書く**（HTTP の回数と順を必ず数える）
  - `drain-usage-batch`: 例 `usage-batch` の 4 発言が `/me` 1 回と POST 1 回で届き、本文が例と同じ。4 件とも `sent`
  - `drain-mixed-results`: accepted・rejected・欠落・逆順を混ぜ、印ごとに `sent`・`rejected`・`queued`。次の回は欠落した 1 件だけを、同じ本文で送る
  - `drain-skip-matrix`: 作成時の禁止 × 送信時の禁止の 4 通り。作成時だけの印は、別プロジェクトの送信役からも送らない。送信時の禁止では巡回だけ行い HTTP 0 回で、解除すると届く
  - `drain-identity-mismatch`: 本人が違う・所属が違う（`t1` → `t2`、`null` → `t1`、`t1` → `null`）・接続先が違う → `/usage/report` 0 回、状態も照合値も変わらない
  - `drain-key-rotated`: 同じ本人・所属で鍵だけが違う → 送る
  - `drain-revoked-no-http`: キャッシュが `revoked`・`invalid`・`absent` のそれぞれで HTTP 0 回。次の人の発言で `/me` が通ると届く
  - `drain-other-project-revoked`: 別プロジェクトの印は、そのプロジェクトのキャッシュが無効なら保留し、ほかは送る
  - `drain-offline`: 通信失敗の記録がある 30 秒は 0 回。`/me` の接続失敗で記録する
  - `drain-me-auth`・`drain-post-auth`: `/me`・POST の 401・403 でキャッシュを無効にし、以後 0 回、印は `queued`
  - `drain-422-split`: 3 件のうち 1 件だけが単独でも 422 → POST は 4 回、2 件 `sent`・1 件 `rejected`。切り分けの途中の 500 で打ち切り、残りは `queued`
  - `drain-stop-codes`: 404・405・413・429・500・503・時間切れ・3xx → POST 1 回で終わり、全件 `queued`
  - `drain-malformed-200`: Review Focus 2 の 3 種で全件 `queued`
  - `drain-lost-response`: 受理の後に接続を切る → 次の回に同じバイト列を送り、スタブの受理は 1 件
  - `drain-mark-locked`: 受理の後に別プロセスが鍵を持つ → `queued` のまま。次の回で `sent`、受理は 1 件
  - `drain-concurrent`: 送信役 2 つを同時に起動しても、受理は印ごとに 1 件
  - `drain-config-changed`: `/me` の後に接続先・鍵・プロジェクトを変える → POST 0 回
  - `drain-expire-before-send`: 起動の後、POST の前に 8 日に達した印を送らない
  - `drain-nothing`: 対象が無ければ HTTP 0 回。`shown` の無い印だけでも 0 回
  - `drain-expired-log`: 破棄 2 件で 1 行、0 件で 0 行。ログと診断に印・本人・パス・鍵・URL が無い
  - `drain-worker`・`drain-lock-unsupported`: 状態も HTTP も変わらない
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: `scenario-world.ts` を置き換える** — `flush` は本物の `drainUsage` を呼び、受理の数は受け手、送付済みは状態の `send` で数える。例 `turns.json` の期待は変えない
- [ ] **Step 5: 通ることを確かめる** — Run: `cd packages && npm test`。Expected: 全件 PASS、skip 0
- [ ] **Step 6: コミット** — `Adapter: 利用報告の送信役（本人の再照合・422 の切り分け・結果の反映）`

### Task 5: 編集の記録の組み立て

**Files:**
- Create: `packages/runtime/src/edit.ts`
- Modify: `packages/client/src/client.ts`
- Test: `packages/test/edit-record.test.ts`（新規）、`client.test.ts`

**Interfaces:**
- Produces:
  - `isExcludedFile(filename: string): boolean`
  - `type EditStoreBody = { content: string; headline: string; type: "work"; importance: 0.3; scope: "project"; scope_id: string; category: string; tags: string[]; scenes: ["build"]; source: "hook:post-edit"; session_id: string; metadata: { file: string; filename: string; extension: string; directory: string; action: "edit"; user: string; team_id: string } }`
  - `buildEditRecord(i: { maskedPath: string; projectId: string; sessionId: string; user: string; teamId: string | null }): EditStoreBody | null`（`metadata` が 2,048 バイトを超えれば `null`）
  - `Client.storeEdit(body: EditStoreBody): Promise<StoreResult>`（`store` の入力は変えない）

- [ ] **Step 1: 失敗する試験を書く**
  - `edit-legacy-parity`: 下の一覧を、本物の `.claude/hooks/post-edit.sh`（一時 HOME・ループバックのスタブ）と `buildEditRecord` の両方に通し、`POST /store` の本文が全項目で一致する。拡張子は `py js ts tsx jsx vue go rs rb java kt kts swift php sql css scss sass less html htm md yaml yml json sh c h cpp hpp cc cxx` と `Dockerfile`・拡張子なし・知らない拡張子。ディレクトリは分類の `case` の各行と、2 行に当たるもの（先の行が勝つ）
  - `edit-name-corpus`: 空白・引用符・波括弧・改行・タブ・U+0085・U+2028・U+2029・絵文字。見出しが 80 コードポイントちょうど・81（先頭を削って `…`）。改行を含む名前は、シェルの `$(…)` が末尾の改行を落とす差があれば、差として一覧に書く
  - `edit-excluded`: `.env`・`.env.local`・`a.pem`・`a.key`・`credentials.json`・`secrets.yaml`・`my-secret.txt`・`aws_credential_x` は除外。`.environment`・`key.ts`・`monkey` は除外しない
  - `edit-mask-all-fields`: 検出対象がディレクトリ・ファイル名・拡張子・区切りをまたぐ位置にあるとき、本文の JSON 全体に元の値が無い
  - `edit-metadata-limit`: 2,048 バイトちょうどは送り、2,049 は `null`（日本語のパスで数える）
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — 分類とタグは `post-edit.sh` の `case` の順をそのまま表にする
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Runtime: 編集の記録の組み立て（legacy の post-edit と同じ分類）`

### Task 6: PostToolUse・PreCompact・SessionEnd

**Files:**
- Modify: `packages/adapters/claude/src/input.ts`・`config.ts`・`hook.ts`
- Create: `packages/adapters/claude/src/edit.ts`
- Test: `packages/test/claude-input.test.ts`・`claude-edit.test.ts`（新規）・`claude-process.test.ts`

**Interfaces:**
- Consumes: Task 5 の `isExcludedFile`・`buildEditRecord`・`Client.storeEdit`
- Produces:
  - `parseHookInput` が 3 つのイベントを返す: `{ kind: "file_changed", tool, path }`・`{ kind: "context_compacting" }`・`{ kind: "session_ended" }`。`Edit`・`Write` 以外と失敗の応答は `skip:"unsupported-event"`、パスが空・文字列でない・対になっていないサロゲートは `skip:"invalid-input"`
  - `HookConfig.autoSummary: boolean`・`HookConfig.backupEnabled: boolean`
  - `recordEdit(io: HookIo, cfg: HookConfig, event: EventV1, deadline: number): Promise<void>`
  - 定数 `EDIT_STORE_MS = 3_000`

- [ ] **Step 1: 失敗する試験を書く**
  - `edit-once`: 成功で HTTP は `POST /store` の 1 回だけ、出力なし、`state/runtime/` のどのファイルも増えず変わらない（塩の作成を除く）
  - `edit-auto-summary`: 環境変数（`1`・`true`・`yes`・`0`・空・`TRUE`）× 設定（`true`・`false`・無し・2 行）で、保存の有無が、本物の `on-auto-summary.sh stop` がワーカーを起こすかどうかのちょうど逆になる
  - `edit-not-applied`: 失敗の応答 3 種・`Read`・`MultiEdit`・除外ファイル・ワーカー内 → HTTP 0 回
  - `edit-no-retry`: 受理後の切断・500・時間切れ・422 → 1 回だけ。次の編集・送信役・SessionStart でも前の分を送らない
  - `edit-held`: `revoked`・通信失敗の記録 → 0 回。401・403 → 1 回で無効にする
  - `edit-mask-failure`: マスクの例外 → 0 回。診断に元の値が無い
  - `edit-config-changed`: マスクの間に接続先・鍵・プロジェクトが変わる → 0 回
  - `edit-user-team`: 個人の鍵・匿名・共有の管理者キー・キャッシュなしで、決めること 10 の値
  - `compact-end-noop`: PreCompact・SessionEnd は、要約の有効・無効に関わらず、出力・HTTP・起動・状態の変更が 0。プロセスの起動から終了まで 1.5 秒以内
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — 編集と PreCompact・SessionEnd は、排他の確認と `handle` より前に分ける（状態を使わないため）
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Adapter: 編集の記録を保存し、PreCompact・SessionEnd では何もしない`

### Task 7: 裏の起動（送信役とバックアップ）

**Files:**
- Create: `packages/adapters/claude/src/spawn.ts`
- Modify: `packages/adapters/claude/src/hook.ts`、`packages/test/fixtures/hook-test-io.ts`
- Test: `packages/test/claude-spawn.test.ts`（新規）・`claude-hook.test.ts`・`claude-process.test.ts`

**Interfaces:**
- Consumes: Task 4 の `drain-test-main.ts`、Task 6 の `HookConfig.backupEnabled`
- Produces:
  - `HookIo.spawnBackground(kind: "usage" | "backup"): void`
  - `backgroundCommand(kind, o: { execPath: string; drainEntry: string; globalDir: string }): { file: string; args: string[] }` — usage は `[drainEntry, "drain"]`、backup は `python3` と `[<globalDir>/hooks/memory-backup.py, "--if-older-than-hours", "24", "--quiet"]`
  - `spawnDetached(cmd: { file: string; args: string[] }, o: { env: NodeJS.ProcessEnv; cwd: string }): void`（`cwd` は `globalDir`。`error` を受けて捨てる）

- [ ] **Step 1: 失敗する試験を書く**
  - `start-spawns`: startup・resume・clear・compact のそれぞれで usage 1 回。バックアップは Python のファイルがあるときだけ 1 回。本人のキャッシュが無くても同じ。要約は 0 回
  - `start-backup-conditions`: `memory_backup_enabled: false`・`ISAC_SKIP_BACKUP=1`・ファイルなし → 0 回
  - `start-skip-none`: ワーカー内・設定の誤り・マスクなし → どちらも 0 回
  - `start-lock-unsupported`: 排他が使えない → バックアップ 1 回、usage 0 回
  - `spawn-detached`（プロセス）: 子が 3 秒動いても Hook の終了が待たされず、子の標準入出力が Hook のものでない。子の引数に鍵・URL・参照・発言が無い。終わりに子が残っていない
  - `spawn-missing-binary`: 起動先が無くても終了 0・標準出力は同じ
  - `context-auth-then-drain`: 前の報告を確定する発言で `/context` が 401（と 403）。起動は 1 回、起きた送信役の HTTP は 0 回、印は `queued`。次の発言で `/me` が通ると届く。確定の順を変えた `/me` の 401 では起動 0 回
  - `backup-24h`: 本物の `memory-backup.py` を偽の `docker` で流す。最後の写しから 24 時間未満は `docker` 0 回、超えたら呼ばれる。ちょうど 24 時間は、`time.time` を固定した Python の中で「取る」と確かめる。写しの置き場は一時ディレクトリ
- [ ] **Step 2: 落ちることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 3: 実装する** — バックアップは設定を解決した直後、usage は排他の確認の後に起こす
- [ ] **Step 4: 通ることを確かめる** — Run: `cd packages && npm test`
- [ ] **Step 5: コミット** — `Adapter: 送信役とバックアップを裏で起動する`

### Task 8: 要約の登録との同時実行と、再生の比較

**Files:**
- Modify: `packages/test/fixtures/replay-v1.ts`・`replay-v1-adapt.ts`、`packages/test/replay-v1.test.ts`
- Create: `packages/test/claude-registrations.test.ts`

**Interfaces:**
- Consumes: Task 4〜7 のすべて。本物の `.claude/hooks/on-auto-summary.sh` と、引数を記録するだけの偽のワーカー

- [ ] **Step 1: 同時実行の試験を書く** — v1 の Hook（束ねた入口）と `on-auto-summary.sh` を、v1 が先・要約が先・並列の 3 通りで動かし、登録の数と実際の起動の数を別に数える
  - `reg-stop`: 報告なし・報告済み・`stop_hook_active:true`・要約無効の各場合で、ワーカーの起動が 1・1・0・0 回。v1 の block と確定は 3 通りで同じ。v1 からのワーカーの起動は 0 回
  - `reg-compact-end`: PreCompact・SessionEnd でワーカー 1 回ずつ、v1 の起動 0 回
  - `reg-start`: SessionStart でワーカー 0 回、usage 1 回、バックアップ 1 回
  - `reg-edit`: 要約が有効なら保存 0 回、無効なら 1 回（ワーカーの起動は PostToolUse では常に 0 回）
  - `reg-worker`: ワーカー内では全イベントで起動・保存・送信 0 回
- [ ] **Step 2: 再生の範囲を広げる** — `OUT_OF_SCOPE` から理由が「3D」の行（`summary-and-edit` の 19、送信の 6）をすべて外し、SessionStart の `spawns` も比べる。残る理由は 3F だけ
  - 起動の対応: `memory-report-send.sh` ↔ 送信役、`memory-backup.py` は引数まで同じ
  - 送信の手順は、`turns` を（`session_id`, `turn`）で並べて照らす。`/me`・`/health` の追加は本人の再照合として別に数える
  - 台本の編集の手順（R210 ほか）は `/store` の本文の全項目を照らす。`/health`・`/projects/suggest` が無いことは「通信削減」の差
  - 見つかった差は、承認されるまで `ACCEPTED_DIFFS` に入れず、`replay-p03a.md` に表で書いて Astra に確認する
- [ ] **Step 3: 通ることを確かめる** — Run: `cd packages && npm test`。比較が効いていることを、送信役の起動を 2 回にする・`importance` を 0.4 にする変異で確かめて戻す
- [ ] **Step 4: コミット** — `テスト: 要約の登録との同時実行と、送信・編集・バックアップの再生の比較`

### Task 9: 本物の Memory Service での確認

**Files:**
- Create: `tests/test_agent_drain.py`（`tests/test_agent_roundtrip.py` と同じく、認証ありの試験用の Memory Service とビルド済みの packages を使う）
- Modify: `tests/run_all_tests.sh`（`test_agent_roundtrip.py` を流す行に足す）

- [ ] **Step 1: 試験を書く** — 試験の中で送信役と Hook の試験用の入口を esbuild で一時ディレクトリに束ね、別プロセスで起動する（一時 HOME、試験で作ったユーザーの鍵）
  - `test_drain_usage_batch`: 4 発言が `GET /usage/daily` に入り、2 回起動しても増えない
  - `test_drain_oversized`: 4 場面・matched 500・items 100・20 発言。まとめた要求は 422、1 発言ずつで 20 件とも受理される（要求は 1 + 20 回）
  - `test_drain_team_changed`: 報告の確定の後に利用者の所属を変えると送らず、戻すと届く
  - `test_edit_store`: 編集の記録が受理され、`source`・`session_id`・`scenes`・分類・タグが読める。応答の `warnings` が空
- [ ] **Step 2: 流す** — Run: `bash tests/run_all_tests.sh --pytest-only --strict`。Expected: 全件 PASS、SKIPPED 0。先に、送信役の `/me` の照合を外す変異で `test_drain_team_changed` が落ちることを確かめて戻す
- [ ] **Step 3: コミット** — `テスト: 送信役と編集の記録を本物の Memory Service で確かめる`

### Task 10: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/` の `verification-p03.md`（「3D の結果」と 3E・3F への引き継ぎ）・`interfaces/events.md`（`shown`・`send` の値・結果の照合・保留の条件）・`03-hook-typescript.md`（§3・§4 の差、§9.6 の更新、確定した決めること）・`replay-p03a.md`（比較の範囲と差）・`README.md`（進捗の 1 行）
- 読む: `CLAUDE.md`・`docs/TEST_DESIGN_GUIDE.md`（全文。直す所があれば直す）

- [ ] **Step 1: 結果を書く** — ✅検証済・⚠️未検証 を付ける。Node 26 と 24.0.0、HTTP の回数の表、`afterWrite` を足した後の Hook の時間の再計測（`measure-hook.mjs`）、macOS は未検証
- [ ] **Step 2: 変異の確認** — 1 か所ずつ壊し、関係する試験が落ちることを確かめて戻す
  1. `buildUsageRequests` の `shown` の条件を外す（`usage-unshown-excluded`・`drain-nothing`）
  2. 標準出力に書く前に `shown` を付ける（`shown-after-write`・`shown-epipe`）
  3. 送信役の `/me` をキャッシュで済ませる（`drain-identity-mismatch`）
  4. `absent` を送ってよい状態にする（`drain-revoked-no-http`）
  5. 印の `team` の代わりに `binding.teamId` を使う（`drain-identity-mismatch`）
  6. 結果の欠落を受理とみなす（`drain-mixed-results`）
  7. 422 で全件を `rejected` にする（`drain-422-split`）
  8. 反映で `updatedAt` を進める（`sweep-no-extend`・`usage-apply-idempotent`）
  9. 巡回で 24 時間の `>` を `>=` にする・8 日より先に確定する（`sweep-boundaries`）
  10. 巡回で `readSession` を使う（`sweep-skips-unreadable`）
  11. ファイル名をマスク前の値から作る（`edit-mask-all-fields`）
  12. `WRITE_UNKNOWN` で 1 回やり直す（`edit-no-retry`）
  13. `stop_hook_active` を v1 の停止の判定に使う（`reg-stop`）
  14. 子の標準出力を引き継ぐ・`unref` を外す（`spawn-detached`）
- [ ] **Step 3: 全体の試験** — `/code-review` の指摘を確かめて直した後に `bash tests/run_all_tests.sh --strict`。SKIPPED 0
- [ ] **Step 4: 範囲の確認** — `git diff --stat origin/main -- .claude/hooks bin memory-service tests/replay/golden tests/replay/scenarios packages/scripts/build.mjs` が空。`git log --oneline origin/main..HEAD` が 3D のコミットだけ
- [ ] **Step 5: PR を作る** — 変異の結果、期待を変えた既存の試験と理由、legacy との差を説明に書く

## 後続のフェーズへの引き継ぎ

| 先 | 内容 |
|---|---|
| 3E | 編集の記録のマスクを本物にし、ファイル名だけに当たる検出対象（パス全体では当たらないもの）が無いことを確かめる |
| 3F | `hook.mjs drain` の生成・配布と、版ごとの drain。非常停止の確認を、巡回・`/me`・各 POST・編集の保存・裏の起動の直前に足す |
| 3F | 見せていない印（`shown` の無い印）での Stop を止めないこと。`shown` を Stop の条件に使えるかを検討する |
| 3F | `isac status` に未送信・保留・破棄の件数を出す。`runtime-usage.log` の掃除。印の無くなったセッションのファイルの掃除 |
| 3F | 実際の Claude で、Edit・Write の `tool_response` の形と、標準出力を書いた後の記録にかかる時間を確かめる |

## 自己点検の記録

- 仕様の照合: 受け入れ表 3D の 3 項目、3C からの引き継ぎ 4 項目、3B からの引き継ぎ 4 項目を「受け入れ表との対応」で Task に結んだ。
- 仕様に無い決定: 「決めること」の 12 項目。legacy との差は 9・10・11 に書いた。
- 型の照合: `shown`（Task 1）→ `buildUsageRequests`（Task 2）→ `drainUsage`（Task 4）、`refs`（Task 2）→ 結果の反映（Task 4）、`HookConfig` の追加（Task 6）→ バックアップ（Task 7）。
