# Phase 3B ターン付き操作と状態 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 発言の印（turn）の発行・検索・報告・停止・確定と、利用報告の本文の組み立てを、Runtime の中で状態遷移・永続化と排他・ターン付き操作・利用報告の 4 つに分けて実装する。[操作例](../specs/2026-12-14-agent-runtime/examples/operations-turn.json) と [イベント列](../specs/2026-12-14-agent-runtime/examples/turns.json) を、試験用の入口から再生して受け入れ表を満たす。

**Architecture:** `packages/runtime/src/turn/` に置く。
- 状態遷移は、時計・印・取得結果を引数に取る純粋関数（`transition.ts`）。
- 永続化（`store.ts`）は JSON を一時ファイルから置換する。
- 排他（`lock.ts`）は `node:sqlite` の `BEGIN IMMEDIATE`。
- ターン付き操作（`turnops.ts`）は、排他下で照合して読む → 鍵を放して通信 → 取り直して照合し直し、最新状態に差分を当てる。
- イベント処理（`handle.ts`）は、Adapter から渡される差し替え口（ports）だけで /context・本人・状態表示を扱う。
- 利用報告（`usage.ts`）は確定済みの印から `POST /usage/report` の本文を作るだけで、送らない。

3B は試験専用。3C〜3E での接続も試験の中で行い、利用者への配布は 3F にする（[03-runtime.md §2](../specs/2026-12-14-agent-runtime/03-runtime.md#2-小さく分けて進める順序)）。

**Tech Stack:** TypeScript（strict）、esbuild 0.28.2、Node 24 以上の `node:test`・`node:sqlite`・`node:child_process`（試験の別プロセス）。

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/`
- [03-runtime.md](../specs/2026-12-14-agent-runtime/03-runtime.md) §1・§2・§4
- [interfaces/events.md](../specs/2026-12-14-agent-runtime/interfaces/events.md)（IF-02）
- [interfaces/operations.md](../specs/2026-12-14-agent-runtime/interfaces/operations.md)（IF-01）
- [03-hook-typescript.md §5](../specs/2026-12-14-agent-runtime/03-hook-typescript.md#5-配布版の固定切り戻し)
- [verification-p03.md「3B」](../specs/2026-12-14-agent-runtime/verification-p03.md#3bターン付き操作と状態)
- [verification.md「イベント列の読み方」](../specs/2026-12-14-agent-runtime/verification.md#イベント列の読み方)

**基準:** `origin/main` の `471c9e1`（#205 のマージ）。

## 計画のレビュー（Astra、5b4d7cd）で直した点

| 指摘 | 計画での対応 |
|---|---|
| 判断 1 ロック用ファイルの削除 | 3B・3F とも自動では消さない。3F で増える量と、手で保守する必要があるかを見直す（「後続のフェーズへの引き継ぎ」） |
| 判断 2 `probeLockSupport` | 3B で `no-contention`・`no-recovery`・`error` の試験と、子プロセスの終了・回収を決める。判定できないときも v1 を始めない（Task 3） |
| 判断 3 試験専用 | 上の Architecture のとおり。単発の `none` を `UNSUPPORTED` にそろえることは了承済み |
| 1 印の重複を防ぐ範囲 | 同じ接続先・本人のすべてのセッションにまたがって、印の確認と予約を不可分にする。本人ごとの予約の索引と鍵を使う（Task 1・2・3・6） |
| 2 本人と発言の照合 | セッションの照合値（`SessionBinding`）を、操作の前と後で照らす。鍵は塩付きの HMAC の指紋だけを持つ。発言が入れ替わったときと、本人情報の期限切れの扱いを試験する（Task 1・4・6） |
| 3 Client と要求の検証 | `client.ts` を変更の対象に入れる。operations.json の `report-*` 3 件を足す。ターン用の検証を `unknown` から通す。ビルド済みの CLI で `none` を確かめる（Task 4） |
| 4 出力の成功と報告の状態 | `executeTurn` は応答と「表示の完了を知らせる情報」を分けて返す。「報告済みの印を開き直さない」を「確定済みの印を復活させない」に直す（Task 4） |
| 5 排他の合計の予算 | 通信の前と取り直しで、1 操作の待ち時間を共有する。逆順の指定を型で防ぐ。解放の順を直接観測する。Stop の並行は本物の排他で試す（Task 3・4・7） |
| 軽微 | `USAGE_MAX_*` の定義元を constants.ts に直す。再生しないのは 62 件中 6 件（新規 1 件を足すと 63 件中 57 件を再生）。連鎖の再生は `stop-before-unwritable` まで追う |

## 再レビュー（Astra、c1ad7fd）で直した点

| 指摘 | 計画での対応 |
|---|---|
| 1 印の予約・保存・掃除の競合 | 印の発行は、通信を終えた後に、経路 → 本人 → 対象のセッション 1 つの順で鍵を取る。そのまま、発言と本人を照らし直し、予約の保存 → セッションの保存までを一続きで行う。「本人とセッションの鍵を同時に持たない」をやめる（複数のセッションの鍵を同時に持たない決まりは残す）。予約の掃除は、本人と持ち主のセッションの鍵の下で、持ち主が変わっておらず、その印がセッションに確実に無いときだけ外す。予約の時刻だけでは外さず、読めなければ保留する。予約の索引が隔離されたら、作り直せるまで発行しない（Task 1・3・6・7） |
| 2 セッションの鍵のファイル名 | IF-02 のとおり `locks/<sessionRef>.sqlite` にそろえる。パスを作る関数を `lockFile` の 1 つにし、find・Stop・巡回・掃除・別プロセスの試験で共有する（Task 2・3） |
| 3 待ちの予算と絶対の期限 | `LockBudget` に絶対の期限を持たせ、次に待てる時間を `max(0, min(limitMs - spentMs, deadline - now()))` で求める。500 ms と 300 ms の両方を 1 回の操作で試験する（Task 3・4） |
| 4 team の照らし直しと HTTP の位置 | 鍵の中の `binding()` はローカルの照合に限る。team の read は、鍵を放した状態で `/me` を呼び、取り直した後に、その結果とローカルの状態を照らす。`report`・`none` は HTTP 0 回のまま（Task 4） |
| 補足 | 単発の `read` は今の形のままにし、`session_id` を返すのはターン付き用の `readTurn` だけにする。塩を初回に同時に作っても全プロセスが同じ値を使う。試験用の子プロセスは、取得の通知が来なくても PID で止めて回収できる |

## 計画の承認（Astra、b023a3c）で足した確認

印の発行の途中で異常終了し、経路の最後の保存が終わっていない印では、Stop が止まらないようにする（Astra の `check-issue.mjs` で、セッションを保存した直後の異常終了と、経路だけに書けない場合に、今の照合が通ってしまうことを再現）。
- 経路に `stopTurn`（Stop の対象にしてよい印）を持たせる。人の発言・startup・clear で `utterance` を替えるときに null にし、発行の最後の経路の保存で印を入れる。compact・resume では前の値を残す。
- Stop は、経路・本人・`utterance` に加えて、`stopTurn` と `latest` が一致するときだけ扱う。明示的な遅延の報告（`report`）にはこの条件を使わない。
- Task 1・6・7 に試験を入れる。保存がすべて終わった後のホストの画面表示は、3B では確かめない。

## Global Constraints

- **変えないもの**: 既存の Hook（`.claude/hooks/`）、`bin/isac`・`bin/isac-memory-report`、Memory Service の REST と DB、legacy の再生の基準データ（`tests/replay/golden/`）。単発の `find/read/save` の出力の形も変えない。
- **配布版から呼ばない**: `packages/cli/src/main.ts` は 3B でも `--session` を受け付けない。今の CLI は、`--session` を `INVALID_INPUT`（終了 2、「使える引数は --json と --agent だけです」）で断っており、これを変えない。ターン付き操作は、試験から `executeTurn` を直接呼ぶ。
- **単発の none**: 今の CLI は、`validateRequest` が先に `none` を知らない操作として `INVALID_INPUT`（終了 2）で断る。3B では `none` を知っている操作にし、`--session` の無い `none` を `UNSUPPORTED`（終了 2）にする（operations-turn.json の `none-no-session`）。単発の `report` は今も `UNSUPPORTED` で変わらない。これが単発の CLI の唯一の変更。
- **Node と依存**: Node は 24 以上。runtime の依存は増やさない（`node:sqlite` は標準）。
- **状態の場所**: `$ISAC_GLOBAL_DIR/state/runtime/v1/`。
  - セッション: `sessions/<sessionRef>.json`
  - 経路: `routes/<経路の索引>.json`
  - 本人ごとの印の予約: `principals/<principalKey>.json`
  - 鍵: セッションは `locks/<sessionRef>.sqlite`（IF-02 のとおり）、経路は `locks/route-<経路の索引>.sqlite`、本人は `locks/principal-<principalKey>.sqlite`。パスは `lockFile(paths, kind, id)` の 1 か所で作り、ほかで組み立てない（違うパスだと別々の鍵が取れてしまう）
  - 鍵の指紋の塩: `secret/fingerprint-salt`
  - ディレクトリは 0700、ファイルは 0600。
- **鍵の順序**: 経路 → 本人 → セッションの順でだけ取る。異なるセッションの鍵を同時に持たない（セッションの鍵は 1 回に 1 つ）。印の発行と予約の掃除では、本人の鍵と対象のセッション 1 つの鍵を一緒に持つ。通信中はどの鍵も持たない。
- **sessionRef と principalKey**:
  - sessionRef は、`JSON.stringify([正規化した接続先, 認証主体, projectId, agent, sessionId])` を UTF-8 にした SHA-256 の小文字 16 進 64 桁。
  - principalKey は、`JSON.stringify([正規化した接続先, 認証主体])` の SHA-256。
  - 認証主体は `user:<user_id>` か `anonymous`。
- **照合値（SessionBinding）**: 接続先・鍵の指紋・起点のハッシュ・agent・projectId・認証主体・team_id。
  - 鍵の指紋は、`secret/fingerprint-salt`（初回に 32 バイトの乱数で作る）を鍵にした HMAC-SHA256。生の鍵は保存しない。
  - 経路の選択は 3B では試験の固定値でよい。ただし、照合値は試験から差し替えられるようにする。
- **印**: 小文字 16 進 8 桁（`/^[0-9a-f]{8}$/`）。同じ接続先・本人の手元に残る、すべてのセッションの印と重ならないようにする。重なれば取り直す。予約できなければ印を案内しない。
- **時間の値**:
  - 表示予算は UTF-8 で 24,000 バイト（ちょうどは含める）。
  - 遅延の確定は最後の更新から 24 時間を超えたとき（ちょうど 24 時間は未確定）。
  - 期限切れは、最後の発言・操作による更新から 8 日以上。巡回・再送・自動確定では延長しない。
  - 鍵の待ちは、1 回の操作（通信の前と取り直しの合計）で 2 秒まで、かつ呼び出しの絶対の期限まで。次に待てる時間は `max(0, min(2000 - これまでに待った時間, 期限 - 今))`。通信の時間は、呼び出しの期限にだけ効き、待ちの合計には数えない。
- **利用報告の上限**: 1 要求は最大 20 発言、`items` は先頭 100 件（used → skipped の順）、`matched` は先頭 500 件。値の正は `memory-service/src/core/constants.ts` の `USAGE_MAX_TURNS`・`USAGE_MAX_ITEMS`・`USAGE_MAX_MATCHED`。自前の数字を書かない。試験では `validate.ts` の `validate(UsageReportModel, …)` を使う。
- **エラー**:
  - 排他の時間切れは `{code:"CONFLICT", reason:"LOCK_TIMEOUT", retryable:false}`（終了 5）。`report_required` を付けない。
  - それ以外の `CONFLICT` には `reason` を付けない。
  - 照合値の不一致は `DENIED`（終了 3）。
  - 破損・読み書きの失敗は競合と混同しない（`INTERNAL`）。
- **排他の決まり**:
  - 鍵のファイルを時刻や PID で奪わない。消さない。置き換えない（3B・3F とも）。
  - 通信・子処理の前に、取った鍵を逆順に放す（`ROLLBACK` と `close`）。
  - 鍵を取れなければ、排他なしで更新しない。
- **診断に残してよいもの**: 操作名・段階・理由・件数だけ。印・本人・パス・検索語・本文・鍵の指紋を残さない。
- **試験の隔離**: 一時ディレクトリを `ISAC_GLOBAL_DIR` にする。本人の `~/.isac` に触れない。別プロセスの試験は、終わりに子が残っていないことを確かめる。
- **コミット**: 末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. 状態ファイルが途中で切れている、または未知の `v` → 印を案内しない。上書きも削除もせず `quarantine/` に移す。次の発言は新しい状態で始める（Task 2 `store-corrupt`、Task 6 `handle-corrupt-state`）。
2. 同じ印で find を 2 つ並べ、逆の順に終わる → どちらの候補も消えない。確定済みの印を復活させない（Task 4 `find-reverse-order`）。
3. 別々のセッションが同時に印を発行し、乱数が同じ 8 桁を返す。その間に予約の掃除も走る → 同じ印が 2 つのセッションに残らない。予約できなければ案内しない（Task 6 `turn-unique-across-sessions`、Task 7 `issue-prune-race`）。
4. 鍵を持つ別プロセスが SIGKILL で止まる → 次の操作が同じファイルで鍵を取れる。二重の確定・二重の送信待ちが無い（Task 3 `lock-crash`、Task 7 `lock-owner-crash`）。
5. find の通信中に鍵・接続先・本人などが変わる → 古い本文や候補を返さず `DENIED`（Task 4 `binding-change-*`）。

## 作業単位と検証の分け方

| 単位 | Task | 単独で確かめる方法 |
|---|---|---|
| 状態遷移 | 1・6 | 純粋関数の表形式の試験（Task 1）。差し替え口を使った `handle` の試験（Task 6） |
| 永続化と排他 | 2・3 | 一時ディレクトリでの読み書き・障害の差し込み。別プロセスでの鍵の取り合い |
| ターン付き操作 | 4 | 本物の `createClient` と偽の fetch を使う `executeTurn` の試験。操作例 24 件の照合。ビルド済みの CLI での確認 |
| 利用報告の組み立て | 5 | `usage-batch` の `usageBody` との完全一致と、サービスの `UsageReportModel` での検証 |
| 統合 | 7 | turns.json の対象の全シナリオを、一時領域の本物の状態と排他で再生する |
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
  - `principalKey(p: { url: string; principal: string }): string`
  - `routeIndex(agent: string, sessionId: string): string`。`agent + "\n" + sessionId` の SHA-256。
  - `keyFingerprint(salt: Buffer, apiKey: string | null): string`。鍵が無ければ `"none"`。
  - `pickTurn(random8: () => string, taken: ReadonlySet<string>): string | null`。最大 16 回取り直し、すべて重なれば null。
- Produces `model.ts`:
  ```ts
  type MatchScene = Scene | "extra" | "none";
  type TurnStatus = "open" | "reported" | "forced" | "missing" | "interrupted" | "exempt";
  type TurnReport = { use: string[]; skip: string[]; unread: "rest" | string[]; at: string };
  type SessionBinding = { url: string; keyFingerprint: string; originHash: string; agent: string; projectId: string; principal: string; teamId: string | null };
  type TurnRecord = {
    turn: string; createdAt: string; updatedAt: string; utterance: string; displayGen: number;
    scenes: Scene[]; candidates: string[]; matched: Record<string, MatchScene[]>; overflow: string[];
    searched: boolean; report: TurnReport | null; emptyReport: boolean; blocked: boolean;
    status: TurnStatus; finalizedAt: string | null; send: "none" | "queued" | "skip"; skipUsage: boolean;
  };
  type SessionState = {
    v: 1; sessionRef: string; binding: SessionBinding; httpSessionId: string;
    latest: string | null; displayGen: number; seen: string[]; injected: string[];
    turns: Record<string, TurnRecord>; updatedAt: string;
  };
  type RouteState = { v: 1; utterance: string; sessionRef: string | null; stopTurn: string | null; updatedAt: string };
  type PrincipalTurns = { v: 1; reserved: Record<string /* turn */, { sessionRef: string; at: string }> };
  ```
- Produces `transition.ts`。どれも状態を書き換えず、新しい値を返す。
  - `startSession(s, reason: "startup"|"clear"|"compact"|"resume", now): SessionState`
  - `beginHumanUtterance(s, now): SessionState`
  - `issueTurn(s, turn, utterance, skipUsage, now): SessionState`
  - `applyFind(s, turn, hits: { scene: Hit[]; extra: Hit[] }, selected: Scene[], now): { state; shown: Hit[]; seenCount: number; truncated: boolean; reportRequired: boolean; gen: number }`
  - `applyFindFailure(s, turn, now): { state; reportRequired: boolean | null }`。初回で候補も報告も無ければ免除にする。null は要否不明。
  - `applyReport(s, turn, r: Omit<TurnReport,"at">, now): { state } | { error: "UNKNOWN_ID" | "OVERLAP" | "UNCOVERED" | "CLOSED" | "NOT_SEARCHED" }`
  - `applyNone(s, turn, now): { state; recorded: boolean; reportRequired: boolean } | { error: "CLOSED" }`
  - `commitShown(s, turn, ids: string[], gen: number): SessionState`。`gen` が `s.displayGen` と違えば何もしない。
  - `onStop(s, a: { canBlock: boolean; turnCommands: boolean; utteranceOk: boolean; routeStopTurn: string | null }, now)`。`routeStopTurn !== s.latest` なら何もしない（状態も変えない）。戻り値は `{ state; block?: { turn: string; reason: "find" | "report" } }`。
  - `sweep(s, now): { state; interrupted: number; expired: number }`
  - `reserveTurn(p: PrincipalTurns, turn, sessionRef, now): PrincipalTurns`
  - `pruneReservation(p: PrincipalTurns, turn: string, owner: { ref: string; state: "absent" | "unreadable" | { turns: ReadonlySet<string> } }): PrincipalTurns`。1 つの予約について、次のときだけ外す: 予約の持ち主が `owner.ref` のまま、かつ持ち主のセッションが無い（`absent`）か、そのセッションにその印が無い。`unreadable`（隔離・読み書きの失敗）なら外さない。予約の時刻では外さない（印の期限はセッション側の `sweep` が決め、その後にこの関数が外す）。
  - `headlineLineBytes(h: Hit): number`
- 定数: `DISPLAY_BUDGET = 24_000`、`DELAY_MS = 86_400_000`、`EXPIRE_MS = 8 * 86_400_000`。

- [ ] **Step 1: 失敗する試験を書く**（`turn-transition.test.ts`）。試験名と期待値は次のとおり。
  - `session-ref`: 既知の入力の SHA-256 が固定値になる。要素の順を入れ替えると値が変わる。`principalKey` も同じ。
  - `key-fingerprint`: 同じ塩と鍵で同じ値。塩か鍵が違えば違う値。値に鍵の文字列が含まれない。
  - `pick-turn`: 乱数が予約済みの印を 2 回返した後に新しい値を返す → 3 回目の値になる。16 回とも予約済み → null。
  - `budget-boundary`: 合計 23,999 / 24,000 / 24,001 バイトで、`shown` の件数がそれぞれ全件 / 全件 / 1 件減る。見出しには CR・LF・絵文字と `review_flag:"needs_review"` を含める。2 回目の `applyFind` で、あふれた ID が返る。`headlineLineBytes({id:"m1", headline:"a\r\n\nb", review_flag:"needs_review", scenes:[]})` は `"- a b (id: m1) ⚠️要確認\n"` の UTF-8 の長さ。
  - `seen-count-150`: 150 件のうち先頭 100 件が `seen` にあり、scene と extra に同じ ID がある → `seenCount === 100`、100 件目より後の新規も返る。予算を超えた後の既出 1 件は 1 回だけ数える。
  - `empty-vs-seen-only`:
    - 初回 0 件 → `reportRequired:false` で `emptyReport:true`。
    - その後に新規 1 件 → `reportRequired:true` で `emptyReport:false`。
    - 既出だけ → `seenCount:2` で `reportRequired:true`。
  - `retry-after-report`: 未確定で候補があり報告済みの印に、再検索が成功（追加 0 件でも）→ 前の報告を取り消し、`reportRequired:true`。`applyFindFailure` では前の報告を残し、`reportRequired:false`。
  - `report-validation`: 未知の ID、use と skip の重複、どれにも分類されない ID、確定済みの印は、それぞれ表のエラーになり、状態は同じオブジェクトのまま。
  - `none-table`: operations.md「報告要否の読み方」の 3 行のとおりの `{recorded, reportRequired}`。
  - `stop-once`:
    - 未報告・検索後 → 1 回目は `block.reason:"report"`、2 回目は `missing`。
    - 検索前 → `"find"`。
    - `canBlock:false` または `turnCommands:false` → `missing`。
    - `utteranceOk:false` → 何もしない。
  - `stop-requires-route-final`: `latest` があっても `routeStopTurn` が null・別の印 → block も確定も無く、状態は同じオブジェクト。`routeStopTurn === latest` なら `stop-once` と同じ動き。遅延の `applyReport` は `routeStopTurn` に関係なく受け付ける。
  - `start-reasons`: 未報告・報告済み・停止済みの印ごとに、startup / clear / compact / resume の後の `latest`・`blocked`・`seen`・`injected` が遷移表どおり。
  - `late-report-24h`: 切り離した印に報告し、最後の更新から 24 時間ちょうどの `sweep` では open、24 時間 + 1 ms では reported（停止済みなら forced）。
  - `injected-generation`: 遅れて確定した use / skip が `injected` に入るのは resume の後だけ。compact・startup・clear の後は入らない。
  - `commit-shown-generation`: compact 前の `gen` で遅れて `commitShown` しても `seen` は変わらない。compact 後に同じ印で新しく `applyFind` した結果の `gen` なら `seen` に入る。
  - `sweep-expire`: 8 日ちょうどで期限切れになり、`expired` に数える。巡回では `updatedAt` を延ばさない。
  - `prune-reservation`:
    - 持ち主が同じでセッションに印がある → 残す。予約から 8 日でも、印の最後の更新から 7 日なら残す。
    - 持ち主が同じでセッションに印が無い、またはセッションが無い → 外す。
    - 持ち主が別のセッションに変わっている → 外さない。
    - `unreadable` → 外さない。
  - `skip-usage-at-issue`: `skipUsage:true` で発行した印は、確定しても `send:"skip"`。その後に送信禁止を解いても `queued` にならない。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`。`turn/transition` が無いのでビルドで落ちる。
- [ ] **Step 3: 実装する**
  - `applyFind` は scene → extra の順で ID の重複を除く。既出は表示しないが `matched` には足す。
  - 予算は先頭から足し、最初に超えたところで残りの新規をすべて `overflow` に回す。
  - `matched` は場面の和集合を取り、通常の場面に一致したら `extra` を除く。場面の無い項目は `["none"]`。
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`
- [ ] **Step 5: コミットする** — `git add packages/runtime/src/turn packages/test/turn-transition.test.ts && git commit -m "Phase 3B: 発言の印の状態と遷移を純粋関数で足す"`

### Task 2: 状態の永続化

**Files:**
- Create: `packages/runtime/src/turn/store.ts`
- Test: `packages/test/turn-store.test.ts`

**Interfaces:**
- Consumes: Task 1 の `SessionState`・`RouteState`・`PrincipalTurns`。
- Produces:
  ```ts
  type StatePaths = { root: string; sessions: string; routes: string; principals: string; locks: string; quarantine: string; secret: string };
  function statePaths(globalDir: string): StatePaths;              // <globalDir>/state/runtime/v1/...
  type ReadResult<T> = { kind: "ok"; value: T } | { kind: "absent" } | { kind: "quarantined"; reason: "corrupt" | "unknown-format" };
  function readSession(p: StatePaths, ref: string): ReadResult<SessionState>;
  function writeSession(p: StatePaths, ref: string, s: SessionState, f?: StoreFaults): void;   // 失敗は IsacError("INTERNAL")
  function readRoute(p: StatePaths, index: string): ReadResult<RouteState>;
  function writeRoute(p: StatePaths, index: string, r: RouteState, f?: StoreFaults): void;
  function readPrincipal(p: StatePaths, key: string): ReadResult<PrincipalTurns>;
  function writePrincipal(p: StatePaths, key: string, v: PrincipalTurns, f?: StoreFaults): void;
  function fingerprintSalt(p: StatePaths): Buffer;                  // 無ければ 32 バイトの乱数で 0600 に作る。一時ファイルから link で置き、先に置かれていればそれを読む
  function lockFile(p: StatePaths, kind: "route" | "principal" | "session", id: string): string;  // session は <locks>/<sessionRef>.sqlite
  type StoreFaults = { failWrite?: boolean; crashBeforeRename?: boolean; crashAfterRename?: boolean };
  ```
  - `crash*` は、そこで `StoreCrash` を投げる試験用の差し込み口。

- [ ] **Step 1: 失敗する試験を書く**
  - `store-roundtrip`: 3 種類とも、書いて読むと同じ値になる。ディレクトリは 0700、ファイルは 0600（`fs.statSync().mode & 0o777`）。
  - `store-corrupt`: 途中で切れた JSON・`v:2`・`turns` が配列、の 3 通り。どれも `quarantined` になり、元のファイルは `quarantine/` に移る（消さない）。その後の `readSession` は `absent`。
  - `store-crash-points`: `crashBeforeRename` の後に読むと前の状態、`crashAfterRename` の後に読むと新しい状態になる。一時ファイルは次の書き込みで片付く。
  - `store-write-fail`: `failWrite` で `INTERNAL`。前の状態はそのまま残る。
  - `store-no-secrets`: 書いたファイルに、検索語・本文・生の鍵に当たる試験の文字列が含まれない。塩のファイルは 0600。
  - `salt-concurrent`: 塩の無い状態で、4 つの子プロセスが同時に `fingerprintSalt` を呼ぶ → 全員が同じ 32 バイトを返す。
  - `lock-file-path`: `lockFile(p,"session",ref)` が `<root>/locks/<ref>.sqlite` になる。`packages/runtime/src/turn/` の中で、`locks/` のパスを `lockFile` 以外で組み立てていない（ソースの grep で確かめる）。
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
  type LockStage = "before-request" | "reacquire" | "stop" | "sweep" | "issue" | "write";
  class LockTimeout extends Error {}
  /** 1 回の操作で共有する待ちの予算。通信の前と取り直しの両方で同じものを使う */
  type LockBudget = { readonly limitMs: number; readonly deadline: number; spentMs: number };
  function newLockBudget(o: { deadline: number; maxWaitMs?: number /* 2000 */ }): LockBudget;
  function remainingWait(b: LockBudget, now: number): number;   // max(0, min(limitMs - spentMs, deadline - now))
  type LockOptions = { now: () => number; sleep: (ms: number) => Promise<void>; pollMs?: number /* 20 */; trace?: (e: { kind: "acquire" | "release"; name: "route" | "principal" | "session" }) => void };
  type LockSet = { route?: string; principal?: string; session?: string };   // それぞれ lockFile が返すパス。名前で渡し、順序は経路 → 本人 → セッションに固定。session は 1 つだけ
  function withLocks<T>(set: LockSet, budget: LockBudget, o: LockOptions, fn: () => Promise<T> | T): Promise<T>;
  function installSqliteWarningFilter(): void;
  function probeLockSupport(locksDir: string, o: { spawnHolder: (file: string) => Promise<{ pid: number; kill(): Promise<void> }>; cacheFile: string; now: () => number; timeoutMs?: number /* 2000 */ }): Promise<{ ok: boolean; reason?: "no-contention" | "no-recovery" | "error" }>;
  ```
- `withLocks` の決まり:
  - 取るのは `BEGIN IMMEDIATE`（`PRAGMA busy_timeout=0`）。
  - `SQLITE_BUSY`（errcode 5）だけを待ち直す。待つ間隔は `pollMs` と `remainingWait` の短い方にし、待った時間は `budget.spentMs` に足す。
  - 後ろの鍵が競合したら、先に取った鍵も放してから最初からやり直す。
  - `remainingWait` が 0 になったら `LockTimeout`。
  - `finally` で逆順に `ROLLBACK`・`close` する。取得に失敗しても接続は閉じる。
- `node:sqlite` は `withLocks` の中で動的に読み込み、その前に `installSqliteWarningFilter()` を呼ぶ。
  - SQLite の `ExperimentalWarning` だけを捨てる。ほかの警告は標準エラーに出す。
- `lock-holder.mjs` は、起動したらすぐ PID を標準出力に書き、取得できたら別の行で知らせる。試験は、取得の知らせが来なくても PID で止めて回収する。
- `probeLockSupport` は、名前で判断しない。実際の `locksDir` で次を確かめる。
  1. 別プロセスが鍵を持っている間に、こちらが `SQLITE_BUSY` になる。
  2. そのプロセスを SIGKILL した後に、同じファイルで取れる。

  結果は `cacheFile`（`state/runtime/v1/lock-support.json`）に、`locksDir` の realpath・`st_dev`・判定・時刻として残す。判定できないとき（子が起動しない・時間切れ・例外）は `ok:false` にし、v1 を始めない。どの場合も子を止めて回収（`waitpid` 相当の `exit` を待つ）してから返す。いつ呼ぶかは 3C で決める（初回の利用前と保存先の変更時を基本にする。発言のたびに別プロセスを起動しない）。

- [ ] **Step 1: 失敗する試験を書く**
  - `lock-busy-then-free`: 同じプロセスの 2 つ目の `withLocks` は、1 つ目が終わるまで待ってから取れる。1 つ目が持ち続けると `LockTimeout` になる。
  - `lock-shared-budget`: 偽の時計で、通信の前に 1,500 ms 待たせる。
    - 取り直しの時点で期限まで 3,000 ms → 500 ms 待って `LockTimeout`。
    - 取り直しの時点で期限まで 300 ms → 300 ms 待って `LockTimeout`（1,500 > 300 だからと即座に切らない）。
    - どちらも、最後の待ちの間隔が残りを超えない。
  - `lock-crash`: `lock-holder.mjs` が取得を知らせた後に SIGKILL → 次の `withLocks` が 100 ms 以内に取れる。これを 5 回繰り返す。
  - `lock-order`: 経路 → 本人 → セッションを取る処理、本人 → セッションを取る処理、セッションだけを取る処理を同時に走らせる → デッドロックせず、どれも 2 秒以内に終わる。`trace` で、取得が常に経路 → 本人 → セッションの順であることを確かめる。
  - `lock-release-order`: `trace` で、解放が取得の逆順であることを直接確かめる。
  - `lock-one-session`: セッションの鍵を 2 つ持とうとする呼び出し（`withLocks` の中から別のセッションの `withLocks`）は `INTERNAL`。
  - `lock-no-steal`: 鍵を持つプロセスが生きている間は、ファイルの時刻を 1 日前にしても取れない。ファイルは消えていない。
  - `lock-release-before-io`: `withLocks` を抜けた直後に、別の接続で経路・セッションの両方の鍵を取れる。
  - `lock-files-remain`: 処理の後も `.sqlite` は 0 バイトで残る（消さないことを固定する）。
  - `lock-diag-once`: 時間切れ 1 回で診断が 1 件だけ、内容は `{op, stage, reason, count:1}`。待ち直しの回数は数えない。
  - `sqlite-warning-filter`: 子プロセスで `installSqliteWarningFilter()` の後に `process.emitWarning("SQLite is an experimental feature …","ExperimentalWarning")` → 標準エラーは空。別の警告は出る。
  - `probe-ok`・`probe-no-contention`・`probe-no-recovery`・`probe-error`:
    - 本物の別プロセス → `ok:true`。
    - 鍵を持たない偽の別プロセス → `no-contention`。
    - SIGKILL の後も鍵を返さない偽の仕組み（取得を常に BUSY にする差し込み）→ `no-recovery`。
    - 起動しない子・時間切れ → `error`。
    - どれも、返った後に子の pid が残っていない（`process.kill(pid, 0)` が ESRCH）。キャッシュのファイルに realpath と `st_dev` が入る。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。Node 24 系が nvm にあれば `PATH` を替えて同じ試験を流し、版と結果を Task 8 の記録に書く。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: node:sqlite で状態の排他を取り、保存先で使えるかを確かめる"`

### Task 4: ターン付き操作（find・read・report・none）

**Files:**
- Create: `packages/runtime/src/turn/turnops.ts`
- Create: `packages/runtime/src/turn/validate-turn.ts`
- Modify: `packages/client/src/client.ts`（find の本文に任意の `session_id`、read に任意の印。内部の応答に `session_id` を残す）
- Modify: `packages/runtime/src/types.ts`（`input.turn`、`report`・`none` の要求、`seen_count`・`report_required`・`error.reason`）
- Modify: `packages/runtime/src/validate.ts`（`none` を知っている操作にする。`turn` 付きの単発は従来どおり `UNSUPPORTED`）
- Modify: `packages/runtime/src/execute.ts`（`--session` の無い `none` を `UNSUPPORTED` にする）
- Test: `packages/test/turnops.test.ts`、`packages/test/client.test.ts`（追記）、`packages/test/cli.test.ts`（追記）

**Interfaces:**
- Consumes: Task 1〜3。
- Produces:
  ```ts
  // client.ts（単発の出力の形は変えない）
  find(projectId, body: { scenes; query; extra; session_id?: string }): Promise<{ scene: Hit[]; extra: Hit[] }>;
  read(id: string): Promise<MemoryRow>;                                                   // 単発。今のまま（session_id を返さない）
  readTurn(id: string, turn: string): Promise<MemoryRow & { session_id: string | null }>;  // ターン付き。?turn= を付ける。欠けていれば null
  // validate-turn.ts
  function validateTurnRequest(raw: unknown): { ok: true; request: TurnRequest } | { ok: false; response: V1Response; exit: 2 };
  // turnops.ts
  type TurnContext = RuntimeContext & {
    sessionRef: string; httpSessionId: string; paths: StatePaths;
    binding(): SessionBinding;                   // ローカルの照合値（接続先・鍵の指紋・起点・agent・project）。鍵の中で呼ぶ。試験から差し替える
    me(): Promise<{ principal: string; teamId: string | null }>;   // team の read の返却の前だけ、鍵を放した状態で呼ぶ
    lock: LockOptions; maxWaitMs?: number; deadline: number; now: () => number; diag: LockDiag;
  };
  type TurnResult = { response: V1Response; exit: 0 | 2 | 3 | 4 | 5; shown?: { turn: string; ids: string[]; gen: number } };
  function executeTurn(ctx: TurnContext, raw: unknown): Promise<TurnResult>;
  function commitShown(ctx: TurnContext, shown: NonNullable<TurnResult["shown"]>): Promise<void>;  // 出力に成功してから呼ぶ
  ```
- 公開の JSON（`response`）は今の Schema のまま。`shown` は内部の値で、出力しない。
- 順序は IF-02「状態を更新するときの順序」1・3 のとおり。
  1. `newLockBudget` を作る。鍵を取って、印と `binding()` を状態の照合値と照らし、放す（鍵の中では HTTP を使わない）。
  2. マスク → `client.find`（照合済みの `session_id` を付ける）。
  3. 同じ予算で鍵を取り直し、`binding()` と印の状態を照らし直す。そのうえで最新の状態に `applyFind` を当て、保存してから応答する。
- `read` は `readTurn` を使う。暫定の記憶は、応答の `session_id` が照合済みの値と一致するときだけ返す（欠けていれば返さない）。
- team の記憶の read は、鍵を放した状態で `me()` を呼び、本人と今の所属を得る。鍵を取り直した後に、その結果を状態の本人と記憶の `scope_id` に照らす。合わなければ `DENIED`。project・global の read と、`report`・`none` では `me()` を呼ばない。
- `report`・`none` はローカルの照合だけで、HTTP は 0 回（本人情報の期限が切れていても）。有効な古い印への遅延報告は受ける。Stop の「最新の印」の判定を流用しない。
- `save` は `UNSUPPORTED`（"save は単発で実行してください"）。

- [ ] **Step 1: 失敗する試験を書く**
  - `client-turn-requests`（client.test.ts）: 本物の `createClient` と偽の fetch で、URL・本文・変換の結果を確かめる。
    - 印付きの read は `/memory/m1?turn=abcd1234`、単発は `/memory/m1`。
    - find の本文に `session_id`。単発の find では付けない。
    - 応答の `session_id` が内部の結果に残る。単発の `execute` の出力には出ない。
  - `operations-turn-contract`: operations-turn.json の 21 件に、operations.json の `report-local`・`report-overlap`・`report-closed` の 3 件を足した 24 件を、`validateTurnRequest` → `executeTurn` の順で実行する（型のキャストで検証を飛ばさない）。
    - `response` と `exit` を比べる（メッセージは code・reason・retryable・report_required で比べる）。response.schema.json での検証も通す。
    - 足した 3 件は、有効なセッションでも流す。
    - `none-no-session` は単発の経路（`validateRequest` → `execute`）を通す。
    - 不正な入力（`none-no-input`・`none-extra-key`・`turn-find-no-turn` など）では HTTP は 0 回。
    - 既存の `contract.test.ts`（operations.json の単発 20 件）もそのまま通る。
  - `cli-none-unsupported`（cli.test.ts）: ビルド済みの `dist/cli.mjs` に標準入力で要求を渡し、終了値と code を確かめる。
    - `{"v":1,"op":"none","input":{"turn":"abcd1234"}}` → `UNSUPPORTED`（終了 2）。
    - 同じ要求に `--session <64 桁>` を付ける → 今と同じ `INVALID_INPUT`（終了 2）。
    - `report` → 今と同じ `UNSUPPORTED`。
    - 変わるのは `none` だけ。
  - `find-locked-before` / `find-locked-after`: 鍵を別の接続で持たせる。
    - 通信の前で時間切れ → HTTP 0 回、状態は変わらない。
    - 通信の後で時間切れ → HTTP 1 回、結果を捨て、状態と競合相手の更新はそのまま。
    - どちらも `CONFLICT`・`LOCK_TIMEOUT`、`report_required` は無い。診断は 1 件。
  - `find-shared-budget`: 偽の時計で通信の前に 1,500 ms 待たせる → 取り直しは 500 ms で時間切れになる。
  - `find-locks-free-during-io`: 偽の fetch の中から、別の接続で経路とセッションの両方の鍵を取れる。
  - `find-reverse-order`: 同じ印で find A・B を始め、B の通信を先に終わらせる → 候補は A ∪ B で、どちらの見出しも失われない。確定済みの印は復活させない。
  - `find-after-finalize`: 通信中に別の処理が印を確定させる、または期限切れにする → 見出しを返さず `CONFLICT`（reason なし）。
  - `binding-change-*`: find と read の通信中に、接続先・鍵（指紋）・起点・agent・project を 1 つずつ変える → 取り直しの後の照合で `DENIED`。team の read では、`me()` の本人・所属を変える。古い本文や候補を返さない。状態は変わらない。
  - `read-scope-turn`: 本物の `createClient` と偽の fetch で、同じ ID の記憶について次を確かめる。
    - project の一致・不一致。
    - team で、状態に残る所属と `me()` の今の所属が違う → `DENIED`。
    - global。
    - 暫定の `session_id` の一致・不一致・欠落（返すのは一致だけ）。
  - `me-outside-lock`: 偽の fetch の `/me` の中から、別の接続で経路とセッションの鍵を取れる。
  - `client-read-unchanged`（client.test.ts）: 単発の `read` の内部の結果のキーは今の試験のまま（`session_id` を足さない）。
  - `failure-report-required`: `UNAVAILABLE` のとき、未報告の候補あり → `report_required:true`、報告済み → `false`、初回で免除を保存できない → `INTERNAL`。
  - `retry-after-report-op`: 未確定で候補があり報告済みの印に、再検索が成功 → 前の報告を取り消して `report_required:true`。通信の失敗なら前の報告を残す。
  - `shown-then-commit`:
    - `executeTurn` の `shown` を `commitShown` に渡すと `seen` に入る。
    - 出力に失敗したことにして渡さない → 次の find でも同じ見出しが出る。
    - compact の後に古い `shown` を渡しても入らない。compact の後に同じ印で取り直した `shown` は入る。
  - `report-none-offline`: 本人情報の期限が切れた状態で `report`・`none` → 偽の fetch の呼び出しは 0 回で成功する。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる** — `cd packages && npm test`。既存の `contract.test.ts`・`client.test.ts` も通ること。
- [ ] **Step 5: コミットする** — `git commit -m "Phase 3B: 印と本人を照合する find・read・report・none を足す"`

### Task 5: 利用報告の本文の組み立て

**Files:**
- Create: `packages/runtime/src/turn/usage.ts`
- Test: `packages/test/turn-usage.test.ts`

**Interfaces:**
- Consumes: Task 1 の `TurnRecord`・`SessionState`。
- Produces:
  ```ts
  type UsageSource = { target: string /* principalKey */; state: SessionState; turn: TurnRecord };
  type UsageTurnBody = { turn: string; session_id: string; project_id: string; shown_at: string; status: "reported"|"forced"|"missing"|"interrupted"; scenes: string[]; matched: { memory_id: string; scenes: string[] }[]; items: { memory_id: string; outcome: "used"|"skipped" }[] };
  function buildUsageRequests(sources: UsageSource[]): { target: string; body: { turns: UsageTurnBody[] }; omitted: { items: number; matched: number } }[];
  ```
- 対象は確定済み（`reported/forced/missing/interrupted`）で、`send:"queued"` の印だけ。
- `target` ごとに分け、20 発言ずつに区切る。同じ印は分割しない。`matched:[]` も明示する。
- 変換後のバイト数の上限（`USAGE_MAX_REPORT_BYTES`）で分ける処理と 422 の扱いは 3D の担当にする（下の「後続のフェーズへの引き継ぎ」）。3B は件数と形の上限だけを守る。

- [ ] **Step 1: 失敗する試験を書く**
  - `usage-batch-body`: turns.json の `usage-batch` を Task 1 の遷移だけで再現し、`expect.usageBody` と `session_id, turn` の組で完全一致させる。
  - `usage-server-model`: 作った本文が `validate(UsageReportModel, body)`（`memory-service/src/core/validate.ts`）を通る。
  - `usage-limits`:
    - 報告 20 / 21 発言 → 1 / 2 要求。
    - items 100 / 101 → 100 件で、`omitted.items` は 0 / 1。
    - matched 500 / 501 → 同様。
  - `usage-missing-keeps-matched`: 検索後の missing・interrupted は `scenes`・`matched` を保ち、`items:[]`。検索前は両方 `[]`。
  - `usage-skip`: `send:"skip"` の印は含めない。違う `target` は同じ要求に混ぜない。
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
    binding(): Promise<SessionBinding | "unknown" | "denied">;
    context(mode: "index" | "summary", query: string): Promise<ContextResult>;   // 405 の互換 GET を送るかは Adapter（3C）
    compatGet?(query: string): Promise<ContextResult>;
    showStatus?(): Promise<{ ok: boolean; authFailed: boolean }>;
    mask(text: string): Promise<string>;
    random8(): string;
  };
  type HandleContext = {
    paths: StatePaths; capabilities: Capabilities; mode: "index" | "summary"; routeIndex: string;
    session: { ref: string; principalKey: string; httpSessionId: string; projectId: string };
    skipUsage: boolean;                       // 発言を作ったときの送信禁止の設定
    now(): number; deadline: number; lock: LockOptions; maxWaitMs?: number; diag: LockDiag; issueWrite?: StoreFaults;
  };
  function handle(ctx: HandleContext, ports: HandlePorts, event: EventV1): Promise<Effect>;
  ```
- `Todo`・`ContextItem`・`Capabilities`・`EventV1`・`Effect` は IF-02 の型をそのまま `model.ts` に置く。
- 経路の `utterance` は、人の発言・startup・clear のたびに、本人の照合より前に新しい値に替え、同時に `stopTurn` を null にする。compact・resume では `stopTurn` を変えない。
- 印の発行の順序（通信をすべて終えてから、一続きの排他で行う）:
  1. 経路 → 本人 → 対象のセッションの順で鍵を取る（どれかが取れなければ、取った鍵をすべて放してやり直すか、時間切れ）。
  2. 鍵を持ったまま、経路の `utterance` がこの発言のものか、セッションの照合値と本人が変わっていないかを照らす。合わなければ何も書かずに放し、印を案内しない。
  3. 本人の予約の索引を読み、同じ本人のどのセッションの印とも重ならない印を `pickTurn` で選ぶ。
  4. 予約を保存 → セッションに印と `latest` を保存 → 経路を保存（`stopTurn` にこの印を入れる）、の順で書く。
  5. 逆順に鍵を放してから案内する。

  予約の保存の後で異常終了したときは、予約だけが残る。予約の掃除（巡回の一部）が、その本人と持ち主のセッションの鍵の下で `pruneReservation` を当てて外す。
- 本人の予約の索引が隔離された（壊れていた）ときは、その本人の発行を止め、印を案内しない（空の索引から発行し直さない）。手元に残るセッションの状態から索引を作り直す手順は 3B では作らず、3F に引き継ぐ。
- /context の応答が戻った後、発行の手順 2 の照合で `utterance` が別の発言に替わっていたら、案内・`latest`・表示の履歴を更新しない。
- Stop は `utterance` が一致し、経路の `stopTurn` が `latest` と同じときだけ扱う。

- [ ] **Step 1: 失敗する試験を書く**
  - B5〜B9 の表（events.md「発言時の案内」）の各行を 1 試験にする: `unwritable-todos`、`index-405`、`summary-405`、`index-401`、`summary-403`、`identity-unknown`、`index-review`、`index-review-empty`、`index-review-unknown`、`status-*`。それぞれ guidance・`block`・印の有無・ports の呼び出し回数を確かめる。
  - `background-notification`: index でも summary でも、印を変えず、ports の呼び出しは 0 回。
  - `turn-unique-across-sessions`: 同じ `principalKey` の 2 つのセッションで、同時に発言を処理する。`random8` は両方に同じ 8 桁を返し、2 回目からは別の値を返す → 片方が取り直し、印は重ならない。`random8` が常に同じ値なら、片方は印を案内しない。`trace` で、セッションの鍵を 2 つ同時に持たないことを確かめる。
  - `principal-index-quarantined`: 本人の予約の索引が壊れていると、その本人のどのセッションでも印を案内せず、索引を空で作り直さない。
  - `utterance-race-at-save`: 発言 A の最初の照合の後、A が鍵を取る前に、発言 B（または clear）を処理させる → A は印を保存せず、B の印は残る。古い A の `latest` は戻らない。clear の後の Stop は止めない。
  - `utterance-race`: 発言 A の `context` を待たせ、その間に発言 B（または clear）を処理する → A の応答では案内・`latest`・表示の履歴が変わらない。続く Stop は B の印だけを見る。通信中に確定・期限切れになった印は復活しない。
  - `skip-usage-at-issue`: `skipUsage:true` の発言で発行して確定する。その後 `skipUsage:false` の発言が来ても、前の印は送信待ちに入らない（切り戻しを含む `skip-at-creation` の再生は 3F）。
  - `handle-corrupt-state`: 状態が隔離されたとき、印を案内せず、Stop でも止めない。
  - `both-unwritable-then-recover`: 経路にもセッションにも書けない発言の後、Stop の前に両方が直る → 結果を固定して記録する。古い印で止まる場合は、そのことを試験名と注釈に残す（検証済みにしない。受け入れ表の「経路にもセッションにも書けず」の行）。
  - `lock-timeout-stop`: Stop が鍵を取れない → `{enqueue:[]}` だけを返す。鍵が戻った次の Stop は、その時点の最新の印を検査する。
  - Stop が並行したときの block の回数は、Task 7 で本物の排他を使って確かめる（この Task の試験は表の確認に限る）。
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
- Consumes: Task 1〜6 の公開関数だけ。状態と排他は、一時ディレクトリの本物のもの（Task 2・3）を使う。
- 送信は 3D の担当。この Task では、`flush` を `buildUsageRequests` の結果を受け手に渡す偽の送信で代える。
  - 偽の受け手は `session_id, turn` で重複を除いて数える。
  - 手順の `send`（`timeout-after-accept` は受理した後に応答を失う。`accepted` は受理）も偽の受け手が解釈し、`response-lost` で受理が 1 回だけ数えられることを確かめる。

- [ ] **Step 1: 失敗する試験を書く**
  - `scenario:<name>`: turns.json の各シナリオを再生し、`expect` に書かれた項目だけを比べる（verification.md「イベント列の読み方」）。
  - `scenario-scope`: 3B で再生しないシナリオを、明示した一覧と照らす。
    - 一覧は `rollback`・`drain` の手順を含む 6 件: `rollback-open-turn-only`・`rollback-open-turn-reported`・`rollback-open-turn-fresh`・`rollback-exact-24h`・`rollback-exact-8d`・`skip-at-creation`。理由は 3F の配布と切り戻し。
    - 今の 62 件のうち 56 件を再生する。`replay-find-locked-chain` を足すと 63 件中 57 件。
    - `lock-owner-crash-drain` は `drain` の手順を含まないので再生する。
    - どちらの側に足しても試験が落ちるようにし、黙って外れることを防ぐ。
  - `lock-owner-crash`: `lockOwner:"hold"` は本物の別プロセス（Task 3 の `lock-holder.mjs`）が持つ。`"kill"` はそのプロセスを SIGKILL する。`lockTimeouts:1`、`received:1`、二重の確定は無し。
  - `issue-prune-race`: 本物の状態と排他で、次の順序を試験用の差し込み口で止めて並べる。
    - A が予約を保存した直後に止める → その間に予約の掃除と、セッション B の発行（乱数は同じ 8 桁）を流す → A を進める。同じ印が 2 つのセッションに残らない（A は鍵を持ったままなので、掃除と B は待つか時間切れになる）。
    - A が予約だけを保存した時点で異常終了する（子プロセスを SIGKILL）→ 次の掃除で予約が外れる。
    - A がセッションまで保存した直後に異常終了する → 予約は残る（印がセッションにあるため）。続けて新しいプロセスで Stop を呼ぶ → block 0 回、Stop による確定も送信待ちの追加も 0 件。
    - 経路の最後の保存だけが失敗する（`issueWrite` の差し込み）→ 同じく、予約は残り、Stop は block 0 回・確定 0 件・送信待ち 0 件。
    - 正常に発行した印では、新しいプロセスの Stop が従来どおり 1 回止める。
    - 持ち主のセッションが読めない → 予約は保留される。
  - `stop-concurrent`: 同じ一時領域の同じセッションに、Stop を 2 つ（別の非同期処理として、本物の排他で）同時に流す → block は合わせて 1 回以下。確定は 1 回、送信待ちへの登録も 1 回。
  - `replay-find-locked-chain`: 3A の `failures` の `find-locked → stop-locked → before-unwritable → find-before-unwritable → report-before-unwritable → stop-before-unwritable` を IF-02 のイベントに直した列。
    - v1 では、find-locked の印が開いたまま残る（legacy は免除）。
    - `stop-before-unwritable` まで追い、新しい印だけが確定し、古い印は未確定のまま残ることを確かめる。
    - 各手順の後の `latest`・印ごとの `status`・`blocked`・送信待ちの数を `expect` に書く。それ以外の状態の変化を許さないことを、状態の全体の比較で確かめる。
- [ ] **Step 2: 失敗を確かめる** — `cd packages && npm test`
- [ ] **Step 3: 実装する** — `scenario-world.ts` の、turns.json の手順キーの解釈は verification.md の定義どおりにする。解釈できないキーが来たら試験を落とす。
- [ ] **Step 4: 文書を足す** — replay-p03a.md に、find-locked 以降の各手順で legacy と v1 の状態がどう違うかの表を書く。
  - 列は「手順・legacy・v1・理由（3A 表の語句）」。
  - 後に続く書き込みの失敗と復旧（`unwritable-prompt`・`unwritable-stop`）でも残り続ける差を説明する。
  - 3C の再生比較は、この表の差だけを認める、と添える。
  - `python3 -m pytest -q -p no:cacheprovider tests/test_replay_harness.py` が通ること（語句の照合を含む）。
- [ ] **Step 5: 通ることを確かめる** — `cd packages && npm test`。verification.md の検査スクリプトも、`docs/superpowers/specs/2026-12-14-agent-runtime` で流して通ること。
- [ ] **Step 6: コミットする** — `git commit -m "Phase 3B: イベント列を再生し、find-locked 以降の v1 の状態を定める"`

### Task 8: 文書・変異の確認・全体の試験

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p03.md`（「3B の結果」の節と、3C・3D・3F の受け入れ条件への引き継ぎ）
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（進捗の 1 行）

