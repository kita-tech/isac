# 記憶の注入の精度を上げる Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/context` が関係の薄い記憶・同じ記憶を繰り返し注入しないようにし、その効果を測れる評価をそろえる。

**Architecture:** Memory Service の `/context`（`memory-service/src/routes/context.ts`）から「一致が無い層の埋め合わせ」をなくし、しきい値・`exclude_ids`・`record_access` を受け取れるようにする。フック `on-prompt.sh` はセッションごとに注入した ID を手元のファイルに書き、次のプロンプトで `exclude_ids` として渡す。セッション開始のフックがそのファイルを消す。評価（`scripts/eval-context*.py`）は会話の記録からケースを作り、AI の判定と人の見直しで「要らない記憶の割合」と再現率を出す。しきい値の既定はその結果で決める。

**Tech Stack:** TypeScript（Hono、`node:test`）、Bash（フック）、Python 3.11（評価のスクリプト、pytest）、Docker（評価の前後比較）

**Spec:** `docs/superpowers/specs/2026-12-05-context-precision-design.md`

## Global Constraints

- 一致しないプロンプトでは何も入れない（全部の層で埋め合わせをやめる）。`GET /search` の `fallback` は変えない
- しきい値は自分の todo の層（`my_todos`）には当てない。カテゴリ指定で入る記憶（カテゴリが一致した記憶）にも当てない
- しきい値の既定は「埋め合わせなし・しきい値なし」と比べて、出てほしい記憶の再現率の下がりが 5 ポイント以内の候補のうち、要らない記憶の割合が一番少ないもの。どの候補も 5 ポイントを超えて下がるなら、しきい値は入れない
- 埋め合わせをやめたことで落ちる分（前の版と「埋め合わせなし・しきい値なし」の差）は、しきい値の合否とは別に数えて表に出す
- `exclude_ids` は 500 件まで、ID 1 つ 128 文字まで。超えたら 422。存在しない ID は黙って無視する
- `record_access` の既定は `true`（今どおり `access_count` と `last_accessed_at` を更新する）。`false` を使うのは評価だけ
- フックは 5 秒以内に終わり、失敗してもプロンプトを止めない。プロンプトのたびに Memory Service の DB に書く仕組みを足さない
- パスとして危険なセッション ID（`^[A-Za-z0-9_-]{1,128}$` に合わないもの）は覚えない
- SessionStart の `source` が `compact`・`clear`・`startup` なら、そのセッションのファイルを消す。`resume` なら残す。7 日より古いファイルは消す
- アプリ本体は `Db` の差し込み口だけを使う（CLAUDE.md の TypeScript の規約）。D1 はバインドする値が 1 文あたり 100 個までなので、`exclude_ids` は SQL に入れずアプリの中で外す
- 評価のケース・判定・結果は `~/.isac/eval/`（700。ファイルは 600）に置き、リポジトリに入れない
- 文書は、変えたコードを説明している所を全文読んで直す（ユーザーの要望: 文書との食い違いを念入りに確認する）

## Review Focus

1. `exclude_ids` で上位の記憶が外れたとき、空いた予算が次の記憶に回ること（外した後で予算内の選択をする）。Task 1 のテスト `exclude_ids で外した分の予算が次の記憶に回る` で押さえる
2. 古いサーバー（`exclude_ids` を知らない）にフックが送っても壊れないこと。今の `readBody` は知らない項目を無視するので 200 になる。Task 3 のテスト `古いサーバーでも注入が止まらない`（`exclude_ids` を無視するスタブで確かめる）で押さえる
3. 状態のファイルが壊れている・読めない・ID でない行が混じるときに注入が止まらないこと。Task 3 のテスト `壊れた状態のファイルは無いものとして続ける` で押さえる
4. 外した記憶が最上位だったとき、割合のしきい値（`min_ratio`）の基準がぶれないこと。基準は外す前の最上位で決める。Task 2 のテスト `min_ratio の基準は外す前の最上位` で押さえる
5. 評価で判定がまだ無い組があるとき、黙って「関係ない」扱いにしないこと。Task 4 のテスト `未判定の組があれば集計を断る` で押さえる

---

## File Structure

