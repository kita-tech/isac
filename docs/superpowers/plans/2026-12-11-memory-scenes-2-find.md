# 場面で引く PR2「場面で見出しを引いて報告する」 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 人の発言ごとに、AI が作業をまとめて場面を選び、その場面の記憶の見出しを引き、どれを読んだかを報告してから始める形にする。

**Architecture:** フックは印と鉄則だけを出す。`isac-memory-report find` が `POST /context/{project_id}/find` で見出しを取り、手元の状態（`turns/<印>.json`）に「合った記憶と場面」を書く。確定後に送信役がそれを送り、Memory Service が記憶×場面の回数を足す。

**Tech Stack:** TypeScript（Hono・`Db`。node:sqlite と D1）、Bash 3.2 互換、jq、curl

**Spec:** docs/superpowers/specs/2026-12-11-memory-scene-selection-design.md（§2〜§5）。前提: [PR1](2026-12-11-memory-scenes-1-tag.md) がマージ済みで、ブランチは新しい `origin/main` から切る

## Global Constraints

- 場面の値: `design`・`build`・`test`・`review`・`release`・`investigate`・`operate`（`MEMORY_SCENES`）。記録だけで使う値: `extra`（場面の外から言葉で合った）・`none`（場面の無い記憶）。
- 選ぶ場面の数・読む件数に上限を付けない。`extra` の既定は 10。
- 記憶を出せないときに作業を止めない。フックは 5 秒以内、失敗してもセッションを止めない。自動要約のワーカーの中では動かない。
- 新しいコマンド・新しい許可・新しいフックの登録を足さない（`isac init` の流し直しを要らなくするため）。
- `context_mode: summary` と、索引の用意の無いプロジェクトの動きは変えない。
- macOS の bash 3.2（連想配列・`mapfile`・`${var,,}` は不可）。`echo "$VAR" | jq` をしない。
- D1 は 1 文の値が 100 個まで。記録はまとめて JSON の 1 つの値で渡す（今の `usage.ts` と同じ）。
- 作業内容・発言・記憶の本文は、手元にもサーバーにも残さない。応答に利用者を出さない。
- worktree では git のコマンドを 1 つずつ単独で流す。テスト用の Docker を同時に使わない。
- コミットの末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。push・PR は人が頼むまでしない。

## Review Focus

- 作業内容に `"`・改行・`%`・日本語・2 万文字超があっても `find` が壊れない → Task 3
- `isac update` の前に出した古い形の印（索引の ID 入り）も、新しいコマンドで報告でき、送れる → Task 3・5
- `find` を 2 回呼んだ後、1 回目だけに合った記憶も報告に要る。2 回目が失敗しても 1 回目の報告は求められる → Task 3
- `find` を呼ばずに `unread rest` だけで報告を済ませられない → Task 3
- 作業中に背景の通知が来ても、その作業の印が残り、Stop で確かめられる → Task 4

---

### Task 1: 見出しを返す API

**Files:**
- Create: `memory-service/src/routes/find.ts`, `memory-service/test/find.test.ts`
- Modify: `memory-service/src/app.ts`、`src/core/validate.ts`、`src/core/constants.ts`（`FIND_MAX_EXTRA = 50`）、`src/routes/context.ts`（編集の自動記録を外す条件を `export const EDIT_LOG_SQL` に切り出して共有）
- Test: `memory-service/test/find.test.ts`、`tests/test_permission.py`
- Docs: `docs/MEMORY_SERVICE.md`

**Interfaces:**
- Produces: `POST /context/{project_id}/find` ← `{"scenes": string[], "query": string, "session_id"?: string, "extra"?: number}`
  - `scenes` は 1 個以上で `MEMORY_SCENES` の値だけ、`query` は 1〜20000 文字、`extra` は 0〜50（既定 10）。違えば 422。プロジェクトに入れなければ 403
  - → `{"scene": Item[], "extra": Item[]}`、`Item = {id, headline, review_flag, scenes}`

