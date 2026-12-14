# Phase 3B ターン付き操作と状態 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 発言の印（turn）の発行・検索・報告・停止・確定と、利用報告の本文の組み立てを、Runtime の中で状態遷移・永続化と排他・ターン付き操作・利用報告の 4 つに分けて実装する。[操作例](../specs/2026-12-14-agent-runtime/examples/operations-turn.json) と [イベント列](../specs/2026-12-14-agent-runtime/examples/turns.json) を、試験用の入口から再生して受け入れ表を満たす。

**Architecture:** `packages/runtime/src/turn/` に置く。
- 状態遷移は、時計・印・取得結果を引数に取る純粋関数（`transition.ts`）。
- 永続化（`store.ts`）は JSON を一時ファイルから置換する。
- 排他（`lock.ts`）は `node:sqlite` の `BEGIN IMMEDIATE`。
- ターン付き操作（`turnops.ts`）は、排他下で読む → 鍵を放して通信 → 取り直して最新状態に差分を当てる。
- イベント処理（`handle.ts`）は Adapter から渡される差し替え口（ports）だけで /context・本人・状態表示を扱う。
- 利用報告（`usage.ts`）は確定済みの印から `POST /usage/report` の本文を作るだけで、送らない。

3B では、配布版の CLI・Hook・`bin/isac` から新しい処理を呼べるようにしない。呼び出しは試験の入口だけにする。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:child_process`（試験の別プロセス）。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [03-runtime.md](../specs/2026-12-14-agent-runtime/03-runtime.md) §1・§2・§4
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（IF-02）
- [interfaces/operations.md](../specs/2026-12-14-agent-runtime/interfaces/operations.md)（IF-01）
- [verification-p03.md「3B」](../specs/2026-12-14-agent-runtime/verification-p03.md#3bターン付き操作と状態)
- [verification.md「イベント列の読み方」](../specs/2026-12-14-agent-runtime/verification.md#イベント列の読み方)

**基準:** `origin/main` の `471c9e1`（#205 のマージ）。

## Global Constraints

- **変えないもの**: 既存の Hook（`.claude/hooks/`）、`bin/isac`・`bin/isac-memory-report`、Memory Service の REST と DB、legacy の再生の基準データ（`tests/replay/golden/`）。単発の `find/read/save` の応答も変えない。
- **配布版から呼ばない**: `packages/cli/src/main.ts` の `--session` は、3B でも `UNSUPPORTED`（終了 2）を返す。ターン付き操作は、試験から `executeTurn` を直接呼ぶ。
- **単発の none**: `--session` の無い `none` は、`INVALID_INPUT` から `UNSUPPORTED`（終了 2）にそろえる。operations-turn.json の `none-no-session` に合わせる。これが単発の CLI の唯一の変更。
- **Node と依存**: Node は 24 以上。runtime の依存は増やさない（`node:sqlite` は標準）。
- **状態の場所**: `$ISAC_GLOBAL_DIR/state/runtime/v1/`。セッションは `sessions/<sessionRef>.json`、経路は `routes/<索引>.json`、鍵は `locks/<sessionRef>.sqlite` と `locks/route-<索引>.sqlite`。ディレクトリは 0700、ファイルは 0600。
- **sessionRef**: `JSON.stringify([正規化した接続先, 認証主体, projectId, agent, sessionId])` を UTF-8 にした SHA-256 の小文字 16 進 64 桁。認証主体は `user:<user_id>` か `anonymous`。
- **印**: 小文字 16 進 8 桁（`/^[0-9a-f]{8}$/`）。同じセッションに同じ印があれば取り直す。
- **時間の値**:
  - 表示予算は UTF-8 で 24,000 バイト（ちょうどは含める）。
  - 遅延の確定は最後の更新から 24 時間を超えたとき（ちょうど 24 時間は未確定）。
  - 期限切れは最後の発言・操作による更新から 8 日以上。巡回・再送・自動確定では延長しない。
  - 鍵の待ちの合計は、2 秒と残り時間の短い方。
- **利用報告の上限**: 1 要求は最大 20 発言、`items` は先頭 100 件（used → skipped の順）、`matched` は先頭 500 件。値の正は `memory-service/src/core/validate.ts` の `USAGE_MAX_*` で、自前の数字を書かない。
- **エラー**:
  - 排他の時間切れは `{code:"CONFLICT", reason:"LOCK_TIMEOUT", retryable:false}`（終了 5）。`report_required` を付けない。
  - それ以外の `CONFLICT` には `reason` を付けない。
  - 破損・読み書きの失敗は競合と混同しない（`INTERNAL`）。
- **排他の決まり**:
  - 鍵のファイルを時刻や PID で奪わない。消さない。置き換えない。
  - 通信・子処理の前に、取った鍵を逆順に放す（`ROLLBACK` と `close`）。
  - 鍵を取れなければ、排他なしで更新しない。
- **診断に残してよいもの**: 操作名・段階・理由・件数だけ。印・本人・パス・検索語・本文を残さない。
- **試験の隔離**: 一時ディレクトリを `ISAC_GLOBAL_DIR` にする。本人の `~/.isac` に触れない。別プロセスの試験は、終わりに子が残っていないことを確かめる。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. 状態ファイルが途中で切れている、または未知の `v` → 印を案内しない。上書きも削除もせず `quarantine/` に移す。次の発言は新しい状態で始める（Task 2 `store-corrupt`、Task 6 `handle-corrupt-state`）。
2. 同じ印で find を 2 つ並べ、逆の順に終わる → どちらの候補も消えない。報告済みの印を開き直さない（Task 4 `find-reverse-order`）。
3. 見出しの合計が 23,999 / 24,000 / 24,001 バイト（改行・絵文字・要確認つき）→ 行の途中で切らない。あふれた ID は次の find で出る（Task 1 `budget-boundary`）。
4. 鍵を持つ別プロセスが SIGKILL で止まる → 次の操作が同じファイルで鍵を取れる。二重の確定・二重の送信待ちが無い（Task 3 `lock-crash`、Task 7 `lock-owner-crash`）。
5. Stop が同時に 2 つ届く → block は印ごとに最大 1 回（Task 6 `stop-concurrent`）。

## 作業単位と検証の分け方

| 単位 | Task | 単独で確かめる方法 |
|---|---|---|
| 状態遷移 | 1・6 | 純粋関数の表形式の試験（Task 1）と、差し替え口を使った `handle` の試験（Task 6）。ファイルも鍵も使わない |
| 永続化と排他 | 2・3 | 一時ディレクトリでの読み書き・障害の差し込み、別プロセスでの鍵の取り合い |
| ターン付き操作 | 4 | `executeTurn` と operations-turn.json の全件の照合 |
| 利用報告の組み立て | 5 | `usage-batch` の `usageBody` との完全一致と、サービスの `UsageReportModel` での検証 |
| 統合 | 7 | turns.json の対象の全シナリオの再生 |
| 文書と仕上げ | 8 | 文書の更新、変異の確認、全体の試験 |

---

### Task 1: 状態の型と状態遷移（純粋関数）

**Files:**
- Create: `packages/runtime/src/turn/model.ts`
- Create: `packages/runtime/src/turn/transition.ts`
- Create: `packages/runtime/src/turn/ids.ts`
- Test: `packages/test/turn-transition.test.ts`

**Interfaces:**
- Produces `ids.ts`:
  - `sessionRef(p: { url: string; principal: string; projectId: string; agent: string; sessionId: string }): string`
  - `routeIndex(agent: string, sessionId: string): string`。`agent + "\n" + sessionId` の SHA-256。
  - `newTurn(random8: () => string, taken: (t: string) => boolean): string`。衝突したら最大 16 回取り直し、すべて衝突したら `INTERNAL`。
- Produces `model.ts`:
  ```ts
  type MatchScene = Scene | "extra" | "none";
  type TurnStatus = "open" | "reported" | "forced" | "missing" | "interrupted" | "exempt";
  type TurnReport = { use: string[]; skip: string[]; unread: "rest" | string[]; at: string };
  type TurnRecord = {
    turn: string; createdAt: string; updatedAt: string; utterance: string; displayGen: number;
    scenes: Scene[]; candidates: string[]; matched: Record<string, MatchScene[]>; overflow: string[];
    searched: boolean; report: TurnReport | null; emptyReport: boolean; blocked: boolean;
    status: TurnStatus; finalizedAt: string | null; send: "none" | "queued" | "skip"; skipUsage: boolean;
  };
  type SessionState = {
    v: 1; sessionRef: string; httpSessionId: string; projectId: string; principal: string;
    latest: string | null; displayGen: number; seen: string[]; injected: string[];
    turns: Record<string, TurnRecord>; updatedAt: string;
  };
  type RouteState = { v: 1; utterance: string; sessionRef: string | null; updatedAt: string };
  ```
- Produces `transition.ts`。どれも状態を書き換えず、新しい値を返す。
  - `startSession(s, reason: "startup"|"clear"|"compact"|"resume", now): SessionState`
  - `beginHumanUtterance(s, now): SessionState`
  - `issueTurn(s, turn, utterance, skipUsage, now): SessionState`
  - `applyFind(s, turn, hits: { scene: Hit[]; extra: Hit[] }, selected: Scene[], now): { state; shown: Hit[]; seenCount: number; truncated: boolean; reportRequired: boolean }`
  - `applyFindFailure(s, turn, now): { state; reportRequired: boolean | null }`。初回で候補も報告も無ければ免除にし、null は要否不明。
  - `applyReport(s, turn, r: Omit<TurnReport,"at">, now): { state } | { error: "UNKNOWN_ID" | "OVERLAP" | "UNCOVERED" | "CLOSED" | "NOT_SEARCHED" }`
  - `applyNone(s, turn, now): { state; recorded: boolean; reportRequired: boolean } | { error: "CLOSED" }`
  - `commitShown(s, turn, ids: string[], gen: number): SessionState`。`gen` が `s.displayGen` と違えば何もしない。
  - `onStop(s, a: { canBlock: boolean; turnCommands: boolean; utteranceOk: boolean }, now): { state; block?: { turn: string; reason: "find" | "report" } }`
  - `sweep(s, now): { state; interrupted: number; expired: number }`
  - `headlineLineBytes(h: Hit): number`
- 定数: `DISPLAY_BUDGET = 24_000`、`DELAY_MS = 86_400_000`、`EXPIRE_MS = 8 * 86_400_000`。

- [ ] **Step 1: 失敗する試験を書く**（`turn-transition.test.ts`）。試験名と期待値は次のとおり。
  - `session-ref`: 既知の入力の SHA-256 が固定値になる。要素の順を入れ替えると値が変わる。
  - `budget-boundary`: 合計 23,999 / 24,000 / 24,001 バイトで、`shown` の件数がそれぞれ全件 / 全件 / 1 件減る。見出しには CR・LF・絵文字と `review_flag:"needs_review"` を含める。2 回目の `applyFind` で、あふれた ID が返る。`headlineLineBytes({id:"m1", headline:"a\r\n\nb", review_flag:"needs_review", scenes:[]})` は `"- a b (id: m1) ⚠️要確認\n"` の UTF-8 の長さ。
  - `seen-count-150`: 150 件のうち先頭 100 件が `seen` にあり、scene と extra に同じ ID がある → `seenCount === 100`、100 件目より後の新規も返る。予算を超えた後の既出 1 件は 1 回だけ数える。
  - `empty-vs-seen-only`:
    - 初回 0 件 → `reportRequired:false` で `emptyReport:true`。
    - その後に新規 1 件 → `reportRequired:true` で `emptyReport:false`。
    - 既出だけ → `seenCount:2` で `reportRequired:true`。
  - `report-validation`: 未知の ID、use と skip の重複、どれにも分類されない ID、確定済みの印は、それぞれ表のエラーになり、状態は同じオブジェクトのまま。
  - `none-table`: operations.md「報告要否の読み方」の 3 行のとおりの `{recorded, reportRequired}`。
  - `stop-once`:
    - 未報告・検索後 → 1 回目は `block.reason:"report"`、2 回目は `missing`。
    - 検索前 → `"find"`。
    - `canBlock:false` または `turnCommands:false` → `missing`。
    - `utteranceOk:false` → 何もしない。
  - `start-reasons`: 未報告・報告済み・停止済みの印ごとに、startup / clear / compact / resume の後の `latest`・`blocked`・`seen`・`injected` が遷移表どおり。
  - `late-report-24h`: 切り離した印に報告し、最後の更新から 24 時間ちょうどの `sweep` では open、24 時間 + 1 ms では reported（停止済みなら forced）。
  - `injected-generation`: 遅れて確定した use / skip が `injected` に入るのは resume の後だけ。compact・startup・clear の後は入らない。
  - `sweep-expire`: 8 日ちょうどで期限切れになり、`expired` に数える。巡回では `updatedAt` を延ばさない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`。`turn/transition` が無いのでビルドで落ちる。