| ファイル | 役割 |
|---------|------|
| `memory-service/src/routes/context.ts`（変更） | 埋め合わせをやめる。しきい値・`exclude_ids`・`record_access` を受け取る |
| `memory-service/src/core/validate.ts`（変更） | `ContextRequestModel`・`ContextQueryModel` に項目を足す。`strList` に件数と 1 つの長さの上限を足す |
| `memory-service/src/core/text_match.ts`（変更） | `scoreMasks` の結果に、一致した語の重みの合計 `weight` を足す |
| `memory-service/src/core/constants.ts`（変更） | しきい値の既定 `CONTEXT_MIN_SCORE`・`CONTEXT_MIN_RATIO`・`CONTEXT_MIN_WEIGHT`、`CONTEXT_MAX_EXCLUDE_IDS` |
| `memory-service/test/context.test.ts`（新規） | `/context` の新しい動きの単体テスト |
| `.claude/hooks/_injected.sh`（新規） | 注入した ID の覚え書き（読む・足す・消す・古いものの掃除）の共通関数 |
| `.claude/hooks/on-prompt.sh`（変更） | `exclude_ids` を送り、注入した ID を書く |
| `.claude/hooks/on-session-start.sh`（変更） | 入力の `source` を見て覚え書きを消す。古い覚え書きを掃除する |
| `scripts/eval-context-cases.py`（新規） | 会話の記録からケースを作る |
| `scripts/eval-context-judge.py`（新規） | `claude -p` で関係ある／ない／迷うを付ける。人の見直しと上書き |
| `scripts/eval-context.py`（変更） | 生の結果の保存、しきい値の指定、`--sequence`（繰り返しの評価）、`--report`（判定を使った集計と既定の選択） |
| `tests/test_hooks.sh`・`tests/test_eval_context.py`（変更） | フックと評価のテスト |
| 文書 | `docs/MEMORY_SERVICE.md`・`docs/EVAL_context.md`・CLAUDE.md・`.claude/skills/isac-memory/SKILL.md`・`.claude/agents/memory-searcher.md`・`tests/README.md`・README（該当があれば） |

---

### Task 1: `/context` の埋め合わせをやめ、`exclude_ids` と `record_access` を受け取る

**Files:**
- Modify: `memory-service/src/routes/context.ts`（`Layer.fallback` と 164-167 行の埋め合わせ、240-246 行のアクセスの記録）
- Modify: `memory-service/src/core/validate.ts`（`strList` の Field、`ContextRequestModel`・`ContextRequest`・`ContextQueryModel`）
- Modify: `memory-service/src/core/constants.ts`
- Create: `memory-service/test/context.test.ts`
- Modify: 埋め合わせを前提にしていた既存のテスト（下の Step 4 で見つける）
- Docs: `docs/MEMORY_SERVICE.md`（「GET / POST /context/{project_id}」の節・「クエリとの照合」の 5・1096 行付近の上限の表・トークン予算の節）

**Interfaces:**
- Produces:
  - 要求の項目 `exclude_ids: string[]`（POST は JSON の配列。GET はカンマ区切りの文字列 `exclude_ids=a,b`。空の要素は捨てる）と `record_access: boolean`（既定 `true`）
  - `ContextRequest` に `exclude_ids: string[]`（省略時 `[]`）と `record_access: boolean`
  - `constants.ts` に `export const CONTEXT_MAX_EXCLUDE_IDS = 500;`
  - `validate.ts` の `strList` Field に任意の `max?: number`（件数）と `itemMax?: number`（1 つの文字数）。超えたら modelList と同じ `too_long`（`List should have at most N items after validation, not M`）と、要素の位置付きの `string_too_long`

- [ ] **Step 1: 失敗するテストを書く**（`memory-service/test/context.test.ts`。`app.test.ts` の `newDb`・`client` と同じ作りの補助を、このファイルの中に `REQUIRE_AUTH: "false"` で置く）