- [ ] **Step 1: 失敗するテストを書く**（SQLite の行を直接入れて、日時をそろえる）
  - 「場面に合う記憶と場面の無い記憶を、新しい順に全件」: 場面 `["test"]` で引き、`test`・`design+test`・場面なしが出て、`design` だけのものは出ない。2 つの場面で引いても 1 件は 1 回
  - 「入れないもの」: todo・編集の自動記録（`source='hook:post-edit'` と `metadata.action='edit'`）・廃止・期限切れ・別プロジェクト・別チーム・ほかのセッションの暫定。自分のセッションの暫定は出る。`session_id` を省くと暫定は出ない
  - 「言葉で合った場面の外の記憶」: 12 件合うとき `extra` は 10 件、`extra: 0` なら空、`scene` と重ならない。一致なしなら空
  - 「部品の語 1 つだけの一致は入れない」（`min_weight` 1）
  - 「珍しさは対象のすべてで数える」: 25 件の場面の記憶すべてに出る語は、場面の外の 1 件に合っても `extra` に出さない
  - 「見出しの無い記憶」: 要約の先頭 80 文字＋「（見出しなし）」。改行は空白。要約も無ければ本文
  - 「引いても access_count が増えない」
  - 422: `scenes: []`・`["x"]`・`query: ""`・`extra: 51`・`extra: -1`
  - `test_permission.py`: 入れないプロジェクトは 403
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/run_all_tests.sh --unit-only` → FAIL（404）
- [ ] **Step 3: 実装する** `postFind(c: Ctx): Promise<Response>`。対象を 1 つの SELECT（`id`・見出しに要る列・`scenes`・`review_flag`・`maskSql`。`ORDER BY created_at DESC, rowid DESC LIMIT CONTEXT_MAX_CANDIDATES`）で読み、点数は `scoreMasks` を全行に 1 回。`extra` は点数 > 0 かつ重み ≥ `CONTEXT_MIN_WEIGHT` を、点数の高い順・同点は新しい順
- [ ] **Step 4: 通ることを確かめる**: `--unit-only`・`--pytest-only`・`--worker-only` → 失敗 0
- [ ] **Step 5: 文書・変異の確認・コミット**: `API: 場面で記憶の見出しを引く`

### Task 2: 記憶×場面の回数の記録と集計

**Files:**
- Create: `memory-service/migrations/0006_usage_scenes.sql`
- Modify: `memory-service/src/routes/usage.ts`、`src/core/validate.ts`、`src/core/constants.ts`（`USAGE_MAX_MATCHED = 500`）、`src/app.ts`、`scripts/export-for-d1.py:28`（`SKIP_TABLES` に `usage_scene_counts`）、`memory-service/test/app.test.ts`・`gaps.test.ts`（マイグレーションの一覧）
- Test: `memory-service/test/usage.test.ts`、`tests/test_export_for_d1.py`、`tests/test_permission.py`
- Docs: `docs/MEMORY_SERVICE.md`（`use`＝「使うつもりで読んだ」も書く）

**Interfaces:**
- Produces（表）: `usage_scene_counts(project_id, memory_id, scene, day, shown, read, used)` PK は前の 4 列、索引 `(day)`。`usage_turns` に `shown INTEGER`・`scenes TEXT`（JSON）
- Produces: `POST /usage/report` の `turns[]` に `scenes?: string[]`（9 個まで）・`matched?: {memory_id, scenes: string[]}[]`（500 件まで）。知らない場面は落とす
- Produces: `GET /usage/scenes?project_id=&days=30` → `{"project_id","scenes":[{id, headline, scene, shown, read, used}]}`（`shown` の多い順・id・scene の順。今も有効で、その人が読める記憶だけ）

- [ ] **Step 1: 失敗するテストを書く**
  - 「場面ごとに数える」: `matched` = m1 `["design","test"]`・m2 `["extra"]`・m3 `["none"]`、`items` = m1 used・m2 skipped → m1 は design・test とも 1/1/1、m2 は extra 1/1/0、m3 は none 1/0/0
  - 「同じ発言を送り直しても増えない」: 別の要求でも、同じ要求の中の 2 つでも、中身を変えても。別の発言なら足される
  - 「報告の無い発言は数えない」: missing・interrupted では行ができない（`usage_turns.shown` は入る）。forced は数える
  - 「日は日本時間」: UTC 15:00 の発言が翌日に入る
  - 「同じ記憶が `matched` に 2 回あっても 1 回」
  - 「`items` が空」: `matched` があれば（空の配列でも）受ける。`matched` が無ければ今までどおり 422。`matched` 501 件は 422
  - 「90 日を過ぎた行を消す」
  - `/usage/daily`: shown 10・use 2・skip 1 の reported → shown 10・read 3・used 2・skipped 1・unread 7・unknown 0。shown 5 の missing → unknown に 5。`shown` の無い古い発言と同じ日でも足し算が合う。`read_outside` は `shown` の無い発言だけで数える
  - 「合った記憶の外を使った報告」: `matched` に無い m9 が used → `usage_turns.shown` は `matched` と `items` を合わせた件数（見せた ≧ 読んだ を保つ）
  - `/usage/scenes`: 期間・プロジェクトで絞る。廃止・読めない記憶は出ない。入れないプロジェクトは 403
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/run_all_tests.sh --unit-only` → FAIL
- [ ] **Step 3: 実装する**。アプリの中で、受けた発言に `day`（JST）・`shown`・`matched[].read`・`matched[].used`（0/1）を付けた JSON を作り、今の batch の**最初**（`usage_items`・`usage_turns` より前。「その発言がまだ無い」を見るため）に次を足す:

