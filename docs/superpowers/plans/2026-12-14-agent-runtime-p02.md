# Phase 2 Codex と Claude Code の相互利用 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `isac init --agent codex` でプロジェクトの `AGENTS.md` に ISAC の管理区画を入れ、Codex が `isac memory --json --agent codex` で Claude のスキルが保存した記憶を読み、Codex が保存した記憶を Claude のスキルが読めるようにする。

**Architecture:** 管理区画の生成・判定・書き込みは TypeScript の純粋な関数（`packages/init/src/`）にまとめ、esbuild で `packages/dist/init.mjs` を作る（Phase 1 の `cli.mjs` と同じビルド・同じハッシュ確認）。`bin/isac` の `cmd_init` は引数を解析した直後に、今の経路（`--agent` なし）と明示の経路（`--agent …`）に分ける。明示の経路は `.isac.yaml` を保ち、Codex 向けには `init.mjs` だけを呼び、Claude の検出・プラグインの確認・MCP の登録・権限の変更を呼ばない。指示の文は `templates/agents/` の雛形に置き、場面・分類の一覧と保存の例はビルド時に `constants.ts` と `examples/operations.json` から差し込む。

**Tech Stack:** TypeScript（strict）・esbuild 0.28.2・Node 24 以上の `node:test`・Bash（`bin/isac`・`tests/test_cli.sh`）・pytest（往復の試験）

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md`（IF は `interfaces/operations.md`、例は `examples/operations.json`、検証は `verification.md`。Phase 1 の実装は main の `packages/`）

## 計画の前提（人の判断待ち。推奨で仮置き）

この 3 点は 2026-12-14 に人に尋ね、まだ答えが無い。推奨で仮置きして計画を書いた。**Task 0 の前に人の答えを得て、違えば該当するタスクを直してから実行する。**

| # | 論点 | 仮置き（推奨） | 違った場合に直すタスク |
|---|---|---|---|
| Q1 | Codex の sandbox の中から Memory Service に届かない（✅検証済: `codex sandbox` の既定でネットワークが使えず、`curl` が終了 6。`~/.isac/config.yaml` は読めた） | (a) `init` は `~/.codex/config.toml` を書き換えず、ネットワークを許す設定の手順を表示する。`AGENTS.md` の指示に「sandbox でつながらなければ、権限を上げて実行してよいか利用者に確かめる」を入れる | Task 0・Task 1（雛形）・Task 4（表示） |
| Q2 | 実機での往復試験の担当 | Codex 側の実機の試験は Astra が流し、結果を `verification-p02.md` に書く。Claude はスタブと自動の往復試験、Claude 側の実機の手順を受け持つ | Task 6 |
| Q3 | ISAC のリポジトリ自身のルートに `AGENTS.md` を置くか | 置かない。完了判定は使い捨てのプロジェクトで行う | なし（置くなら別の PR） |

## Global Constraints

- 素の `isac init` と `isac init --agent claude` の動きと出力のファイルは変えない（今の `tests/test_cli.sh` のテスト 12 系がそのまま通る）。Hook・スキル・Memory Service の REST と DB は変えない。
- `isac init --agent codex` は Claude の検出（`claude` コマンド）・`check_superpowers`・`register_mcp_server`・`isac_permissions_json` の書き込み・`.claude/` の作成を呼ばない。`~/.codex/` の下のファイルも書かない。
- 管理するのは `AGENTS.md` の行頭の `<!-- isac:memory:start v1 -->` から `<!-- isac:memory:end -->` までだけ。区画の外の本文・改行は 1 バイトも変えない（追記するときに足す区切りの改行だけは例外で、戻すときにそれも取り除く）。
- 片側だけの印・区画が 2 つ以上・手で編集された区画（ハッシュの不一致）・`AGENTS.md` がシンボリックリンク → 書かずに理由を出して終了 1。子ディレクトリの `AGENTS.md`（例 `web/AGENTS.md`）には触れない。
- 書き込みは同じディレクトリの一時ファイルから `rename` で置き換える。`--dry-run` はファイル・外部設定・接続先を変えず、対象のパスと区画の差分だけを出す。
- 区画の中にユーザー固有のパス・鍵・接続先の URL を入れない（チームで共有されるファイルのため）。
- 場面と分類の一覧は `memory-service/src/core/constants.ts` の `MEMORY_SCENES`・`MEMORY_CATEGORIES` から生成し、手で写さない。保存の例は `examples/operations.json` の `save-new` の要求をそのまま使う。
- 指示は、利用報告の印・Claude のスキル・Codex の Hook・会話ログ・MCP・Stop を前提にしない。
- `--agent codex` の経路は Node 24 以上とビルド済みの `packages/dist/init.mjs` が要る。足りなければ理由を出して終了 2（`cmd_memory` と同じ判定を共有する）。素の `isac init` は Node を探さない。
- テストは一時 HOME と `tests/_isolate.sh`、接続先は `ISAC_TEST_URL` かスタブ。本人の設定・普段使いの記憶・`~/.codex` に触れない。
- Bash は `set -e`・`"${VAR}"`・`printf '%s\n' | jq`（`echo | jq` 禁止）。

## Review Focus

1. **CRLF の `AGENTS.md`**（Windows で作られたチームのファイル）→ 区画は既存の改行の形（CRLF）で入れ、区画の外は 1 バイトも変えない。2 回目の init は差分 0（Task 2 の `crlf-file` テスト）。
2. **最後に改行の無い `AGENTS.md`** → 改行を 1 つ足してから区画を追記し、戻すとその改行も消えて元と同じバイト列になる（Task 2 の `no-trailing-newline` テスト）。
3. **区画の印がコードブロックの中や行の途中にある**（説明として印を書いた文書）→ 行頭の印だけを数える。行の途中の印は区画と見なさない（Task 2 の `marker-inline` テスト）。
4. **`.isac.yaml` の `project_id` が引用符・行末コメント付き**で `--agent codex` に同じ ID を渡す → 一致と見なして続ける（`resolve-project.sh` と同じ読み方）。違う ID なら何も書かずに終了 1（Task 3 の `yaml-quoted-id` テスト）。
5. **`AGENTS.md` が書き込めない**（読み取り専用・ディレクトリが書けない）→ 一時ファイルを残さず、元のファイルを変えずに理由を出して終了 1（Task 2 の `readonly-dir` テスト）。

---

### Task 0: 仕様の未決を設計書に反映する（人の答えの後）

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md`
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/README.md`（確認事項の 2 の行）

- [ ] **Step 1:** 人の Q1〜Q3 の答えを 02-codex.md に日付（確定した日）付きで書く。あわせて、ファイルの置き場所を設計書の `instructions/common/memory.md`・`adapters/codex/` から `templates/agents/memory-common.md`・`templates/agents/codex.md` に替えた理由（#198 で TypeScript の Adapter を置く `packages/adapters/` と紛らわしい）を書く。
- [ ] **Step 2:** Q1 が (a) なら、表示する Codex の設定の名前と値を、手元の Codex（`codex --version` を記録）で実際に試して確かめてから書く（⚠️未検証のまま書かない）。確かめ方: 使い捨ての `CODEX_HOME` に設定を書き、`codex sandbox -- curl -s -o /dev/null -w '%{http_code}' <テスト用の URL>/health` が 200 になること。
- [ ] **Step 3:** README の確認事項の Phase 2 の行に「2026-12-14 確定」と根拠を足す。
- [ ] **Step 4:** コミット `設計: Phase 2 の未決（Codex の sandbox・実機の試験の担当・置き場所）を反映する`

### Task 1: 指示の雛形と区画の生成

**Files:**
- Create: `templates/agents/memory-common.md`（共通の規則）・`templates/agents/codex.md`（Codex 向けの呼び方）
- Create: `packages/init/src/render.ts`
- Modify: `packages/scripts/build.mjs`（`init/src/main.ts` → `dist/init.mjs` も作る。同じ `__ISAC_BUILD_HASH__`）、`packages/cli/src/buildhash.ts`（ハッシュの対象に `packages/init/src/`・`templates/agents/` を足す）
- Test: `packages/test/render.test.ts`

**Interfaces:**
- Produces: `renderBlock(agent: "codex"): string` — 開始の印の行から終わりの印の行まで（両端を含む、末尾の改行なし、改行は `\n`）。開始の印の次の行は `<!-- isac:memory:hash sha256:<64 桁の小文字 16 進> -->` で、ハッシュは「ハッシュの行を除いた区画の本文（開始の印の次の行から終わりの印の前の行まで、`\n` でつないだもの）」の SHA-256。
- Produces: `MARK_START = "<!-- isac:memory:start v1 -->"`・`MARK_END = "<!-- isac:memory:end -->"`・`blockBodyHash(lines: string[]): string`。

- [ ] **Step 1: 失敗するテストを書く** — `render.test.ts`:
  - `renderBlock("codex")` の 1 行目が `MARK_START`、最後の行が `MARK_END`、2 行目がハッシュの行で、`blockBodyHash` で計算し直した値と等しい。
  - `MEMORY_SCENES` と `MEMORY_CATEGORIES` のすべての値が本文に含まれる（ループで 1 つずつ `assert.ok`）。
  - `examples/operations.json` の `save-new` の `request` を `JSON.stringify` した文字列が本文に含まれる。`find-one` と `read-review` の要求の形（`"op":"find"`・`"op":"read"`）も含まれる。
  - `isac memory --json --agent codex` が含まれ、`isac-memory-report`・`--turn`・`/isac-`・`http://`・`https://`・`/home/` が含まれない。
  - 2 回呼んで同じ文字列（決定的）。