```ts
test("一致しないクエリでは、どの層も空", async () => {
  // project p に decision 1 件・knowledge 1 件、global に 1 件（どれも「デプロイ」を含む）
  const r = await call("POST", "/context/p", { json: { query: "まったく関係のない語句" } });
  assert.equal(r.status, 200);
  for (const layer of ["global_knowledge", "team_knowledge", "project_decisions", "project_recent", "my_todos"]) assert.deepEqual(r.body[layer], []);
  assert.equal(r.body.total_tokens, 0);
});
test("一致する層だけに入り、一致しない層は空（層ごとに埋め合わせない）", ...);   // decision だけ「署名」を含む → project_decisions 1 件、ほかは []
test("exclude_ids の記憶は入らない（POST と GET）", ...);                       // GET は ?exclude_ids=<id1>,<id2>
test("exclude_ids で外した分の予算が次の記憶に回る", ...);                      // max_tokens を小さくし、1 位を外すと 2 位と 3 位が入る
test("exclude_ids の存在しない ID は無視する", ...);                            // 200、結果は外さないときと同じ
test("exclude_ids は 500 件まで・1 つ 128 文字まで（境界）", ...);
// 500 件 → 200、501 件 → 422 で detail[0].type === "too_long" かつ loc === ["body","exclude_ids"]
// 128 文字 → 200、129 文字 → 422 で detail[0].type === "string_too_long" かつ loc === ["body","exclude_ids",0]
// GET も同じ上限（loc は ["query","exclude_ids"] と ["query","exclude_ids",0]）
// 文字列でない要素（数）→ 422 string_type。配列でない（"a"）→ 422 list_type
test("exclude_ids に特殊文字の ID（'、%、日本語、空白）を入れても 200 で、ほかの記憶は外れない", ...);
test("record_access: false なら access_count と last_accessed_at を変えない", ...);   // 既定（省略）では +1 になることも同じテストで見る
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `bash tests/run_all_tests.sh --unit-only`
Expected: 新しいテストが FAIL（埋め合わせで空にならない・`exclude_ids` が効かない・`access_count` が増える）

- [ ] **Step 3: 実装する**
  - `Layer.fallback` と埋め合わせ（`scored.length === 0` のとき先頭 5 件）を消し、一致が無い層は `[]` にする。先頭の「層ごとの候補は…」のコメントと `Layer` のコメントも合わせる
  - `exclude_ids` は SQL に入れない（D1 のバインドの上限）。層ごとに並べた後（`ranked` を作った後、予算内の選択の前）に `Set` で外す。点数（idf）は外す前の候補で計算したまま
  - `record_access === false` なら、最後の `UPDATE memories SET access_count ...` を飛ばす（`flagAgedMemories` は今どおり）
  - GET は `readQuery` の後でカンマで分けて、POST と同じ上限で確かめる（`strList` の検査を使う関数を 1 つ作り、エラーの `loc` を `["query","exclude_ids"(, i)]` にする）

- [ ] **Step 4: 単体テストと HTTP ごしのテストを流し、埋め合わせを前提にしていた既存のテストを直す**

Run: `bash tests/run_all_tests.sh --unit-only` の後に `bash tests/run_all_tests.sh --pytest-only` と `bash tests/run_all_tests.sh --worker-only`
Expected: 新しいテストは PASS。落ちた既存のテストは、一つずつ「埋め合わせで入ることを前提にしていたか」を確かめ、そうなら**クエリを記憶に一致する語にして**、見ていた振る舞いを保ったまま直す（期待を弱めない・テストを消さない）。前提にしていないのに落ちたものはコードの誤りとして直す。直したテストの一覧を ledger に残す

- [ ] **Step 5: `docs/MEMORY_SERVICE.md` を全文読み、`/context` の説明を直す**
  - 「クエリとの照合」の 5（`/context` は各層の先頭 5 件を返す → 一致が無い層は空。`/search` は今どおり）
  - `/context` の節に `exclude_ids`・`record_access` を足す（上限と 422、存在しない ID は無視、外した分の予算はほかの記憶に回る）
  - 上限の表（1096 行付近）に `exclude_ids` の上限を足す
  - トラブルシューティング（1854 行付近の「`/context` API が空を返す」）に、一致が無ければ空が正しい動きだと足す

- [ ] **Step 6: コミット**

```bash
git add memory-service/src memory-service/test docs/MEMORY_SERVICE.md tests
git commit -m "/context: 一致しない層を埋め合わせない。exclude_ids と record_access を受け取る"
```

---

### Task 2: `/context` のしきい値

**Files:**
- Modify: `memory-service/src/core/text_match.ts`（`scoreMasks`）
- Modify: `memory-service/src/routes/context.ts`
- Modify: `memory-service/src/core/validate.ts`・`memory-service/src/core/constants.ts`
- Test: `memory-service/test/context.test.ts`・`memory-service/test/text_match.test.ts`
- Docs: `docs/MEMORY_SERVICE.md`（`/context` の節・「クエリとの照合」）

**Interfaces:**
- Consumes: Task 1 の `ContextRequest`
- Produces:
  - `scoreMasks(...)` の各要素に `weight: number`（一致した語の重みの合計。数えない語＝多くの記憶に出る語は入れない。部品の語は 0.5）
  - 要求の項目 `min_score`（float ≥ 0）・`min_ratio`（float 0〜1）・`min_weight`（float ≥ 0）。どれも省略または `null` ならサーバーの既定、`0` なら当てない
  - `constants.ts` に `CONTEXT_MIN_SCORE: number | null = null`・`CONTEXT_MIN_RATIO: number | null = null`・`CONTEXT_MIN_WEIGHT: number | null = null`（既定の値は Task 5 で決める。それまでは当てない）
  - `debug: true` の応答の各記憶に `weight`（`score`・`matched_terms` と並べて）

- [ ] **Step 1: 失敗するテストを書く**

```ts
// text_match.test.ts
test("scoreMasks の weight は一致した語の重みの合計（部品の語は 0.5、数えない語は入れない）", ...);