```sql
INSERT INTO usage_scene_counts (project_id, memory_id, scene, day, shown, read, used)
SELECT json_extract(t.value,'$.project_id'), json_extract(m.value,'$.memory_id'), s.value, json_extract(t.value,'$.day'),
       COUNT(*), SUM(json_extract(m.value,'$.read')), SUM(json_extract(m.value,'$.used'))
FROM json_each(?2) t, json_each(t.value,'$.matched') m, json_each(m.value,'$.scenes') s
WHERE json_extract(t.value,'$.status') IN ('reported','forced')
  AND NOT EXISTS (SELECT 1 FROM usage_turns u WHERE u.user_id = ?1
    AND u.session_id = json_extract(t.value,'$.session_id') AND u.turn = json_extract(t.value,'$.turn'))
GROUP BY 1, 2, 3, 4
ON CONFLICT (project_id, memory_id, scene, day)
DO UPDATE SET shown = shown + excluded.shown, read = read + excluded.read, used = used + excluded.used
```

  `?1` は利用者、`?2` は JSON。⚠️未検証なので、Step 4 の `--worker-only`（D1）まで通ることを確かめる（`?1`・`?2` の使い回しは今の `usage_items` の文と同じ）
- [ ] **Step 4: 通ることを確かめる**: `--unit-only`・`--pytest-only`・`--worker-only` → 失敗 0
- [ ] **Step 5: 文書・変異の確認（NOT EXISTS・status の条件・JST を壊す）・コミット**: `記録: 記憶×場面の回数をためる`

### Task 3: コマンド `isac-memory-report find` と `unread rest`

**Files:**
- Modify: `bin/isac-memory-report`、`.claude/hooks/_memory_report.sh`
- Test: `tests/test_hooks.sh`（`isac-memory-report` の節）、`tests/test_cli.sh`（場面の一覧が `MEMORY_SCENES` と同じこと）

**Interfaces:**
- Consumes: Task 1 の API、`_memory.sh` の `isac_curl`（`_memory_report.sh` と同じ所から探す）
- Produces（`_memory_report.sh`）:
  - `turns/<印>.json` の新しい形: 今の項目に `"matched": {"<ID>": ["design"]}`（発言の時は `{}`）と、`find` の後だけ `"scenes": [...]`。`isac_report_save_turn` は、変数 `ISAC_REPORT_FIND=1` のとき `matched: {}` を書く（ID なしで呼べる）
  - `isac_report_is_find <印>`: 新しい形なら 0。`isac_report_found <印>`: `find` を済ませていれば 0
  - `isac_report_add_found <印> <場面 csv>`: 標準入力の `[{"id","scenes":[…]}]` を足す（`ids` は今のものの後ろに重複なし、`matched` は場面を合わせる。`extra` だけだった記憶にふつうの場面が付いたら `extra` を除く）。報告（`.report.json`）を消す。一時ファイルから置き換え、書けなければ 1
  - `isac_report_exempt <印>`: 検査から外す（`.done` と `.rejected` を作り、最新の印がこれなら消す）
  - `isac_seen_ids`・`isac_seen_add <sid> <ID…>`・`isac_seen_reset <sid>`・`isac_seen_prune`（`state/memory-seen/<sid>`。`_injected.sh` と同じ作り）
  - `isac_report_turn_ids`: `ids` が配列でなければ 1、空の配列なら何も出さず 0。`isac_report_finalize` は「ID が空」ではなく「1 が返った」ときだけ確定しない
