# Phase 1 共通クライアントと単発 CLI 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude の設定・セッションが無い端末で、`isac memory --json` に v1 の要求を 1 件渡すと、場面検索（find）・全文取得（read）・明示保存（save）ができるようにする。

**Architecture:** `packages/` に依存とロックファイルを閉じた TypeScript を置く。`client`（HTTP と失敗の変換）→ `runtime`（入力検証・接続設定・マスク・`execute`）→ `cli`（標準入出力と終了値）の 3 層で、esbuild で `packages/dist/cli.mjs` 1 本にまとめる。`bin/isac` に `memory` の分岐を足し、その分岐だけで Node 24 以上とビルド済みの生成物を確かめてから起動する。場面・分類・上限は `memory-service/src/core/constants.ts` を相対 import して使い（バンドル時に取り込む）、JSON Schema との食い違いはテストで落とす。

**Tech Stack:** TypeScript（strict）・esbuild 0.28.2・Node 24 以上の `fetch` と `node:test`・Bash（`bin/isac`・`tests/test_cli.sh`）

**Spec:** `docs/superpowers/specs/2026-12-14-agent-runtime/01-client-cli.md`（IF は `interfaces/operations.md`・`interfaces/request.schema.json`・`interfaces/response.schema.json`、例は `examples/operations.json`、検証は `verification.md`）

## Global Constraints

- 既存の `install/update/init/status/projects/backup/web`、Hook、スキル、Memory Service の REST と DB は変更しない。`isac memory` の分岐の外で Node を探さない。
- Node は 24 以上（`process.versions.node` の major ≥ 24）。CI の 24 と手元の 26 の両方でテストを流す。
- コマンドから `npm` を自動実行しない。生成物にソースとロックファイルのハッシュを持たせ、不一致なら再ビルドの手順を `CONFIG` で案内する。
- 標準出力は v1 の応答 1 件と改行だけ。ログは標準エラーに、操作名・エラーコード・所要時間だけ（鍵・本文・検索語を出さない）。
- 単発操作の期限は 10 秒。エラー時に別の接続先へ送り直さない。自動再試行しない。
- `save` は `type`（knowledge/work）・`content`・`headline`・`category`・`tags`・`scenes` が必須。分類は呼び出し元が決め、Runtime は検証だけ（分類の推定を書かない）。送る値は `scope:"project"`・`scope_id`＝解決した ID・`source:"agent:<agent>"`、ヘッダー `X-ISAC-Actor: agent:<agent>`。`key/supersedes/provisional` は送らず、呼び出し元の `metadata` も受け付けない。`metadata` は Runtime が `{"isac_origin":{"v":1,"agent":<agent>,"method":"explicit"}}` だけを生成して送る（IF-03）。`explicit` は明示的な保存操作の意味で、人による内容の承認を意味しない。
- `report` とターン付き（`turn` を含む）の要求は `UNSUPPORTED`（終了 2）。偽の印や Claude のセッションを作らない。
- 終了値: 0 成功／2 `INVALID_INPUT・CONFIG・UNSUPPORTED`／3 `AUTH・DENIED・NOT_FOUND`／4 `UNAVAILABLE・RATE_LIMITED`（`retryable:true`）／5 `CONFLICT・FILTER_FAILED・INVALID_RESPONSE・WRITE_UNKNOWN・INTERNAL`。
- テストは一時 HOME と `tests/_isolate.sh`、接続先は `ISAC_TEST_URL` かスタブ。本人の設定・普段使いの記憶に触れない。
- Bash は `set -e`・`"${VAR}"`・`printf '%s\n' | jq`（`echo | jq` 禁止）。

## Review Focus