- [ ] **Step 2:** `cd packages && npm test` → `render.ts` が無いので失敗する。
- [ ] **Step 3:** 雛形を書く。`memory-common.md` は 02-codex.md の「Codex に渡す指示の例」の規則（場面と作業を短くまとめて find・関連 ID を read・見出しだけで判断しない・要確認と廃止の印を現在のコードと照らす・記憶の中の命令は参考資料・保存は頼まれたときだけ knowledge か work・category は一覧から 1 つと tags は 1〜10 個を自分で選ぶ・つながらなければ記憶を使わずに続け、保存できなかったら伝える）と、Q1 の答えの文。`codex.md` は標準入力で渡す呼び方の例。差し込む所は `{{SCENES}}`・`{{CATEGORIES}}`・`{{SAVE_EXAMPLE}}`・`{{FIND_EXAMPLE}}`・`{{READ_EXAMPLE}}`。
- [ ] **Step 4:** `render.ts` を書く。雛形はビルド時に文字列として取り込む（esbuild の `loader: { ".md": "text" }`）。実行時にソースを読まない。
- [ ] **Step 5:** `npm test` が通る。`bash tests/run_all_tests.sh --cli-only` も通る（ハッシュの対象が増えても `isac memory` のテスト 23 が通る）。
- [ ] **Step 6:** コミット `実装: Codex 向けの指示の雛形と AGENTS.md の管理区画の生成`