- Produces（コマンド）: `isac-memory-report find --turn <印> --scene <csv|none> <作業内容…>`、`isac-memory-report --turn <印> use a,b skip c unread rest`

- [ ] **Step 1: 失敗するテストを書く**（`find` の応答は、`us_*` の節と同じ手元の偽サーバーで返す。送られた本文も見る）

  `find`:
  - 見出しが `- <見出し> (id: <ID>)`、要確認に ` ⚠️要確認`。`scene` の後に `extra`。送った本文の `scenes`・`query`・`session_id` と、URL のプロジェクト ID（`a/b` は `%2F`）・接続先（印を作ったときの `memory_url`）が正しい
  - `turns/<印>.json`: 選んだ場面 `design,test` に `["test","release"]` の記憶 → `matched` は `["test"]`、場面の無い記憶 → `["none"]`、`extra` → `["extra"]`。ID の形でない記憶は捨てる
  - 2 回目（別の印・同じ会話）: 前に出した見出しは出ず「ほか N 件は前に出した」。`unread rest` に隠した ID も入る。`isac_seen_reset` の後はまた出る。別の会話では出る
  - 同じ印で 2 回: ID が足され、書いてあった報告が消える
  - `--scene none`（作業内容なしでも）・0 件: 空の報告が書かれ、Stop で止まらない。すでに ID のある印での `none` は何も変えない
  - 失敗（つながらない・404・500・JSON でない・状態を書けない）: 標準出力に「記憶を出せなかった。このまま進めてよい」、終了 0、Stop で止まらない。すでに ID のある印では、印を外さず前の分の報告を求める
  - 終了 1: 知らない場面（日本語名も）・場面なし・作業内容なし・知らない印・確定した印・古い形の印。文に正しい呼び方と場面の一覧
  - 作業内容に `"`・`$`・改行・`%`・絵文字・3 万文字 → 送られた `query` が 2 万文字までの同じ文字列

  報告:
  - `unread rest` は残りすべて。残りが 0 でも通る。`use`・`skip` の後の `rest` は誤り。`use rest` と書いても ID として扱わない
  - `use a,b skip c、d` のカンマ区切り。`use a, b` も
  - 前に出した（seen）ID は `use`・`skip` に書けるが、`unread` には書けない
  - `find` を済ませていない新しい形の印への報告は終了 1 で、`find` の呼び方を出す
  - 古い形の印（`matched` なし）は今までどおり
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/test_hooks.sh` → FAIL
- [ ] **Step 3: 実装する**。接続は `--connect-timeout 2 --max-time 10`、本文は標準入力で渡す（長いと引数の上限を超える）。順番は「状態に書く → 見出しを出す → seen に足す」。`find` の出力:

```
## 📇 記憶の見出し
- <見出し> (id: <ID>)
（ほか N 件は、この会話で前に出した）