- [ ] **Step 3: 実装する**
  - `applyFind` は scene → extra の順で ID の重複を除く。既出は表示しないが `matched` には足す。
  - 予算は先頭から足し、最初に超えたところで残りの新規をすべて `overflow` に回す。
  - `matched` は場面の和集合を取り、通常の場面に一致したら `extra` を除く。場面の無い項目は `["none"]`。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test` が通る。
- [ ] **Step 5: コミットする** — `git add packages/runtime/src/turn packages/test/turn-transition.test.ts && git commit -m "Phase 3B: 発言の印の状態と遷移を純粋関数で足す"`

### Task 2: 状態の永続化

**Files:**
- Create: `packages/runtime/src/turn/store.ts`
- Test: `packages/test/turn-store.test.ts`

**Interfaces:**
- Consumes: Task 1 の `SessionState`・`RouteState`。
- Produces:
  ```ts
  type StatePaths = { root: string; sessions: string; routes: string; locks: string; quarantine: string };
  function statePaths(globalDir: string): StatePaths;              // <globalDir>/state/runtime/v1/...
  type ReadResult<T> = { kind: "ok"; value: T } | { kind: "absent" } | { kind: "quarantined"; reason: "corrupt" | "unknown-format" };
  function readSession(p: StatePaths, ref: string): ReadResult<SessionState>;
  function writeSession(p: StatePaths, ref: string, s: SessionState, f?: StoreFaults): void;   // 失敗は IsacError("INTERNAL")
  function readRoute(p: StatePaths, index: string): ReadResult<RouteState>;
  function writeRoute(p: StatePaths, index: string, r: RouteState, f?: StoreFaults): void;
  type StoreFaults = { failWrite?: boolean; crashBeforeRename?: boolean; crashAfterRename?: boolean };
  ```
  - `crash*` は、そこで `StoreCrash` を投げる試験用の差し込み口。

- [ ] **Step 1: 失敗する試験を書く**
  - `store-roundtrip`: 書いて読むと同じ値になる。ディレクトリは 0700、ファイルは 0600（`fs.statSync().mode & 0o777`）。
  - `store-corrupt`: 途中で切れた JSON・`v:2`・`turns` が配列、の 3 通り。どれも `quarantined` になり、元のファイルは `quarantine/` に移る（消さない）。その後の `readSession` は `absent`。
  - `store-crash-points`: `crashBeforeRename` の後に読むと前の状態、`crashAfterRename` の後に読むと新しい状態になる。一時ファイルは次の書き込みで片付く。
  - `store-write-fail`: `failWrite` で `INTERNAL`。前の状態はそのまま残る。
  - `store-no-secrets`: 書いたファイルに、検索語・本文・鍵に当たる試験の文字列が含まれない（`SessionState` に入れる口が無いことを確かめる）。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — 同じディレクトリの `.<name>.<pid>.<乱数>.tmp` に書き、`fsync` の後に `rename` する。読むときは型を検査し、合わなければ隔離する。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: 状態を JSON で置換して保存し、壊れた状態を隔離する"`