1. 標準入力が空・JSON が 2 件・1 MiB を超える → 応答 1 件で `INVALID_INPUT`（終了 2）、送信 0 回。先頭の BOM 1 つは除いて受理する（Task 7 の `stdin-edge` テスト）。
2. サーバーやプロキシが 200 で HTML・JSON の欠けた応答を返す → read/find は `INVALID_RESPONSE`、save は `WRITE_UNKNOWN`。例外のスタックを出さない（Task 2 の `invalid-body` テスト）。
3. `jq` が無いなどでマスクが動かない → `FILTER_FAILED` で送信 0 回。マスクしない本文を送らない（Task 5 の `filter-missing-jq` テスト）。
4. `.isac.yaml` の `project_id` に引用符・CRLF・行末コメントがある → `resolve-project.sh` と同じ値を読み、検証に落ちれば `CONFIG`（Task 4 の `yaml-variants` テスト）。
5. 接続先の URL の末尾に `/` が複数・`config.yaml` に引用符とコメント → `isac-memory-url` と同じ URL（Task 8 の照合テスト）。

---

### Task 0: 現状を記録する（基準）

**Files:**
- Create: `docs/superpowers/specs/2026-12-14-agent-runtime/baseline-p01.md`

- [ ] **Step 1:** 基準コミット（`git rev-parse origin/main`）、`node --version`（手元）、テスト用の一時 HOME で流した `isac status --no-cache`・`isac-memory-url`・`isac-curl -s "$(isac-memory-url)/health"`・`resolve-project.sh`（サブディレクトリから）の出力を記録する。鍵・URL の本番値は書かない。
- [ ] **Step 2:** 代表的な検索条件 3 組（`design`+「記憶の取得を共通化する」、`build`+「設定読み込みの互換性」、`test,review`+「テストの境界値」）を、テスト用の Memory Service に `POST /context/{id}/find` で投げた件数（scene/extra）を記録する。
- [ ] **Step 3:** `bash tests/run_all_tests.sh --cli-only` と `--unit-only` の結果（PASSED/FAILED の数）を記録する。
- [ ] **Step 4:** コミット `git commit -m "Phase 1: 基準を記録する" -- docs/superpowers/specs/2026-12-14-agent-runtime/baseline-p01.md`

### Task 1: packages の土台と定義の一致テスト

**Files:**
- Create: `packages/package.json`・`packages/package-lock.json`・`packages/tsconfig.json`・`packages/.gitignore`（`dist/`・`dist-test/`・`node_modules/`）
- Create: `packages/runtime/src/limits.ts`
- Test: `packages/test/constants.test.ts`

**Interfaces:**
- Produces: `packages/runtime/src/limits.ts` が `SCENES`・`CATEGORIES`・`SAVE_TYPES = ["knowledge","work"] as const`・`LIMITS = { content, headline, tag, tags, query, extraMax, extraDefault, id, findTotal: 100, stdinBytes: 1_048_576, timeoutMs: 10_000 }` を export。値は `../../../memory-service/src/core/constants.ts` から取り、自前の数字を書かない（`findTotal`・`stdinBytes`・`timeoutMs` だけは Runtime 固有）。
- npm scripts: `build`（`node scripts/build.mjs`。Task 7 で中身を足す。ここでは `esbuild cli/src/main.ts --bundle --platform=node --format=esm --outfile=dist/cli.mjs` 相当）、`typecheck`（`tsc --noEmit`）、`test`（`npm run -s typecheck && esbuild test/*.test.ts --bundle --platform=node --format=esm --outdir=dist-test --out-extension:.js=.mjs && node --test --test-reporter=tap "dist-test/*.test.mjs"`。memory-service の `test` と同じ形）。
- `package.json` は `"private": true`・`"type": "module"`・`"engines": {"node": ">=24"}`、devDependencies は `esbuild@0.28.2`・`typescript@^5`・`@types/node@^24`。runtime の依存は持たない。