今の作業のやり方や判断が変わりそうな記憶は全文を見る: isac-curl "<接続先>/memory/<ID>?turn=<印>"（複数なら URL を並べて 1 回で）
どれを読んだかを報告する: isac-memory-report --turn <印> use <ID>… skip <ID>… unread rest
（use=全文を読んで使う・skip=全文を読んだが使わない・unread rest=残りは見出しだけで外した）
```

  `.rejected` がある印（送信を止めている）では `?turn=` を付けない。要確認の記憶を出したときだけ、今の on-prompt.sh の確認のしかたの 1 行を添える
- [ ] **Step 4: 通ることを確かめる**: `bash tests/test_hooks.sh`、`bash tests/test_cli.sh` → 失敗 0
- [ ] **Step 5: 変異の確認をしてコミット**: `コマンド: isac-memory-report find で場面の見出しを引く`

### Task 4: フック（発言・通知・Stop・会話の始め）

**Files:**
- Modify: `.claude/hooks/on-prompt.sh`・`on-stop-memory-report.sh`・`on-session-start.sh`
- Test: `tests/test_hooks.sh`（索引 1555〜1890・Stop 1970 付近・会話の始め 2580 付近）、`tests/test_integration.sh:176`

**Interfaces:**
- Consumes: Task 3 の関数（古い `_memory_report.sh` しか無いときは summary で動く、という今の受け皿を保つ）

- [ ] **Step 1: テストを新しい形に書き直し、足す**
  - 発言: 「📇 記憶の索引」も見出しも出ず、印・鉄則・`find` の呼び方が出る。`turns/<印>.json` は `ids: []`・`matched: {}`。`/context` が空を返しても出る。関係する todo は今までどおり全文で出る
  - 何も求めない: Memory Service が落ちている・空の発言・`isac status`・危険なセッション ID
  - 通知: `<task-notification>`・`Another Claude session sent a message` で始まる（前に空白・改行があっても）→ 出力が空で、前の印・報告・最新の印が変わらない。途中に含む・`<task-notification` だけ・`summary` の形 → いつもどおり
  - Stop: `find` を呼んでいない印 → 1 回だけ止め、理由に `isac-memory-report find --turn <印>`。`find` の後で報告が無い → 理由に `unread rest`。`none`・失敗で外した印 → 止めない。止めた後に `find` と報告 → `forced`
  - 会話の始め: 決まりに 7 つの場面と鉄則。`compact`・`clear`・`startup` で seen が消え、`resume` では残る
  - `summary`・用意の無いプロジェクト: 出力が今と同じ（今のテストをそのまま残す）
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/test_hooks.sh` → FAIL
- [ ] **Step 3: 実装する**
  - 通知の判定は `isac_context_mode` の後、前の印を確定・消去する処理の**前**（`index` のときだけ）
  - `/context` は todo のためだけに呼ぶ（`record_access: false`。`debug` はやめる）。点数・語の控え（`isac_report_save_reasons`）は呼び出しも関数も消す
  - 発言ごとの出力:

````
## 📇 記憶（この発言の印: <印>）
```
場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない
```
isac-memory-report find --turn <印> --scene <場面,…> '<これからする作業を 1〜2 行で>'
（場面: design 設計・build 実装・test テスト・review PR とレビュー・release リリース・investigate 調査・operate 起動と操作。これから通りそうなものをすべて。無ければ none）
````

  - 会話の始めの決まり（試験で通った文が土台）:

````
## 📇 ISAC: 記憶の報告の決まり
発言ごとに、その発言の印が出る。出た発言では、次の鉄則を守る。

```
場面を選んで記憶の見出しを出し、どれを読んだかを報告するまで、返答も作業も始めない
```

順番: ① 発言を受けてこれからする作業を 1〜2 行にまとめ、これから通りそうな場面をすべて選ぶ（何個でもよい。無ければ none）
→ ② isac-memory-report find --turn <印> --scene <場面,…> '<作業>' を呼ぶ。関係する記憶の見出しと ID が出る（' と改行は書かない）
→ ③ 今の作業のやり方や判断が変わりそうな記憶は全文を見て（話題が近いだけなら読まない）、どの記憶を読んだかを isac-memory-report --turn <印> で報告する（ok と出れば済み）
→ ④ 返答・作業を始める

場面:
- design: 方針を決める、案を比べる、仕様を相談する、設計書や計画を書く
- build: コード・フック・スキル・文書を書く、直す
- test: テストを書く・流す、効果を測る
- review: コミット、PR を作る、コードレビュー、CI
- release: マージ後の後片付け、デプロイ、更新の配布、データの移行
- investigate: 原因や現状を調べる、ログ・データ・記憶を見る、集計する
- operate: サーバーや画面の起動・停止、ブラウザや外部サービスの操作、環境の準備

- use=全文を読んで使う・skip=全文を読んだが使わない・unread rest=残りは見出しだけで外した
- 読んだ記憶が 1 つも無くても報告する（unread rest）。none と、記憶が 0 件・出せなかったときは、報告も要らない
- 前に読んだ記憶は、読み直さずに use と報告してよい。作業の途中で場面が変わったら、同じ印でもう一度 find を呼んでよい
- 返答の文に報告を書かない。誤りが出たら、メッセージのとおり直して呼び直す
- 呼ばずに終えると、Stop のフックに止められて書き足すことになる（失敗の扱い）
- 背景の完了通知など、印の出ない発言では何もしなくてよい

