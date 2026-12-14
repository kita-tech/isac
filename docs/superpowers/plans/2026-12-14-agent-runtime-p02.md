# Phase 2 Codex と Claude Code の相互利用 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `isac init --agent codex` でプロジェクトの `AGENTS.md` に ISAC の管理区画を入れ、Codex が `isac memory --json --agent codex` で Claude のスキルが保存した記憶を読み、Codex が保存した記憶を Claude のスキルが読めるようにする。

**Architecture:** 管理区画の生成・判定・書き込みは TypeScript の純粋な関数（`packages/init/src/`）にまとめ、esbuild で `packages/dist/init.mjs` を作る（Phase 1 の `cli.mjs` と同じビルド・同じハッシュ確認）。`bin/isac` の `cmd_init` は引数を解析した直後に、今の経路（`--agent` なし）と明示の経路（`--agent …`）に分ける。明示の経路は `.isac.yaml` を書き直さず、ID は Phase 1 の `resolveConfig` と同じ関数で読み、Codex 向けには `init.mjs` だけを呼んで Claude の検出・プラグインの確認・MCP の登録・権限の変更を呼ばない。指示の文は `templates/agents/` の雛形に置き、場面・分類の一覧と保存の例はビルド時に `constants.ts` と `examples/operations.json` から差し込む。