- [ ] **Step 1: 失敗するテストを書く** — `constants.test.ts` で `interfaces/request.schema.json` と `response.schema.json` を読み、次を `assert.deepStrictEqual` で比べる: `$defs.scene.enum` ＝ `MEMORY_SCENES`、`$defs.category.enum` ＝ `MEMORY_CATEGORIES`、`$defs.tag.maxLength` ＝ `MAX_TAG_LENGTH`、`save.tags.maxItems` ＝ `MAX_TAGS`、`save.content.maxLength` ＝ `MAX_CONTENT_LENGTH`、`save.headline.maxLength` ＝ `MAX_HEADLINE_LENGTH`、`find.query.maxLength` ＝ `CONTEXT_MAX_QUERY_LENGTH`、`find.extra.maximum/default` ＝ `FIND_MAX_EXTRA/FIND_DEFAULT_EXTRA`、`$defs.id.pattern` の `{1,N}` の N ＝ `MAX_ID_LENGTH`、`save.type.enum` ⊂ `MEMORY_TYPES`、`find.scenes.maxItems` ＝ `MEMORY_SCENES.length`。あわせて `limits.ts` の各値が同じ定数と等しいこと。
- [ ] **Step 2:** `cd packages && npm install && npm test` → `limits.ts` が無いので失敗する。
- [ ] **Step 3:** `limits.ts` を書く。
- [ ] **Step 4:** `npm test` → PASS。`$defs.category.enum` から 1 つ消して落ちることを確かめて戻す。
- [ ] **Step 5:** コミット（`package-lock.json` を含める）。

### Task 2: HTTP クライアント

**Files:**
- Create: `packages/client/src/client.ts`・`packages/client/src/errors.ts`
- Test: `packages/test/client.test.ts`

**Interfaces:**
- Produces（`errors.ts`）: `type ErrorCode = "INVALID_INPUT"|"CONFIG"|"UNSUPPORTED"|"AUTH"|"DENIED"|"NOT_FOUND"|"UNAVAILABLE"|"RATE_LIMITED"|"CONFLICT"|"FILTER_FAILED"|"INVALID_RESPONSE"|"WRITE_UNKNOWN"|"INTERNAL"`、`class IsacError extends Error { code: ErrorCode; retryable: boolean }`（`retryable` は code が `UNAVAILABLE`/`RATE_LIMITED` のときだけ true にするコンストラクタ）、`exitCodeOf(code: ErrorCode): 2|3|4|5`。
- Produces（`client.ts`）: `createClient(opts: { baseUrl: string; apiKey: string | null; fetch: typeof fetch; deadline: number /* epoch ms */; now: () => number; actor: string }): Client`。
  - `find(projectId, body: { scenes: string[]; query: string; extra: number }): Promise<{ scene: Hit[]; extra: Hit[] }>` → `POST /context/{encodeURIComponent(projectId)}/find`
  - `read(id): Promise<MemoryRow>` → `GET /memory/{encodeURIComponent(id)}`（`turn` は付けない）
  - `store(body: StoreBody): Promise<{ id: string; created: boolean; revision: number; warnings: string[] }>` → `POST /store`
  - `me(): Promise<{ user_id: string; team_id: string | null }>` → `GET /me`
  - `Hit = { id; headline; review_flag: string|null; scenes: string[] }`、`MemoryRow = { id; scope; scope_id: string|null; type; content; headline: string|null; revision: number; review_flag: string|null; deprecated: boolean; provisional: boolean }`（サービスの追加項目は捨てる）。
  - 鍵があるときだけ `X-API-Key`。`store` は `X-ISAC-Actor: <actor>` も付ける。期限は `deadline - now()` を `AbortSignal.timeout` に渡す。

失敗の変換（読み取り＝find/read/me、書き込み＝store）:

| 状況 | 読み取り | 書き込み |
|---|---|---|
| 401 / 403 / 404 / 409 / 429 | AUTH / DENIED / NOT_FOUND / CONFLICT / RATE_LIMITED | 同左 |
| 422・その他の 400 系 | INVALID_INPUT | INVALID_INPUT |
| 5xx | UNAVAILABLE | WRITE_UNKNOWN |
| 期限切れ | UNAVAILABLE | WRITE_UNKNOWN |
| 接続前の失敗（`cause.code` が `ECONNREFUSED`・`ENOTFOUND`・`EAI_AGAIN`） | UNAVAILABLE | UNAVAILABLE（送っていない） |
| その他の通信失敗・JSON でない・必須項目の欠け | UNAVAILABLE / INVALID_RESPONSE | WRITE_UNKNOWN |