### Task 3: 排他（node:sqlite）と利用可否の確認

**Files:**
- Create: `packages/runtime/src/turn/lock.ts`
- Create: `packages/test/fixtures/lock-holder.mjs`（試験用の別プロセス。ビルドしない素の ESM）
- Test: `packages/test/turn-lock.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type LockStage = "before-request" | "reacquire" | "stop" | "sweep" | "write";
  class LockTimeout extends Error {}
  type LockOptions = { deadline: number; now: () => number; sleep: (ms: number) => Promise<void>; maxWaitMs?: number /* 2000 */; pollMs?: number /* 20 */ };
  type LockDiag = (d: { op: string; stage: LockStage; reason: "LOCK_TIMEOUT" | "LOCK_ERROR"; count: 1 }) => void;
  function withLocks<T>(paths: string[], o: LockOptions, fn: () => Promise<T> | T): Promise<T>;  // paths は 経路 → セッション の順
  function installSqliteWarningFilter(): void;
  function probeLockSupport(locksDir: string, o: { spawnHolder: (file: string) => Promise<{ kill(): Promise<void> }>; cacheFile: string; now: () => number }): Promise<{ ok: boolean; reason?: "no-contention" | "no-recovery" | "error" }>;
  ```
- `withLocks` の決まり:
  - 取るのは `BEGIN IMMEDIATE`（`PRAGMA busy_timeout=0`）。
  - `SQLITE_BUSY`（errcode 5）だけを待ち直す。
  - 後ろの鍵が競合したら、先に取った鍵も放してから最初からやり直す。
  - 待ちの合計が `min(maxWaitMs, deadline - now())` を超えたら `LockTimeout`。
  - `finally` で逆順に `ROLLBACK`・`close` する。取得に失敗しても接続は閉じる。