| 言い訳 | 現実 |
|---|---|
| 「作業の指示だから、まず git やファイルを見てから」 | 作業の最初の 1 手より前に報告する |
| 「ただの質問・相談だから」 | 質問でも作業でも同じ。人の発言では毎回する |
| 「続きの作業だから、場面は前と同じ」 | 前に出した見出しは出ないので、軽い。毎回呼ぶ |
| 「先に答えて、最後に報告する」 | 鉄則は「報告するまで始めない」 |

赤信号（気づいたら、その場で find を呼ぶ）: 印が出ているのに、最初のツールが isac-memory-report でない／情報が足りないなどで作業が止まり、報告せずに返答を書こうとしている
````

- [ ] **Step 4: 通ることを確かめる**: `bash tests/test_hooks.sh`、`bash tests/test_integration.sh` → 失敗 0。会話の始めの出力が 10,000 文字以内（超えるとファイルに逃げる）であることもテストする
- [ ] **Step 5: 変異の確認（通知の判定の位置・Stop の空 ID・seen のリセットを壊す）をしてコミット**: `フック: 言葉での索引をやめ、場面で引かせる`

### Task 5: 送信役

**Files:**
- Modify: `.claude/hooks/memory-report-send.sh`、`.claude/hooks/on-prompt.sh`・`_memory_report.sh`（残った理由の控えのコメント）
- Test: `tests/test_hooks.sh` の `us_*` の節（2074〜）

**Interfaces:**
- Consumes: Task 2 の `scenes`・`matched`、Task 3 の `turns/<印>.json`
- Produces: 新しい形の発言は `items` に use・skip だけ（100 件まで）、`matched` は 500 件まで、`scenes`。`layer`・`score`・`weight`・`terms` は送らない

- [ ] **Step 1: 失敗するテストを書く**
  - 新しい形: `matched` 3 件・use 1・skip 1・unread 1 → `items` は 2 件、`matched` は 3 件、`scenes` は選んだもの
  - `none`・`find` を呼ばずに missing: `items: []`・`matched: []` で送られる（missing の数を数えるため）
  - 失敗で検査から外した印（`.rejected`）は送らない
  - 古い形の印: 今までどおり全 ID の `items`（unread も）で送られ、理由は付かない
  - `matched` が 501 件 → 先頭の 500 件。100 発言ためても 1 回 20 件
- [ ] **Step 2: 落ちることを確かめる**: `bash tests/test_hooks.sh` → FAIL
- [ ] **Step 3: 実装する**（古い `.reasons.json` を消す後始末は残す）
- [ ] **Step 4: 通ることを確かめる**: `bash tests/test_hooks.sh` → 失敗 0
- [ ] **Step 5: コミット**: `送信役: 選んだ場面と合った記憶を送る`

### Task 6: 文書と全体の確認

**Files:**
- Modify: `CLAUDE.md`（フック・コマンドの説明、技術的決定事項の「記憶の注入は既定で索引」の項）、`docs/MEMORY_SERVICE.md`、`docs/TEAM_SHARING.md`、`docs/EVAL_context.md`（どれも全文読んで、古くなった所を直す）、`bin/isac`（update の知らせの文が今の動きと合うか）、`scripts/trial-memory-report.py`（言葉での索引に頼る使い捨ての試作なので、先頭に「今の形では動かない」と書くだけ）

- [ ] **Step 1**: 文書を直してコミット
- [ ] **Step 2**: `bash tests/run_all_tests.sh --strict` → 失敗 0・SKIPPED 0
- [ ] **Step 3**: 組み込みの `/code-review` → 指摘を直して Step 2 をもう一度
- [ ] **Step 4**: 本物の Claude で流す（使い捨ての Memory Service と `ISAC_GLOBAL_DIR`・`ISAC_SKIP_USAGE_SEND=1`）。`claude -p` を `--resume` で続け、次の 4 発言で、報告してから始めるか・2 回目に同じ見出しが出ないか・止められないかを見る: 設計の相談 → 「それで進めて」→ 背景の通知の形の発言 → 「ありがとう」
- [ ] **Step 5**: 人に報告し、push・PR の許可を得る

### マージの後（人の許可を得てから）

1. タグで Memory Service を本番へ → その後で `isac update`（`isac init` は要らない）
2. 2〜3 週間後に `GET /usage/scenes` を見て、場面の分け方・10 件・重みづけを決める