**Tech Stack:** TypeScript（strict）・esbuild 0.28.2・Node 24 以上の `node:test`・Bash（`bin/isac`・`tests/test_cli.sh`・`tests/run_all_tests.sh`）・pytest（往復の試験）

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md`（2026-12-14 の確定事項を含む。IF は `interfaces/operations.md`、例は `examples/operations.json`、検証は `verification.md`。Phase 1 の実装は main の `packages/`）

## 確定した前提（2026-12-14、Astra の回答）

| # | 論点 | 決定 |
|---|---|---|
| Q1 | Codex の sandbox からの接続 | `init` は `~/.codex/config.toml` を書き換えず、接続の設定を案内する（従来の sandbox の設定と権限のプロファイルの違いを踏まえ、実機で確かめた方法だけを書く）。`AGENTS.md` に権限の昇格を毎回求める規則は入れない。接続できなければ記憶を使わずに続け、保存できなかったら伝える。`WRITE_UNKNOWN` は確かめるまで送り直さない。`--dry-run` は外部と通信しない |
| Q2 | 実機の往復の担当 | Claude: 自動試験・スタブ・初期化の試験・Claude のスキルでの知見 A の保存・新しいセッションでの知見 B の取得。Astra: Codex での A の検索と全文取得・B の明示保存。`codex exec` は使わない。Codex 側も使い捨てのプロジェクトの新しいセッションで `AGENTS.md` の自動読み込みを確かめる |
| Q3 | ISAC 自身の `AGENTS.md` | Phase 2 では置かない。使い捨てのプロジェクトで完了判定する |
| 実装 | 実行の方式 | タスクごとにサブエージェントが実装し、独立したレビューを挟む。Task 2・3 のレビューを重く見る。最後にブランチ全体のレビュー。実装は設計・計画とは別の PR |

## Global Constraints

- 素の `isac init` と `isac init --agent claude`（`--dry-run` なし）の作るファイルは変えない（今の `tests/test_cli.sh` のテスト 12 系がそのまま通る）。ただし明示の経路（`--agent` あり）は `--yes` でも既存の `.isac.yaml` を書き直さない。Hook・スキル・Memory Service の REST と DB は変えない。
- `isac init --agent codex` は Claude の検出（`claude` コマンド）・`check_superpowers`・`register_mcp_server`・`isac_permissions_json` の書き込み・`.claude/` の作成を呼ばない。`~/.codex/` の下のファイルを読み書きしない。
- `--dry-run` はファイル・外部設定を変えず、外部への通信（Memory Service・`claude`・`npx`・`curl`）もしない。対象のパスと差分だけを出す。
- 管理するのは `AGENTS.md` の行頭の `<!-- isac:memory:start v1 -->` から `<!-- isac:memory:end -->` までだけ。区画の外は 1 バイトも変えない。追記で足した区切りは区画のハッシュの行に記録し、取り除くと元のバイト列に戻る。
- 片側だけの印・区画が 2 つ以上・手で編集された区画（ハッシュの不一致）・`AGENTS.md` がシンボリックリンク → 書かずに理由を出して終了 1。子ディレクトリの `AGENTS.md`（例 `web/AGENTS.md`）には触れない。
- 書き込みは同じディレクトリの一時ファイルから `rename` で置き換え、失敗したら一時ファイルを消す。
- 区画の中にユーザー固有のパス・鍵・接続先の URL を入れない。
- 場面と分類の一覧は `memory-service/src/core/constants.ts` の `MEMORY_SCENES`・`MEMORY_CATEGORIES` から生成し、手で写さない。保存の例は `examples/operations.json` の `save-new` の要求をそのまま使う。
- 指示は、利用報告の印・Claude のスキル・Codex の Hook・会話ログ・MCP・Stop・権限の昇格を前提にしない。
- `.isac.yaml` の `project_id` の行の解析は Phase 1 の `resolveConfig` と共通（`packages/runtime/src/config.ts`）。行末コメント付きは `CONFIG` で、明示の init も断る。読み方を広げるときは共通の処理と `config.test.ts` を一緒に変える（この計画では広げない）。
- init の対象は実行したディレクトリだけ。親のディレクトリの `.isac.yaml` は探さず、その ID を新しいプロジェクトに引き継がない（親の探索は `isac memory` の `resolveConfig` に残す）。実行したディレクトリの `.isac.yaml` に `project_id` が無ければ、何も書かずに理由を出して終了 1。
- 明示の経路（`--agent` あり）は、`--agent` の値によらず（`--agent claude` だけでも、新規・既存・`--dry-run` のどれでも）Node 24 以上と、ソースと合うビルド済みの `packages/dist/init.mjs` が要る（既存の ID を共通の解析で読み、新しく作る ID を `init.mjs project-id --check` で `isac memory` と同じ検査に通すため）。Node が無い・古い、生成物が無い・古い（ハッシュが合わない）ときは、ファイルを変える前に理由を出して終了 2（`cmd_memory` と同じ判定 `require_node_runtime` を共有する）。素の `isac init` は Node を探さない（2026-12-14 に改めた。当初は `--agent claude` だけで `.isac.yaml` が無いときは Node を要さなかった。02-codex.md）。
- 各タスクの終わりで `cd packages && npm test` と、そのタスクが触るテストの組が単独で通る。
- テストは一時 HOME と `tests/_isolate.sh`、接続先は `ISAC_TEST_URL` かスタブ。本人の設定・普段使いの記憶・`~/.codex` に触れない。
- Bash は `set -e`・`"${VAR}"`・`printf '%s\n' | jq`（`echo | jq` 禁止）。

## Review Focus

1. **CRLF の `AGENTS.md`**（Windows で作られたチームのファイル）→ 区画は既存の改行の形で入れ、2 回目の init は差分 0、取り除くと元のバイト列（Task 2 の `restore` の表）。
2. **区画の印がコードブロックの中や行の途中にある**（印を説明した文書）→ 行頭で行全体が印と一致する行だけを数える（Task 2 の `marker-inline`）。
3. **区画の後に利用者が追記した**（チームが ISAC の区画の下に節を足した）→ 更新は区画だけを置き換え、後ろの本文は同じ。取り除くと区画と記録した区切りだけが消え、後ろの本文は残る（Task 2 の `content-after-block`）。
4. **`AGENTS.md` が書き込めない**（ディレクトリが読み取り専用）→ 一時ファイルを残さず、元のファイルを変えずに終了 1（Task 2 の `readonly-dir`）。
5. **複合指定の片方の事前検査だけが失敗**（`AGENTS.md` が手で編集済みで `--agent claude,codex`）→ Claude 側も何も変えずに終了 1（Task 3 の 24.11）。

---

### Task 0: Codex の接続の設定を実機で確かめる

**Files:**
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/02-codex.md`（「Codex の実行環境と接続」の節）

