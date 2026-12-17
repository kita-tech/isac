# Phase 3F 配布と限定試行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** v1（TypeScript の Adapter と Runtime）を版を固定して手元に配布し、明示した会話だけで試し、切戻しと非常停止ができることを確かめる。既定は legacy のまま。

**Architecture:** ビルドした生成物を内容のハッシュで名前を付けて `$ISAC_GLOBAL_DIR/runtime/<hash>/` に置き、会話ごとに経路（legacy / v1）と版を開始時に固定する。Bash の小さな入口が経路・非常停止・Node の有無を見て、v1 の会話だけを配布版に渡す。

**Tech Stack:** TypeScript（Node 24、`node:sqlite`、esbuild）、Bash 3.2 互換の入口、`node:test`、Bash の結合テスト。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/` の `03-runtime.md`（3F）、`03-hook-typescript.md`（§3〜§6、§9〜§11）、`interfaces/operations.md`、`interfaces/events.md`、`verification-p03.md`（3F）。実行者は両方を読む。

## 前提

基準のコミット: `36eb84e`（3E を取り込んだ `main`）。

今あるもの（コードで確認。どれも試験だけが使い、`bin/` と `.claude/hooks/` からは呼ばれない）:

- `packages/adapters/claude/src/`: `runHook(name, io: HookIo)`、`capabilitiesFor()`・`TrialRecord`（記録は差し込みで受け取る）、`runDrain()`、`nodeProbe()`、`createTransport()`
- `packages/cli/src/turn.ts`: `runTurnCli(argv, io)`
- `packages/runtime/src/turn/`: 状態は `$ISAC_GLOBAL_DIR/state/runtime/v1/{sessions,routes,principals,locks,quarantine,secret,origins}`
- `packages/runtime/src/mask.ts`: `createMask(definitionPath)`。定義は `.claude/hooks/sensitive-patterns.json`
- `packages/scripts/build.mjs` は `dist/cli.mjs` と `dist/init.mjs` だけを作る。`buildhash.ts` の対象に `sensitive-patterns.json` は無い

まだ無いもの（`grep` で 0 件）: 配布用の入口（`hook.mjs`・`turn.mjs`）、経路の固定と版の固定、`isac-dispatch`、`--session` の転送、`ISAC_RUNTIME`、`v1-control`、状態表示の受け口、`HookIo` の製品の実装（試験の `createTestHookIo` だけ）、鍵の保持者のスクリプトの製品版（`test/fixtures/lock-holder.mjs` だけ）。

3A の実機で確かめた事実（✅検証済。Claude Code 2.1.346）: 信頼していないプロジェクトの `permissions.allow` は効かない。`acceptEdits` で `isac-memory-report` だけを許可すると `isac-curl` の読み取りは拒否される。`auto` は通る。`permission_mode` は UserPromptSubmit と Stop の入力にあり、SessionStart・SessionEnd には無い。

## 実装を始める前の判断（人が決める）

推奨で実装を進められる形にしてある。違う判断をするときは、影響する Task を直してから着手する。

**採用（2026-12-17）**: ユーザーが D1〜D16 の推奨案をすべて採用した。表の「推奨」の列が、この実装で採る判断。全 15 Task を順に実装し、最初は Task 1・2。

| # | 判断 | 推奨 | 影響・選ばない場合 |
|---|---|---|---|
| D1 | 案内に書くコマンドの形 | 試行で pipe と heredoc の両方を操作ごとに測り、承認なしで通る形を操作ごとに記録する。両方通れば pipe と `isac`（PATH）。 | 4 操作のどれか 1 つでも通る形が無い環境は summary のまま。絶対パスにすると `~/.local/bin` の有無に依らないが、許可の規則が PC ごとに変わる |
| D2 | Hook から見えない試行条件（対話／非対話、設定の出どころ、管理設定） | 人が起動時に `ISAC_V1_TRIAL_PROFILE=<名前>` を付け、確認記録の 1 件を指す。指定が無ければ未確認。 | 同じ名前を別の起動の仕方で使うと確認済みと誤る（試行の参加者の範囲に限る）。指定を使わないと、観測できない条件が常に「不明」になり v1 は一度も有効にならない |
| D3 | 古い印で Stop が止める | 「案内を出せた（`shown`）か find した印」で、発言の世代が今と同じものだけ止める | `shown` を残せなかった発言は催促しない（送らない側に倒れる） |
| D4 | 読めない新しい形式の状態 | 移動も上書きもせず、その会話の v1 の処理をしない | 古い版に固定された会話は、新しい形式が混じると v1 の機能が止まる。今の実装（隔離して作り直す）のままだと仕様の「未知の形式では送らない」に反する |
| D5 | `~/.local/bin/isac` の張り替え | v1 の版を 1 つでも置いたときだけ `$ISAC_GLOBAL_DIR/bin/isac` に向ける | ビルドしない人には何も変わらない。常に張り替えると全員の `isac` が 1 段増える |
| D6 | 再開しうる会話の版を残す期間 | 経路の記録の最終更新（v1 のイベントのたびに更新時刻を進める）から 30 日 | 30 日は Claude Code の会話記録の保存期間の既定に合わせた値（⚠️未検証）。短いと再開した会話が v1 を使えなくなる |
| D7 | Node の無い PC の期限切れ（8 日以上）の扱い | 消さずに残し、`isac status` に件数を出す。削除は鍵を取って読み直せる Node の送信役だけが行う | Node を外した PC には、本文を含まない状態と参照中の版が残り続ける。Bash で消すと SQLite の鍵を取れず、使用中の状態を消しうる |
| D8 | 応答の本文の大きさの上限 | 1 MiB を超えたら `INVALID_RESPONSE`（⚠️実際の `/context` の最大は未測定。Task 14 で測る） | 上限なしのままだと、壊れた中継で期限までメモリを使う |
| D9 | v1 の SessionStart の表示 | 接続の 1 行と、手元の版の確認の控えからの更新の知らせを出す。`/projects/suggest` は出さない | suggest は試行中だけ旧経路との差として残る。足すと HTTP が 1 回増える |
| D10 | 診断と復旧の入口 | `isac runtime status` と `isac runtime recover …` を足す（許可の一覧には入れない） | 公開コマンドが 1 つ増える。足さないと、人が版のパスを調べて `node …/hook.mjs` を打つ |
| D11 | 3E の検索結果の差の許容幅（未決） | 3F の試行は試験用の受け口に送るので進める。既定を変える前（Phase 6）に決める | 今決めるなら Task 15 の前に条件を足す |
| D12 | macOS（Bash 3.2・鍵・プロセスの後始末） | macOS の PC を持つ人が Task 14・15 を同じ手順で流す | 担当がいなければ「未実施」と記録し、macOS は試行の対象外 |
| D13 | 権限の配布 | `isac init` の許可は変えない。試行専用のディレクトリの設定にだけ書く | 配ると、確かめていない環境の全員に `isac memory` の実行を許可する |
| D14 | 信頼の操作と対話の試行 | 人が行う（AI は行わない） | 担当がいなければ対話の 2 環境は未実施 |
| D15 | 発言の世代を記録できないときの限界 | 前の記録を退避してから新しい記録を書く（Task 1）。退避もできない場合（読み取り専用の置き場など）に、復旧後の Stop が前の印で 1 回止まることは受け入れる | 受け入れないなら、会話の記録（transcript）と照らす方式（⚠️未検証）を Task 1 の前に設計する |
| D16 | 経路の共通スクリプトが無い・読めないときの legacy | 未導入と確認でき、かつ `ISAC_RUNTIME` が未指定か `legacy` のときだけ legacy を続け、それ以外は送らずに終わる（Task 5） | 共通スクリプトが壊れた PC では、legacy の会話の記憶も `isac update` まで止まる。legacy に流し続けると、固定済みの v1 の会話が非常停止を通り抜ける |

## Global Constraints

- 既定は legacy。`ISAC_RUNTIME` は `legacy`（既定）か `v1`。知らない値は legacy にしてフックのログに 1 行残す。例外（提案）: 経路の共通スクリプトが無い・読めないときは、知らない値を legacy に流さない（Task 5・D16）
- v1 の印の案内は、`ISAC_V1_TURN_CLI=1`・確認記録・配布版・CLI の入口がすべてそろう前に出さない
- Node の無い PC・Node 23 以下で、legacy と素の `isac init` は今と同じに動く。v1 の Hook は終了 0
- Hook は 5 秒以内（`HOOK_DEADLINE_MS = 4_500`）。SessionEnd は 1.5 秒
- `install`・`update` は依存を入れない（`npm` を動かさない）
- Bash は Bash 3.2 で動く書き方（連想配列・`mapfile`・`${v,,}` を使わない）。`sha256sum` が無ければ `shasum -a 256`
- 状態・経路・索引のファイルは 0600、ディレクトリは 0700。同じディレクトリの一時ファイルから置き換える
- 本文・発言・API キーを、引数・ログ・診断・経路の記録・印のファイルに残さない
- 配布版は実行時に ISAC のソースのスクリプトと定義を読まない
- 鍵（lock）のファイルと本人の無効化の世代のファイルは消さない
- 終了値は `interfaces/operations.md` のとおり（0 / 2 `INVALID_INPUT`・`CONFIG`・`UNSUPPORTED` / 3 / 4 / 5）。Hook は常に 0
- `session_id` は `^[A-Za-z0-9_-]{1,128}$`。`sessionRef`・版・起点は 64 桁の小文字 16 進
- テストは一時の `HOME`・`ISAC_GLOBAL_DIR`・`ISAC_LOCAL_BIN_DIR` で流し、実際の接続先へ送らない（`tests/_isolate.sh`）
- Memory Service は変えない。新しい npm の依存を足さない

TypeScript のテスト 1 本の流し方（以下 `T <名前>`）:

```bash
cd packages && npm run build && npx esbuild test/<名前>.test.ts --bundle --platform=node --format=esm --outdir=dist-test --loader:.md=text --out-extension:.js=.mjs --log-level=warning && node --test dist-test/<名前>.test.mjs
```

Bash の新しいテストは `tests/test_runtime_dist.sh`（Task 3 で作り、`tests/run_all_tests.sh` の通常の実行と `--cli-only` に足す。`ensure_packages_built` を通す）。以下 `R` = `bash tests/test_runtime_dist.sh`。このテストは全体を、空白・日本語・`'` を含む `HOME`（`<一時>/家 'の' 中`）で流す。

Task 1〜13 の最後は「変異の確認（1 か所ずつ壊して、挙げたテストが落ちることを時間切れ付きで確かめて戻す）→ コミット」。

## Review Focus

