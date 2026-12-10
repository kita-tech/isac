# 記憶の使われ方 段階2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 発言ごとの「見せた・読んだ・使った」と一致した語を Memory Service に集め、プロジェクトごとに集計できるようにする。

**Architecture:** 索引を出すときに `on-prompt.sh` が一致の理由を手元に控え、Stop の確定の後に裏の送信役が `POST /usage/report` へまとめて送る。「読んだ」だけはサーバーが `GET /memory/{id}?turn=` で直接記録する。集計は 3 つの表を SQL で突き合わせる。

**Tech Stack:** TypeScript（Hono、`Db` の差し込み口。node:sqlite と D1）、Bash 3.2 互換、jq、curl

**Spec:** docs/superpowers/specs/2026-12-10-memory-usage-stage2-design.md

## Global Constraints

- アプリ本体は `src/db/types.ts` の `Db` だけを使う。D1 は 1 文の値が 100 個まで。当てた後のマイグレーションは書き換えない。
- フックは 5 秒以内。失敗してもセッションを止めない。自動要約のワーカー（`ISAC_AUTO_SUMMARY_WORKER=1`）の中では動かない。
- シェルで JSON を `echo "$VAR" | jq` しない（`printf '%s\n'`）。連想配列・`mapfile`・`${var,,}` は使わない（macOS の bash 3.2）。
- 応答に利用者・セッション・一致した語を出さない。プロンプト・返答・記憶の本文は残さない。
- テスト用の Docker のコンテナは worktree の間で共有。テストを同時に流さない。
- コミットの末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。push と PR は人が頼むまでしない。
- worktree では、git のコマンドを 1 つずつ単独で流す（`&&` やループに入れると断られる）。

## Review Focus

- 壊れた `turns/<印>.json`（書きかけ・空）が 1 つあっても、ほかの発言は送られる → Task 4
- 同じ発言を、別の中身で送り直しても、最初の記録のまま（記憶の行も増えない） → Task 1
- 長く離れて 20 件を超えてたまっても、次の機会に残りが送られる → Task 4
- 日本時間の 0 時ちょうど（UTC 15:00）の発言が翌日に入る → Task 2
- 同じ印の読み取りが別の利用者から来ても、自分の発言の「読んだ」に数えない → Task 2

---

### Task 1: 記録の表と `POST /usage/report`・読み取りの記録

**Files:**
- Create: `memory-service/migrations/0004_usage.sql`, `memory-service/src/routes/usage.ts`, `memory-service/test/usage.test.ts`
- Modify: `memory-service/src/core/validate.ts`（モデル）, `memory-service/src/core/constants.ts`（上限）, `memory-service/src/app.ts`, `memory-service/src/routes/memory.ts`, `memory-service/test/gaps.test.ts:594`（マイグレーションの一覧に 0004 を足す）, `scripts/export-for-d1.py:27`（`SKIP_TABLES` に 3 表を足す）
- Test: `memory-service/test/usage.test.ts`, `tests/test_export_for_d1.py`, `tests/test_permission.py`（`class TestUsage`）

**Interfaces:**
- Produces（表。どれも普通の rowid の表）:
  - `usage_turns(user_id, session_id, turn, project_id, status, shown_at, received_at)` PK `(user_id, session_id, turn)`、索引 `(project_id, shown_at)`・`(shown_at)`
  - `usage_items(user_id, session_id, turn, memory_id, outcome, layer, score, weight, terms)` PK `(user_id, session_id, turn, memory_id)`
  - `usage_reads(turn, user_id, memory_id, read_at)` PK `(turn, user_id, memory_id)`、索引 `(read_at)`
- Produces: `postUsageReport(c: Ctx): Promise<Response>`、`recordUsageRead(db: Db, user: CurrentUser, turn: string | undefined, memoryId: string): Promise<void>`（失敗は `console.error` だけ）
- Produces（応答）: `{"results":[{"turn","session_id","result":"accepted"|"rejected","reason"?}]}`（送った順）
- `user_id` は `user.userId`（認証なしは `anonymous`）。時刻は `toIso` の形（UTC・小数 6 桁）に直して入れる。