- [ ] **Step 1: 結果を書く**。結果には ✅検証済 か ⚠️未検証 のラベルを付ける。書く内容は次のとおり。
  - 基準コミット。
  - Node の版（26 と、あれば 24 系）。
  - 追加した試験の数。
  - 鍵の試験の繰り返し回数と結果。
  - 再生しなかったシナリオと理由。
  - 「経路にもセッションにも書けない」場合の結果。
  - ロック用ファイルが増える量の見積もり（1 セッションに 2 ファイル、本人ごとに 1 ファイル、どれも 0 バイト）。
  - macOS は未検証。
- [ ] **Step 2: 後続のフェーズへの引き継ぎを書く**（下の「後続のフェーズへの引き継ぎ」の表を verification-p03.md の各節に写す）。
- [ ] **Step 3: 変異の確認**（CLAUDE.md・docs/TEST_DESIGN_GUIDE.md「変異の確認」）。次の 8 か所を 1 つずつ壊し、関係する試験が落ちることを確かめてから戻す。
  1. `DISPLAY_BUDGET` の比較を `<` に変える。
  2. `onStop` の停止済みの保存を消す。
  3. `withLocks` の逆順の解放を正順にする（`lock-release-order` で検出）。
  4. `buildUsageRequests` の 20 発言の区切りを 21 にする。
  5. `applyFind` の `emptyReport` の取り消しを消す。
  6. 印の予約を本人ごとではなくセッションごとにする（`turn-unique-across-sessions` で検出）。
  7. 発行で、予約の保存の後に鍵を放してからセッションを保存する（`issue-prune-race` で検出）。
  8. `remainingWait` から期限の項を外す（`lock-shared-budget` の 300 ms で検出）。

  結果を PR の説明に書く。