`find` の 404 は Runtime 側で `UNSUPPORTED` に読み替える（Task 6）。メッセージに本文・鍵・URL のクエリを入れない。

- [ ] **Step 1: 失敗するテストを書く** — 偽の `fetch` で: (a) 送られた URL がパスごとに 1 回だけエンコードされる（`demo+%E3` → `/context/demo%2B%25E3/find`）、(b) 鍵なしでヘッダーが無い・鍵ありで付く、(c) 上の表の各行（`store` の 5xx → `WRITE_UNKNOWN`、`ECONNREFUSED` → `UNAVAILABLE`）、(d) `invalid-body`: 200 で `<html>` → read は `INVALID_RESPONSE`・store は `WRITE_UNKNOWN`、(e) 期限切れで `AbortSignal` が効く、(f) 余分な項目が結果に残らない。
- [ ] **Step 2:** `npm test` → FAIL。
- [ ] **Step 3:** 実装する。
- [ ] **Step 4:** `npm test` → PASS。
- [ ] **Step 5:** コミット。

### Task 3: 要求の検証

**Files:**
- Create: `packages/runtime/src/types.ts`・`packages/runtime/src/validate.ts`
- Test: `packages/test/validate.test.ts`

**Interfaces:**
- Consumes: `LIMITS`・`SCENES`・`CATEGORIES`・`SAVE_TYPES`（Task 1）、`IsacError`（Task 2）、`pyStrip`・`pyLen`（`memory-service/src/core/py.ts`）、`normalize`（`memory-service/src/core/text_match.ts`）。どちらも import を持たない純粋なモジュールなので相対 import してよい。`core/memory.ts` は tiktoken を引くので import しない。
- Produces（`types.ts`）: `FindInput = { scenes: Scene[]; query: string; extra: number }`、`ReadInput = { id: string }`、`SaveInput = { type: "knowledge"|"work"; content: string; headline: string; category: Category; tags: string[]; scenes: Scene[] }`、`V1Request = { v: 1; op: "find"; input: FindInput } | { v: 1; op: "read"; input: ReadInput } | { v: 1; op: "save"; input: SaveInput }`、`V1Response`（response.schema.json と同じ形）。
- Produces（`validate.ts`）: `validateRequest(raw: unknown): V1Request`（不正なら `IsacError` を投げる）。

順に検査する: (1) Schema と同じ形（未知のキー・型違い・`v≠1`・未知の `op` は `INVALID_INPUT`）。(2) `op:"report"` と、どの操作でも `input.turn` がある → `UNSUPPORTED`。(3) Schema の後の検査: 空白だけの `query`・`content`、見出しは `pyStrip` 後 1〜80 文字で改行（`\r\n\u0085  `）なし、`type:"decision"` は `INVALID_INPUT`、タグは `pyStrip` 後に空なら拒否・`pyStrip` 後に重なれば拒否・`max(pyLen(t), pyLen(normalize(t))) > 50` なら拒否。文字数はすべてコードポイント（`pyLen`）。戻り値のタグと見出しは空白を除いた値、`extra` は省略時 10。

- [ ] **Step 1: 失敗するテストを書く** — `examples/operations.json` を読み、`schemaValid:false` の全件と `save-dup-tag-after-trim`・`save-tag-normalized-too-long` が例の `error.code` で投げられること、`report-*` が `UNSUPPORTED` になること。境界: `query` 20,000 字（通る）/20,001 字（落ちる）、見出し 80/81 字（絵文字で数えてもコードポイント）、タグ 50/51 字、`tags` 10/11 個、`extra` 0/50/51、`find` に `turn` → `UNSUPPORTED`、`scope` を足した save → `INVALID_INPUT`。
- [ ] **Step 2:** `npm test` → FAIL。
- [ ] **Step 3:** 実装する（Schema の検査は手書き。ajv などの依存を足さない）。
- [ ] **Step 4:** `npm test` → PASS。
- [ ] **Step 5:** コミット。