- [ ] **Step 1: 失敗するテストを書く**（`usage.test.ts`。`context.test.ts` の `newDb`・`client` と同じ作りで、`client` は `apiKey` も受ける）

```ts
const turnOf = (over: Record<string, unknown> = {}) => ({
  turn: "aaaa0001", session_id: "s1", project_id: "p", status: "reported", shown_at: new Date().toISOString(),
  items: [{ memory_id: "m1", outcome: "used", layer: "project_recent", score: 2.5, weight: 1.5, terms: ["テスト", "a'b\"%_"] },
          { memory_id: "m2", outcome: null }], ...over });

test("報告を記録する（語は JSON、結果なしは NULL）", async () => {
  // 200 / results[0].result === "accepted"
  // usage_items の m1: outcome "used"・score 2.5・weight 1.5・JSON.parse(terms) が ["テスト","a'b\"%_"]
  // m2: outcome・layer・score・weight・terms がすべて null
});
test("同じ発言をもう一度送っても増えず、最初の記録のまま", async () => {
  // 2 回目は status "missing"、items [{memory_id:"m3"}] → accepted。turns 1 行（status reported）、items は m1・m2 だけ
  // 1 回の要求に同じ発言を 2 つ入れたとき（2 つ目は items m3）も、最初の方だけが残る
});
test("日時: 90 日より前・1 日より先は rejected、境目の内側は accepted", async () => {
  // 今 - 91 日 → rejected、今 - 89 日 → accepted、今 + 25 時間 → rejected、今 + 23 時間 → accepted、"2026-12-10" のような時刻なし・不正な文字列 → rejected
  // 混ぜて送ると、良い方だけが入る
});
test("入力の上限", async () => {
  // turns 0 件・21 件 → 422、20 件 → 200。items 0 件・101 件 → 422、100 件 → 200
  // terms 41 個 → 422、40 個 → 200。1 語 101 文字 → 422、100 文字 → 200
  // turn "AAAA0001"・"aaaa001" → 422。status "done" → 422。outcome "x" → 422
});
test("全文の読み取り: 印の形が正しいときだけ記録し、同じ読み取りは 1 行", async () => {
  // GET /memory/{id}?turn=aaaa0001 を 2 回 → usage_reads 1 行。turn なし・"zzz" → 増えない。どれも 200
  // 無い記憶 → 404 で記録しない
});
test("読み取りの記録が失敗しても記憶は読める", async () => {
  // DROP TABLE usage_reads の後の GET /memory/{id}?turn=aaaa0001 が 200
});
test("掃除: 90 日より古い記録だけ消え、記憶は消えない。1 回に表ごとに 200 行まで", async () => {
  // 記憶 1 件と、直接入れた 91 日前の turns/items/reads と 89 日前の turns/items/reads。報告を 1 回 → 古い行だけ消える。記憶は残る
  // 古い items が 250 行ある発言: 1 回目の報告で 200 行、2 回目で残り 50 行と turns の行が消える
});
```

`tests/test_permission.py` の `TestUsage`: user_a（member）が自分のプロジェクトとメンバーでないプロジェクトの発言を 1 回で送ると、順に `accepted`・`rejected`／viewer のロールのメンバーは `accepted`／キーなしは 401／本文に `user_id` を足しても 200 で、その値は使われない（記録の確認は Task 2 の集計で行う）。
`tests/test_export_for_d1.py`: 3 表に行がある DB から作った SQL に `usage_` が出ず、`main` が成功する。