// context.test.ts（3 件の記憶に、一致する語の数と点数の差をつけて作る）
test("min_score 未満の記憶は入らない（ちょうどは入る）", ...);
test("min_ratio は層の最上位の点数に対する割合（ちょうどは入る）", ...);
test("min_ratio の基準は外す前の最上位", ...);          // 最上位を exclude_ids で外しても、2 位以下の合否は外さないときと同じ
test("min_weight は一致した語の重みの合計（部品の語だけの一致は 0.5 と数える）", ...);
test("しきい値は my_todos に当てない", ...);             // owner 付き。弱い一致の todo が入る
test("カテゴリが一致した記憶にはしきい値を当てない", ...);   // category 指定、語の一致なし → 入る
test("しきい値 0 は当てないのと同じ", ...);
test("しきい値の範囲の外は 422（min_score -0.1、min_ratio 1.01、min_weight -1。GET も）", ...);
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `bash tests/run_all_tests.sh --unit-only`
Expected: 新しいテストが FAIL

- [ ] **Step 3: 実装する**
  - 層ごとに、語に一致した記憶の点数（カテゴリの加点を除いた点数）で判定する。`min_ratio` の基準は、その層の語に一致した記憶のうち最上位の点数（外す前）
  - カテゴリが一致した記憶と `my_todos` の層は判定しない
  - 判定はしきい値で落とす → `exclude_ids` で外す → 予算内の選択、の順

- [ ] **Step 4: テストを流す**

Run: `bash tests/run_all_tests.sh --unit-only`
Expected: PASS

- [ ] **Step 5: `docs/MEMORY_SERVICE.md` の `/context` の節と「クエリとの照合」に、しきい値の 3 つの項目・当てない所（自分の todo・カテゴリ一致）・既定（まだ当てない。Task 5 で値を入れる）を書く**

- [ ] **Step 6: コミット**

```bash
git commit -am "/context: 弱い一致を落とすしきい値（min_score・min_ratio・min_weight）を受け取る"
```

---

### Task 3: フックがセッションごとに注入した記憶を覚え、繰り返さない

**Files:**
- Create: `.claude/hooks/_injected.sh`
- Modify: `.claude/hooks/on-prompt.sh`・`.claude/hooks/on-session-start.sh`
- Test: `tests/test_hooks.sh`（on-prompt.sh と on-session-start.sh の節の後に「注入の覚え書き」の節を足す）
- Docs: CLAUDE.md（ディレクトリ構成の hooks に `_injected.sh`）、`docs/MEMORY_SERVICE.md` 194 行付近（フックの流れ）

**Interfaces:**
- Consumes: Task 1 の `exclude_ids`
- Produces（`_injected.sh` の関数。どれも失敗しても 0 を返し、何も出さない）:
  - `isac_injected_file <session_id>` → 安全なセッション ID なら `${ISAC_GLOBAL_DIR:-$HOME/.isac}/state/context-injected/<session_id>` を出す。危険なら何も出さず 1 を返す
  - `isac_injected_ids <session_id>` → 覚えた ID を JSON の配列で出す（ID の形 `^[A-Za-z0-9_-]{1,128}$` に合う行だけ、重複なし、新しい 500 件）。ファイルが無い・読めない・壊れているときは `[]`
  - `isac_injected_add <session_id> <id>...` → ID を 1 行ずつ足す（ディレクトリは `umask 077` で作る）
  - `isac_injected_reset <session_id>` → そのセッションのファイルを消す
  - `isac_injected_prune` → 7 日より古いファイルを消す（`find ... -type f -mtime +7 -delete`）