- `node:sqlite` は `withLocks` の中で動的に読み込み、その前に `installSqliteWarningFilter()` を呼ぶ。
  - SQLite の `ExperimentalWarning` だけを捨てる。ほかの警告は標準エラーに出す。
  - 残した点 1（Node 24.0.0 の警告）への対処。
- `probeLockSupport`（残した点 2）は、名前で判断しない。実際の `locksDir` で次を確かめる。
  1. 別プロセスが鍵を持っている間に、こちらが `SQLITE_BUSY` になる。
  2. そのプロセスを SIGKILL した後に、同じファイルで取れる。

  結果は `cacheFile`（`state/runtime/v1/lock-support.json`）に、`locksDir` の realpath・`st_dev`・判定・時刻として残す。いつ呼ぶかは 3C の Adapter が決める。

- [ ] **Step 1: 失敗する試験を書く**
  - `lock-busy-then-free`: 同じプロセスの 2 つ目の `withLocks` は、1 つ目が終わるまで待ってから取れる。1 つ目が `maxWaitMs` を超えて持ち続けると `LockTimeout` になる。
  - `lock-crash`: `lock-holder.mjs` が取得を標準出力で知らせた後に SIGKILL → 次の `withLocks` が 100 ms 以内に取れる。これを 5 回繰り返す。
  - `lock-order`: 経路とセッションの 2 つの鍵を逆の順で取ろうとする 2 つの処理を同時に走らせる → デッドロックせず、両方 2 秒以内に終わる。
  - `lock-no-steal`: 鍵を持つプロセスが生きている間は、ファイルの時刻を 1 日前にしても取れない。ファイルは消えていない。
  - `lock-release-before-io`: `fn` の中で通信の代わりに鍵の状態を確かめる → `withLocks` の外では鍵が放されている（別の接続で取れる）。
  - `lock-files-remain`: 処理の後も `.sqlite` は 0 バイトで残る（残した点 3。消さないことを固定する）。
  - `lock-diag-once`: 時間切れ 1 回で診断が 1 件だけ、内容は `{op, stage, reason, count:1}`。待ち直しの回数は数えない。
  - `sqlite-warning-filter`: 子プロセスで `installSqliteWarningFilter()` の後に `process.emitWarning("SQLite is an experimental feature …","ExperimentalWarning")` → 標準エラーは空。別の警告は出る。
  - `probe-ok` と `probe-no-contention`: 本物の別プロセスでは `ok:true`。鍵を持たない偽の別プロセスでは `ok:false, reason:"no-contention"`。キャッシュのファイルに realpath と `st_dev` が入る。
  - 試験の終わりに `process.kill(pid, 0)` で、子が残っていないことを確かめる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。Node 24 系が nvm にあれば `PATH` を替えて同じ試験を流し、版と結果を Task 8 の記録に書く。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: node:sqlite で状態の排他を取り、保存先で使えるかを確かめる"`