- 2026-12-14 の Astra の確認: Codex CLI 0.177.4・使い捨ての `CODEX_HOME`・手元の HTTP のスタブで、既定の `codex sandbox` は接続に失敗し、**ネットワークのプロキシと 127.0.0.1 への接続の許可を設定した名前付きの権限のプロファイル**では HTTP 200 になった。実際の Memory Service（テスト用の Docker 版と、接続先が https の場合）への接続はこのタスクで確かめる。設定の自動変更はしない方針のまま。
- [ ] **Step 1:** 使い捨ての `CODEX_HOME`（本人の `~/.codex` に触れない）で、従来の sandbox の設定と、権限のプロファイル（`codex sandbox --permission-profile <名前>`・`config.toml` の定義）のそれぞれについて、`codex sandbox … -- curl -s -o /dev/null -w '%{http_code}' <テスト用の URL>/health` が 200 になる設定を探す。Codex の版を記録する。2026-12-14 の時点で `-c sandbox_workspace_write.network_access=true` だけでは終了 6 だった（設計書に記録済み）。
- [ ] **Step 2:** 200 になった設定だけを、設計書の節に「確かめた版・確かめた方法」と一緒に書く。どれも 200 にならなければ、そう書き、案内は「Codex の文書でネットワークの許可を設定する」に留める（⚠️ 未検証の設定名を書かない）。
- [ ] **Step 3:** コミット `設計: Codex の sandbox から Memory Service に届く設定を実機で確かめる`

### Task 1: 指示の雛形・区画の生成・ハッシュの対象

**Files:**
- Create: `templates/agents/memory-common.md`（共通の規則）・`templates/agents/codex.md`（Codex 向けの呼び方と接続の案内）
- Create: `packages/init/src/render.ts`
- Modify: `packages/cli/src/buildhash.ts`・`packages/tsconfig.json`（`include` に `init`）・`packages/package.json`（`test` の esbuild に `--loader:.md=text`）
- Test: `packages/test/render.test.ts`・`packages/test/buildhash.test.ts`（既存があれば足す）

**Interfaces:**
- Produces: `renderBlock(agent: "codex", sep: Sep): string` — 開始の印の行から終わりの印の行まで（両端を含む、末尾の改行なし、改行は `\n`）。2 行目は `<!-- isac:memory:hash sha256:<64 桁の小文字 16 進> sep:<Sep> -->`。
- Produces: `type Sep = "created" | "empty" | "eol" | "noeol"`・`MARK_START = "<!-- isac:memory:start v1 -->"`・`MARK_END = "<!-- isac:memory:end -->"`・`blockBodyHash(bodyLines: string[], sep: Sep): string`（ハッシュの行を除いた区画の本文を `\n` でつなぎ、`\0` と `sep` を足した文字列の SHA-256。`sep` を書き換えても手での編集として見つかる）。
- Produces: `buildHashFiles` の対象に `packages/init/src` の `*.ts`、`templates/agents` の `*.md`、`docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json` が入る。

- [ ] **Step 1: 失敗するテストを書く** — `render.test.ts`:
  - 1 行目が `MARK_START`、最後の行が `MARK_END`、2 行目のハッシュが `blockBodyHash` で計算し直した値と等しく、`sep:` が引数の値。
  - `MEMORY_SCENES` と `MEMORY_CATEGORIES` のすべての値が本文に含まれる（1 つずつ `assert.ok`）。
  - `examples/operations.json` の `save-new` の `request` を `JSON.stringify` した文字列が含まれる。`find-one`・`read-review` の要求も同じく含まれる。
  - `isac memory --json --agent codex` が含まれる。`isac-memory-report`・`--turn`・`/isac-`・`http://`・`https://`・`/home/`・`昇格`・`escalat` が含まれない。
  - 「接続できなければ記憶を使わずに作業を続ける」「保存できなかったら利用者に伝える」「`WRITE_UNKNOWN` は保存されたかを確かめるまで送り直さない」の 3 つの規則の文が含まれる（文は雛形で決め、テストはその固定の文を探す）。
  - 2 回呼んで同じ文字列。