1. **v1 の試行中のプロジェクトと、ほかの legacy のプロジェクトを同じ PC で並行して使う** — legacy の出力・通信・状態は 1 バイトも変わらないこと（Task 5）
2. **会話の実行中に `isac update` を 2 回流す** — 使用中の版が消えず、置き途中の版が読まれないこと（Task 4・12）
3. **`HOME`・`ISAC_GLOBAL_DIR` に空白・日本語・`'` がある** — 配置・経路・転送・掃除が別の場所を触らないこと（Task 4・5・7・12）
4. **状態の置き場が書けない・ディスクが一杯** — 発言を止めず、何も送らず、Stop で繰り返し止めないこと（Task 1・6）
5. **サブディレクトリから起動して再開・`/clear`・別の worktree で同じ `session_id`** — 同じ起点は同じ版に届き、別の起点は元の状態を使わないこと（Task 5・7）

## 範囲と範囲外

| 範囲 | 範囲外 |
|---|---|
| 配布・版の固定・経路の固定・旧経路との共存 | 既定を v1 にする判断（Phase 6） |
| 配布版のマスク・Hook・ターン付き CLI・送信役 | 自動要約とバックアップの置き換え |
| Stop の残課題・診断と復旧・状態表示・非常停止・切戻し・掃除 | Codex の Hook（Phase 4） |
| 権限の確認・性能の測定・限定試行 | `isac init` の許可の追加、Memory Service の変更 |
| | legacy の `post-edit.sh`・単発 CLI のパスのマスク（3E の残る限界） |

## ファイルの構成

| ファイル | 役割 |
|---|---|
| `packages/runtime/src/turn/boundary.ts`（新） | 発言の世代と表示のリセットの記録 |
| `packages/runtime/src/turn/control.ts`（新） | 非常停止の制御ファイルを読む |
| `packages/runtime/src/turn/marker.ts`（新） | 未送信・実行中の目印（Bash が読む形） |
| `packages/adapters/claude/entry/hook.mjs`（新） | Node の版を見てから本体を読む短い入口（手書き。束ねない） |
| `packages/adapters/claude/src/main.ts`（新） | 配布版の入口の本体（`claude <Event>`・`drain [--sweep-only]`・`--self-test`・`diagnose`・`recover`） |
| `packages/adapters/claude/src/io.ts`（新） | `HookIo` の製品の実装 |
| `packages/adapters/claude/src/trial-file.ts`（新） | 確認記録を読み、今の条件に合う組を選ぶ |
| `packages/adapters/claude/src/lock-holder.ts`（新） | 鍵の判定の相手のプロセス |
| `packages/cli/src/turn-main.ts`（新） | 配布版の `turn.mjs` の入口 |
| `packages/cli/src/check-dist.ts`（新） | 生成物が今のソースと合うか |
| `packages/cli/src/manifest.ts`（新） | manifest の形・作成・照合 |
| `.claude/hooks/_runtime_route.sh`（新） | 経路・非常停止・版の Bash の共通関数 |
| `bin/isac-dispatch`（新） | 配布される `isac` の入口 |
| `bin/isac` | 版の配置・掃除・`--session` の転送・状態表示の受け口・`runtime` サブコマンド |
| `.claude/hooks/on-*.sh`・`post-edit.sh` | 先頭で経路を見る |
| `tests/test_runtime_dist.sh`（新） | 配布・経路・転送・非常停止・掃除の結合テスト |
| `scripts/trial-p03f/`（新） | 配布版を使う実機試験の道具（`trial-p03a/` を元にする） |

## 依存順

番号順に実装する。1・2 は今の試験用の入口だけで完結し、先に取り込める。3 → 4 → 5 は配置と経路で、5 の試験は版の中身を偽の `hook.mjs`（呼ばれたパスを記録するだけ）にする。6 が本物の入口、7 が転送。8・9 は 6 の後ならどの順でもよい。10 → 11 → 12 は順に（停止の確認が先にないと、切戻しと掃除の停止中の試験が書けない）。13 → 14 → 15 は全部の後。

## 共有の型と形式

Task をまたぐ約束。以降の Interfaces はここを指す。

```ts
// turn/control.ts
export type ControlState =
  | { kind: "on"; generation: string }  // "initial" か 32 桁の小文字 16 進
  | { kind: "stopped"; reason: "off" | "missing" | "invalid" | "unreadable" };
export function readControl(globalDir: string): ControlState;          // <globalDir>/state/runtime/v1-control
export function controlAllows(globalDir: string, generation: string): boolean;

// turn/boundary.ts  <root>/boundaries/<routeIndex>-<originHash>.json
export type BoundaryRecord = { v: 1; promptGen: string; resetGen: string | null; at: string };
export type BoundaryKind = "user_message" | "startup" | "clear" | "compact";

```

目印（`turn/marker.ts`。Bash が Node 無しで読む）: `state/runtime/pending/v1/<sessionRef>` は `version=<64 hex>`・`updated=<epoch 秒>`・`unsent=<件数>`・`open=<件数>` の 4 行、`state/runtime/jobs/<pid>` は版の 1 行。

経路の記録 `state/runtime/routes/<routeIndex>`（`routeIndex` = SHA-256 of `"claude-code\n" + session_id`。Bash は `KEY=VALUE` の行として読み、`eval`・`source` しない）:

```text
format=1
route=v1            # v1 | legacy | v1-paused
origin=<64 hex>
version=<64 hex>    # v1 以外は -
generation=initial  # 非常停止の世代。v1 以外は -
ref=<64 hex>        # 0 行以上。この会話で決まった sessionRef を配布版が 1 行ずつ足し、消さない
```

逆引き `state/runtime/refs/<sessionRef>` は 1 行 `index=<routeIndex>`。**参照ごとに**、逆引きの指す経路の記録にその参照の `ref=` の行があるときだけ有効で、版はその経路の記録の `version=`。同じ会話で本人・接続先・プロジェクトを変えると `sessionRef` が変わるので、行を足し、前の参照の行と逆引きは変えない（置き換えると前の参照の未送信が送れなくなる）。版と世代は会話の開始時のまま変えない。既存の `state/runtime/v1/routes/*.json` は Runtime の経路の状態で、この記録とは別。

manifest（`manifest.json`。`JSON.stringify` と改行 1 つ。`files` はパスのバイト順。版の名前はこのファイルの SHA-256）:

```json
{"format":1,"inputDigest":"<64 hex>","files":[{"path":"hook.mjs","sha256":"<64 hex>"}]}
```

---

### Task 1: 古い印で止めない・表示のリセットを失わない

3C の既知の限界 (a)(b)(c) と、見ていない印の Stop を、有効化の前に直す。

**Files:**
- Create: `packages/runtime/src/turn/boundary.ts`
- Modify: `packages/runtime/src/turn/{model,transition,handle}.ts`、`packages/adapters/claude/src/hook.ts`、`packages/test/fixtures/replay-v1.ts`
- Test: `packages/test/turn-boundary.test.ts`（新）、`packages/test/turn-transition.test.ts`

**Interfaces:**
- Produces: `recordBoundary(p: StatePaths, routeIndex: string, originHash: string, kind: BoundaryKind, now: number): BoundaryRecord | null`（書けなければ null）、`readBoundary(p, routeIndex, originHash): { promptGen: string | null; resetGen: string | null }`（記録が無い・読めない・未知の形式は `promptGen: null`）。`TurnRecord.promptGen?: string`、`SessionState.boundaryResetApplied?: string`
- 書き方: 前の記録を読んで `resetGen` を引き継ぐ → 前の記録を `<同じ名前>.prev` に改名する → 新しい記録を一時ファイルから置き換える。書き込みだけが失敗しても前の `promptGen` は残らない。`readBoundary` は本体が無ければ `.prev` から `resetGen` だけを返し、`promptGen` は null
- 印には、この呼び出しの `recordBoundary` の戻り値の `promptGen` を付ける（読み直さない。null なら付けず、その印では止めない）
- 規則: `runHook` は起点の実体パスが分かった直後、設定の解決より前に `recordBoundary` する（`.isac.yaml` が壊れていても世代は進む）。`onStop` が block するのは「`t.shown === true || t.searched`」かつ「`t.promptGen` が今の `BoundaryRecord.promptGen` と同じ」ときだけ。どちらかを確かめられなければ block せず、今までの確定（`missing`）だけをする
- 別の起点の世代は別のファイルなので、互いに失効させない

- [ ] **Step 1: 失敗するテストを書く**

```ts
test("設定が使えない発言をはさんだら、その前の印では止めない", async () => {
  // 発行して shown を付ける → .isac.yaml を壊して UserPromptSubmit → 直して Stop
  assert.equal(stop.stdout, "");
});
```

同じファイルに、次の名前と期待値で足す。

| テスト名 | 期待値 |
|---|---|
| 案内を出していない印（shown も find も無い）では止めない | Stop の出力が空。印は `missing`、`send` は `none` |
| 保存の後・出力の前に設定が変わった印では止めない | Stop の出力が空 |
| 別の起点の発言は、こちらの印を失効させない | 元の起点の Stop は 1 回だけ block する |
| 使えない間の compact のリセットは、次に確かめられた処理で 1 回だけ当たる | 1 回目で `seen` が空、その後に足した `seen` は 2 回目で残る |
| 世代のファイルを書けないときは、発言を止めず Stop で止めない | 発言の終了 0、Stop の出力が空 |
| 旧印あり → 次の発言（`.isac.yaml` は壊れている）で新しい世代の書き込みだけ失敗 → 両方を復旧 → Stop | 出力が空（退避した前の記録の `promptGen` を使わない） |
| 旧印あり → 次の発言で退避も書き込みも失敗（置き場が書けない） → 復旧 → Stop を 2 回 | 1 回目は前の印で 1 回だけ block、2 回目は出力が空。これが残る限界（D15） |
| 書き込みに失敗しても、前に記録した未適用の表示のリセットは当たる | 次に確かめられた処理で `seen` が空になる |

- [ ] **Step 2:** `T turn-boundary` → FAIL（`recordBoundary` が無い）
- [ ] **Step 3:** 上の関数と条件を実装する。再生の `replay-v1.ts` は、案内を出した後に `recordGuidanceShown` を呼ぶ形にする（実際の入口の `afterWrite` と同じ）
- [ ] **Step 4:** `T turn-boundary`、`cd packages && npm test` → PASS。再生の期待値が変わった場面は、1 件ずつ理由を `expectations.json` と `03-hook-typescript.md` の 3F の節に書く（理由の無い変化は不合格）
- [ ] **Step 5:** 変異: `shown` の条件を外す／`promptGen` の比較を外す／`recordBoundary` を設定の解決の後に移す／前の記録の退避を省く。コミット

**記録できないときの限界と対処**（`03-hook-typescript.md` の 3F の節に書く。`verification-p03.md` の「有効にする前に必ず」）:

- 前の記録の退避（改名）もできないと前の世代が残り、復旧後の Stop が前の印で 1 回だけ止まる。`blocked` を保存してから block を返すので、同じ印で 2 回は止めない
- その発言が compact なら、そのリセットは失われる（見出しが出直さないだけで、送信は増えない）
- 対処: フックのログに `BOUNDARY_WRITE_FAILED` を残す（ログも書けなければ残らない）。止まったときは block の文の `none` のコマンドで終えるか、新しい会話を始める

**中止条件:** 同じ発言で Stop が 2 回止める場面が 1 つでも出たら、先の Task に進まない。