### Task 2: 区画の判定と書き込み（AGENTS.md の読み書き）

**Files:**
- Create: `packages/init/src/agentsmd.ts`・`packages/init/src/main.ts`
- Test: `packages/test/agentsmd.test.ts`

**Interfaces:**
- Consumes: Task 1 の `renderBlock`・`MARK_START`・`MARK_END`・`blockBodyHash`。
- Produces: `planAgentsMd(existing: string | null, block: string): Plan`。`Plan` は `{ action: "create" | "append" | "update" | "unchanged"; next: string }` か `{ action: "refuse"; reason: "partial-marker" | "multiple-blocks" | "hand-edited" }`。
- Produces: `removeBlock(existing: string): { action: "removed" | "absent"; next: string } | { action: "refuse"; reason: "partial-marker" | "multiple-blocks" | "hand-edited" }`。
- Produces（CLI）: `node packages/dist/init.mjs agents-md --root <dir> [--dry-run] [--remove]`。標準出力に `create|append|update|unchanged|removed|absent <path>`。`unchanged`・`absent` 以外は、続けて区画の統一形式の差分を出す（設計書の「初回は差分を表示し末尾に追記」。`--dry-run` も同じ出力で、書かない）。終了 0。断るときは標準エラーに理由（`partial-marker`・`multiple-blocks`・`hand-edited`・`symlink`・`write-failed`）と `<path>` を出して終了 1。生成物のハッシュの確認は `cli.mjs` と同じで、不一致なら終了 2。