- [ ] **Step 2: 失敗するテストを書く** — `buildhash.test.ts`: 一時ディレクトリに ISAC のソースの形（対象のファイルを最小の中身で置く）を作り、`templates/agents/memory-common.md`・`packages/init/src/x.ts`・`examples/operations.json` をそれぞれ 1 バイト変えると `computeBuildHash` が変わる。`templates/agents/` に `.txt` を足しても変わらない。
- [ ] **Step 3:** `cd packages && npm test` → 失敗する。
- [ ] **Step 4:** 雛形を書く。`memory-common.md` に 02-codex.md の「Codex に渡す指示の例」の規則と、Task 1 Step 1 の 3 つの規則の文を置く。`codex.md` に標準入力で渡す呼び方と、接続の設定の案内（Task 0 で確かめた内容。権限の昇格を求めない）。差し込む所は `{{SCENES}}`・`{{CATEGORIES}}`・`{{SAVE_EXAMPLE}}`・`{{FIND_EXAMPLE}}`・`{{READ_EXAMPLE}}`。
- [ ] **Step 5:** `render.ts` を書く（雛形と `operations.json` は import で取り込み、実行時にソースを読まない）。`buildhash.ts` の列挙を「ディレクトリと拡張子の組」（`packages/{client,runtime,cli,init}/src` の `.ts`、`templates/agents` の `.md`）に替え、`operations.json` を固定の対象に足す。先頭のコメントの対象の一覧も直す。`build.mjs` はこのタスクでは変えない（`init/src/main.ts` は Task 2 で作る）。
- [ ] **Step 6:** `npm test` が通る。`bash tests/run_all_tests.sh --cli-only` も通る（ハッシュの対象が増えても `isac memory` のテスト 23 が通る）。
- [ ] **Step 7:** コミット `実装: Codex 向けの指示の雛形と AGENTS.md の管理区画の生成`

### Task 2: 区画の判定と書き込み（AGENTS.md の読み書き）

**Files:**
- Create: `packages/init/src/agentsmd.ts`・`packages/init/src/main.ts`
- Modify: `packages/scripts/build.mjs`（`init/src/main.ts` → `dist/init.mjs`、同じ `__ISAC_BUILD_HASH__`・`.md` の text loader）
- Test: `packages/test/agentsmd.test.ts`・`packages/test/init-main.test.ts`

**Interfaces:**
- Consumes: Task 1 の `renderBlock`・`MARK_START`・`MARK_END`・`blockBodyHash`・`Sep`。
- Produces: `planAgentsMd(existing: string | null, render: (sep: Sep) => string): Plan`。`Plan` は `{ action: "create" | "append" | "update" | "unchanged"; next: string }` か `{ action: "refuse"; reason: "partial-marker" | "multiple-blocks" | "hand-edited" }`。`update` は既存の区画の `sep` を引き継ぐ。
- Produces: `removeBlock(existing: string): { action: "removed"; next: string | null } | { action: "absent" } | { action: "refuse"; reason: … }`。`next: null` はファイルを消す（`sep:created` で区画の外が空のとき）。
- Produces（CLI）: `node packages/dist/init.mjs agents-md --root <dir> [--dry-run] [--remove]`。標準出力の 1 行目は `create|append|update|unchanged|removed|absent <path>`。`unchanged`・`absent` 以外は、続けて区画の統一形式の差分を出す（`--dry-run` も同じ出力で、書かない）。断るときは標準エラーに理由（`partial-marker`・`multiple-blocks`・`hand-edited`・`symlink`・`write-failed`）と `<path>` を出して終了 1。生成物のハッシュの確認は `cli.mjs` と同じで、不一致なら終了 2。

- [ ] **Step 1: 失敗するテストを書く（復元の表）** — `agentsmd.test.ts` の `restore`。次の 6 つの元の状態について、`planAgentsMd`（追記）→ 区画の版を変えた `render` で `planAgentsMd`（`update`）→ `removeBlock` の後に、元と同じ（`null` は `next: null`）:

  | 名前 | 元 | 追記後（区画の行の改行は元に合わせる） | `sep` |
  |---|---|---|---|
  | `absent` | `null` | `block + "\n"` | `created` |
  | `empty` | `""` | `block + "\n"` | `empty` |
  | `lf` | `"# Team\n"` | `"# Team\n\n" + block + "\n"` | `eol` |
  | `no-trailing-newline` | `"# Team"` | `"# Team\n\n" + block + "\n"` | `noeol` |
  | `crlf-file` | `"# Team\r\n"` | `"# Team\r\n\r\n" + block(CRLF) + "\r\n"` | `eol` |
  | `blank-lines` | `"# Team\n\n\n"` | `"# Team\n\n\n\n" + block + "\n"` | `eol` |

  あわせて、追記後の文字列にもう一度 `planAgentsMd` → `unchanged`。