### Task 2: 読めない新しい形式の状態を上書きしない

3C の限界 (f)。D4。

**Files:**
- Modify: `packages/runtime/src/turn/store.ts`、`handle.ts`、`turnops.ts`、`drain.ts`、`packages/cli/src/turn.ts`
- Test: `packages/test/turn-store.test.ts`、`turn-handle.test.ts`、`turn-drain.test.ts`

**Interfaces:**
- Produces: `ReadResult<T>` に `{ kind: "unknown-format" }` を足し、`quarantined` の `reason` は `"corrupt"` だけにする。`unknown-format` のときは、読むだけで何も移さず・書かない。Hook は出力なし、ターン付き CLI は `CONFIG`、送信役はそのファイルを飛ばして版を残す

- [ ] **Step 1:** `test("v が 2 の経路・セッション・予約は、中身も場所も変えず、送らず止めない")`（呼び出しの前後でファイルのバイト列と `mtime` が同じ、`quarantine/` が空、HTTP 0 回）を 3 種類ぶん書く。`turn-store.test.ts` の「未知の版は隔離」を置き換える
- [ ] **Step 2:** `T turn-store` → FAIL
- [ ] **Step 3:** 型を足し、型検査が指す呼び出し元をすべて直す
- [ ] **Step 4:** `cd packages && npm test` → PASS
- [ ] **Step 5:** 変異: `unknown-format` を `corrupt` として扱う。コミット

### Task 3: 配布用の生成物と manifest

**Files:**
- Create: `packages/adapters/claude/entry/hook.mjs`、`packages/adapters/claude/src/{main,lock-holder}.ts`、`packages/cli/src/{turn-main,manifest,check-dist}.ts`、`tests/test_runtime_dist.sh`
- Modify: `packages/scripts/build.mjs`、`packages/cli/src/buildhash.ts`、`tests/run_all_tests.sh`
- Test: `packages/test/buildhash.test.ts`、`packages/test/manifest.test.ts`（新）

**Interfaces:**
- Produces:
  - 生成物 `packages/dist/runtime/{hook.mjs, hook-body.mjs, turn.mjs, lock-holder.mjs, sensitive-patterns.json, manifest.json}` と `packages/dist/check.mjs`
  - `buildManifest(dir: string, inputDigest: string): string`、`verifyManifest(dir: string): { ok: true; hash: string } | { ok: false; reason: "missing" | "extra" | "changed" | "format" }`
  - `node check.mjs <ISACのソース>` → 0 新しい / 3 古い / 2 読めない（出力は固定の 1 行）
  - `node hook.mjs --self-test` → manifest の照合・`node:sqlite`・マスクの定義の読み込み。通信と状態の書き込みをしない。0 か 1
- `hook.mjs` は古い構文だけで書き、`process.versions.node` の主版が 24 未満なら何も読み込まず終了 0
- 本体と `turn.mjs` は最初に `installSqliteWarningFilter()` を呼ぶ
- `buildhash.ts` の対象に `.claude/hooks/sensitive-patterns.json` と `packages/adapters/claude/entry/*.mjs` を足す。build は esbuild の `metafile` の入力が `buildHashFiles()` に無ければ、そのパスを出して失敗する

- [ ] **Step 1:** 失敗するテスト
  - `"Adapter・マスクの定義・build.mjs をそれぞれ 1 か所変えると版の名前が変わる"`（3 通り）
  - `"ハッシュの対象から外した入力があるとビルドが失敗し、そのパスを出す"`
  - `"配布版の 1 ファイルを変える・足す・消すと verifyManifest が changed・extra・missing"`
  - `"同じソースを 2 回ビルドすると manifest が同じバイト列"`
  - `R`: `"Node 23 の偽の版指定で hook.mjs は終了 0・出力なし"`（`process.versions` を差し替える `--require` で流す）、`"--self-test は通信先を閉じても 0"`
- [ ] **Step 2:** `T manifest` と `R` → FAIL
- [ ] **Step 3:** 実装する。`lock-holder.ts` は `test/fixtures/lock-holder.mjs` と同じ約束（引数のファイルの鍵を持つ）
- [ ] **Step 4:** `cd packages && npm test` と `R` → PASS。`node packages/dist/check.mjs "$PWD"` → 0
- [ ] **Step 5:** 変異: `sensitive-patterns.json` を対象から外す／`files` を並べ替えない／版の確認を `import` の後に移す。コミット

**中止条件:** 生成物に試験用の値（`SYNTH-SECRET`・`ISAC_HOOK_TEST_CONFIG`・fixtures のパス）が 1 つでも入る。

### Task 4: 版の配置と切り替え

**Files:**
- Modify: `bin/isac`（`cmd_install`・`cmd_update`・`link_commands_to_local_bin`）
- Create: `bin/isac-dispatch`（この Task では渡し先のソースの `bin/isac` を呼ぶだけ）
- Test: `tests/test_runtime_dist.sh`

**Interfaces:**
- Consumes: Task 3 の生成物と `check.mjs`
- Produces（`bin/isac` の関数）:
  - `isac_runtime_place`: `runtime/.lock/`（`mkdir` の排他。中に `pid`。持ち主が生きていなければ取り直す）→ 初回の配置かの判定（下）→ `runtime/.tmp.XXXXXXXX/` に複写 → `--self-test` → 初回だけ制御ファイルを作る（下）→ `runtime/<hash>/` に改名 → 入口 `bin/isac`（`isac-dispatch` の複写を同じディレクトリの一時ファイルから改名）→ D5 のリンク（一時リンクから改名）→ **最後に** `runtime/current`（1 行の版）を一時ファイルから置換して公開する
  - 入口を置き換える前に、前の入口（中身と権限）と前のリンクの向き先を控える。入口・リンク・`current` のどこで失敗しても両方を控えに戻す（前に無かったものは消し、リンクは張り直す前の向き先に戻す）。`current` は成功するまで触らないので版 A のまま。途中で強制終了すると戻せず、新しい入口と `current` の A が残りうる（入口は経路の記録の版を起動するので A は動く。次の `install`・`update` が同じ手順でそろえる。⚠️未検証の残る限界）
  - `link_commands_to_local_bin` は、今は毎回 `~/.local/bin/isac` をソースの `bin/isac` に張り直す（コードで確認）。向き先が `$ISAC_GLOBAL_DIR/bin/isac` でその実体があるときは `isac` を張り直さない（残り 3 コマンドは今までどおり）。`isac` を配布の入口へ向けるのは `isac_runtime_place` だけ。`install`・`update` は、このリンク → `record_source_dir` → `isac_runtime_place` の順に呼ぶ
  - 同じ版が既にあれば `verifyManifest` を通して再利用し、中身を足さない
  - **初回の配置の判定**は、`runtime/.lock/` を取った直後、何も置く前に 1 回だけする。次がすべて確かに無いときだけ初回: `state/runtime/v1-control`（種類を問わない。リンク切れも「ある」）と停止の手順の残り `v1-control.*`、`runtime/current`、`runtime/` の直下の 64 桁の版のディレクトリ、`$ISAC_GLOBAL_DIR/bin/isac`、`state/runtime/` の `v1`・`routes`・`refs`・`pending`・`jobs`。「確かに無い」は Task 5 の未導入と同じ基準。1 つでもあるか、確かめられなければ、既存の環境として扱う。空の `runtime/`・`state/runtime/` と、`runtime/.lock/`・`.tmp.*` は数えない
  - 制御ファイルは**初回だけ**、`--self-test` の後・版の改名の前に、`set -C` で `state/runtime/v1-control` に `on initial` を排他的に作る。作れなければ版を改名せずに終える（その間に停止の手順でファイルができていた場合は、上書きせずに配置を続ける）。版・入口・`current` は制御ファイルより後にしか現れないので、それらがあって制御が無いのは失われた場合だけになる
  - 初回の配置が途中で失敗した次の回: 制御を作る前の失敗なら何も残らないので、もう一度初回になる。作った後の失敗（版の改名・入口・リンク・`current`）では `on initial` が残るので、判定は「既存の環境」になり、作り直さずにそのまま使う。制御の書き込みの途中で失敗して壊れたファイルが残った場合は停止になり、`03-hook-typescript.md` §5 の復帰の手順で直す
  - 既存の環境で制御ファイルが無い: 版は置くが制御は作らず、停止のままにする。`install`・`update` は、停止のままであることと README の復帰の手順を 1 行で知らせる
- Node が無い・古い・生成物が無い: 1 行知らせて v1 の手順を飛ばす。生成物が古い: 影響するコマンドと `cd packages && npm ci && npm run build` を出す。どちらも、また確認・書き込みの失敗でも、前の `current` を保ち、legacy の配布は続けて終了 0
- フックは今の名前のまま（`~/.isac/hooks/`）。`_runtime_route.sh` は Task 5 で足し、一時ファイルから改名して、フックより先・`runtime/` を作る前に置く。置けなければ `runtime/` を作らない

- [ ] **Step 1:** 失敗するテスト
  - `"A を配った後、B の配置を途中で失敗させると current は A のまま"`（`--self-test` を落とす版と、`runtime/` を書けなくする版）
  - `"入口の複写・入口の改名・リンクの張り替え・current の置換のどれが失敗しても、旧入口と版 A が残る"`（B は `isac-dispatch` の中身も変えておく。`PATH` の先頭に、指定した置き先でだけ失敗する偽の `cp`・`ln`・`mv` を置いて 1 か所ずつ落とす。どの場合も `update` は 0、`current` は A、`$ISAC_GLOBAL_DIR/bin/isac` は A の時のバイト列と権限、`~/.local/bin/isac` の向き先は前のまま、その `isac status` が 0。版 A の `--session` の操作は Task 7 で確かめる）
  - `"最初の配置が current の置換で失敗すると、入口は残らず ~/.local/bin/isac はソースを指し、次の update で配置でき、制御ファイルは on initial のまま（中身も更新時刻も変わらない）"`
  - `"最初の配置が --self-test・制御の作成で失敗すると版のディレクトリも制御も残らず、版の改名・入口・リンクの失敗では on initial が残り、どれも次の update で配置できる"`
  - `"版だけ・current だけ・入口だけ・経路の記録だけが残って制御の無い環境（会話を一度も始めていないものを含む）で install と update を流すと、制御は作られず停止のままで、そのことを 1 行知らせる"`
  - `"state/runtime を検索できないときは制御を作らない"`（root では SKIP と表示し、`--strict` で失敗）
  - `"版を配った後の update は、Node が無くても ~/.local/bin/isac を配布の入口に向けたままにする"`
  - `"B の成功後、A のディレクトリは残り中身が変わらない"`
  - `"2 つの update を同時に流しても current は完成した版の名前で、.tmp が残らない"`
  - `"Node の無い PATH で install が 0、runtime/ と ~/.local/bin/isac の向き先は変わらない"`
  - `"~/.local/bin/isac が利用者の実ファイルなら置き換えない"`
  - `"制御ファイルを消して update しても作り直さない"`
  - `"isac init --agent codex --dry-run は runtime/ を作らない"`
  - `"偽の node が v23 なら v1 の手順を飛ばして 0、v24 なら配置する。素の isac init は node を 1 回も呼ばない"`
  - `"生成物がソースより古いと current は変わらず、再ビルドのコマンドを出す"`