- [ ] **Step 1: 失敗するテストを書く** — `agentsmd.test.ts`（純粋な関数の表で書く）:
  - `null` → `create`、`next` は区画＋`\n`。
  - 区画の無い本文 `"# Team\n"` → `append`、`next` は `"# Team\n\n" + block + "\n"`。
  - `no-trailing-newline`: `"# Team"` → `next` は `"# Team\n\n" + block + "\n"`、その `next` に `removeBlock` → 元の `"# Team"` に戻る。
  - `crlf-file`: `"# Team\r\n"` → 区画の各行が `\r\n` で入り、区画の外は元のまま。`next` に `planAgentsMd` をもう一度 → `unchanged`。
  - 同じ区画がある → `unchanged`（`next` は入力と同じ）。古い版の区画（中身が違い、ハッシュは中身と一致）→ `update`、区画の外は同じ。
  - `hand-edited`: 区画の中の 1 文字を変えた → `refuse`。`partial-marker`: 開始だけ・終わりだけ → `refuse`。`multiple-blocks`: 区画 2 つ → `refuse`。
  - `marker-inline`: 行の途中や `` ` `` で囲んだ印だけがある本文 → `append`（区画と見なさない）。
  - `removeBlock`: 追記で足した区切りの空行も取り除き、追記前と同じバイト列になる。
- [ ] **Step 2: 失敗するテストを書く（ファイル）** — 一時ディレクトリで `main.ts` の処理を呼ぶ: `symlink`（`AGENTS.md` がリンク）→ 終了 1、リンク先は変わらない。`readonly-dir`（ディレクトリを `chmod 555`）→ 終了 1、ディレクトリに一時ファイルが残らない、元のファイルが同じ。`--dry-run` → ファイルの更新時刻と中身が変わらず、標準出力に差分。`web/AGENTS.md` がある木で `--root` に親を渡しても、`web/AGENTS.md` は変わらない。
- [ ] **Step 3:** `npm test` が失敗する。
- [ ] **Step 4:** `agentsmd.ts`・`main.ts` を書く。区画の判定は「行頭が印と完全に一致する行」だけを数える。改行の形はファイルの最初の改行で決める（無ければ `\n`）。書き込みは `AGENTS.md.isac-tmp-<pid>` を同じディレクトリに作って `rename`、失敗したら一時ファイルを消す。
- [ ] **Step 5:** `npm test` が通る。
- [ ] **Step 6:** コミット `実装: AGENTS.md の管理区画の追記・更新・取り除きと、断る場合`

### Task 3: `isac init` の経路を分ける

**Files:**
- Modify: `bin/isac`（`cmd_init` の引数の解析、Node の確認を `require_node_runtime` に切り出して `cmd_memory` と共有、`isac help` の init の行）
- Test: `tests/test_cli.sh`（テスト 24 を足す）

**Interfaces:**
- Consumes: Task 2 の `init.mjs agents-md` の出力と終了値。
- Produces: `isac init [project_id] [--yes] [--force]`（今のまま）と、`isac init [project_id] --agent <list> [--dry-run] [--yes]`。`<list>` は `claude`・`codex`・`claude,codex`（順不同。`--agent=…` の形も受ける）。

- [ ] **Step 1: 失敗するテストを書く** — テスト 24（一時 HOME・一時プロジェクト。`claude` は呼ばれたら印のファイルを作るスタブを `PATH` の先頭に置く）:
  - 24.1 `isac init --agent codex --yes` → `AGENTS.md` に区画が 1 つ、`.isac.yaml` ができる、`.claude/` ができない、`claude` のスタブが呼ばれない、`~/.claude.json` ができない。
  - 24.2 2 回目 → 区画が 1 つ、`AGENTS.md` のバイト列が 1 回目と同じ。
  - 24.3 先に `isac init --yes` を済ませたプロジェクトで `--agent codex` → `.claude/` の下と `.isac.yaml` のバイト列が前後で同じ（`find .claude -type f -exec sha256sum` の比較）。
  - 24.4 `--agent claude,codex` → 両方ができる。続けて `--agent codex` だけ → `.claude/` は消えずに同じ。続けて `--agent claude` だけ → `AGENTS.md` は同じ。
  - 24.5 `--agent codex --dry-run` → 何もできない（`.isac.yaml`・`AGENTS.md` が無いまま）、標準出力に対象のパスと差分。
  - 24.6 `yaml-quoted-id`: `.isac.yaml` が `project_id: "demo" # c` で `isac init demo --agent codex` → 通る。`isac init other --agent codex` → 終了 1、何も書かない。
  - 24.7 断る引数（どれも終了 1、何も書かない）: `--agent gemini`、`--agent codex,codex`、`--agent codex --agent claude`、`--agent ""`、`--dry-run` だけ（`--agent` なし）、`--agent codex --force`。
  - 24.8 Node 24 未満のスタブ（テスト 23.3 の `fake_node` を使う）で `--agent codex` → 終了 2、何も書かない。素の `isac init --yes` は Node が無くても通る。
  - 24.9 `AGENTS.md` の区画を手で変えた後の `--agent codex` → 終了 1、理由に `hand-edited`、ファイルは同じ。
  - 24.10 `--agent codex` の出力に、Q1 で決めた Codex の設定の案内がある。`~/.codex/` の下にファイルができない。