- [ ] **Step 2: 失敗するテストを書く（判定）** — `hand-edited`（区画の中の 1 文字、または `sep:` の値を変えた）・`partial-marker`（開始だけ・終わりだけ）・`multiple-blocks` → `refuse`。`marker-inline`（行の途中・`` ` `` で囲んだ印だけ）→ `append`。`content-after-block`（追記後の文字列の末尾に `"## 追記\n"` を足した）→ `update` で後ろの本文が同じ、`removeBlock` で `"# Team\n" + "## 追記\n"`（`lf` の場合）。
- [ ] **Step 3: 失敗するテストを書く（ファイル）** — `init-main.test.ts`（一時ディレクトリで `main.ts` の `run(argv, env): Promise<number>` を呼ぶ）: `symlink` → 終了 1、リンク先は同じ。`readonly-dir`（`chmod 555`）→ 終了 1、一時ファイルが残らない、元のファイルが同じ。`--dry-run` → 中身と更新時刻が同じで、標準出力に差分。`web/AGENTS.md` がある木で `--root` に親を渡しても `web/AGENTS.md` は同じ。`--remove` で `sep:created` の区画だけのファイル → ファイルが消える。
- [ ] **Step 4:** `npm test` が失敗する。
- [ ] **Step 5:** `agentsmd.ts`・`main.ts` を書き、`build.mjs` に `init.mjs` を足す。区画の判定は「行頭で行全体が印と完全に一致する行」だけを数える。改行の形はファイルの最初の改行で決める（無ければ `\n`）。書き込みは `AGENTS.md.isac-tmp-<pid>` を同じディレクトリに作って `rename`。
- [ ] **Step 6:** `npm test` と `bash tests/run_all_tests.sh --cli-only` が通る。
- [ ] **Step 7:** コミット `実装: AGENTS.md の管理区画の追記・更新・取り除き（元のバイト列に戻す）と、断る場合`

### Task 3: `isac init` の経路を分ける

**Files:**
- Modify: `packages/runtime/src/config.ts`（`parseProjectId` を export）・`packages/init/src/main.ts`（`project-id` の下位コマンド）
- Modify: `bin/isac`（`cmd_init` の引数の解析、Node の確認を `require_node_runtime` に切り出して `cmd_memory` と共有、`setup_claude_directory` と設定のマージに dry-run の表示、`isac help` の init の行）
- Test: `packages/test/config.test.ts`（足す）・`tests/test_cli.sh`（テスト 24）

**Interfaces:**
- Consumes: Task 2 の `init.mjs agents-md`。
- Produces: `parseProjectId(yaml: string): string | null` — `.isac.yaml` の本文から `project_id` を読む（行が無ければ `null`、値が不正・行末コメント付きなら `CONFIG` を投げる）。`resolveConfig` もこれを使う（解析を 1 か所にする。親の探索 `findIsacYaml` は `resolveConfig` の側に残す）。
- Produces（CLI）の `project-id` は、`<dir>/.isac.yaml` だけを読む（親を探さない）。ファイルが無ければ空、あって `project_id` が無ければ理由を標準エラーに出して終了 1。
- Produces（CLI）: `node packages/dist/init.mjs project-id --root <dir>` → 標準出力に ID か空（ファイルが無い）、`project_id` が無ければ終了 1、`CONFIG` なら理由を標準エラーに出して終了 2。
- Produces: `isac init [project_id] [--yes] [--force]`（今のまま）と、`isac init [project_id] --agent <list> [--dry-run] [--yes]`。`<list>` は `claude`・`codex`・`claude,codex`（順不同。`--agent=…` も受ける）。

- [ ] **Step 1: 失敗するテストを書く** — `config.test.ts` に `parseProjectId` の表（`project_id: "demo"` → `demo`、`project_id: demo # c` → `CONFIG`、`team_id: t` だけ → `null`、CRLF・引用符はこれまでの `resolveConfig` のテストと同じ結果）。`resolveConfig` の既存のテストはそのまま通る。
- [ ] **Step 2: 失敗するテストを書く** — テスト 24（一時 HOME・一時プロジェクト。`claude`・`npx`・`curl` は呼ばれたら呼び出しをファイルに書くスタブを `PATH` の先頭に置く）:
  - 24.1 `isac init --agent codex --yes` → `AGENTS.md` に区画が 1 つ、`.isac.yaml` ができる、`.claude/` ができない、スタブが 1 回も呼ばれない、`~/.claude.json` と `~/.codex` ができない。
  - 24.2 2 回目 → 区画が 1 つ、`AGENTS.md` のバイト列が同じ。
  - 24.3 先に `isac init --yes` を済ませたプロジェクトで `--agent codex` → `.claude/` の下と `.isac.yaml` のバイト列が前後で同じ（`find .claude -type f -exec sha256sum {} +` の比較）。
  - 24.4 `--agent claude,codex` → 両方ができる。続けて `--agent codex` だけ → `.claude/` は同じ。続けて `--agent claude` だけ → `AGENTS.md` は同じ。
  - 24.5 `--dry-run` を `--agent codex`・`--agent claude`・`--agent claude,codex` で → どれもファイルが 1 つも増えず変わらない（プロジェクトと HOME の `find -newer` が空）、スタブが 1 回も呼ばれない、標準出力に対象のパスが出る（`codex` は区画の差分、`claude` は `.isac.yaml`・`.claude/` の作る・変えるパス・作るディレクトリ・消す ISAC の古いリンク。24.23）。
  - 24.6 `.isac.yaml` が `# team setting\nproject_id: "demo"\nteam_id: t\n` で `isac init demo --agent codex --yes` → 通り、`.isac.yaml` のバイト列が同じ。`isac init other --agent codex --yes` → 終了 1、何も書かない。
  - 24.7 `.isac.yaml` が `project_id: demo # c` で `--agent codex --yes` → 終了 1、理由に `CONFIG` の旨、何も書かない（init に通って `isac memory` が失敗する状態を作らない）。
  - 24.8 24.6 と同じ `.isac.yaml` で `isac init --agent claude --yes` → `.isac.yaml` のバイト列が同じ（素の `isac init --yes` は今どおり書き直す。その挙動もテスト 12.5 のまま）。
  - 24.9 断る引数（どれも終了 1、何も書かない）: `--agent gemini`、`--agent codex,codex`、`--agent codex --agent claude`、`--agent ""`、`--dry-run` だけ（`--agent` なし）、`--agent codex --force`。
  - 24.10 Node 24 未満のスタブ（テスト 23.3 の `fake_node`）・`init.mjs` が無いときに `--agent codex` → 終了 2、何も書かない。素の `isac init --yes` は Node が無くても通る。
  - 24.11 `AGENTS.md` の区画を手で変えた後に `--agent claude,codex --yes` → 終了 1、理由に `hand-edited`、`AGENTS.md`・`.isac.yaml` が同じで `.claude/` ができない、スタブが呼ばれない。
  - 24.12 `--agent codex` の出力に接続の設定の案内（Task 0 で決めた文）があり、権限の昇格を求める文が無い。
  - 24.13 親のディレクトリに `.isac.yaml`（`project_id: parent`）があり、子のディレクトリ（`.isac.yaml` なし）で `isac init child --agent codex --yes` → 子に `project_id: child` の `.isac.yaml` ができ、親の ID を使わない。引数なし・`--yes` なら子のディレクトリ名になる。親の `.isac.yaml` は同じ。
  - 24.14 実行したディレクトリの `.isac.yaml` が `team_id: t` だけ（`project_id` なし）で `--agent codex --yes`・`--agent claude --yes` → どちらも終了 1、理由に `project_id` の欠落、何も書かない。
  - 24.15 Node 24 未満のスタブで、`.isac.yaml` がある所で `--agent claude --yes` → 終了 2、何も書かない。素の `isac init --yes` は `.isac.yaml` があっても Node なしで通る（`.isac.yaml` が無い所の `--agent claude` は 24.21）。
  - 24.16 `isac help` に `--agent` と `--dry-run` が出て、`--agent` に Node 24 以上が要ることが書いてある。
  - 24.17 新しく作る ID も `isac memory` と同じ読み方（`init.mjs project-id --check`）で確かめる（bash の `[[:space:]]` に当たらない NBSP を断る）。
  - 24.18 書き込みの途中で止まったら、済んだもの・残りを正しく出す（`AGENTS.md` で止まる・`.claude/` の作成を断った・Claude 側で止まる）。
  - 24.19 `--yes` なしで標準入力が端末でないとき、理由を出して終了 1、何も書かない。
  - 24.20 `--agent claude` だけでも、新しく作る ID を `isac memory` と同じ読み方で確かめる（NBSP を含む ID を断る）。
  - 24.21 Node 24 未満・`init.mjs` が無い・古い `init.mjs`（ハッシュが合わない）のとき、`--agent claude`（新規・既存）と `--agent codex --dry-run` のどれも終了 2、何も書かない、スタブを呼ばない。
  - 24.22 Claude の手順が使うディレクトリが通常のファイル・書く設定のファイルがディレクトリ・`.claude` がファイルへのリンク → `--dry-run` も実行も、パスと理由を出して終了 1、何も書かない。素の `isac init` は事前の検査をしない。
  - 24.23 `--dry-run` は、実行で消す ISAC の古いリンク（ISAC の項目が無くなったリンク切れ）と、作るディレクトリも出し、何も変えない。利用者のリンク（ISAC の外を指す。`isac-` で始まる名前も）は一覧に入れず、実行でも残す。実行で消えたリンク・できたディレクトリが `--dry-run` の一覧と同じ。