### Task 4: 接続設定とプロジェクトの解決

**Files:**
- Create: `packages/runtime/src/config.ts`
- Test: `packages/test/config.test.ts`

**Interfaces:**
- Produces: `resolveConfig(env: Record<string,string|undefined>, cwd: string, fs: { readFile(p: string): string | null }): ResolvedConfig`、`ResolvedConfig = { baseUrl: string; apiKey: string | null; projectId: string; projectSource: "local" | "global"; globalDir: string }`。失敗は `IsacError("CONFIG")`。
- Produces: `validateProjectId(id: string): boolean`（`bin/isac` の `validate_project_id` と同じ: 1〜64 文字、空白・制御文字・`/`・`\` なし、先頭末尾が `.`・`-` でない）。

規則: `globalDir` = `ISAC_GLOBAL_DIR` → `$HOME/.isac`。URL = `MEMORY_SERVICE_URL` → `config.yaml` の `memory_service_url` → `http://localhost:8100`、読み方は `bin/isac-memory-url` と同じ（`^memory_service_url:` の先頭 1 行、空白 + `#` 以降と末尾の空白を除き、`"`・`'` を消す）、末尾の `/` をすべて除く。鍵 = `ISAC_MEMORY_API_KEY` → `memory_api_key`（`bin/isac-curl` と同じ読み方）。プロジェクト = `cwd` から親へ最寄りの `.isac.yaml` の `^project_id:`（`resolve-project.sh` の 77 行目と同じ読み方。CR は末尾の空白として除く）→ 無ければ `config.yaml` の `default_project`（`projectSource:"global"`）→ 無ければ `CONFIG`。見つかったのに空・検証に落ちたら `CONFIG`（次の候補に進まない）。リポジトリのファイルからは `project_id` 以外を読まない。

- [ ] **Step 1: 失敗するテストを書く** — 環境変数と設定の両方に URL があると環境変数が勝つ、`http://x//` → `http://x`、サブディレクトリから親の `.isac.yaml` を見つける、`yaml-variants`（`project_id: "demo"`・`'demo'`・`demo\r`・`demo # c` → 最後だけ `CONFIG`）、`.isac.yaml` が無く `default_project` がある → `global`、どちらも無い → `CONFIG`、`-demo`・`a/b`・65 文字 → `CONFIG`。
- [ ] **Step 2:** FAIL を確かめる。 **Step 3:** 実装。 **Step 4:** PASS。 **Step 5:** コミット。

### Task 5: 機密情報のマスク

**Files:**
- Create: `packages/runtime/src/filter.ts`
- Test: `packages/test/filter.test.ts`（偽のフィルターのスクリプトを `dist-test/` の下に書いて使う）

**Interfaces:**
- Produces: `maskText(text: string, opts: { filterPath: string; timeoutMs: number }): Promise<string>`。`bash <filterPath>` を `spawn` し、標準入力に `text` を渡して `{"filtered": string, "masking_error": boolean}` を読む。非 0 終了・時間切れ・JSON でない・`filtered` が文字列でない・`masking_error` が無いか真偽値でない・`masking_error:true`・空白以外を含む入力が空か空白だけに変換された → `IsacError("FILTER_FAILED")`（IF-01）。
- `filterPath` は呼び手が ISAC のソース（`packages/dist/cli.mjs` の実体から 2 つ上）を起点に `.claude/hooks/sensitive-filter.sh` の絶対パスで渡す（Task 7）。カレントディレクトリを使わない。