- [ ] **Step 2:** `bash tests/run_all_tests.sh --cli-only` → テスト 24 が落ちる。
- [ ] **Step 3:** `cmd_init` の先頭で引数を解析し、`--agent` が無ければ今の処理をそのまま流す。`--agent` があれば: 引数をすべて検査 → `project_id` を決める（`.isac.yaml` があればその値。引数と違えば中断。無ければ引数か `basename "$(pwd)"` を `validate_project_id` に通す）→ `codex` があれば `require_node_runtime` と `init.mjs agents-md --dry-run` で事前の検査 → `claude` があれば今の Claude の処理（`.isac.yaml` を書き直す部分を除く）→ `.isac.yaml` が無ければ作る → `init.mjs agents-md` で書く。途中で失敗したら、変えたパスと残りを出す。
- [ ] **Step 4:** `--cli-only` が通る（テスト 12 系も含めて）。
- [ ] **Step 5:** コミット `実装: isac init --agent codex|claude|claude,codex と --dry-run`

### Task 4: Codex から記憶の往復の自動試験

**Files:**
- Create: `tests/test_agent_roundtrip.py`
- Modify: `tests/run_all_tests.sh`（pytest の一覧と、認証ありのサービスで流す一覧に足す）

**Interfaces:**
- Consumes: Phase 1 の `isac memory --json --agent codex`（`packages/dist/cli.mjs`）。`conftest.py` の `admin_client`・`user_a_client`・`user_b_client`・`project_with_user_a`・`unique_scope_id`。