- [ ] **Step 2:** `R` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `R` と `bash tests/test_cli.sh` → PASS
- [ ] **Step 5:** 変異: `--self-test` の失敗を無視する／`current` を直接上書きする／`current` を入口とリンクより先に書く／失敗時の入口とリンクの戻しを省く／`link_commands_to_local_bin` が `isac` をソースに張り直す／`on initial` を毎回作る／`current` の欠落だけで初回と判定する／版のディレクトリを初回の判定から外す／制御ファイルを版の改名の後に作る。コミット

**中止条件:** 配置の失敗で legacy のフックかスキルの配布が止まる。

### Task 5: 経路の固定と旧経路との共存

**Files:**
- Create: `.claude/hooks/_runtime_route.sh`
- Modify: `.claude/hooks/{on-session-start,on-prompt,on-stop-memory-report,post-edit,on-auto-summary}.sh`、`bin/isac`（複写の順）
- Test: `tests/test_runtime_dist.sh`、`tests/replay/run_replay.py`（`--runtime-present` を足す）

**Interfaces:**
- Consumes: `runtime/current`、経路の記録の形式、制御ファイル
- Produces:
  - `ISAC_ROUTE_FORMAT_WRITE=1`、`ISAC_ROUTE_FORMAT_READ="1"`（Hook 側の `ISAC_ENTRY_ROUTE_FORMAT` が読める形式に無ければ v1 を止める）
  - `isac_v1_control` → 標準出力 `on <世代>` か `stopped`
  - `isac_route_dispatch <event> <input>` → 戻り値 0 = 処理済み（呼び出し元は `exit 0`）、1 = legacy を続ける
- フックは `$ISAC_GLOBAL_DIR/hooks/_runtime_route.sh` だけを読む（隣のファイルを読まない。本リポジトリの実ファイルの Hook もこれで配布版に渡る）
- 5 つのフックは、同じ内容の読み込みの断片（`# >>> isac-route` と `# <<< isac-route` で挟む）を持つ。共通スクリプトが通常の読めるファイルで、読み込みに成功し、`isac_route_dispatch` が定義されたときだけそれに従う。それ以外（欠落・読取不能・構文の誤り）で legacy を続けるのは、**未導入と確認でき、かつ `ISAC_RUNTIME` が未指定（空を含む）か `legacy` のときだけ**。未導入は、`$ISAC_GLOBAL_DIR` の `runtime`・`state/runtime/v1-control`・`state/runtime/routes` の 3 つがどれも確かに無い（いちばん近い実在の親がディレクトリで検索でき、リンクも無い）ことを、断片の中だけで確かめる。`v1` と知らない値は、未導入でも legacy に流さない（経路の記録を読めないので、明示した v1 の会話の後続の発言・編集が、マスクを通らない旧経路に渡るのを防ぐ。知らない値を含めるのは提案）。条件を満たさなければ終了 0 で、出力・HTTP・状態の更新・裏の起動をせず、使えるならログに `ROUTE_LIB_UNAVAILABLE` を残す（D16）
- フックは標準入力を今までどおり 1 回だけ読み、渡す
- 判定の順は固定する。**経路の記録と非常停止を、`runtime/current` と `ISAC_RUNTIME` より先に見る**:
  1. v1 を一度も使っていない PC の早道: `runtime/current` が無く、`state/runtime/routes` が確かに無く（親を検索できる）、`ISAC_RUNTIME` が `v1` でなければ、何もせず 1 を返す。無いと確かめられなければ早道を使わない
  2. `session_id` を検査して経路の記録を読む。記録があれば、`current` の有無と `ISAC_RUNTIME` を見ずに従う。`v1` の記録は制御（非常停止）→ 記録の版の順に確かめる。版が無い・壊れている・停止中は 0 を返し、legacy に渡さない
  3. 記録が無いときだけ、下の表の `ISAC_RUNTIME` と `current` で決める
- **経路の記録を書く・更新時刻を進めるのは、制御が `on <世代>` と読めたときだけ**（書く直前にも排他の中で読み直す）。停止中・制御が無い・壊れている・読めないときは、`legacy`・`v1`・`v1-paused` のどれも書かず、排他のファイルも作らない
- `v1` の記録に従って配布版を呼ぶ直前に、記録の更新時刻を進める（`touch`。D6 の 30 日の起点。停止中はしない）
- 経路の記録は ISAC のどのコマンドも消さない（Task 12）。人が消した会話は未固定と区別できず、legacy に渡る（残る限界。文書に書く）
- 起点は `CLAUDE_PROJECT_DIR` の実体パスの SHA-256（`originHash` と同じ値）

| 場面 | 記録 | `ISAC_RUNTIME` | 動き |
|---|---|---|---|
| SessionStart `startup` | 無い | 未指定 / `legacy` | 制御が `on` なら `legacy` を記録して legacy。それ以外は記録せず legacy |
| SessionStart `startup` | 無い | `v1` | 非常停止中は何も書かず・何も出さず 0。制御が `on` なら排他の中で読み直し、今の版と世代で `v1` を記録。失敗（`current` が無い・版・Node・生成物）は `v1-paused` を記録して理由を 1 回出し 0。未導入と確認できたとき（制御ファイルもまだ無い）は、理由を 1 回出すだけで何も書かない。記録を書けないときも 0（legacy に渡さない） |
| どれでも | ある | どれでも | 記録に従う（環境変数は見ない） |
| `startup` 以外 | 無い | 未指定 / `legacy` | legacy |
| `startup` 以外 | 無い | `v1` | 送らず・止めず 0 |
| どれでも | 壊れている・未知の `format`・起点が違う・Hook の `ISAC_ENTRY_ROUTE_FORMAT` が読める形式に無い | どれでも | 送らず・止めず 0。記録は変えない |

- `v1-paused`: 検索の案内・編集の記録・報告をしない。同じ発言を legacy に渡さない。`on-auto-summary.sh` は非常停止でない限り今までどおり
- v1 で固定した後に Node や版が消えたら、別の経路で実行し直さない
- 残る限界: 停止中に始めた会話には記録が無い。`ISAC_RUNTIME=v1` のままなら解除後も送らないが、人が `ISAC_RUNTIME` を外して再開すると、記録の無い会話として legacy になる（文書に書く）
- v1 の会話の `on-stop-memory-report.sh` と `on-auto-summary.sh` の分担: 報告の確認は v1、要約の起動は `on-auto-summary.sh` だけ（v1 の Hook は要約を起こさない）

- [ ] **Step 1:** 失敗するテスト
  - 表の 6 行を 1 行 1 テスト（`"startup で v1 を指定すると経路の記録に今の版が入り、後で current を変えても同じ版が呼ばれる"` など）
  - `"runtime/current がある PC でも、legacy の再生の結果は基準データと一致する"`（`python3 tests/replay/run_replay.py --check --runtime-present`）
  - `"session_id が ../x・129 文字・空なら記録を作らず終了 0"`
  - `"サブディレクトリからの再開は同じ起点になる"`、`"別の worktree の同じ session_id は元の記録を使わず、書き換えない"`
  - `"互換の実ファイルの Hook と配布のリンクの Hook が、同じ会話で同じ版を呼ぶ"`
  - `"版を消した v1 の会話の発言は、legacy に渡らず、HTTP 0 回"`
  - `"runtime/current が無く ISAC_RUNTIME 未指定でも、v1 の記録がある会話の再開は記録の版を呼ぶ"`、`"同じ条件で版も無ければ HTTP 0 回で legacy に渡らない"`
  - `"runtime/current が無く ISAC_RUNTIME 未指定の v1 の会話は、非常停止中の再開・発言・編集・Stop で HTTP 0 回・出力なし・記録は不変"`
  - `"経路の置き場を検索できないときは legacy に渡さない"`（root では SKIP と表示し、`--strict` で失敗）
  - `"導入済みの PC で共通スクリプトを消した・読めなくした・壊したとき、固定済み v1 の会話の再開・発言・編集・Stop は HTTP 0 回・出力なし・state/runtime 不変"`（非常停止の中と外の両方。`runtime/current` だけを消した場合も足す。読めなくする場合は root では SKIP と表示し、`--strict` で失敗）
  - `"一度も入れていない PC では、共通スクリプトが無くても legacy の再生が基準データと一致する"`（`ISAC_RUNTIME` が未指定と `legacy` の 2 通り）、`"5 つのフックの読み込みの断片が同じ"`
  - `"未導入で共通スクリプトが無いとき、ISAC_RUNTIME=v1 の startup → 発言 → 編集 → Stop で、旧経路への HTTP が 0 回・出力なし・state/runtime を作らない・裏の起動なし"`（同じ順で未指定にすると要求が出ることを対照にする。読めない・構文の誤りも同じ。知らない値も 0 回）
  - `"停止中の startup（ISAC_RUNTIME が v1・legacy・未指定）・発言・再開の前後で、state/runtime の下のファイルの一覧・中身・更新時刻が同じ"`
  - `"runtime を配った後の isac init --force でも、git 管理の実ファイルの Hook は 1 バイトも変わらない"`
- [ ] **Step 2:** `R` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `R`、`bash tests/test_hooks.sh`、`python3 tests/replay/run_replay.py --check` → PASS
- [ ] **Step 5:** 変異: 記録より環境変数を優先する／記録を読む前に `current` の有無で legacy に戻す／`v1-paused` を 1 で返す／起点の照合を外す／共通スクリプトが無いとき無条件に legacy に流す／断片が `ISAC_RUNTIME` を見ずに未導入だけで legacy に流す／停止中にも `v1-paused` を書く。コミット

**中止条件:** legacy の再生の基準データに差が出る。v1 を指定した会話の発言が、マスクを通らずに旧経路へ渡る場面がある。

### Task 6: 配布版の Hook（HookIo・確認記録・マスク）

**Files:**
- Create: `packages/adapters/claude/src/{io,trial-file}.ts`、`packages/runtime/src/turn/{control,marker}.ts`、`packages/test/fixtures/trial-fixture.ts`
- Modify: `packages/adapters/claude/src/{main,trial,hook,render,transport,identity,context}.ts`、`packages/runtime/src/turn/store.ts`
- Modify（旧形式からの移行。下の表）: `packages/test/fixtures/{hook-test-io,replay-v1,replay-v1-adapt}.ts`、`packages/test/measure-hook.mjs`、`tests/test_agent_drain.py`
- Test: `packages/test/claude-io.test.ts`、`claude-trial.test.ts`、`turn-marker.test.ts`、`claude-process.test.ts`、`claude-{hook,render,mask,identity,edit,registrations,drain}.test.ts`、`turn-cli.test.ts`