- [ ] **Step 1: 失敗するテストを書く**（`tests/test_hooks.sh`。`ISAC_GLOBAL_DIR` をテスト用の一時ディレクトリにする）
  - 同じ `session_id` で、同じ記憶に一致するプロンプトを 2 回送る → 1 回目は記憶が出る、2 回目は出ない
  - 別の `session_id` では、また出る
  - `session_id` が無い入力では、ファイルを作らず、2 回とも出る
  - `session_id` が `../x`・`a/b`・129 文字・空白入り → ファイルを作らない（`state` の外にも何もできない）。注入は出る
  - 壊れた状態のファイルは無いものとして続ける: ファイルにバイナリ・空行・`'; DROP`・130 文字の行を入れておく → 注入は出て、終了コード 0
  - 読めない状態のファイル（`chmod 000`）でも注入は出る（root で流すときは飛ばさず、ファイルの代わりにディレクトリを置いて読めなくする）
  - 古いサーバーでも注入が止まらない: `exclude_ids` を無視して常に同じ記憶を返すスタブ（`python3 -m http.server` ではなく、テスト内の小さな Python のサーバー）に向けて 2 回送る → 2 回とも出て、終了コード 0
  - on-session-start.sh に `{"session_id":"s1","source":"compact"}`・`clear`・`startup` を渡す → s1 のファイルが消える。`resume` → 残る。`source` が無い・stdin が空 → 残り、終了コード 0
  - 8 日前の時刻にしたファイル（`touch -d '8 days ago'`）は on-session-start.sh で消え、6 日前のものは残る
  - on-session-start.sh を stdin なし（`< /dev/null`）で呼んでも今までの表示が出る（既存のテストの呼び方を壊さない）

- [ ] **Step 2: 落ちることを確かめる**

Run: `bash tests/run_all_tests.sh --quick` の中の hooks（または `bash tests/test_hooks.sh`。Memory Service のテスト用コンテナが要る。手順は `tests/README.md`）
Expected: 2 回目に記憶が出てしまう・ファイルが消えないので FAIL

- [ ] **Step 3: 実装する**
  - `_injected.sh` は `_memory.sh` と同じく、`on-prompt.sh`・`on-session-start.sh` が同じディレクトリ → `~/.isac/hooks` の順に探して読む。どちらにも無ければ、関数を「何もしない」で定義する（`isac update` 前のプロジェクトでも止まらない）
  - `on-prompt.sh`: `CONTEXT_BODY` に `exclude_ids`（`isac_injected_ids` の結果）を足す。応答の 5 つの層の `id` を `isac_injected_add` で書く。GET の予備の経路（古いサーバー向け）はそのまま
  - `on-session-start.sh`: stdin が端末でないときだけ入力を読む（`[ -t 0 ] || INPUT=$(cat)`）。`source` が `compact`・`clear`・`startup` なら `isac_injected_reset`。毎回 `isac_injected_prune`。先頭のコメントの「表示項目」の説明の下に、この後片付けも書く

- [ ] **Step 4: テストを流す**

Run: `bash tests/test_hooks.sh`
Expected: PASS（時間も見る: on-prompt.sh 1 回が 5 秒より十分短いこと）

- [ ] **Step 5: CLAUDE.md のディレクトリ構成（hooks）に `_injected.sh` の 1 行を足し、`on-prompt.sh`・`on-session-start.sh` の説明を合わせる。`docs/MEMORY_SERVICE.md` のフックの流れ（194 行付近）に「同じセッションで入れた記憶は exclude_ids で外す」を足す**

- [ ] **Step 6: コミット**

```bash
git add .claude/hooks tests/test_hooks.sh CLAUDE.md docs/MEMORY_SERVICE.md
git commit -m "フック: 同じセッションで一度注入した記憶を繰り返さない（exclude_ids）"
```

---

### Task 4: 評価をそろえる（ケースの作成・AI の判定・集計）

**Files:**
- Create: `scripts/eval-context-cases.py`・`scripts/eval-context-judge.py`
- Modify: `scripts/eval-context.py`
- Test: `tests/test_eval_context.py`（単体のクラスを足す。結合のテストは今の Memory Service のテスト用コンテナを使う）
- Docs: `docs/EVAL_context.md`（「やり方」と指標の表）、CLAUDE.md（ディレクトリ構成の scripts の説明）、`tests/README.md`（テストの一覧に触れていれば）