- [ ] **Step 3:** `bash tests/run_all_tests.sh --cli-only` → テスト 24 が落ちる。
- [ ] **Step 4:** 実装する。`cmd_init` の先頭で引数をすべて検査し、`--agent` が無ければ今の処理をそのまま流す。`--agent` があれば: 値によらず `require_node_runtime`（Node 24 以上と、ハッシュの合う `init.mjs`。足りなければ終了 2）→ 実行したディレクトリに `.isac.yaml` があれば `init.mjs project-id --root "$(pwd)"` で既存の ID を読む（`project_id` が無ければ中断、引数と違えば中断。親は探さない）→ ID が無ければ引数か `basename "$(pwd)"` を `validate_project_id` と `init.mjs project-id --check` に通す → 事前の検査（`codex` があれば `init.mjs agents-md --dry-run`、`claude` があれば書き込み先が書けるか）をすべて済ませる → `--dry-run` ならここで終わる（リンクの足す・消すとディレクトリの作成は、実行と同じ `isac_link_plan`・`ISAC_CLAUDE_DIRS` で決めて出す） → `.isac.yaml` が無ければ作る → `claude` があれば今の Claude の処理（`.isac.yaml` を書く部分を除く）→ `codex` があれば `init.mjs agents-md` → 接続の案内を出す。途中で失敗したら、変えたパスと残りを出す。
- [ ] **Step 5:** `npm test` と `--cli-only` が通る（テスト 12 系も含めて）。
- [ ] **Step 6:** コミット `実装: isac init --agent codex|claude|claude,codex と --dry-run（.isac.yaml を保つ）`