- [ ] **Step 2: 落ちることを確かめる** — Run: `bash tests/test_service_unit.sh` Expected: FAIL（`/usage/report` が 404）
- [ ] **Step 3: 実装する**
  - モデルは `validate.ts` の `UsageReportModel`（入れ子は `modelList`。上限は `strList` の `max`・`itemMax`）。`outcome` は `used|skipped|unread` か null、`status` は `reported|forced|missing|interrupted`。`session_id`・`project_id`・`memory_id` は 1〜`MAX_ID_LENGTH`、`layer` は 32 文字まで。知らない項目は無視する（今の検証の動き）。
  - 書き込みは 1 つの `db.batch` で、発言の束を JSON の 1 つの値として渡し `json_each(?)` で広げる（発言ごとに文を分けない。D1 の文の数の上限のため）。順番は ① `usage_items`（`usage_turns` にその発言が無いときだけ。`INSERT OR IGNORE`）→ ② `usage_turns`（`INSERT OR IGNORE`）→ ③ 掃除 3 文。①が先なのは、すでにある発言に別の記憶の行を足さないため。
  - JSON の値が 1,000,000 バイトを超えたら 422。
  - 掃除の順は items（古い turns のもの）→ turns（items が残っていない古いもの）→ reads。どれも `rowid IN (SELECT … LIMIT 200)`。
  - 権限は `user.canAccessProject(project_id)`。無ければその発言だけ `rejected`。
- [ ] **Step 4: 通ることを確かめる** — Run: `bash tests/test_service_unit.sh` Expected: PASS。続けて `bash tests/run_all_tests.sh --pytest-only` Expected: 失敗 0
- [ ] **Step 5: コミット** — `Memory Service: 記憶の使われ方を記録する（POST /usage/report・読み取りの記録）`

### Task 2: 集計の API

**Files:**
- Modify: `memory-service/src/routes/usage.ts`, `memory-service/src/core/validate.ts`, `memory-service/src/app.ts`
- Test: `memory-service/test/usage.test.ts`, `tests/test_permission.py`（`TestUsage`）

**Interfaces:**
- Consumes: Task 1 の表、`readableScopeFilter`・`requireProjectAccess`（`core/auth.ts`）
- Produces: `getUsageDaily(c: Ctx)` → `GET /usage/daily?project_id&days` → `{project_id, timezone: "Asia/Tokyo", days: [{date, shown, read, used, skipped, unread, unknown, read_outside, turns: {reported, forced, missing, interrupted}}]}`（日付の古い順）
- Produces: `getUsageMemories(c: Ctx)` → `GET /usage/memories?project_id&days&limit` → `{project_id, memories: [{id, headline, type, scope, shown, read, used, skipped, unread, unknown}]}`

- [ ] **Step 1: 失敗するテストを書く**

```ts
test("日ごと: 見せた・読んだ・使った を 発言×記憶 で数える", async () => {
  // 発言1: m1 used / m2 skipped / m3 unread / m4 unread（m4 は GET ?turn= で読む）/ m9 は索引の外を GET ?turn= で読む
  // 発言2（missing）: m1 null
  // 今日: shown 5, read 3 (m1,m2,m4), used 1, skipped 1, unread 2, unknown 1, read_outside 1,
  //       turns {reported:1, forced:0, missing:1, interrupted:0}
});
test("日ごと: 日本時間の 0 時で区切り、0 件の日も出す", async () => {
  // D（今日の日本時間の日付）の 3 日前について、UTC 14:59:59.999 の発言は D-3、その 1 ミリ秒後（UTC 15:00:00.000）の発言は D-2 に入る（shown_at は UTC）
  // days=7 → 7 行、最後が D、最初が D-6、間の日は全部 0
});
test("日ごと: 相手の発言の無い読み取り・別の利用者の同じ印の読み取りは数えない", async () => {
  // 発言の無い印の usage_reads → 全部 0。alice の発言 aaaa0001 に、bob の usage_reads(aaaa0001) → read 0, read_outside 0
});
test("日ごと: ほかのプロジェクト・期間の外の発言は入らない", async () => { /* shown 0 */ });
test("記憶別: 使わなかった回数の多い順、同じなら使った回数の少ない順", async () => {
  // a: unread 3 / b: skipped 1・unread 1・used 2 / c: unread 2・used 0 / d: null 5
  // ids の順が [a, c, b, d]。d は shown 5・unknown 5・unread 0。headline も返る
});
test("記憶別: 廃止済み・期限切れ・消えた記憶は出ない。limit", async () => { /* limit=1 → 1 件 */ });
test("days は 1〜90、limit は 1〜200。外は 422、project_id なしも 422", async () => { /* 0,91 / 0,201 → 422。1,90 / 1,200 → 200 */ });
test("応答に利用者・セッション・語が出ない", async () => {
  // どちらの応答の JSON 文字列にも、記録した user_id・session_id・語（"ナイショの語"）が含まれない
});
```