**Interfaces:**
- Consumes: Task 1・2 の要求の項目（`record_access`・`exclude_ids`・`min_score`・`min_ratio`・`min_weight`）
- Produces:
  - `eval-context-cases.py`: `extract_prompts(paths: list[Path]) -> list[dict]`。各要素 `{"name": "<session先頭8>-<n>", "project_id": str, "prompt": str, "kind": "real", "session": str, "order": int}`。取り出すのは `type == "user"` で `message.content` が文字列、`isMeta`・`isCompactSummary`・`toolUseResult` が無く、`<` で始まらず（`<task-notification>`・`<command-name>` など）、`entrypoint` が有るときは `"cli"` のものだけ。CLI: `--transcripts <dir> --project-id <id> [--limit 60] [--seed 0] [--out path]`（既定の出力 `~/.isac/eval/context-cases.json`、600）。選び方: セッションを無作為に選び、選んだセッションのプロンプトは順に全部入れる（繰り返しを測るため）
  - 判定のファイル `~/.isac/eval/judgments.json`: `{"<judgment_key>": {"verdict": "relevant"|"irrelevant"|"unsure", "by": "ai"|"human", "reason": str}}`。`judgment_key(prompt: str, memory_id: str) -> str` は `sha1(prompt)` の先頭 12 文字 + `":"` + `memory_id`
  - `eval-context-judge.py`: `pending_pairs(results: list[dict], cases: list[dict], judgments: dict) -> list[tuple[dict, list[str]]]`（ケースと、まだ判定の無い記憶の ID）。`judge_case(case, memories, run_claude: Callable[[str], str]) -> dict[str, dict]`（ケース 1 件につき `claude -p` を 1 回。毎回同じ指示で、答えは `[{"id":..., "verdict":..., "reason":...}]` の JSON。読めない・ID が欠けた答えは保存しない）。人の判定（`by: "human"`）は上書きしない。CLI: `<results.json>...`（判定する）、`--review [--sample 10] [--seed 0]`（`unsure` と無作為の 10 件を、プロンプト・記憶の本文・AI の理由と並べて出す）、`--set <key> <verdict>`（人の判定で上書き）
  - `eval-context.py` に足すもの:
    - 呼び出しに常に `record_access: false` を付ける
    - `--min-score`・`--min-ratio`・`--min-weight`（そのまま要求に入れる）、`--label <名前>`（保存する結果に入る）
    - `--sequence`: 同じ `session` のケースを `order` の順に流し、それまでに注入した ID を `exclude_ids` で渡す。結果に `mode: "sequence"`
    - 保存する結果の各ケースに `prompt_key`（`sha1(prompt)` の先頭 12）・`injected_ids`・`search_ids`（`/search` の上位）・`total_tokens`
    - `--report <results.json>... [--baseline <label>] [--max-drop 0.05]`: 判定を使って、版ごとに 再現率・注入率・要らない記憶の割合・注入した件数とトークンの平均・何も入らなかったケースの割合・（sequence の結果なら）繰り返しの回数を表にし、`choose_threshold` の結果を出す
    - `expected_from_judgments(results_by_label: dict[str, list[dict]], judgments: dict) -> dict[str, set[str]]`: ケースごとに、比べるすべての版の `injected_ids` と `search_ids` の和のうち `relevant` のもの
    - `irrelevant_ratio`: 注入した記憶のうち `irrelevant` の数 ÷（`relevant` ＋ `irrelevant` の数）。`unsure` はどちらにも数えない
    - 繰り返しの回数: セッションごとに、同じ ID が 2 回目以降に注入された回数の合計
    - `choose_threshold(rows: list[dict], baseline: str, max_drop: float = 0.05) -> str | None`: `rows` は版ごとの `{"label", "recall", "irrelevant_ratio"}`。基準の版より再現率の下がりが `max_drop` 以内（ちょうど 5 ポイントは合格）の版のうち、要らない記憶の割合が一番少ないもの（同じなら再現率の高い方、それも同じなら label の名前順）。基準の版自身は候補に入れない。無ければ `None`（しきい値を入れない）
    - 埋め合わせで落ちる分: `--report` に `before` の label があれば、`before` と基準の版の再現率の差を「埋め合わせをやめたことで落ちる分」として別の行に出す

- [ ] **Step 1: 失敗するテストを書く**（`tests/test_eval_context.py`）