**Interfaces:**
- Consumes: `HookIo`、`createMask`、`createTransport`、`nodeProbe`、`launchBackground`、Task 1 の区切り
- Produces:
  - `createHookIo(o: { versionDir: string; env: NodeJS.ProcessEnv; stdin: Uint8Array; argv: string[] }): HookIo`。マスクの定義は `versionDir/sensitive-patterns.json`、鍵の保持者は `versionDir/lock-holder.mjs`、状態表示は `$ISAC_GLOBAL_DIR/bin/isac`。判定の時計と期限の時計は同じもの
  - 裏の起動は `spawn.ts` の `launchBackground` に `drainEntry: versionDir/hook.mjs` を渡す（引数を自分で組み立てない）。`usage` は `hook.mjs drain`、`usage-sweep` は `hook.mjs drain --sweep-only`
  - `main.ts` の送信役の入口（3D の引継ぎ）: 引数が `drain` だけなら `runDrain` を `sweepOnly: false`、`drain --sweep-only` なら `sweepOnly: true` で 1 回動かし、`appendLog` は `appendUsageLog`。終了 0。ほかの引数が付いた `drain` は何もせず終了 0（送る側に倒さない）
  - `TrialProfile = { name: string; originHash: string; claudeVersion: string; runtimeHash: string; permissionDigest: string; trusted: true; interactive: boolean; settingSources: string; managed: boolean; permissionMode: string; entry: "path" | "absolute"; executable: { realPath: string; sha256: string }; styles: { find: CommandStyle; read: CommandStyle; report: CommandStyle; none: CommandStyle }; confirmedAt: string }`、ファイルは `$ISAC_GLOBAL_DIR/state/runtime/trial-record.json`（`{v:1, profiles: TrialProfile[]}`。人だけが書く。プロジェクトや発言からは書かない）
  - `selectTrial(file, observed): TrialSelection | null`。`ISAC_V1_TRIAL_PROFILE` の名前の 1 件を、起点・版・権限の要約値・権限モード・Claude の版（会話の記録の `version`。読めなければ不明）・実行実体・信頼と照らす。1 つでも違う・不明、または 4 操作の書式が欠けていれば null（summary。Stop は止めない）
  - 実行実体: `entry: "path"` は Hook の `PATH` で最初に当たる `isac`、`absolute` は `$ISAC_GLOBAL_DIR/bin/isac` の実体パスと SHA-256
  - 信頼: `~/.claude.json`（`CLAUDE_CONFIG_DIR` があればその下）の `projects[<プロジェクトの実体パス>].hasTrustDialogAccepted` が `true`（`scripts/trial-p03a/trial_lib.py` の `workspace_trusted` と同じ読み方）。真偽だけを使い、ファイルの中身は残さない。読めない・無いは不一致（親ディレクトリの信頼の引き継ぎは ⚠️未検証で、厳しい側にする）
  - 型（`trial.ts`。3C の 3 項目の形を置き換える。`TrialRecord = { v: 1; combos: ComboKey[] }` の外側は変えない）:
    - `CommandStyles = { find: CommandStyle; read: CommandStyle; report: CommandStyle; none: CommandStyle }`
    - `ComboKey = { permissionMode: string; entry: "path" | "absolute"; styles: CommandStyles; runtimeHash: string; permissionDigest: string; executableSha256: string }`。`comboId` は `[permissionMode, entry, find, read, report, none, runtimeHash, permissionDigest, executableSha256]` の順の SHA-256 の先頭 16 桁
    - `TrialSelection = { record: TrialRecord; styles: CommandStyles; runtimeHash: string; permissionDigest: string; executableSha256: string }`
    - `CapabilityInputs` は `style` を `styles: CommandStyles | null` に替え、`runtimeHash`・`permissionDigest`・`executableSha256`（どれも `string | null`）を足す。1 つでも null なら組は一致しない
  - `HookIo`: `style` を消し、`trial(c: { originHash: string; permissionMode: string | null }): TrialSelection | null` にする。`createHookIo` の実装は確認記録を読んで `selectTrial` を呼ぶ（会話の記録のパスは受け取った `stdin` の `transcript_path`）
  - `render.ts`: `renderIndex(g, styles: CommandStyles, entry)`、`renderBlock(b, sessionRef, styles: CommandStyles, entry)`。各コマンドはその操作の書式で出す
  - `permissionDigest`: プロジェクトの `settings.json`・`settings.local.json` と本人の `settings.json` の `permissions` を、キーを並べた JSON にした SHA-256
  - `writePendingMarker(paths, ref, state, versionHash)`: 未送信か未確定があれば目印を**セッションを書く前に**置き、無くなったら**書いた後に**消す
  - `addRouteRef(globalDir, routeIndex, ref): boolean`: `state/runtime/refs/<ref>` を置き、経路の記録に `ref=<ref>` の行が無ければ足す（経路の鍵の中で読み直し、ほかの行と前の `ref=` は保って、一時ファイルから置き換える。何度呼んでも同じ結果）。順は「逆引き → 経路の記録 → 目印 → セッション」で、失敗したら印を発行しない。停止中は呼ばない
- 入口は起動のたびに `verifyManifest(versionDir)` を通す。合わなければ、Hook は終了 0・出力と通信なし、ターン付き CLI は `CONFIG`。別の版や legacy には渡さない
- `stopRegistered()`: `on-stop-memory-report.sh` の登録をプロジェクトの 2 つの settings から読む（`_memory_report.sh` の `isac_context_mode` と同じ基準）。`entryPresent()`: `PATH` の `isac` が配布の入口か、`# isac-session-forward: 1` のある `bin/isac`
- 応答の本文は 1 MiB まで（D8）。超えたら接続を切り `INVALID_RESPONSE`
- SessionStart の表示は D9。通信は足さない（v1 の SessionStart は HTTP 0 回のまま）。接続の 1 行は本人のキャッシュがあるときだけ出す。旧経路との通信の差は再生の除外に残し、理由を書く
- 案内の文を確定し、`render.ts` の 1 か所に置く。コマンドの形は D1

**旧形式の利用箇所**（基準 `36eb84e` を `ComboKey`・`CapabilityInputs`・`TrialRecord`・`comboId`・`capabilitiesFor`・`renderIndex`・`renderBlock`・`combos`・`style` で検索。同じ Step でまとめて移し、旧形式との両対応は残さない）:

| 箇所 | 移すもの | 確かめ方 |
|---|---|---|
| `adapters/claude/src/{trial,hook,render}.ts` | 型の定義、`capabilitiesFor` の呼び出し、`renderIndex`・`renderBlock` の引数 | `tsc --noEmit` |
| `test/fixtures/trial-fixture.ts`（新） | 試験で共有する組 `TEST_COMBO` と `TEST_TRIAL_SELECTION`（ハッシュは合成の値） | `tsc --noEmit` |
| `test/fixtures/replay-v1-adapt.ts`、`replay-v1.ts` | `COMBO`（共有の組を使う）、`HookIo.trial`・`style`、`capabilitiesFor` に渡す入力、`renderIndex` 経由の期待 | `tsc --noEmit` と `replay-v1.test.ts` |
| `test/fixtures/hook-test-io.ts` | `HookTestConfig` の `trial`・`style` | `tsc --noEmit` |
| `test/claude-{trial,hook,render,mask,process,identity,edit,registrations}.test.ts`、`turn-cli.test.ts` | 各ファイルの `TRIAL`・`style`・`comboId` の期待 | `tsc --noEmit` と各試験 |
| `test/measure-hook.mjs` | `TRIAL` と設定の `style`（`.mjs` は型検査の対象外） | 実走して終了 0（`guided: true` を期待する長い入力の経路は、組が一致せず summary になると終了 1） |
| `tests/test_agent_drain.py` の `HOOK_TEST_CONFIG` | 試験用の Hook に渡す JSON の `trial`・`style`（型検査の対象外） | `bash tests/run_all_tests.sh --pytest-only` |

- [ ] **Step 1:** 失敗するテスト
  - `"配布版の 1 ファイルを壊すと、Hook は出力と HTTP が 0、ターン付き CLI は CONFIG"`
  - `"sessionRef が決まると、経路の記録と逆引きが互いを指す"`、`"同じ会話で本人・接続先を A→B に変えると ref= が 2 行になり、前の参照の行・逆引き・版が変わらない"`、`"経路の記録を書けないと印を発行しない"`
  - `"状態の置き場が書けないと、発言は終了 0・HTTP 0 回で、続く Stop は止めない"`
  - `"定義を消した・壊した配布版は、発言を送らず出力なし"`、`"ソースの定義を消しても配布版は動く"`
  - `"確認記録の版・権限の要約値・権限モード・起点・Claude の版・実行実体（パスと中身）・信頼・操作別の書式のどれかが違うと summary"`（項目ごと。`"案内の 4 操作はそれぞれ記録の書式で出る"`）、`"ISAC_V1_TRIAL_PROFILE が無いと summary"`
  - `"1 MiB ちょうどは通り、1 バイト超は INVALID_RESPONSE"`
  - `"本文を読まない応答があっても、プロセスが期限内に終わる"`
  - `"/context が 401・403 の発言の後に起きる usage-sweep は、配布版の hook.mjs drain --sweep-only として巡回だけをし、HTTP 0 回"`（配布版の配置を通して実際に子を起こす。401・403 を返した `/context` より後の受け口への要求が、`/me`・`/usage/report` を含めて 0 回。子が巡回したことは、この発言とは別の会話に用意した、24 時間を超えた未確定の印が `interrupted` になり、8 日以上の印が消え、持ち主に無い予約が外れるのを待って確かめる。`/me` の 401・403 では今までどおり起動しない）
  - `"同じ状態で hook.mjs drain は送信待ちを送り、drain --sweep-only は 1 件も送らない"`、`"drain に知らない引数があると HTTP 0 回・状態不変"`
  - `"印のファイルは書き込みの途中で落ちても残る側に倒れる"`、`"印のファイルに本文と接続先が無い"`
- [ ] **Step 2:** `T claude-io`・`T claude-trial` → FAIL
- [ ] **Step 3:** 実装し、上の表の利用箇所を同じコミットで移す。`/me` の呼び出し・編集の記録・送信役の既存の試験（`createTestHookIo`）は、`trial`・`style` の形だけを直して使う
- [ ] **Step 4:** `cd packages && npm run build && npm run typecheck`（`tsc --noEmit`）→ 0、`cd packages && npm test`、`cd packages && node test/measure-hook.mjs 1`、`bash tests/run_all_tests.sh --pytest-only` → PASS。3A/3D の再生を配布版の入口（`maskDefinitions` の差し込み）で流す。`status-index` の stdout・http の除外は**この Task では外さない**（本物の受け口と試験用 HTTP での比較は Task 9、実際の Claude の確認と除外の解除は Task 15）
- [ ] **Step 5:** 変異: マスク無しで続ける／`permissionDigest` を照らさない／実行実体を照らさない／信頼が不明でも通す／印のファイルをセッションの後に書く／`ref=` を足さず置き換える／`main.ts` が `--sweep-only` を捨てる。コミット

**中止条件:** 代わりの受け口に、未マスクの合成の秘密が 1 件でも届く。