`TestUsage`: メンバーでないプロジェクトの `GET /usage/daily`・`/usage/memories` は 403、キーなしは 401／他人の個人プロジェクトの記憶の ID を自分のプロジェクトの発言に混ぜて送っても、`/usage/memories` に出ない／Task 1 で `user_id` を偽って送った発言も `?turn=` の本人の読み取りと突き合って `read` に数えられる。

- [ ] **Step 2: 落ちることを確かめる** — Run: `bash tests/test_service_unit.sh` Expected: FAIL（404）
- [ ] **Step 3: 実装する** — 「読んだ」は `outcome IN ('used','skipped')` か、同じ印・利用者・記憶の `usage_reads` があるもの。日付は SQLite の `date(shown_at, '+9 hours')`。期間の始まりは、日本時間の今日から `days-1` 日前の 0 時を UTC に直した値。記憶の見出しと権限は `memories` に `readableScopeFilter` を当てて引く（列名に接頭辞を付けられないので副問い合わせにする）。
- [ ] **Step 4: 通ることを確かめる** — Run: `bash tests/test_service_unit.sh`、`bash tests/run_all_tests.sh --pytest-only`、`bash tests/run_all_tests.sh --worker-only` Expected: どれも失敗 0・SKIPPED 0（Cloudflare 版でも権限テストの `TestUsage` が流れて通る）
- [ ] **Step 5: コミット** — `Memory Service: 記憶の使われ方を日ごと・記憶ごとに集計する`

### Task 3: 一致の理由を手元に控える

**Files:**
- Modify: `.claude/hooks/_memory_report.sh`, `.claude/hooks/on-prompt.sh`
- Test: `tests/test_hooks.sh`（「報告の状態」「索引の注入」の節）

**Interfaces:**
- Produces: `isac_report_save_reasons <印>`（標準入力の JSON オブジェクトを `turns/<印>.reasons.json` に書く。一時ファイルから置き換え、umask 077。オブジェクトでない・印の形が違うなら書かない。常に 0）
- Produces: `isac_report_save_turn` は、変数 `ISAC_REPORT_MEMORY_URL` が空でなければ `turns/<印>.json` に `"memory_url"` を足す（引数は変えない）
- Produces: `turns/<印>.reasons.json` の形: `{"<記憶ID>": {"layer","score","weight","terms":[…]}}`

- [ ] **Step 1: 失敗するテストを書く**

```bash
# 索引: テスト2 の後（IDX_TURN の発言）
R="$IDX_RPT/turns/${IDX_TURN}.reasons.json"
assert_equals "project_decisions" "$(jq -r --arg i "$IDX_H1" '.[$i].layer' "$R")" "理由: 記憶の層を控える"
# → 本文は "ナナカマド坂" に一致するので .terms に "ナナカマド" が入る・.score と .weight が数・キーの並びが索引の ID と同じ集合
# → todo（IDX_TODO）のキーは無い、ファイルの権限は 600
assert_equals "$MEMORY_SERVICE_URL" "$(jq -r .memory_url "$IDX_RPT/turns/${IDX_TURN}.json")" "理由: 接続先を覚える"
# summary・Memory Service が落ちている発言では reasons.json ができない
# turns ディレクトリに reasons.json を書けなくても（その名前のディレクトリを置く。save_reasons を直接呼ぶ）rc=0
# 100 文字を超える語（本文とプロンプトの両方に入れた 101 文字の英数字）は terms に入らず、100 文字の語は入る
```