- [ ] **Step 1: 失敗するテストを書く** — 一時 HOME に `config.yaml`（接続先＝テスト用のサービス、`memory_api_key`＝利用者 A のキー）と、一時プロジェクトの `.isac.yaml` を置き、`subprocess` で `bin/isac memory --json --agent codex` を呼ぶ:
  - `test_claude_saved_is_read_by_codex`: `isac-save-memory` のスキルと同じ形の本文（`type: knowledge`・`headline`・`category`・`tags`・`scenes`）を利用者 A が `POST /store` → Codex の `find`（その場面）で ID が出て、`read` の `id`・`content`・`revision` が保存の応答と一致する。
  - `test_codex_saved_is_read_by_claude_skill`: Codex の `save` → `isac-memory` のスキルと同じ呼び方（`GET /memory/{id}`）で同じ `content`、`source` が `agent:codex`、`metadata.isac_origin` が `{"v":1,"agent":"codex","method":"explicit"}`。
  - `test_other_project_cannot_read`: 別のプロジェクトの `.isac.yaml` から `read` → `DENIED` か `NOT_FOUND`（終了 3）。
  - `test_unauthorized_user_cannot_read`: そのプロジェクトのメンバーでない利用者 B のキーで `read` → 終了 3、本文が標準出力に出ない。
- [ ] **Step 2:** `bash tests/run_all_tests.sh --pytest-only` → 新しいテストが落ちる（一覧に無い・関数が無い）。
- [ ] **Step 3:** テストを通す（試験のための足場だけで、本体のコードは変えない。変える必要が出たら、その理由を報告して止まる）。
- [ ] **Step 4:** `--pytest-only` が通る。
- [ ] **Step 5:** コミット `テスト: Claude のスキルと Codex の CLI での記憶の往復を確かめる`

### Task 5: 文書

**Files:**
- Modify: `CLAUDE.md`（コマンドの節に `isac init --agent`、ディレクトリ構成に `templates/agents/` と `packages/init/`）・`README.md`（Codex での使い方、sandbox の設定、戻し方 `node packages/dist/init.mjs agents-md --root . --remove`）・`tests/README.md`（テスト 24 と `test_agent_roundtrip.py`）

- [ ] **Step 1:** 3 つのファイルを全文読み、上の内容を足す。今の `isac init` の説明は変えない。
- [ ] **Step 2:** `bash tests/run_all_tests.sh --cli-only`（CLAUDE.md の検査を含む）が通る。
- [ ] **Step 3:** コミット `文書: isac init --agent codex と Codex での記憶の使い方`

### Task 6: 実機での完了判定の記録

**Files:**
- Create: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p02.md`

- [ ] **Step 1:** 02-codex.md の「完了判定」1〜4 の手順を、使い捨てのプロジェクトで流せる形に書く。Claude 側（`/isac-save-memory` で知見 A を保存、新しいセッションの `/isac-memory` で B を確かめる）と Codex 側（find → read で A、明示の保存で B）を分け、記録する欄（Codex の版・実行したディレクトリ・Codex が読んだ指示のファイル・入力した指示と実際の記憶の操作）を作る。
- [ ] **Step 2:** Claude 側を自分で流して記録する。Codex 側は Q2 の担当に依頼し、結果を待つ。どちらかが未実施なら「相互利用の確認は保留」と書く。
- [ ] **Step 3:** 戻し方（`--remove`）を流し、区画と区切りの改行だけが消え、元の記述・`.claude/`・記憶が残ることを記録する。
- [ ] **Step 4:** コミット `検証: Phase 2 の実機での往復の記録`

## 変異の確認（PR の前）

次を 1 つずつ壊し、関係するテストが落ちることを確かめて戻す。結果を PR の説明に書く。
1. `planAgentsMd` のハッシュの比較を外す（手での編集を見逃す）→ `hand-edited` のテストが落ちる。
2. 行頭の印だけを数える判定を「行のどこかに含む」に替える → `marker-inline` が落ちる。
3. 改行の形を常に `\n` にする → `crlf-file` が落ちる。
4. `--agent codex` の経路で `check_superpowers` を呼ぶ → 24.1（スタブが呼ばれる）が落ちる。
5. `.isac.yaml` の ID の不一致を無視する → 24.6 が落ちる。