- [ ] **Step 4: 全体の試験** — `/code-review` で指摘を確かめ、直した後に `bash tests/run_all_tests.sh --strict` を流す。SKIPPED が 0 であること。
- [ ] **Step 5: 範囲の確認** — `git fetch origin && git log --oneline origin/main..HEAD` に、3B 以外のコミットが無いこと。`.claude/hooks`・`bin/`・`memory-service/` に差分が無いこと（`git diff --stat origin/main -- .claude/hooks bin memory-service` が空）。
- [ ] **Step 6: コミットして PR を作る** — 説明には、verification.md「PR または次回セッションに残す項目」の 7 項目を書く。

## 後続のフェーズへの引き継ぎ

| 段階 | 引き継ぐこと |
|---|---|
| 3C | 状態表示のプロセスグループが空になったことを、`process.kill(-pgid, 0)` の ESRCH で確かめる |
| 3C | 状態表示の子に `GIT_TERMINAL_PROMPT=0` を渡す |
| 3C | `probeLockSupport` を呼ぶ時期を決める（初回の利用前と保存先の変更時を基本にし、発言のたびに別プロセスを起動しない）。判定できなければ v1 を始めない |
| 3C | `replay-find-locked-chain` の差の表を、再生比較で認める唯一の状態の差として使う |
| 3C | `--session` の CLI への接続は、Adapter と一緒に試験の中で行う。利用者への配布は 3F |
| 3D | 件数と形の検査は通るが、サーバーで変換した後に `USAGE_MAX_REPORT_BYTES`（1,000,000）を超える本文がある。例: 4 場面、各発言 matched 500・items 100、8 桁の ID、20 発言で 777,591 バイトの本文が、変換後の上限で 422 になり保存 0 件。同じ先頭 1 発言は 200 で受理（Astra の追試）。422 は発言ごとに切り分け、確定済みの本文は変えない（verification-p03.md 3D、`memory-service/src/routes/usage.ts`） |
| 3F | ロック用ファイルは自動では消さない。増える量と、手で保守する必要があるかを見直す（install / update と既存の v1 は並行して動きうる。開いているファイルを消して同じパスに作り直すと、別々のファイルで双方が鍵を取れてしまう。IF-02 の「排他と異常終了からの復旧」を維持する） |
| 3F | `skip-at-creation` などの切り戻しを含む 6 件のシナリオを再生する |
| 3F | `probeLockSupport` の配布時の動作を確かめる |
| 3F | 本人の予約の索引が壊れたときに、手元に残るセッションの状態から作り直す手順（3B では発行を止めるだけ） |

## 決めたこと（計画のレビュー、2026-12-15）

1. ロック用ファイルは 3B・3F とも自動では消さない。3F で管理のしかたを見直す。
2. `probeLockSupport` を呼ぶ時期は 3C で決める。3B では判定の失敗の種類と子の回収までを試験する。
3. 3B は試験専用。`--session` は配布版の CLI に出さない。単発の `none` は `UNSUPPORTED` にそろえる。