- [ ] **Step 2: 落ちることを確かめる** — Run: `bash tests/run_all_tests.sh --quick > "$SCRATCH/t3.log" 2>&1; tail -30 "$SCRATCH/t3.log"` Expected: 上の項目が FAIL
- [ ] **Step 3: 実装する** — 索引のときだけ POST の本文に `debug: true` を足す（GET には足さない）。控える記憶は索引の記憶（`JQ_INDEX` と同じ重複の除き方）で、`matched_terms` が無ければ（GET・古いサーバー）書かない。`save_turn` が成功した後に控える。
- [ ] **Step 4: 通ることを確かめる** — Run: Step 2 と同じ Expected: 失敗 0（既存の索引・要約のテストも）
- [ ] **Step 5: コミット** — `フック: 索引に出た理由（一致した語・点数）を手元に控える`

### Task 4: 送信役

**Files:**
- Create: `.claude/hooks/memory-report-send.sh`（実行権限つき）
- Modify: `.claude/hooks/_memory_report.sh`, `.claude/hooks/on-stop-memory-report.sh`, `.claude/hooks/on-session-start.sh`, `tests/test_hooks.sh`, `tests/test_integration.sh`（先頭で `export ISAC_SKIP_USAGE_SEND=1`。ほかにフックを動かすテストの `.sh` があれば同じ）
- Test: `tests/test_hooks.sh`（新しい節「報告の送信」）

**Interfaces:**
- Consumes: Task 1 の API、Task 3 の `memory_url`・`.reasons.json`
- Produces: `isac_report_spawn_send`（`_memory_report.sh`。呼んだフックの隣か `~/.isac/hooks` の `memory-report-send.sh` を、標準入出力を切り離して裏で起動。無い・`ISAC_SKIP_USAGE_SEND=1` なら何もしない。常に 0）
- Produces: `memory-report-send.sh`（引数なし・出力なし・常に 0。`ISAC_SKIP_USAGE_SEND=1` か `ISAC_AUTO_SUMMARY_WORKER=1` なら何もしない）
- 手元の印: `turns/<印>.sent`・`turns/<印>.rejected`（空のファイル）

- [ ] **Step 1: 失敗するテストを書く** — 偽の Memory Service は python3 の `http.server`。受けた本文を 1 行 1 件でファイルに書き、応答のコードと遅れをファイルの中身で切り替える。送信役は `env -u ISAC_SKIP_USAGE_SEND` で直接（裏でなく）呼ぶ。

| テスト | 準備 | 期待 |
|---|---|---|
| 送る | reported の発言（use m1、skip m2、unread m3）と reasons（m1 だけ） | 本文の turn・session_id・project_id・status `reported`・shown_at＝created_at、items の outcome が used/skipped/unread、m1 に terms、m2 に terms なし。`.sent` あり、`.reasons.json` なし |
| 二度送らない | 続けてもう 1 回 | 要求が増えない |
| missing・forced | それぞれの発言 | status がそのまま、missing の items は全部 outcome null |
| 確定していない | `.done` なし、作りたて | 送らない |
| 中断 | `.done` なし、`turns/<印>.json` を 25 時間前に `touch -d`、報告なし | status `interrupted`、`.done` ができる。同じセッションの別の最新の印（`sessions/<sid>`）は残る |
| 24 時間たった報告 | 同上で報告あり／報告あり＋`.blocked` | `reported`／`forced` |
| 失敗 | 500・404・401・接続できない、それぞれ | `.sent` も `.rejected` もできず、`.reasons.json` が残る。次に 200 なら送られる |
| 中断の再送 | 中断の発言で 1 回目 500、2 回目 200 | 2 回目も status `interrupted` |
| rejected | 応答の result が rejected | `.rejected` ができ、`.reasons.json` が消え、次は送らない |
| 422 | 束には 422、1 件ずつでは悪い印だけ 422 | 良い発言は `.sent`、悪い発言だけ `.rejected` |
| 壊れた応答 | 200 で本文が JSON でない | 何も変わらない |
| 接続先違い | `memory_url` が別の URL | 送らない。`memory_url` の無い発言は送る |
| 壊れたファイル | 空の `turns/<印>.json`（確定済み）と良い発言 | 良い発言だけ送る |
| 20 件を超える | 確定済み 25 件 | 1 回目の要求は 20 件（新しい順）、2 回目で残り 5 件 |
| ワーカー・停止 | `ISAC_AUTO_SUMMARY_WORKER=1`／`ISAC_SKIP_USAGE_SEND=1` | 要求 0 |
| 待たせない | 応答を 8 秒遅らせ、Stop のフックを動かす | 3 秒以内に終わり、rc=0・出力なし。その後（最大 15 秒待つ）要求が 1 件届く |
| 始めの拾い直し | 未送信が 1 件、`on-session-start.sh` を動かす | 要求が 1 件届く（最大 10 秒待つ） |
| 置き場 | フックだけを別のディレクトリに置き、送信役は `$ISAC_GLOBAL_DIR/hooks` にだけ置く | Stop の後、要求が届く |