### Task 4: ターン付き操作（find・read・report・none）

**Files:**
- Create: `packages/runtime/src/turn/turnops.ts`
- Modify: `packages/runtime/src/types.ts`（`input.turn`、`report`・`none` の要求、`seen_count`・`report_required`・`error.reason` を足す）
- Modify: `packages/runtime/src/validate.ts`（`none` を知っている操作にする。`turn` 付きの単発は従来どおり `UNSUPPORTED`）
- Modify: `packages/runtime/src/execute.ts`（`--session` の無い `none` を `UNSUPPORTED` にそろえる）
- Test: `packages/test/turnops.test.ts`

**Interfaces:**
- Consumes: Task 1〜3。
- Produces:
  ```ts
  type TurnContext = RuntimeContext & {
    sessionRef: string; principal: string; httpSessionId: string; paths: StatePaths;
    lock: Omit<LockOptions, "deadline">; deadline: number; now: () => number; diag: LockDiag;
  };
  function executeTurn(ctx: TurnContext, request: V1Request): Promise<V1Response>;
  function commitShown(ctx: TurnContext, turn: string, ids: string[], gen: number): Promise<void>;  // CLI が出力に成功してから呼ぶ
  ```
- 順序は IF-02「状態を更新するときの順序」1・3 のとおり。
  1. 鍵を取って印を検査し、放す。
  2. マスク → `client.find`（照合済みの `session_id` を付ける）。
  3. 鍵を取り直して最新の状態に `applyFind` を当て、保存してから応答する。