```python
class TestCases:
    def test_extract_only_human_prompts(...)   # 文字列の user だけ。tool_result・isMeta・isCompactSummary・"<task-notification>"・entrypoint "sdk-cli" は除く
    def test_extract_keeps_session_order(...)  # session と order が会話の順
    def test_extract_broken_lines_are_skipped(...)  # JSON でない行・message の無い行で落ちない
    def test_extract_special_characters(...)   # 改行・絵文字・"'%\ を含むプロンプトがそのまま残る

class TestJudge:
    def test_judgment_key_stable(...)          # 同じプロンプトと ID で同じ。プロンプトが 1 文字違えば違う
    def test_pending_skips_judged(...)         # 判定済みの組は 2 回判定しない
    def test_judge_case_parses_answer(...)     # スタブの run_claude が返す JSON から 3 種類の判定を読む
    def test_judge_case_rejects_bad_answer(...)  # JSON でない・知らない verdict・ID の欠け → 保存しない（例外で止まらない）
    def test_human_verdict_not_overwritten(...)
    def test_review_lists_unsure_and_sample(...)  # unsure は全部、ほかから seed で決まる 10 件

class TestReport:
    def test_expected_is_union_of_versions_and_search(...)
    def test_irrelevant_ratio_ignores_unsure(...)
    def test_repeats_counted_per_session(...)  # 同じ ID が 3 回 → 2。別セッションなら数えない
    def test_empty_rate(...)
    def test_unjudged_pair_refuses_report(...)   # 未判定の組があれば集計を断る（件数を出して終了コード 2）
    def test_choose_threshold_within_5_points(...)  # 下がり 0.05 ちょうどは合格、0.051 は不合格
    def test_choose_threshold_none_when_all_drop_too_much(...)
    def test_choose_threshold_tie_breaks(...)
    def test_fallback_loss_reported_separately(...)

class TestIntegration:  # テスト用の Memory Service（8200）
    def test_eval_does_not_record_access(...)  # 評価の前後で access_count が同じ
    def test_sequence_excludes_previous(...)   # 同じセッションの 2 件目で、1 件目に注入した記憶が出ない
```

- [ ] **Step 2: 落ちることを確かめる**

Run: `python3 -m pytest tests/test_eval_context.py -q`
Expected: 新しいテストが FAIL（関数が無い）

- [ ] **Step 3: 実装する**（`claude -p` は `run_claude` として差し替えられるようにし、本物は `subprocess.run(["claude", "-p", prompt], env に ISAC_AUTO_SUMMARY_WORKER=1, timeout=180)`。`ISAC_AUTO_SUMMARY_WORKER=1` でフックの注入・自動要約を止める）

- [ ] **Step 4: テストを流す**

Run: `python3 -m pytest tests/test_eval_context.py -q`
Expected: PASS

- [ ] **Step 5: `docs/EVAL_context.md` を全文読み、「やり方」を新しい流れ（ケースの作成 → 版ごとの実行 → 判定 → 人の見直し → 集計）に書き直し、指標の表に新しい指標を足す。以前のケースのファイルの形（`expected` を手で書く）も今どおり使えることを残す。CLAUDE.md のディレクトリ構成の scripts の説明に 2 つのスクリプトを足す**

- [ ] **Step 6: コミット**

```bash
git add scripts tests/test_eval_context.py docs/EVAL_context.md CLAUDE.md
git commit -m "評価: 会話の記録からケースを作り、AI の判定で要らない記憶の割合と繰り返しを測る"
```

---

### Task 5: 前後を測り、しきい値の既定を決める（人の見直しあり）

**Files:**
- Modify: `memory-service/src/core/constants.ts`（`CONTEXT_MIN_*`）
- Modify: `docs/EVAL_context.md`（測定の節を足す）・`docs/MEMORY_SERVICE.md`（既定の値）
- Test: `memory-service/test/context.test.ts`（既定の値が当たることを 1 件）

**Interfaces:**
- Consumes: Task 1〜4 のすべて

- [ ] **Step 1: 手元の DB の写しと、前後のイメージを用意する**（作業はすべて scratchpad の下。本番・手元の Memory Service には評価の呼び出しを向けない）

```bash
docker cp isac-memory:/data/memory.db "$WORK/memory.db"           # 写し。前後の実行ごとに、ここから新しく複製して使う
git worktree add "$WORK/main" origin/main
docker build -t isac-memory:eval-before "$WORK/main/memory-service"
docker build -t isac-memory:eval-after memory-service
# 1 回の実行: cp "$WORK/memory.db" "$RUN/memory.db" して
# docker run --rm -d --name isac-eval -p 127.0.0.1:8301:8000 -v "$RUN":/data -e DATABASE_PATH=/data/memory.db <イメージ>
```

- [ ] **Step 2: ケースを作り、版ごとに流す**（`MEMORY_SERVICE_URL=http://localhost:8301`）
  - `python3 scripts/eval-context-cases.py --transcripts ~/.claude/projects/-home-<user>-develop-isac --project-id isac`
  - `before`（eval-before）、`after-none`（eval-after・`--min-score 0 --min-ratio 0 --min-weight 0`）、しきい値の候補（eval-after。たとえば `--min-score` 1・2・3、`--min-ratio` 0.3・0.5、`--min-weight` 1・1.5・2。候補は `after-none` の `debug` の点数の分布を見て決め、ledger に理由を書く）を、それぞれ `--label ... --save` で流す
  - 繰り返し: `before` と `after-none` を `--sequence --save` でも流す
  Expected: どの実行もエラー 0 件