### Task 7: 配布の `isac` とターン付き CLI の転送

**Files:**
- Modify: `bin/isac-dispatch`、`bin/isac`、`packages/cli/src/{turn-main,turn}.ts`
- Test: `tests/test_runtime_dist.sh`、`packages/test/turn-cli.test.ts`

**Interfaces:**
- Consumes: 経路の記録・逆引き（配布版の Hook が `sessionRef` の確定後に `addRouteRef` で置く）
- Produces:
  - `isac-dispatch`: `memory` の引数に `--session` か `--session=…` があれば、順序に依らず自分で解決する。`refs/<ref>` → 経路の記録（`ref=<ref>` の行があることを確認）→ 制御 → Node 24 → `exec node runtime/<version>/turn.mjs "$@"`（標準入力はそのまま）
  - それ以外は `.source_dir` の `bin/isac` に 1 回だけ渡す。ソースが無ければ、`memory` は `CONFIG` の JSON、ほかは理由を出して 2（復旧は新しいソースで `bash bin/isac install`）
  - ソースの `bin/isac`: 先頭に `# isac-session-forward: 1`。`memory` の `--session` は、Node と生成物の確認より前に `$ISAC_GLOBAL_DIR/bin/isac` へ `exec`（自分自身と `-ef` なら `CONFIG`）
- 作業ディレクトリの照合は、今までどおり `SessionState.origin` で行う（逆引きは版を選ぶためだけに使う）
- エラー: 重複・値なし・形式違い → `INVALID_INPUT`（2）。記録なし・片側だけ・版なし・Node なし・非常停止 → `CONFIG`（2）。`save` → `UNSUPPORTED`（HTTP 0 回）。ほかの `isac` に逃げない

- [ ] **Step 1:** 失敗するテスト
  - `"PATH の先頭が配布の入口・ソースの bin・その両順で、同じ参照は同じ版に届く"`
  - `"--session=<ref> を --agent の前後どちらに書いても届く"`、`"値が 63 桁・大文字・2 回指定は INVALID_INPUT で単発に回らない"`
  - `"current を B にした後も、A の会話の参照は A の turn.mjs を使う"`
  - `"本人・接続先を変えた後の前の参照も固定版に届き、別人の操作は turn.mjs が DENIED にする（通信 0 回）"`
  - `"ソースを消すと、ターン付きの操作は動き、単発と update は 2"`
  - `"版 B の配置が入口・リンク・current のどこで失敗した後も、A の会話の --session の操作は A の turn.mjs で動く"`
  - `"経路の外の作業ディレクトリは DENIED、片側だけの記録は CONFIG"`
  - `"転送先が自分自身でも無限に呼び合わない"`（時間切れ 10 秒）
- [ ] **Step 2:** `R` → FAIL
- [ ] **Step 3:** 実装する。`turn-main.ts` は `createMask`・`createTransport` を渡し、`jobs/<pid>` を置いて終わりに消す
- [ ] **Step 4:** `R` と `T turn-cli` → PASS
- [ ] **Step 5:** 変異: 互いの照合を外す／`--session` の無いときと同じ経路に流す／`-ef` を外す。コミット

### Task 8: 起点・本人・Stop の診断と復旧

3C の限界 (d)(e) と 3B の予約の索引・塩。D10。

**Files:**
- Create: `packages/runtime/src/turn/diagnose.ts`
- Modify: `packages/adapters/claude/src/main.ts`、`bin/isac`（`runtime` サブコマンド）
- Test: `packages/test/turn-diagnose.test.ts`（新）、`tests/test_runtime_dist.sh`

**Interfaces:**
- Produces:
  - `diagnose(paths, now): Finding[]`、`Finding = { code: "both-origins" | "origin-unusable" | "route-lost" | "unknown-format" | "principal-corrupt" | "salt-invalid" | "hold-broken"; id: string }`（読むだけ）
  - `recoverSession(paths, routeIndex)`: 経路の鍵の中で、経路・その会話の全セッション・起点の記録を**まとめて** `quarantine/recovered-<epoch>/` に移す（起点の記録だけを消さない。消さずに残す）
  - `recoverIdentity(paths)`: 本人のキャッシュを移し、次の発言で `/me` から確かめ直させる（無効化を記録できなかった後の復旧）
  - `recoverPrincipalIndex(paths, key)`: 読めるセッションから予約の索引を作り直す
  - `recoverSalt(paths)`: 塩を移して作り直す（既存の会話は `DENIED` になると表示する）
  - `isac runtime status` は `code`・識別子の先頭 12 桁・次の手順の 1 行を出す。手順は「新しい会話を始める」か該当の `recover`
- どれも元の記録を消さない。パス・起点・接続先を出さない

- [ ] **Step 1:** 失敗するテスト: `code` ごとに 1 件、`"recover の後、移した先に元のバイト列がそのまま残る"`、`"別の起点の会話の記録は動かない"`、`"予約の索引を作り直すと、既存の印と同じ値を発行しない"`、`"recover --identity の後の発言は /me を 1 回呼ぶ"`
- [ ] **Step 2:** `T turn-diagnose` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `T turn-diagnose` と `R` → PASS
- [ ] **Step 5:** 変異: 起点の記録だけを移す／鍵を取らない。コミット

### Task 9: 状態表示の受け口と件数

**Files:**
- Modify: `bin/isac`（`cmd_status`）、`bin/isac-dispatch`、`packages/adapters/claude/src/{hook,render}.ts`
- Create: `packages/test/status-dist.test.ts`
- Test: `tests/test_runtime_dist.sh`、`packages/test/claude-status.test.ts`、`packages/test/status-dist.test.ts`、`packages/test/claude-hook.test.ts`

**Interfaces:**
- Consumes: `StatusRequest`（`{"v":1,"url":…,"project_id":…,"auth":"key"|"anonymous","api_key":…,"remaining_ms":…}`）、`runStatusChild`
- Produces:
  - `bin/isac` に `# isac-status-intake: 1`。`isac status` は、標準入力が端末でなく 1 行目が `{` で始まるときだけ受け口になる。終了 0 成功 / 2 入口だけでソースが無い・受け口の無い古いソース / 3 認証の失敗 / 1 ほか
  - 受け口では、受け取った接続先・プロジェクト・認証だけを使い、設定を探し直さない。API キーは `curl --config -` で渡し、引数・ログ・`git` の子の環境に入れない。`remaining_ms` を超えない
  - 配布の入口は、受け口の印が無いソースでは、標準入力が端末でない `status` を渡さず 2（中身を読まない。古いソースではパイプつきの素の `status` も 2 になる）
  - 素の `isac status` に v1 の節を足す: 版（`current` の先頭 12 桁）・非常停止の状態・経路の共通スクリプトの欠落・未送信の件数・保留の件数・直近の破棄の件数（`logs/runtime-usage.log`）。`pending/v1/` の目印を読むので Node は要らない。この節は `runtime/` か `state/runtime/pending/` がある PC だけに出し（無い PC の出力は変えない）、受け口の出力には出さない
  - 配布の入口は `ISAC_GLOBAL_DIR` を環境ではなく自分の置き場所から決めて渡す（状態表示の子の環境には無い）。受け口の `Project:` の出どころの表示は、作業先の `.isac.yaml` の有無だけで決める（中身は読まない）
  - `renderStatus(output)`（`render.ts`）: ANSI の装飾を除き、legacy の `on-prompt.sh` と同じ見出し・説明の行・コードの囲みを付ける。今の v1 は子の出力をそのまま出すので、legacy と一致しない（コードで確認）

- [ ] **Step 1:** 失敗するテスト: `"受け口は代わりの受け口に、渡した URL とキーだけで問い合わせる"`、`"壊れた JSON・v が 2・キー欠けは通信 0 回で 1"`、`"/proc と子の環境に API キーが出ない"`（キーを引数に持つ子が無いことを偽の `curl`・`git` で確かめる）、`"古いソースには入力を渡さず 2"`、`"Node の無い PATH で未送信 2 件が表示される"`、`"端末からの isac status と echo '' | isac status は今までどおり"`
- [ ] **Step 2:** `status-dist.test.ts` を書く（再生の除外は外さない）。配布版の状態表示の子を実際に起動し、その要求を試験用の HTTP サーバーで集めて、実出力を legacy の基準データと比べる
  - 配置: 一時の `HOME`・`ISAC_GLOBAL_DIR` に `bin/isac`（`isac-dispatch` の複写）と版を置き、`.source_dir` は今の `bin/isac` を複写した一時のソースに向ける。一時のソースは `tests/replay/run_replay.py` の `_GIT_ENV` と同じ値・同じコミット文で `git init` し、版の行を基準データと合わせる。`hooks/`・`skills/` は置かない
  - 受け口: `127.0.0.1` の空きポートの HTTP サーバー。`tests/replay/scenarios/isac-status-direct.json` の `stub` と同じ応答を詰めた JSON で返し、method・path・query・`X-API-Key` の有無を記録する。接続先をこの URL にして `runHook` を流す（in-process の fetch の差し替えは使わない）
  - 期待値（index）: 子の要求は基準データ `isac-status-direct.direct.json` の `status-index` の 3 件と順・path・query が同じ。Adapter 自身の要求は本人の確認（`/me`・`/health`）だけで、子の要求と分けて数え、理由を書く。標準出力は、URL の記号化と前後の空行を除いて基準データと全文一致
  - 期待値（summary）: 子の要求は `status-summary` の先頭 3 件と同じ（R123。今の再生は in-process の要求しか見ないので、子の 3 件はここでだけ確かめる）。その後の POST `/context/replay` は 1 回
  - 鍵ありの場合: 3 件すべてに渡した鍵が付き、子の引数には出ない
- [ ] **Step 3:** `R` と `T status-dist` → FAIL
- [ ] **Step 4:** 実装する
- [ ] **Step 5:** `R`・`T claude-status`・`T status-dist`・`cd packages && npm test`・`bash tests/test_cli.sh`・`python3 tests/replay/run_replay.py --check` → PASS
- [ ] **Step 6:** 変異: 受け口で設定を読み直す／キーを `-H` の引数にする／`renderStatus` の装飾の除去を外す／受け口の `/search` を呼ばない。コミット

### Task 10: 非常停止の適用

**Files:**
- Modify: `_runtime_route.sh`、`on-auto-summary.sh`、`packages/adapters/claude/src/{hook,drain,edit,spawn,identity}.ts`、`packages/cli/src/turn.ts`、`docs/TEAM_SHARING.md`、`README.md`
- Test: `tests/test_runtime_dist.sh`、`packages/test/turn-control.test.ts`（新）