### Task 4: Codex から記憶の往復の自動試験

**Files:**
- Create: `tests/test_agent_roundtrip.py`
- Modify: `tests/run_all_tests.sh`（`ensure_packages_built` を足し、認証ありのサービスで流す pytest の一覧に新しいテストを足す）
- Modify: `tests/test_cli.sh`（テスト 23.1 のビルドを `ensure_packages_built` と同じ手順にそろえるかを決め、二重に定義しない）

**Interfaces:**
- Consumes: Phase 1 の `isac memory --json --agent codex`（`packages/dist/cli.mjs`）。`conftest.py` の `admin_client`・`user_a_client`・`user_b_client`・`test_users`・`unique_scope_id`。
- Produces: `run_all_tests.sh` の `ensure_packages_built`（Node 24 以上が無ければ失敗、`cd packages && npm ci && npm run build`）。往復の試験の前に、`--pytest-only` 単独でも呼ばれる。

- [ ] **Step 1: 失敗するテストを書く** — 一時 HOME に `config.yaml`（接続先＝認証ありのテスト用のサービス、`memory_api_key`＝利用者 A のキー）と、一時プロジェクトの `.isac.yaml` を置き、`subprocess` で `bin/isac memory --json --agent codex` を呼ぶ。プロジェクトは admin が作り、A をメンバーにする:
  - `test_claude_saved_is_read_by_codex`: `isac-save-memory` のスキルと同じ形の本文（`type: knowledge`・`headline`・`category`・`tags`・`scenes`）を A が `POST /store` → Codex の `find`（その場面）で ID が出る。`read` の `content` は**保存で送った本文**と一致し、`id`・`revision` は**保存の応答**と一致する（`POST /store` の応答には本文が無い）。
  - `test_codex_saved_is_read_by_claude_skill`: Codex の `save` → `isac-memory` のスキルと同じ呼び方（`GET /memory/{id}`）で、`content` が Codex に渡した本文、`id`・`revision` が `save` の応答と一致、`source` が `agent:codex`、`metadata.isac_origin` が `{"v":1,"agent":"codex","method":"explicit"}`。
  - `test_other_project_cannot_read`: 別のプロジェクトの `.isac.yaml` から `read` → 終了 3（`DENIED` か `NOT_FOUND`）、本文が標準出力に出ない。
  - `test_unauthorized_user_cannot_read`: そのプロジェクトのメンバーでない利用者 B のキーで `read` → 終了 3、本文が出ない。