- [ ] **Step 2: 落ちることを確かめる** — Run: `bash tests/run_all_tests.sh --quick > "$SCRATCH/t4.log" 2>&1; tail -40 "$SCRATCH/t4.log"` Expected: 「報告の送信」が FAIL
- [ ] **Step 3: 実装する**
  - 接続先の決め方は、ほかのフックと同じ（`MEMORY_SERVICE_URL` → `config.yaml` → `http://localhost:8100`）。`isac_curl` で、`--connect-timeout 2 --max-time 20`、本文は標準入力（`--data-binary @-`）、状態コードは `-w`。
  - 状態は毎回ファイルから決める: 報告なし→`interrupted`、報告が `reported` で `.blocked` あり→`forced`、それ以外は報告の `status`。
  - 24 時間は `turns/<印>.json` の更新時刻（`find -mmin +1440`）。送る前に `.done` を作る。
  - Stop のフックは `isac_report_finalize` の後に `isac_report_spawn_send`。セッション開始のフックは、Memory Service につながったときに呼ぶ（`isac_report_prune` の後になる）。
- [ ] **Step 4: 通ることを確かめる** — Run: Step 2 と同じ、続けて `bash tests/run_all_tests.sh > "$SCRATCH/t4full.log" 2>&1` Expected: 失敗 0・SKIPPED 0
- [ ] **Step 5: コミット** — `フック: 記憶の報告を Memory Service に送る（失敗したら残して送り直す）`

### Task 5: 文書と変異の確認

**Files:**
- Modify: `CLAUDE.md`（ディレクトリ構成のフックの行・技術的決定事項の「記憶の注入は…」の項）、`docs/MEMORY_SERVICE.md`（API・表）、`docs/TEAM_SHARING.md`（移行しない表）、`tests/README.md`、`docs/DESIGN_auto_summary.md`（フックの一覧に触れていれば）。`bin/isac-memory-report`・`on-stop-memory-report.sh`・`_memory_report.sh` の先頭のコメント（「段階 1 では送らない」「手元だけ」の記述）

- [ ] **Step 1: 文書を全文読み、上の変更を反映する** — `POST /usage/report`・`GET /usage/daily`・`GET /usage/memories`・`GET /memory/{id}?turn=`、残す物（ID・区分・点数・一致した語。90 日）、`ISAC_SKIP_USAGE_SEND`、別プロジェクトでは `isac update` と `isac init` が要ること
- [ ] **Step 2: 変異の確認** — 1 か所ずつ壊し、関係するテストが落ちるのを見て戻す（時間切れは 10 分）
  1. `POST /usage/report` の ① の「発言が無いときだけ」の条件を外す
  2. `GET /usage/daily` の `'+9 hours'` を外す
  3. 読み取りの突き合わせから利用者の条件を外す
  4. 送信役の接続先の比較を外す
  5. 送信役の `.done` の確認を外す（作りたての発言も送る）
- [ ] **Step 3: 全部のテスト** — Run: `bash tests/run_all_tests.sh > "$SCRATCH/all.log" 2>&1; tail -40 "$SCRATCH/all.log"` Expected: 失敗 0・SKIPPED 0
- [ ] **Step 4: `/code-review` を流し、指摘を直して、全部のテストをもう一度流す**
- [ ] **Step 5: コミット** — `文書: 記憶の使われ方の記録と集計を反映する`