**Interfaces:**
- Consumes: `readControl`・`controlAllows`・`isac_v1_control`
- 停止の手順と復帰の手順は `03-hook-typescript.md` §5 の 2 つの断片を**そのまま** README に載せる（テストは README から取り出して実行する）
- 有効なのは、読めた `on initial` か `on <32 桁>` だけ。`off`・空・壊れ・導入後の欠落・リンク切れ・読めない・親を検索できないは停止。`[ -e ]` が偽なだけで「未導入」と扱わず、作り直さない
- 見る順: Bash の入口が経路を決めた直後（版と Node より前）→ Runtime が巡回の前・送る前・`/me` の前・各 POST の前・編集の保存の前・裏の起動の前・Stop の block の前に読み直す
- 対象: v1 の新規・再開、legacy の SessionStart が起こす v1 の送信役、v1 の会話の要約とバックアップの起動。対象外: legacy の会話、単発の CLI
- 停止中: Hook は終了 0・出力なし・HTTP 0・block なし・状態の更新なし（`state/runtime/` の下は、経路の記録・逆引き・目印を含めて 1 つも作らず変えない。Task 5）。ターン付き CLI は `CONFIG`。印・送信待ち・版を消さない。世代の違う会話は復帰後も止まったまま

- [ ] **Step 1:** 失敗するテスト（`verification-p03.md`「非常停止と復帰」の 5 手順）
  - `"停止の断片を流した後、発言・Stop・編集・要約の登録・再開・新規 v1・送信役が、HTTP 0・出力なし・状態の変化なし（経路の置き場の一覧・中身・更新時刻も同じ）"`（配布のリンクと互換の実ファイルの両方、Node の無い PATH でも）
  - `"版だけが残り制御の無い環境は、install と update の後も、発言・Stop・新規 v1 が HTTP 0・出力なし・block なし"`
  - `"off・空・ゴミ・欠落・リンク切れ・親が 000 のすべてで停止"`（`000` は root で流すと読めるので、その場合は SKIP と表示し、`--strict` で失敗にする）
  - `"送信の直前に停止すると、その POST は出ない"`（送る前に制御を書き換える差し込みで）
  - `"復帰の断片の後、前の世代の会話は止まったまま、新しい会話は動く"`
- [ ] **Step 2:** `R`・`T turn-control` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** 同じコマンド → PASS
- [ ] **Step 5:** 変異: POST の前の再確認を外す／欠落を有効にする／世代を照らさない。コミット

**中止条件:** 停止中に v1 からの要求が 1 件でも出る。

### Task 11: 切戻しと古い印の処理

**Files:**
- Modify: `on-session-start.sh`、`_runtime_route.sh`、`packages/adapters/claude/src/drain.ts`、`packages/runtime/src/turn/{drain,marker}.ts`、`packages/test/fixtures/replay-v1.ts`、`packages/test/turns-scenarios.test.ts`
- Test: 同上と `packages/test/turn-drain.test.ts`、`tests/test_runtime_dist.sh`

**Interfaces:**
- Consumes: `runDrain`、`pending/v1/` の目印の `version=`
- Produces: `isac_drain_pending`（legacy・v1 の SessionStart で呼ぶ。目印の版ごとに 1 回 `node runtime/<version>/hook.mjs drain` を裏で起こす。使えない版の目印があれば `current` の `drain` も起こす。目印が無ければ Node を探さない）。`drain` は `jobs/<pid>` を置いて終わりに消す。`isac_drain_pending` が呼ぶのは送る側の `drain` で、`drain --sweep-only` は Hook の 401・403 の後だけ（Task 6）。版の絞り込みは両方に同じに当て、`--sweep-only` は `own` と `expire-only` の手元の処理だけをして HTTP 0 回
- **版で対象を絞る。** 今の `turn/drain.ts` の `sweepSessions` は全セッションを巡回するので、`DrainContext` に `owns(ref): "own" | "expire-only" | "skip"` を足す。自分の版は配布先のディレクトリ名（manifest のハッシュ）。判定はセッションの鍵の中で、参照ごとに `refs/<ref>`・経路の記録（`ref=<ref>` の行があること）・目印を読み直して行う

| その参照で照合した経路の記録の版（目印があれば同じ版） | 扱い |
|---|---|
| 自分の版 | 24 時間の確定・8 日の破棄・送信（`own`） |
| 別の版で、その版の `verifyManifest` が通る | 読み書きも送信もしない（`skip`） |
| 別の版で、その版が欠落・破損 | `current` だけが 8 日の破棄を行う。確定も送信もしない（`expire-only`） |
| 経路の記録を読めない・`ref=<ref>` の行が無い・版が分からない・目印と食い違う | 何も変えない（`skip`） |

- 予約の掃除（`pruneAllReservations`）は、今までどおり持ち主を鍵の中で読み直して確かめ、読めない・未知の形式なら残す
- 試験用の入口（`createTestHookIo`）は版が無いので、全部 `own`
- 通常の切戻しは `ISAC_RUNTIME=legacy` の新しい会話。実行中の v1 は固定した版のまま
- 期限: 未確定は最後の更新から 24 時間**超**で確定（ちょうどは残す）。最後の発言か操作から 8 日**以上**は送る前に破棄（巡回と再試行で延びない）。接続先・本人を確かめられなければ送り直さない。`skip` は送らない。legacy の未送信は `memory-report-send.sh` だけが扱う

- [ ] **Step 1:** 失敗するテスト: 再生の除外から `rollback-open-turn-only`・`rollback-open-turn-reported`・`rollback-open-turn-fresh`・`rollback-exact-24h`・`rollback-exact-8d`・`skip-at-creation` を外して流す（`replay-v1-scope` の件数も合わせる）。`"legacy の SessionStart で v1 の未送信が 1 回だけ送られ、legacy の未送信は legacy の送信役が送る"`、`"目印が無ければ node を呼ばない"`。版の混在を `turn-drain.test.ts` と `R` に足す: `"A と B の会話に未送信があるとき A の drain が送るのは A の印だけで、B のセッションはバイト列も変わらない"`、`"版 B の受け口に A の drain から B の印が届かない（A・B を同時に流しても同じ印の POST は 1 回）"`、`"目印と経路の版が食い違うセッションは送らず変えない"`、`"固定版が壊れた会話は送らず、8 日以上なら current が破棄する"`、`"A の drain --sweep-only は HTTP 0 回で A の分だけを確定・破棄し、B のセッションはバイト列も変わらない"`
  - 同じ会話で本人を A→B、接続先を A→B に変える 2 通りを `turn-drain.test.ts` と `R` に足す: `"B のままの送信役と CLI は、A の参照の未送信を 1 件も送らず、A のセッションを変えない（24 時間以内）"`、`"B の発言の後も A の参照は own と判定できる"`、`"A に戻した後の送信役は A の未送信を 1 回だけ送る"`、`"B のまま 8 日以上たつと A の未送信は送らずに破棄し、件数だけを残す。その後 A に戻しても送らない"`
- [ ] **Step 2:** `T turns-scenarios`・`R` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `cd packages && npm test`・`R` → PASS
- [ ] **Step 5:** 変異: 24 時間を「以上」にする／両方の形式を v1 が送る／版を `current` にする／版の絞り込みを外す／経路の記録の最後の `ref=` だけを照合する／本人の照合を外して送る。コミット

### Task 12: 掃除

**Files:**
- Modify: `bin/isac`、`packages/runtime/src/turn/{drain,store}.ts`
- Test: `tests/test_runtime_dist.sh`、`packages/test/turn-drain.test.ts`

**Interfaces:**
- Produces: `isac_runtime_cleanup`（`install`・`update` が配置の排他の中で呼ぶ）。**Bash が消すのは版のディレクトリだけで、`state/` は消さない**
- 版を残す: `current`・経路の記録が 30 日以内（D6）のもの・`pending/v1/` の目印が指すもの・生きている `jobs/<pid>` のもの。経路の記録か目印に、読めないもの・未知の形式が 1 つでもあれば、版を 1 つも消さない
- 非常停止か制御が不明なら何も消さない。消す直前にもう一度制御を読む
- セッションと目印を消すのは Node の送信役だけ。**目印の時刻だけでは消さない。** セッションの鍵（経路・起点の記録も消すときは経路の鍵も）を取って本体を読み直し、最後の発言か操作から 8 日以上・既知の形式・目印と経路の版に食い違いなし、を確かめてから消し、件数・理由・時刻だけを記録する。鍵が取れない・読めない・未知の形式・確かめられないときは残す
- Node の無い PC では状態も目印も残り、目印が指す版も残る（D7）。`isac status` に件数を出す
- 経路の記録（`state/runtime/routes/`・`refs/`）はどの経路でも消さない（Task 5 の判定が使う）。版を消した後の再開は `v1` の記録のまま止まる
- 送信役の巡回（Node）が消す（版の絞り込みは Task 11 の表。版に属さない一時ファイルと残りはどの版でもよい）: 古い一時ファイル（無効化の世代のファイルは対象外）、持ち主の居ない `drain-hold/` の残り、8 日を超えた予約（持ち主が隔離されたものを含む）、Runtime の経路（`state/runtime/v1/routes/`）の無い持ち主なしのセッション（未送信・未確定が無く、8 日以上更新が無い）、起点の記録は Runtime の経路と全セッションと一緒に経路の鍵の中でだけ
- `logs/runtime-usage.log` は 1 MiB を超えたら 1 世代だけ残して切り替える。鍵のファイルは消さず、件数を `isac runtime status` に出す

- [ ] **Step 1:** 失敗するテスト: 残す条件ごとに 1 件、`"壊れた経路の記録があると版が 1 つも消えない"`、`"掃除の直前に停止すると消さない"`、`"8 日ちょうどで捨て、1 秒前は残す"`（`turn-drain.test.ts`）、`"目印の updated= が 9 日前でもセッションの更新が 1 日前なら消さない"`、`"鍵が取れない・読めない・未知の形式のセッションは 8 日を超えても残す"`、`"Node の無い PATH の install と update は state/ を 1 バイトも変えない"`、`"版が消えた後も経路の記録は残り、再開は legacy に渡らない"`、`"31 日前に固定し今日使った会話の版は残る（停止中の利用では更新時刻が進まない）"`、`"8 日より古い印と未参照の古い版がある状態で、停止中に install と update を流すと、中身・件数・制御が変わらない"`、`"他の起点の記録と起点の記録だけは消えない"`、`"空白と ' を含むパスで、置き場の外のファイルが変わらない"`
- [ ] **Step 2:** `R`・`T turn-drain` → FAIL
- [ ] **Step 3:** 実装する。削除は `runtime/` の直下の 64 桁の名前だけを対象にする
- [ ] **Step 4:** 同じコマンド → PASS
- [ ] **Step 5:** 変異: `jobs` を見ない／読めない記録を無視して消す／名前の形を確かめない／目印の時刻で消す／鍵の中の読み直しを省く。コミット

**中止条件:** 使用中・再開しうる版が消える。置き場の外が 1 つでも変わる。

### Task 13: 文書と実機試験の道具

**Files:**
- Create: `scripts/trial-p03f/`（`setup.sh`・`hook-entry.sh`・`run-claude.sh`・`seed-turn.ts`・`summarize.py`・`README.md`）
- Modify: `CLAUDE.md`（構成・コマンド）、`README.md`、`tests/README.md`、`docs/TEAM_SHARING.md`、`03-hook-typescript.md`（3F で決めたことと残る限界）