- [ ] **Step 1: 失敗するテストを書く** — 本物の `sensitive-filter.sh` で `password=secret123` が隠れる、偽のフィルターで非 0 終了・`not json`・`masking_error:true`・`masking_error` の欠落（`{"filtered":"x"}`）・`masking_error:"false"`（文字列）・`filtered:null`・`filtered:""`（入力は `abc`）・`filtered:"  "` → すべて `FILTER_FAILED`、時間切れ（`sleep 5` する偽物を `timeoutMs:200` で）→ `FILTER_FAILED`、`filter-missing-jq`: `PATH` から `jq` を外した環境で本物を呼ぶ → `FILTER_FAILED`（マスク前の文字列を返さない）。
- [ ] **Step 2:** FAIL。 **Step 3:** 実装。 **Step 4:** PASS。 **Step 5:** コミット。

### Task 6: execute（find・read・save）

**Files:**
- Create: `packages/runtime/src/execute.ts`
- Test: `packages/test/execute.test.ts`・`packages/test/contract.test.ts`

**Interfaces:**
- Consumes: `Client`（Task 2）、`V1Request`・`V1Response`（Task 3）、`maskText`（Task 5）、`LIMITS`（Task 1）。
- Produces: `RuntimeContext = { projectId: string; projectSource: "local"|"global"; client: Client; agent: "cli"|"claude-code"|"codex"; writable: boolean; mask: (text: string) => Promise<string> }`、`execute(ctx: RuntimeContext, request: V1Request): Promise<V1Response>`（例外を投げず、失敗は `{v:1, ok:false, error}` で返す。想定外の例外は `INTERNAL`）。

操作ごと:
- **find**: `query` をマスク → 長さを再検査 → `client.find`。404 → `UNSUPPORTED`。返った `scene` → `extra` の順に並べて ID が重なれば先に出た方を残す（IF-01）。合計 `LIMITS.findTotal`（100）を超えたら、`extra` を全件残し、残りの枠を `scene` の先頭から採り、`truncated:true`。
- **read**: `client.read` → 返った `id` が要求と違えば `INVALID_RESPONSE`。スコープ: `project` は `scope_id === ctx.projectId`、`team` は `client.me()` の `team_id` と一致（team のときだけ `/me` を呼ぶ）、`global` は可、`provisional:true` と他のスコープは `DENIED`。外したときは本文を含めない。返す項目は `id,type,content,headline,revision,review_flag,deprecated`。
- **save**: `ctx.projectSource !== "local"` か `!ctx.writable` → `CONFIG`。`content`・`headline` をマスクして長さを再検査（見出しはマスクで改行が入らないことも）→ `client.store({ type, content, headline, category, tags, scenes, scope:"project", scope_id: ctx.projectId, source: "agent:"+ctx.agent, metadata: { isac_origin: { v: 1, agent: ctx.agent, method: "explicit" } } })`。`created !== true` → `INVALID_RESPONSE`。返すのは `id,created,revision,warnings`。

- [ ] **Step 1: 失敗するテストを書く** — `contract.test.ts`: `operations.json` の**全件**を `validateRequest` → `execute` の順に通す（`validateRequest` が投げた `IsacError` は `{v:1,ok:false,error}` に変換して比べる）。`schemaValid:false` と、Schema では有効でも Runtime が拒否する `save-dup-tag-after-trim`・`save-tag-normalized-too-long` は、例の `error.code` で失敗し、スタブへの要求が 0 回。`report-local`・`report-overlap`・`report-closed` は Phase 1 では例の応答ではなく `UNSUPPORTED`（終了 2）・要求 0 回（Phase 3 で例どおりに切り替える）。そのほかの find/read/save の各ケースを、`verification.md` の対応どおりのスタブ（`read-denied` は別プロジェクトの記憶を 200、`read-not-found` は 404、`find-timeout` は期限切れ、`save-lost-response` は受け付けた後に切断）で `execute` に通し、`response` の `ok`・`op`・`data`（成功時）・`error.code`・`error.retryable` が例と一致すること、`response.schema.json` の形であること。`execute.test.ts`: 101 件で `truncated:true`・extra 全件、team の記憶で `/me` が 1 回・project では 0 回、provisional → `DENIED`、`global` のプロジェクトで save → `CONFIG` かつ送信 0 回、送った `/store` の本文に `key/supersedes/provisional` が無く、`source:"agent:codex"`・ヘッダー `X-ISAC-Actor: agent:codex`・`metadata` がちょうど `{isac_origin:{v:1,agent:"codex",method:"explicit"}}`（`deepStrictEqual`）、入力に `metadata` を足した save → `INVALID_INPUT`、どのケースでも `/usage/report` への要求が 0 回、マスクで見出しが 81 字になる → `INVALID_INPUT` で送信 0 回。
- [ ] **Step 2:** FAIL。 **Step 3:** 実装。 **Step 4:** PASS。 **Step 5:** コミット。