- `read` は `?turn=` を付け、暫定の記憶は `session_id` が一致するときだけ返す。
- `save` は `UNSUPPORTED`（"save は単発で実行してください"）。

- [ ] **Step 1: 失敗する試験を書く**
  - `operations-turn-contract`: operations-turn.json の 21 件を、それぞれの名前に合う状態とスタブで実行し、`response` と `exit` を `assert.deepStrictEqual` で比べる（メッセージは code・reason・retryable・report_required で比べる）。同時に response.schema.json での検証も通す。
  - `find-locked-before` / `find-locked-after`: 鍵を別の接続で持たせる。
    - 通信の前で時間切れ → HTTP 0 回、状態は変わらない。
    - 通信の後で時間切れ → HTTP 1 回、結果を捨て、状態は変わらない。
    - どちらも `CONFLICT`・`LOCK_TIMEOUT`、`report_required` は無い。
  - `find-reverse-order`: 同じ印で find A・B を始め、B の通信を先に終わらせる → 候補は A ∪ B、どちらの見出しも失われない。報告済みの印は開き直さない。
  - `find-after-finalize`: 通信中に別の処理が印を確定させる → 見出しを返さず `CONFLICT`（reason なし）。
  - `failure-report-required`: `UNAVAILABLE` のとき、未報告の候補あり → `report_required:true`、報告済み → `false`、初回で免除を保存できない → `INTERNAL`。
  - `commit-shown-generation`: `commitShown` を compact の後に呼んでも `seen` は戻らない。
  - `none-no-session`: `execute` で `none` → `UNSUPPORTED`（終了 2）。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。既存の `contract.test.ts`（operations.json）も通ること。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: 印を照合する find・read・report・none を足す"`

### Task 5: 利用報告の本文の組み立て

**Files:**
- Create: `packages/runtime/src/turn/usage.ts`
- Test: `packages/test/turn-usage.test.ts`

**Interfaces:**
- Consumes: Task 1 の `TurnRecord`・`SessionState`。
- Produces:
  ```ts
  type UsageSource = { target: string /* 接続先と認証主体の組 */; state: SessionState; turn: TurnRecord };
  type UsageTurnBody = { turn: string; session_id: string; project_id: string; shown_at: string; status: "reported"|"forced"|"missing"|"interrupted"; scenes: string[]; matched: { memory_id: string; scenes: string[] }[]; items: { memory_id: string; outcome: "used"|"skipped" }[] };
  function buildUsageRequests(sources: UsageSource[]): { target: string; body: { turns: UsageTurnBody[] }; omitted: { items: number; matched: number } }[];
  ```
- 対象は確定済み（`reported/forced/missing/interrupted`）で、`send:"queued"`、`skipUsage:false` の印だけ。
- `target` ごとに分け、20 発言ずつに区切る。同じ印は分割しない。`matched:[]` も明示する。

- [ ] **Step 1: 失敗する試験を書く**
  - `usage-batch-body`: turns.json の `usage-batch` を Task 1 の遷移だけで再現し、`expect.usageBody` と `session_id, turn` の組で完全一致させる。
  - `usage-server-model`: 作った本文が `memory-service/src/core/validate.ts` の `validate(UsageReportModel, body)` を通る。
  - `usage-limits`:
    - 報告 20 / 21 発言 → 1 / 2 要求。
    - items 100 / 101 → 100 件で、`omitted.items` は 0 / 1。
    - matched 500 / 501 → 同様。
  - `usage-missing-keeps-matched`: 検索後の missing・interrupted は `scenes`・`matched` を保ち、`items:[]`。検索前は両方 `[]`。
  - `usage-skip`: `skipUsage:true` で作った印は含めない。違う `target` は同じ要求に混ぜない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: 確定した印から利用報告の本文を組み立てる"`

### Task 6: イベントの処理（handle）と Effect

**Files:**
- Create: `packages/runtime/src/turn/handle.ts`
- Test: `packages/test/turn-handle.test.ts`