- [ ] **Step 3: AI に判定させる**

Run: `python3 scripts/eval-context-judge.py ~/.isac/eval/results/<今回の結果>.json ...`
Expected: 未判定の組が 0 件になる

- [ ] **Step 4: 人に見直してもらう（止まる所）**

`python3 scripts/eval-context-judge.py --review` の出力をユーザーに見せ、判定の上書きを受けて `--set` で入れる。**ユーザーの見直しが終わるまで次に進まない**（設計で人が決めたこと: 迷うものと抜き取り 10 件を人が見直す）

- [ ] **Step 5: 集計して既定を決める**

Run: `python3 scripts/eval-context.py --report <全部の結果> --baseline after-none`
Expected: 表と、選ばれた label（または「しきい値なし」）が出る

- [ ] **Step 6: 既定の値を入れる**
  - 選ばれた候補の値を `CONTEXT_MIN_*` に入れる（「しきい値なし」なら `null` のまま）。値を入れたら、既定が当たることのテスト（省略時に弱い一致が落ち、`0` を送れば入る）を足して FAIL → PASS を確かめる
  - `docs/EVAL_context.md` に「2 回目の測定（2026-12-xx）」の節を足す: ケースの数と作り方、表（版ごとの指標）、埋め合わせをやめたことで落ちる分（別の行）、選んだ候補と 5 ポイントの線に照らした理由、人の見直しで変えた判定の数。「改善の候補」の表のうち、今回実施したもの・関係するものを直す。「分かったこと」6 に今回の扱いを足す
  - `docs/MEMORY_SERVICE.md` のしきい値の既定を、決めた値に直す

- [ ] **Step 7: 後片付けとコミット**

```bash
docker rm -f isac-eval; docker rmi isac-memory:eval-before isac-memory:eval-after; git worktree remove "$WORK/main"
git add memory-service/src/core/constants.ts memory-service/test/context.test.ts docs/EVAL_context.md docs/MEMORY_SERVICE.md
git commit -m "/context: 評価で決めたしきい値の既定を入れる"
```

---

### Task 6: 文書の食い違いをなくす（全文を読んで確かめる）

**Files:**
- Modify（必要な所だけ）: CLAUDE.md・`docs/MEMORY_SERVICE.md`・`docs/EVAL_context.md`・`.claude/skills/isac-memory/SKILL.md`・`.claude/agents/memory-searcher.md`・`tests/README.md`・README.md・`docs/DESIGN_memory_api_v2.md`（`/context` の層の説明がある所）

- [ ] **Step 1: 古い記述を探す**

Run: `grep -rn "先頭5件\|先頭 5 件\|埋め合わせ\|一致が無\|一致しない\|/context" --include=*.md . | grep -v "docs/archive\|docs/superpowers"`
Expected: 出てきた所を一つずつ、今の動き（一致が無い層は空・exclude_ids・しきい値・record_access）と照らす

- [ ] **Step 2: 上の Files の文書をすべて全文読み、食い違いを直す**
  - `.claude/skills/isac-memory/SKILL.md` の context の例（145 行付近）と `.claude/agents/memory-searcher.md`（49 行付近）: 一致が無ければ空になること。空のときは `/search` を使うように書く
  - CLAUDE.md の技術的決定事項に 1 行: 「`/context` は一致しない層を埋め合わせない。弱い一致はしきい値で落とし、同じセッションで入れた記憶はフックが `exclude_ids` で外す（2026-12-05。設計は docs/superpowers/specs/2026-12-05-context-precision-design.md）」
  - `docs/DESIGN_memory_api_v2.md` は設計の経緯の文書なので、本文は書き換えず、`/context` の埋め合わせに触れる所があれば「（2026-12-05 にやめた。…）」の注を足す

- [ ] **Step 3: 全部のテストを流す**

Run: `bash tests/run_all_tests.sh`
Expected: すべて PASS、SKIPPED が無い（SKIPPED が出たら、ツールを探して流してから報告する）

- [ ] **Step 4: コミット**

```bash
git commit -am "文書: /context の埋め合わせをやめたこと・exclude_ids・しきい値に合わせる"
```

---

## 実装の後（このプランの外。CLAUDE.md の開発フロー）

- 変異の確認（3〜5 か所: 埋め合わせを戻す・exclude の Set を外す・record_access の判定を逆にする・しきい値の境界を `>` にする・フックの reset の `source` の条件を外す）。結果を PR の説明に書く
- 組み込みの `/code-review` → 指摘を直す → `bash tests/run_all_tests.sh` → PR（CI の `all-tests` が緑になるまで）