**Interfaces:**
- Consumes: Task 4 の配置（実際の生成物を一時の `HOME` に先に置く）、`trial-p03a/` の代わりの受け口
- Produces: `setup.sh`（試行専用の 1 つのディレクトリ・一時の `HOME`・確認記録の雛形を作る。信頼は人が操作する）、`run-claude.sh --mode <acceptEdits|auto> --entry <path|absolute> --permission <none|limited> --style <pipe|heredoc> [--probe] [--resume <id>]`、`seed-turn.ts`（試験専用。試行の `ISAC_GLOBAL_DIR` に、確認記録なしでセッションと印を直接作る。経路の記録と逆引きも作り、`--session` の転送が通る形にする。`setup.sh` が一時の場所に束ね、配布版の生成物には入れない）、`summarize.py`（承認待ち・拒否・送信先・件数の表。本文は出さない）
- 送り先は試験用の受け口だけ。実際の Memory Service の URL とキーを渡さない（`setup.sh` が、接続先がループバックでなければ止まる）
- 許可は試行のディレクトリの `settings.json` にだけ書く（D13）

- [ ] **Step 1:** `"接続先がループバックでないと setup.sh は 1 で何も起動しない"`、`"summarize.py の出力に合成の発言と秘密が無い"`、`"seed-turn で作った印は配布版の turn.mjs の 4 操作で使え、seed-turn は dist/runtime に入らない"` を `R` に書く
- [ ] **Step 2:** `R` → FAIL
- [ ] **Step 3:** 道具と文書を書く。README に、版の配置・試し方・切戻し・停止と復帰の断片・`isac runtime` を載せる
- [ ] **Step 4:** `R`、`bash tests/run_all_tests.sh --strict` → PASS
- [ ] **Step 5:** 変異: ループバックの確認を外す。コミット

### Task 14: 性能の測定

**Files:**
- Modify: `packages/test/measure-hook.mjs`
- Create: `docs/superpowers/specs/2026-12-14-agent-runtime/results-p03f.md`

**Interfaces:**
- Produces: `node test/measure-hook.mjs --dist <runtime/<hash>> --runs 20 --sessions 1000` → 場面ごとの p50・p95・最大（ms）、Node の終了までの時間、残った子の数
- 条件: 一時の `HOME`、見本のプロジェクト、実際の送信なし、legacy と v1 を各 20 回以上。`--hooks-only` の後に `--cli-only` を順に流す（同時に流さない）

- [ ] **Step 1:** 発言・Stop・SessionStart（4 理由）・PostToolUse・SessionEnd・`turn.mjs` の find/read を測る。セッション 1,000 件のときの巡回（残りの目印の走査の上限 `LEFTOVER_SCAN_MAX_MS = 500` に収まるか。キャッシュの有無の両方）と、版の切り替え直後の初回も測る。`/context` の応答の大きさの最大も記録する（D8 の確かめ）
- [ ] **Step 2:** `results-p03f.md` に、環境・版・回数・値を書く。合格: 全回が Hook の制限時間内、SessionEnd が 1.5 秒以内、残る子が 0。legacy との差は値を示して人が判断する（自動の合否にしない）
- [ ] **Step 3:** コミット

**中止条件:** 制限時間を超える回がある。超えた場面を直してから Task 15 に進む。

### Task 15: 限定試行（人が実行する手順を含む）

**Files:**
- Modify: `results-p03f.md`、`verification-p03.md`（3F の結果の欄だけ）
- Modify（Step 6 の確認が通ったときだけ、Step 7 で）: `packages/test/fixtures/replay-v1.ts`、`packages/test/replay-v1.test.ts`、`packages/test/status-dist.test.ts`（配置と試験用サーバーを共通の部品に切り出す）

**Interfaces:**
- Consumes: `scripts/trial-p03f/`
- 環境は 4 つ: 対話の `acceptEdits`・`auto`、非対話の `acceptEdits`・`auto`。信頼の操作・対話の実行・途中の権限モードの切り替えは人（D14）

- [ ] **Step 1:** 人が専用ディレクトリを信頼し、起動前の承認待ちを記録する
- [ ] **Step 2（事前確認。確認記録は置かない・`ISAC_V1_TRIAL_PROFILE` は付けない）:** `seed-turn` で試験用の印を 2 つ作り（1 つ目で find → read → report、2 つ目で none）、決めたコマンドをそのまま実行させる。索引の案内は使わない（確認記録が無いと出ないため）。組は 4 環境 × 実行の指定（`PATH` の `isac`／絶対パス） × 許可（許可なし／限定許可） × 書式（pipe／heredoc）。許可なしは試行のディレクトリに `allow` を書かない対照、限定許可は 4 操作に要る規則だけを書く。承認待ち・拒否・受け口の要求数を組ごと・操作ごとに記録する。Bash ツールの `command -v isac` の実体も記録する
- [ ] **Step 3:** 4 操作がすべて承認なしで通った組だけを確認記録に書く（実行実体・信頼・操作別の書式を含む）。Hook の `PATH` と Bash ツールで `isac` の実体が違う組は書かない
- [ ] **Step 4:** `ISAC_V1_TRIAL_PROFILE` を付けた新規の会話で、index の案内 → find → read → report か none → Stop の確定、を通す。再開（`--resume`）も通す。`save` は `UNSUPPORTED` で HTTP 0 回
- [ ] **Step 5:** 通らない組と、記録から 1 項目（許可・実行実体・信頼・書式）を変えた組は summary になり、Stop が止めないことを確かめる
- [ ] **Step 6:** `T status-dist`（Task 9。配布版の子の 3 要求と実出力の比較）を通してから、実際の Claude で `isac status` の発言を出し、配布した入口と本物の受け口を通る 3 つの要求と標準出力が legacy と同じことを確かめる（R123）。どちらかが合わない・未実施なら Step 7 を飛ばし、除外を残して差と理由を記録する
- [ ] **Step 7:** 両方が合ったときだけ、先に再生を配布の経路に替えてから除外を外す。`replay-v1.ts` の `real_isac_bin` の手順は、`ok.sh` ではなく Task 9 の配置と試験用の HTTP サーバー（`status-dist.test.ts` と共通の部品にする）で流し、子の要求を手順の `requests` と分けて保持して基準データと比べる。`v1Out` の `status` の判定は合成の出力の文字列ではなく実出力の見出しで見る。その後に `OUT_OF_SCOPE` の `status-index` の行と `replay-v1-scope` の例外を消し、`cd packages && npm test` → PASS（`ok.sh` のまま除外を外すと、出力と通信が一致せず落ちる）
- [ ] **Step 8:** `ISAC_RUNTIME=legacy` の新しい会話で未送信が処理されること、停止と復帰、2 つの worktree と版 A→B（古い会話は A、新しい会話は B。A の送信役が B の印を送らない）を確かめる
- [ ] **Step 9:** 実機でしか分からないこと: Edit / Write の `tool_response` の形（管理設定の失敗の通知を含む）、出力の後の `shown` の記録にかかる時間、途中で権限モードを変えた発言の扱い。互換の GET の経路は、中継があればログを確かめ、無ければ未実施
- [ ] **Step 10:** 結果（コミット・版・実行の仕方・再現の手順・差・理由）を書いてコミット

**完了の判定:** 確認できた環境が 1 つ以上、新規と再開で索引の検索から確定まで通り、切戻しの後に未送信を処理できる。未確認の環境は対象外と書く。既定は変えない（Phase 6 で判断）。

**中止条件:** 受け口かログに秘密か本文が残る／同じ発言を 2 回止める／広い許可（`Bash(*)` など）が無いと通らない（summary のままにして記録）／実際の Memory Service に要求が出る／legacy の会話の動きが変わる。中止したら停止の断片を流し、`ISAC_RUNTIME` を外す。

## 受け入れ表との対応

| `verification-p03.md` 3F | Task |
|---|---|
| 1 Node の有無と版・init・Bash 3.2 | 3・4・14（macOS は D12） |
| 2 入力を変えた版・一覧の漏れ・実ファイルを守る | 3・4 |
| 3 版 A の固定・途中の失敗・同時の更新と掃除 | 4・5・12 |
| 4 PATH の並び・起点・引数の書き方 | 5・7 |
| 5 ソースの移動と削除・古い生成物・壊れた版 | 4・7 |
| 6 状態表示の受け口 | 9 |
| 7 切戻し・期限・二重送信なし | 11・12 |
| 実ファイルとリンクの混在 | 5・7・15 |
| 非常停止と復帰 | 10・12・15 |
| コマンドと権限の再確認・実機の完了判定 | 6・13・15 |
| 3B〜3E の引継ぎ | 1・2・6・8・10・11・12・14・15 |

## 中止条件（全体）

次のどれかが起きたら、その Task で止めて人に報告する: legacy の再生の基準データに差が出る／未マスクの秘密が代わりの受け口かログに届く／同じ発言を 2 回止める／停止中に v1 が送る／固定版の違う会話の印を送る／使用中の版が消える／Memory Service の変更か新しい依存が要る／仕様と実コードが食い違い、この計画で決めていない。

## 未実施の検証（この計画を書いた時点）

この計画の内容は、どれも実装も実行もしていない。

- ✅ コードで確認: 「前提」の節の、今あるもの・まだ無いもの。v1 の状態表示は子の出力をそのまま出し、再生の `status-index` は `ok.sh` の合成の出力と in-process の要求だけを見ている
- ✅ コードで確認: `spawn.ts` は `usage-sweep` を `drain --sweep-only` で起こす。`link_commands_to_local_bin` は `install`・`update` のたびに `isac` をソースへ張り直す。試行条件の旧形式の利用箇所は Task 6 の表
- ⚠️ 未検証: 失敗した配置の戻し、初回の配置の判定と制御ファイルの作成順、経路・配置・転送の Bash の書き方（Bash 3.2 を含む）、`curl --config -` で API キーを渡す形、30 日と 1 MiB の値、Claude の版を会話の記録から読めること、`~/.claude.json` の信頼の記録の引き継ぎ方、Hook と Bash ツールの `PATH`
- 未実施: 3F の受け入れ表の 7 行すべて、実機の 4 環境、性能の測定、macOS

## 後続への引き継ぎ

- Phase 4: 経路の記録の `route` と索引の式に agent を含めてある。Codex の入口は同じ制御ファイルを見る
- Phase 6: 既定の変更の判断には、試行の結果・D11 の検索の差・legacy との性能の差を使う

## 自己点検の記録

- 仕様の漏れ: 依頼の項目（配布と版固定 3・4、旧経路との共存 5、マスク 3・6、起点・本人・Stop の復旧 1・8、status 9、非常停止と切戻し 10・11、掃除 12、権限・実機・性能 13〜15）に Task がある
- 型と名前: `ControlState`・`BoundaryRecord`・経路の記録・manifest は「共有の型と形式」と Task 1・3・4・5・6・7 で同じ名前
- Review Focus の 5 件は、それぞれの持ち主の Task にテストがある