### Task 7: CLI と `bin/isac memory`

**Files:**
- Create: `packages/cli/src/main.ts`・`packages/scripts/build.mjs`
- Modify: `bin/isac`（`show_help` に 1 行、`case` に `memory)` を追加し `cmd_memory` を呼ぶ）
- Test: `packages/test/cli.test.ts`（`node:http` のスタブサーバーで生成物 `dist/cli.mjs` を子プロセスとして起動）

**Interfaces:**
- Consumes: Task 2〜6 のすべて。
- Produces: `runCli(argv: string[], io: { stdin: Readable; env; cwd: string }): Promise<{ stdout: string; exitCode: number }>`。`main.ts` の末尾で実プロセスに結び、`process.exitCode` を設定する。
- `build.mjs`: esbuild で `dist/cli.mjs` を作り、`packages/{client,runtime,cli}/src/**`・`package-lock.json`・取り込む `memory-service/src/core/{constants,py,text_match}.ts` をパスの順に並べた SHA-256 を `define` で `__ISAC_BUILD_HASH__` に埋める。起動時に同じ計算をし、違えば `CONFIG`（メッセージ: `cd <ISAC>/packages && npm ci && npm run build`）。
- `cmd_memory`（`bin/isac`）: `command -v node` が無い・major < 24・`${ISAC_SOURCE_DIR}/packages/dist/cli.mjs` が無い → 標準出力に `{"v":1,"ok":false,"error":{"code":"CONFIG","message":…,"retryable":false}}` を 1 行出して終了 2。あれば `exec node "${ISAC_SOURCE_DIR}/packages/dist/cli.mjs" "$@"`。

`runCli` の流れ（標準入力の先頭の BOM 1 つは除いて受理）: 引数は `--json`（必須）と `--agent cli|claude-code|codex`（既定 `cli`）だけ。違えば `INVALID_INPUT`。標準入力を `LIMITS.stdinBytes` まで読み（超えたら読むのをやめて `INVALID_INPUT`）、先頭の BOM を除き、`JSON.parse` は 1 件だけ（2 件目や空は `INVALID_INPUT`）→ `validateRequest` → `resolveConfig` → `createClient({ deadline: now()+10000, actor: "agent:"+agent })` → `execute`。標準出力には `JSON.stringify(response)+"\n"` だけを書く。標準エラーには `isac memory <op> <code|ok> <ms>ms` の 1 行。