**Interfaces:**
- Consumes: Task 1〜4。
- Produces:
  ```ts
  type ContextResult =
    | { kind: "ok"; todos: Todo[]; reviewIds: string[]; memories: ContextItem[] }
    | { kind: "http"; status: 401 | 403 | 405 | number } | { kind: "timeout"; reachable: boolean } | { kind: "unreachable" };
  type HandlePorts = {
    identity(): Promise<"ok" | "unknown" | "denied">;
    context(mode: "index" | "summary", query: string): Promise<ContextResult>;   // 405 の互換 GET の判断は Adapter（3C）。ここでは結果だけ受ける
    compatGet?(query: string): Promise<ContextResult>;
    showStatus?(): Promise<{ ok: boolean; authFailed: boolean }>;
    mask(text: string): Promise<string>;
    random8(): string;
  };
  type HandleContext = { paths: StatePaths; capabilities: Capabilities; mode: "index" | "summary"; routeIndex: string; session: { ref: string; principal: string; httpSessionId: string; projectId: string }; now(): number; deadline: number; lock: Omit<LockOptions,"deadline">; diag: LockDiag; issueWrite?: StoreFaults };
  function handle(ctx: HandleContext, ports: HandlePorts, event: EventV1): Promise<Effect>;
  ```
- `Todo`・`ContextItem`・`Capabilities`・`EventV1`・`Effect` は IF-02 の型をそのまま `model.ts` に置く。
- 経路の `utterance` は、人の発言・startup・clear のたびに、本人の照合より前に新しい値に替える。
- Stop は `utterance` が一致する `latest` だけを扱う。

- [ ] **Step 1: 失敗する試験を書く**
  - B5〜B9 の表（events.md「発言時の案内」）の各行を 1 試験にする: `unwritable-todos`、`index-405`、`summary-405`、`index-401`、`summary-403`、`identity-unknown`、`index-review`、`index-review-empty`、`index-review-unknown`、`status-*`。それぞれ guidance・`block`・印の有無・ports の呼び出し回数を確かめる。
  - `background-notification`: index でも summary でも、印を変えず、ports の呼び出しは 0 回。
  - `stop-concurrent`: 同じ印に Stop を 2 つ同時に流す → block は合わせて 1 回。
  - `handle-corrupt-state`: 状態が隔離されたとき、印を案内せず、Stop でも止めない。
  - `both-unwritable-then-recover`: 経路にもセッションにも書けない発言の後、Stop の前に両方が直る → 結果を固定して記録する。古い印で止まる場合は、そのことを試験名と注釈に残す（検証済みにしない。受け入れ表の「経路にもセッションにも書けず」の行）。
  - `lock-timeout-stop`: Stop が鍵を取れない → `{enqueue:[]}` だけを返す。鍵が戻った次の Stop は、その時点の最新の印を検査する。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: イベントから状態の更新と Effect を返す handle を足す"`

### Task 7: イベント列の再生と、find-locked 以降の状態の差

**Files:**
- Create: `packages/test/turns-scenarios.test.ts`
- Create: `packages/test/fixtures/scenario-world.ts`（スタブの世界: 時計・find の結果・context・本人・鍵の保持者・送信の受け手）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/examples/turns.json`（`replay-find-locked-chain` を 1 件足す）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md`（「v1 で意図した状態の差（find-locked 以降）」の表）

**Interfaces:**
- Consumes: Task 1〜6 の公開関数だけ。
- 送信は 3D の担当。この Task では、`flush` を `buildUsageRequests` の結果を受け手に渡す偽の送信で代える。偽の受け手は `session_id, turn` で重複を除いて数える。手順の `send`（`timeout-after-accept` は受理した後に応答を失う。`accepted` は受理）も偽の受け手が解釈し、`response-lost` で受理が 1 回だけ数えられることを確かめる。`lock-owner-crash-drain` は `drain` の手順を含まないので、3B で再生する。