- [ ] **Step 2:** `packages/dist` を消してから `bash tests/run_all_tests.sh --pytest-only` → 新しいテストが落ちる。
- [ ] **Step 3:** `ensure_packages_built` を足し、認証ありのサービスでの pytest（`MEMORY_AUTH_URL`）の前に呼ぶ。本体のコードは変えない（変える必要が出たら、理由を報告して止まる）。
- [ ] **Step 4:** `packages/dist` と `packages/node_modules` を消してから `--pytest-only` だけを流して通る（CI の独立したジョブと同じ条件）。`--cli-only` も通る。
- [ ] **Step 5:** コミット `テスト: Claude のスキルと Codex の CLI での記憶の往復を確かめる（--pytest-only 単独でビルドする）`

### Task 5: 文書

**Files:**
- Modify: `CLAUDE.md`（コマンドの節に `isac init --agent`、ディレクトリ構成に `templates/agents/` と `packages/init/`）・`README.md`（Codex での使い方・接続の設定・戻し方 `node packages/dist/init.mjs agents-md --root . --remove`）・`tests/README.md`（テスト 24・`test_agent_roundtrip.py`・`--pytest-only` のビルド）

- [ ] **Step 1:** 3 つのファイルを全文読み、上の内容を足す。素の `isac init` の説明は変えない。
- [ ] **Step 2:** `bash tests/run_all_tests.sh --cli-only`（CLAUDE.md の検査を含む）が通る。
- [ ] **Step 3:** コミット `文書: isac init --agent codex と Codex での記憶の使い方`

### Task 6: 実機での完了判定（Astra への引き継ぎ）

**Files:**
- Create: `docs/superpowers/specs/2026-12-14-agent-runtime/verification-p02.md`

- [ ] **Step 1:** 引き継ぎの資料を書く: 対象のコミット（ブランチと SHA）、試験のプロジェクト（使い捨てのディレクトリと `project_id`、作り方 `isac init <id> --agent claude,codex --yes`）、担当ごとの実行の手順と期待する結果、記録の欄（Codex の版・実行したディレクトリ・新しいセッションか・Codex が読んだ指示のファイル・入力した指示と実際の記憶の操作・ID・revision）。担当は「確定した前提」の Q2 のとおり。
- [ ] **Step 2:** Claude 側を流して記録する: 初期化の試験（2 回の init で区画が 1 つ・差分 0・元の Claude の設定が同じ）、`/isac-save-memory` で知見 A を保存（ID・revision を記録）。
- [ ] **Step 3:** Astra に引き継ぐ（Codex の新しいセッションで A の find → read、B の明示保存）。結果を受け取ったら、Claude の新しいセッションの `/isac-memory` で B を取得して記録する。どちらかが未実施なら「相互利用の確認は保留」と書く。
- [ ] **Step 4:** 戻し方（`--remove`）を流し、区画と区切りだけが消えて元のバイト列に戻り、`.claude/`・記憶が残ることを記録する。
- [ ] **Step 5:** コミット `検証: Phase 2 の実機での往復の記録`

## 変異の確認（PR の前）

次を 1 つずつ壊し、関係するテストが落ちることを確かめて戻す。結果を PR の説明に書く。
1. `planAgentsMd` のハッシュの比較を外す → `hand-edited` が落ちる。
2. `sep` を記録せず常に `eol` として戻す → `restore` の `no-trailing-newline`・`empty`・`absent` が落ちる。
3. 行頭の印だけを数える判定を「行のどこかに含む」に替える → `marker-inline` が落ちる。
4. `--agent codex` の経路で `check_superpowers` を呼ぶ → 24.1 が落ちる。
5. 明示の経路で `.isac.yaml` を書き直す → 24.6・24.8 が落ちる。
6. `ensure_packages_built` を外す → `packages/dist` が無い状態の `--pytest-only` が落ちる。