- [ ] **Step 1: 失敗するテストを書く** — スタブサーバーに要求を記録させ、(a) 環境変数と `config.yaml` に別々のスタブの URL、サブディレクトリから実行 → 環境変数側にだけ要求があり、パスが `demo%2B%25E3` で 1 回だけエンコード、(b) `save-new` → `find` → `read` で ID・本文・revision が一致し、`/usage/report` は 0 回、(c) `stdin-edge`: 空・`{}{}`・1 MiB + 1 バイト → `INVALID_INPUT`、先頭に BOM の付いた `find-one` → 成功、BOM が 2 つ → `INVALID_INPUT`、(d) `--agent gemini` → `INVALID_INPUT`、(e) ビルドの後に `packages/runtime/src/limits.ts` の末尾に空行を足すと `CONFIG`（テストの後で戻す）、(f) 標準出力が 1 行の JSON だけ、(g) 403 の find → 終了 3、期限切れ → 終了 4。
- [ ] **Step 2:** `npm run build && npm test` → FAIL。
- [ ] **Step 3:** `main.ts`・`build.mjs`・`bin/isac` を実装。
- [ ] **Step 4:** `npm run build && npm test` → PASS。`bash -n bin/isac`。
- [ ] **Step 5:** コミット。

### Task 8: 既存の CLI テスト・ランナー・CI・文書

**Files:**
- Modify: `tests/test_cli.sh`（テスト23 を「テスト21: 実 HOME の隔離確認」の前に追加）・`.github/workflows/test.yml`（変更不要なら触らない。`--cli-only` が Node 24 を入れていることだけ確かめる）
- Modify: `README.md`・`CLAUDE.md`（コマンドの節に `isac memory --json [--agent …]` とビルド方法、ディレクトリ構成に `packages/`）・`tests/README.md`
- Modify: `docs/superpowers/specs/2026-12-14-agent-runtime/01-client-cli.md`（確定した点に日付）

テスト23 の中身（一時 HOME・`_isolate.sh` の中で）:
- 23.1 `node` の major が 24 未満か無ければ FAIL（SKIP にしない）。`cd packages && npm ci && npm run build && npm test` が通る。
- 23.2 テスト用の Memory Service（`ISAC_TEST_URL`）に一時プロジェクトを作り、`save`（固有の本文）→ 同じ場面で `find` → `read` の往復で ID と本文が一致。
- 23.3 `PATH` から `node` を外して `isac memory --json` → 標準出力の JSON の code が `CONFIG`・終了 2。`packages/dist` を一時的に退避して同じく `CONFIG`。
- 23.4 一時ディレクトリに `bin/isac` へのシンボリックリンクを置き、そこから呼んでも動く。
- 23.5 `config.yaml` に引用符・行末コメント・末尾 `//` の URL を書き、`isac-memory-url` と `runCli` の解決した `baseUrl` が同じ（設定を出すだけの口は作らない。`isac-memory-url` の出力の URL でスタブサーバーを立て、`isac memory` の要求がそこに届くことで比べる）。
- 23.6 `isac help` に `memory` が出る。既存のテストはそのまま通る。

- [ ] **Step 1:** テスト23 を書き、`bash tests/test_cli.sh` → 生成物が無い状態で FAIL を確かめる。
- [ ] **Step 2:** 生成物をビルドして PASS。手元の Node 26 で `bash tests/run_all_tests.sh --cli-only --strict` が通る。
- [ ] **Step 3:** 文書を全文読んで更新する（CLAUDE.md の開発フロー 2）。
- [ ] **Step 4:** コミット。

### Task 9: 変異の確認と PR

- [ ] **Step 1:** 1 か所ずつ壊してテストが落ちることを確かめ、戻す: (1) `findTotal` の切り詰めで `extra` を後回しにする、(2) team の判定を `return true` にする、(3) タグの正規化後の長さを見ない、(4) store の 5xx を `UNAVAILABLE` にする、(5) `.isac.yaml` が無いときの save を許す。結果を PR の説明に書く。
- [ ] **Step 2:** `/code-review` を実施し、指摘を直してから `bash tests/run_all_tests.sh`（全体）を流す。
- [ ] **Step 3:** `git fetch origin && git log --oneline origin/main..HEAD` で、この PR の目的のコミットだけであることを確かめる。
- [ ] **Step 4:** push して PR を作る。説明には `verification.md` の「PR または次回セッションに残す項目」をすべて書く（実際に使った Node は 24（CI）と 26（手元））。マージは人が行う。