- [ ] **Step 1: 失敗する試験を書く**
  - `scenario:<name>`: turns.json の各シナリオを再生し、`expect` に書かれた項目だけを比べる（verification.md「イベント列の読み方」）。
  - `scenario-scope`: 3B で再生しないシナリオを、明示した一覧と照らす。一覧は `rollback`・`drain` の手順を含むもので、`rollback-open-turn-only`・`rollback-open-turn-reported`・`rollback-open-turn-fresh`・`rollback-exact-24h`・`rollback-exact-8d`・`skip-at-creation`。理由は 3F の配布と切り戻し。どちらの側に足しても試験が落ちるようにし、黙って外れることを防ぐ。
  - `lock-owner-crash`: `lockOwner:"hold"` は本物の別プロセス（Task 3 の `lock-holder.mjs`）が持つ。`"kill"` はそのプロセスを SIGKILL する。`lockTimeouts:1`、`received:1`、二重の確定は無し。
  - `replay-find-locked-chain`（残した点 6）: 3A の `failures` の `find-locked → stop-locked → before-unwritable → find-before-unwritable → report-before-unwritable` を IF-02 のイベントに直した列。v1 では find-locked の印が開いたまま残る（legacy は免除）。各手順の後の `latest`・印の `status`・`blocked`・送信待ちの数を `expect` に書き、それ以外の状態の変化を許さないことを、状態の全体の比較で確かめる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — `scenario-world.ts` の、turns.json の手順キーの解釈は verification.md の定義どおりにする。解釈できないキーが来たら試験を落とす。
- [ ] **Step 4: 文書を足す** — replay-p03a.md に、find-locked 以降の各手順で legacy と v1 の状態がどう違うかの表を書く。列は「手順・legacy・v1・理由（3A 表の語句）」。3C の再生比較は、この表の差だけを認める、と添える。`python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py` が通ること（語句の照合を含む）。
- [ ] **Step 5: 通ることを確かめる** — `cd packages && npm test`。verification.md の検査スクリプトも、`docs/superpowers/specs/2026-12-14-agent-runtime` で流して通ること。
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3B: イベント列を再生し、find-locked 以降の v1 の状態を定める"`

### Task 8: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「3B の結果」の節を足す）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（進捗の 1 行）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md` の 3C に、残した点 4・5 を受け入れ条件として足す。
  - 4: 状態表示のプロセスグループが空になったことを `process.kill(-pgid, 0)` の ESRCH で確かめる。
  - 5: 状態表示の子に `GIT_TERMINAL_PROMPT=0` を渡す。

- [ ] **Step 1: 結果を書く**。結果には ✅検証済 か ⚠️未検証 のラベルを付ける。書く内容は次のとおり。
  - 基準コミット。
  - Node の版（26 と、あれば 24 系）。
  - 追加した試験の数。
  - 鍵の試験の繰り返し回数と結果。
  - 再生しなかったシナリオと理由。
  - 「経路にもセッションにも書けない」場合の結果。
  - ロック用ファイルが増える量の見積もり（1 セッション 2 ファイル・0 バイト）。
  - macOS は未検証。
- [ ] **Step 2: 変異の確認**（CLAUDE.md・docs/TEST_DESIGN_GUIDE.md「変異の確認」）。次の 5 か所を 1 つずつ壊し、関係する試験が落ちることを確かめてから戻す。
  1. `DISPLAY_BUDGET` の比較を `<` に変える。
  2. `onStop` の停止済みの保存を消す。
  3. `withLocks` の逆順の解放を正順にする。
  4. `buildUsageRequests` の 20 発言の区切りを 21 にする。
  5. `applyFind` の `emptyReport` の取り消しを消す。

  結果を PR の説明に書く。
- [ ] **Step 3: 全体の試験** — `/code-review` で指摘を確かめ、直した後に `bash tests/run_all_tests.sh --strict` を流す。SKIPPED が 0 であること。
- [ ] **Step 4: 範囲の確認** — `git fetch origin && git log --oneline origin/main..HEAD` に、3B 以外のコミットが無いこと。`.claude/hooks`・`bin/`・`memory-service/` に差分が無いこと（`git diff --stat origin/main -- .claude/hooks bin memory-service` が空）。
- [ ] **Step 5: コミットして PR を作る** — 説明には、verification.md「PR または次回セッションに残す項目」の 7 項目を書く。

## 決めていない点（計画のレビューで判断をお願いしたいもの）

1. **ロック用ファイルを消す時期**: 3B では消さない（`lock-files-remain` で固定）。1 セッションに 2 ファイル（0 バイト）が増え続けます。消すとすれば、v1 が動いていないことを確かめられる install / update の後片付け（3F）しかない、と考えています。3F に送ってよいか。
2. **`probeLockSupport` を呼ぶ時期**: 3B では関数とキャッシュだけを作ります。SessionStart のたびか、初回と保存先が変わったときだけか、を 3C で決める案です。
3. **3B では `--session` を配布版に出さない**: CLI からは `UNSUPPORTED` のまま、試験から `executeTurn` を呼ぶだけにします。3C で Adapter と一緒につなぐ案です。
