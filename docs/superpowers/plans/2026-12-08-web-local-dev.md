# 管理画面を手元で動かす環境（`web/dev.sh`・`isac web`）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `web/dev.sh <local|dev|prod>`（と `isac web`）の 1 コマンドで、つなぐ先を選んで管理画面を手元で起動できるようにし、認証なしの Memory Service にはログインを出さずに入れるようにする。

**Architecture:** 管理画面のサーバー（`web/server/auth.ts`）は、有効なセッションが無いときにつなぐ先の `GET /health` を見て、`auth_required: false` ならキーなしのセッションを作る。中継はキーが空ならヘッダを付けない。起動は `web/dev.sh` 1 か所で、値は vite のプロセスにだけ渡す。`dev` は Miniflare（wrangler dev）の使い捨ての Memory Service を起動し、`web/scripts/seed-dev.ts` が API で見本を入れる。

**Tech Stack:** TypeScript（Void 1.13.1・Vitest）、Bash、Docker（wrangler dev）、Node 24 の型の除去（`node file.ts`）

**Spec:** `docs/superpowers/specs/2026-12-08-web-local-dev-design.md`

## Global Constraints

- `MEMORY_SERVICE_URL` をシェルに `export` しない。vite には `env MEMORY_SERVICE_URL=… SESSION_SECRET=… node ./node_modules/vite/bin/vite.js …` の形でプロセスにだけ渡す。
- `web/` の直下に `.env.*`・`.env.example`・`.dev.vars*` を作らない（Void が起動しなくなる）。環境ごとの値は `web/envs/`（git の管理外）。
- `dev` の管理者キーは `local-admin-key-0123456789`、Memory Service のポートは既定 `8231`、コンテナ名は `isac-memory-webdev`。管理画面のポートは既定 `5299`。`local` の既定の URL は `http://127.0.0.1:8100`。
- Memory Service（`memory-service/`）の認証・API は変えない。本番の管理画面の動き（認証ありの Memory Service に対する動き）は変えない。
- `tests/test_web.sh` の見本データ・ポートは変えない。
- CLAUDE.md のテストの決まり: 異常系を正常系と同数以上、特殊文字、変異の確認（3〜5 か所を壊してテストが落ちることを確かめ、結果を PR の説明に書く）。
- シェルは `set -e`、変数は `"${VAR}"`、JSON は `printf '%s\n' "$X" | jq` か node で読む（`echo "$X" | jq` は使わない）。

## Review Focus

1. **つなぐ先の `/health` が 200 でも形が違う・`auth_required` が無い・文字列の `"false"`** → キーなしのセッションを作らない（401 のまま）。Task 1 のテストで押さえる。
2. **キーなしのセッションのまま、Memory Service が認証ありに変わった** → 中継が 401 を受けてクッキーを捨て、ログイン画面に戻る。Task 1 のテストで押さえる。
3. **古い形のクッキー（`noAuth` の項目が無い）** → 今までどおり開ける（`noAuth: false` として扱う）。Task 1 のテストで押さえる。
4. **利用者の `web/.env` に `MEMORY_SERVICE_URL` がある** → `dev.sh` が理由を出して止まる（どちらの値が使われるか曖昧なまま起動しない）。Task 3 のテストで押さえる。
5. **`web/envs/prod.env` の値に空白・引用符・`$(…)` がある** → 実行せずに文字として読む（`source` しない）。引用符は外す。Task 3 のテストで押さえる。

---

### Task 1: 認証なしの Memory Service にはキーなしのセッションを作る（管理画面のサーバー）

**Files:**
- Modify: `web/server/session.ts`（`Session` に `noAuth`、`isSession`・`sealSession`・`openSession`）
- Modify: `web/server/memory.ts`（`fetchMemory`: キーが空なら `X-API-Key` を付けない）
- Modify: `web/server/auth.ts`（`SessionInfo` に `noAuth`、`getSessionInfo` でキーなしのセッションを作る、`login` は `noAuth: false` を入れる）
- Modify: `web/src/lib/types.ts`（`SessionInfo` に `noAuth: boolean`）
- Test: `web/server/session.test.ts`・`web/server/memory.test.ts`・`web/server/auth.test.ts`・`web/server/proxy.test.ts`

**Interfaces:**
- Produces:
  - `type Session = { apiKey: string; userId: string; isAdmin: boolean; isSharedAdminKey: boolean; noAuth: boolean; expiresAt: number }`。`apiKey` が `''` でよいのは `noAuth === true` のときだけ。
  - `type SessionInfo = { userId: string; isAdmin: boolean; isSharedAdminKey: boolean; noAuth: boolean }`（`web/server/auth.ts` と `web/src/lib/types.ts` の両方）
  - `getSessionInfo(request: Request, env: WebEnv, now?: number): Promise<Response>`（引数の型が `Pick<WebEnv,'SESSION_SECRET'>` から `WebEnv` に変わる。`routes/api/session.ts` は `webEnvFrom(c.env)` を渡しているので変更不要）
  - `export async function isAuthDisabled(env: WebEnv): Promise<boolean>`（`web/server/auth.ts`。`GET /health` をキーなしで呼び、200 かつ本文の `auth_required === false`（真偽値）のときだけ true。届かない・200 以外・JSON でない・形が違うは false。例外を投げない）

- [ ] **Step 1: 失敗するテストを書く**

`session.test.ts`:
- `test('noAuth のセッションは apiKey が空でも開ける')`: `sealSession({ apiKey: '', userId: 'anonymous', isAdmin: true, isSharedAdminKey: false, noAuth: true, expiresAt: NOW + 1000 }, SECRET)` を `openSession` で開くと同じ値。
- `test('noAuth でないセッションの apiKey が空なら開かない')`: `noAuth: false, apiKey: ''` → `null`。
- `test('noAuth の項目が無い古いクッキーは noAuth: false として開ける')`: `noAuth` を含まない JSON を同じ鍵で暗号化したもの（テスト内で `crypto.subtle` で作るか、`sealSession` の出力を作るための小さな関数をテストに置く）→ `noAuth: false`。

`memory.test.ts`:
- `test('apiKey が空なら X-API-Key を付けない')`: `fetchMemory(env, '', 'GET', '/health')` の Request に `X-API-Key` が無い（`headers.has('X-API-Key') === false`）。

`auth.test.ts`（`describe('GET /api/session（認証なしの Memory Service）')`）:
- `test('セッションが無く /health が auth_required:false なら、キーなしで /me を呼んでセッションを作る')`: 上流は `/health` → `{status:'healthy', auth_required:false}`、`/me` → `meResponse({ user_id:'anonymous', is_admin:true })`。応答 200、本文 `{ userId:'anonymous', isAdmin:true, isSharedAdminKey:false, noAuth:true }`、`Set-Cookie` に `isac_session=`。`/me` の Request に `X-API-Key` が無い。クッキーを `openSession` で開くと `apiKey: ''`・`noAuth: true`。
- `test('auth_required:true なら 401 のまま')`・`test('auth_required が無い・文字列の "false"・null なら 401')`・`test('/health が 500・JSON でない・届かない（fetch が投げる）なら 401')`・`test('/health は false でも /me が 401 なら 401')`: どれも 401、`Set-Cookie` はクッキーを消す値、`/me` は（前の 3 つでは）呼ばれない。
- `test('有効なセッションがあれば /health を呼ばない')`: 既存のセッションのクッキー → 200 で、上流の fetch は呼ばれない。
- `test('ログインで作るセッションは noAuth: false')`: 既存のログイン成功のテストの本文の期待に `noAuth: false` を足す。

`proxy.test.ts`:
- `test('キーなしのセッションでは X-API-Key を付けずに中継する')`: `noAuth: true, apiKey: ''` のセッション → 上流の Request に `X-API-Key` が無い。
- `test('キーなしのセッションで上流が 401 ならクッキーを消す')`: 上流 401 → 応答 401、`Set-Cookie` が `Max-Age=0`。

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `cd web && npx vitest run server/`
Expected: 上で足したテストが FAIL（`noAuth` が無い・ヘッダが付く・401 が返る）

- [ ] **Step 3: 実装する**

- `session.ts`: `isSession` は `typeof noAuth === 'boolean' || noAuth === undefined`、`apiKey` は「`noAuth === true` なら文字列（空でもよい）、それ以外は空でない文字列」。`openSession` は `noAuth: parsed.noAuth === true` を返す。`sealSession` は `noAuth` も書く。
- `memory.ts`: `fetchMemory` は `apiKey !== ''` のときだけ `X-API-Key` を付ける（`new Headers()` から組み立てる）。
- `auth.ts`: `isAuthDisabled` を足す。`getSessionInfo` は、セッションが無いとき `isAuthDisabled(env)` が true なら `callMemory(env, '', 'GET', '/me')` → 200 かつ `readMe` が通れば `sealSession({ apiKey:'', ...info, noAuth:true, expiresAt: now + SESSION_MAX_AGE_SECONDS*1000 })` して 200 と `Set-Cookie: sessionCookie(token)`。それ以外は今までどおり 401。`SESSION_SECRET` の誤りは今までどおり 500。`login` は `noAuth: false` を入れ、本文にも `noAuth: false`。
- `web/src/lib/types.ts`: `SessionInfo` に `noAuth: boolean`。型検査で落ちる所（テストの `SessionInfo` の値など。例 `src/lib/users.test.ts`）に `noAuth: false` を足す。

- [ ] **Step 4: テストと型検査が通ることを確かめる**

Run: `cd web && npx vitest run && npx tsc --noEmit`
Expected: すべて PASS、型の誤りなし

- [ ] **Step 5: コミット**

```bash
git add web/server web/src/lib
git commit -m "管理画面: 認証なしの Memory Service にはキーなしのセッションを作る"
```

---

### Task 2: キーなしのセッションでは帯を出し、ログアウトを隠す（画面）

**Files:**
- Modify: `web/src/components/app-shell.tsx`
- Test: `web/e2e/admin.spec.ts` は変えない（通しのテストは認証ありだけ）。画面の確認は Task 5 の手での確認で行う。

**Interfaces:**
- Consumes: Task 1 の `SessionInfo.noAuth`
- Produces: `export const NO_AUTH_NOTICE = '認証なしの Memory Service につないでいます（手元の確認用）。誰でも管理者として操作できます'`（`app-shell.tsx`）、帯の `data-testid="no-auth-notice"`

- [ ] **Step 1: 実装する**

`session?.noAuth` のとき、共有の管理者キーの帯と同じ場所・同じ `Alert variant="warning"` で `NO_AUTH_NOTICE` を出す。`session.noAuth` のときはログアウトのボタンを出さない（押してもすぐに入り直すため）。

- [ ] **Step 2: 型検査と単体テスト**

Run: `cd web && npx tsc --noEmit && npx vitest run`
Expected: PASS

- [ ] **Step 3: コミット**

```bash
git add web/src/components/app-shell.tsx
git commit -m "管理画面: 認証なしでつないでいるときは帯を出し、ログアウトを隠す"
```

---

### Task 3: 起動スクリプト `web/dev.sh`（`local`・`prod`）と `isac web`

**Files:**
- Create: `web/dev.sh`（実行権限を付ける）
- Modify: `web/.gitignore`（`envs/` を足す）
- Modify: `bin/isac`（`case` に `web)`、`show_help` に 1 行・例に `isac web local`）
- Test: `tests/test_cli.sh` に節「isac web / web/dev.sh」を足す

**Interfaces:**
- Produces（Task 4 が使う。`dev.sh` の中の関数）:
  - `start_web "<memory_service_url>"`: `SESSION_SECRET` を node の `crypto.randomBytes(32).toString('base64url')` で作り、`env MEMORY_SERVICE_URL=… SESSION_SECRET=… node ./node_modules/vite/bin/vite.js --port "${WEB_PORT}" --strictPort` を前で動かす。`ISAC_WEB_DEV_DRY_RUN=1` なら vite を起動せず、`MEMORY_SERVICE_URL=<url>` と `SESSION_SECRET_LENGTH=<文字数>` の 2 行を出して 0 で終わる。
  - `check_health "<url>" "<届かないときの案内>"`: `curl -sf --connect-timeout 2 --max-time 5 "<url>/health"` が失敗したら、`ERROR: Memory Service に届きません（<url>）` と案内を出して 1 で終わる。
- 環境変数: `ISAC_WEB_PORT`（既定 5299）・`ISAC_WEB_ENVS_DIR`（既定 `web/envs`。テストで一時ディレクトリに向ける）・`ISAC_WEB_DEV_DRY_RUN`。
- `isac web <引数…>` は `exec bash "${ISAC_SOURCE_DIR}/web/dev.sh" "$@"`。

決めた動き:
- 引数が `local`・`dev`・`prod` 以外・無い → 使い方を出して 2 で終わる。
- 起動の前に: `web/.env` に `MEMORY_SERVICE_URL=` で始まる行があれば、「web/.env の MEMORY_SERVICE_URL を消してください（dev.sh が渡す値とどちらが使われるか分からないため）」と出して 1 で終わる。
- node が PATH に無ければ nvm を読む（`tests/test_web.sh` と同じ）。`web/node_modules/void` か `web/.void` が無ければ、`cd web && npm install --ignore-scripts && npx void prepare` を案内して 1 で終わる（勝手に入れない）。
- `<envs>/<target>.env` を 1 行ずつ読む（`source` しない）。`#` で始まる行と空行は飛ばす。`MEMORY_SERVICE_URL=` の行だけを使い、値の前後の空白と、全体を囲む `"` か `'` を外す。ほかのキーは `WARNING: <file> の <KEY> は使いません` を出して無視する。
- `local`: URL は ファイルの値 → `http://127.0.0.1:8100`。案内は `cd memory-service && docker compose up -d`。
- `prod`: ファイルか値が無ければ、`web/envs/prod.env` に `MEMORY_SERVICE_URL=https://isac-memory.<アカウント>.workers.dev` と書くよう出して 1 で終わる。
- 起動の前に、どこにつなぐかを 1 行出す（`管理画面: http://localhost:<port>/ → Memory Service: <url>`）。

- [ ] **Step 1: 失敗するテストを書く（`tests/test_cli.sh` の新しい節）**

テストは `ISAC_WEB_ENVS_DIR` を一時ディレクトリに向け、`/health` に答える小さなサーバーを `python3 -c`（`http.server` で `/health` に `{"status":"healthy","auth_required":false}` を返す。空いているポートを使う）で立てて、終わったら止める。`ISAC_WEB_DEV_DRY_RUN=1` で流す。
- 引数なし・`bogus` → 終了コード 2、出力に `local` `dev` `prod`。
- `local`・`local.env` なし → 既定の URL に `/health` を確かめに行く（テストでは `local.env` で偽サーバーに向けた場合を確かめ、出力の `MEMORY_SERVICE_URL=http://127.0.0.1:<偽のポート>`、`SESSION_SECRET_LENGTH=43`）。
- `local`・`local.env` の値が閉じたポート（`http://127.0.0.1:1`）→ 終了コード 1、出力に `docker compose up -d`。
- `prod`・`prod.env` なし → 終了コード 1、出力に `web/envs/prod.env`。
- `prod`・`prod.env` が `MEMORY_SERVICE_URL="http://127.0.0.1:<偽のポート>"  ` と `# コメント` と `OTHER=$(touch <一時ディレクトリ>/pwned)` → 出力の URL は引用符と空白が外れている・`WARNING` に `OTHER`・`pwned` のファイルができていない。
- `web/.env` に `MEMORY_SERVICE_URL=` がある → 終了コード 1。テストは本物の `web/.env` を触らないため、`ISAC_WEB_DIR` で `web/` の場所を差し替えられるようにする（既定は `dev.sh` のある場所。差し替え先には `node_modules/void` と `.void` の空ディレクトリを作る）。
- `dev.sh` が `export MEMORY_SERVICE_URL` を含まない（`grep -n 'export[[:space:]]\+MEMORY_SERVICE_URL' web/dev.sh` が 0 件）。
- `bin/isac web bogus` → 終了コード 2（`isac` から `dev.sh` に届いている）。`bin/isac help` に `web`。

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `bash tests/test_cli.sh 2>&1 | tail -30`
Expected: 新しい節が FAIL（`web/dev.sh` が無い）

- [ ] **Step 3: `web/dev.sh` と `bin/isac` の変更を実装する**（`dev` は Task 4。ここでは `dev` を受け付けたら「未実装」で 1 にしてよい）

- [ ] **Step 4: テストが通ることを確かめる**

Run: `bash tests/test_cli.sh 2>&1 | tail -30` と `bash -n web/dev.sh`
Expected: すべて PASS

- [ ] **Step 5: コミット**

```bash
git add web/dev.sh web/.gitignore bin/isac tests/test_cli.sh
git commit -m "管理画面の起動スクリプト web/dev.sh（local・prod）と isac web を足す"
```

---

### Task 4: 練習用の Memory Service と Seeder（`dev`）

**Files:**
- Create: `web/scripts/seed-dev.ts`（見本を入れる。`node web/scripts/seed-dev.ts <memory_service_url> <admin_key>` で動く）
- Create: `web/scripts/seed-dev.test.ts`
- Modify: `web/tsconfig.json`（`include` に `scripts`）
- Modify: `web/dev.sh`（`dev`）
- Test: `tests/test_cli.sh`（`dev` の乾いた実行）

**Interfaces:**
- Consumes: Task 3 の `start_web`・`check_health`
- Produces: `export async function seedDev(baseUrl: string, adminKey: string, fetchImpl?: typeof fetch): Promise<Array<{ id: string; role: string; apiKey: string }>>`（作った利用者とキー）

見本の中身（決めた値）:
- 利用者: `dev-admin@example.com`（admin）・`alice@example.com`（member。`dev-p1` の member）・`carol@example.com`（member。`dev-p1` の admin）・`dave@example.com`（member。`dev-p2` だけの member）。
- 記憶（`dev-admin` のキーで `POST /store`。todo 以外は `headline` を付け、どれも `category` と `tags` を付ける）:
  - `dev-p1` に knowledge を 60 件（`PAGE_SIZE` 50 を超えてページ送りが出る）。本文に番号。
  - `dev-p1` に特殊文字の本文 1 件（`<b>"引用"</b> & \ 😀` と改行を含む）、9,000 文字の本文 1 件、decision 1 件。
  - `dev-p1` の記憶 1 件を `PATCH /memory/{id}/deprecate` で廃止済みにする。
  - `dev-p1` に todo 1 件（`metadata.owner: 'dev-admin@example.com'`）。
  - `dev-p2` に knowledge 1 件（alice には見えない）、global に knowledge 1 件。
- どれかの呼び出しが 2xx でなければ、メソッド・経路・状態コード・本文の先頭を含む Error を投げる（CLI はそれを出して 1 で終わる）。
- CLI は最後に `利用者: <id>（<role>）  キー: <apiKey>` を 1 行ずつと、管理者キー（共有）を出す。

`dev.sh` の `dev`:
- `docker` が無ければ 1 で終わる。`docker rm -f isac-memory-webdev`（前の残りを消す）→ `docker build -q --target build -t isac-memory-build memory-service` → `web/README.md` と同じ `docker run`（`--name isac-memory-webdev -p 127.0.0.1:${ISAC_WEB_DEV_MS_PORT:-8231}:8787`、`ADMIN_API_KEY:local-admin-key-0123456789`）→ `/health` が `"auth_required":true` になるまで最大 90 秒待つ（コンテナが落ちたら `docker logs` の末尾を出して 1）→ `node scripts/seed-dev.ts …` → `start_web`。
- `trap` で、終わるとき（Ctrl+C を含む）に `docker rm -f isac-memory-webdev` を流す。
- `ISAC_WEB_DEV_DRY_RUN=1` のときは docker も Seeder も動かさず、`start_web "http://127.0.0.1:<port>"` の乾いた出力だけを出す。

- [ ] **Step 1: 失敗するテストを書く**

`seed-dev.test.ts`（`fetchImpl` に偽物を渡し、`/admin/users` は `{ api_key: 'k-<id>' }`、`/store` は `{ id: 'm<n>' }`、ほかは `{}` を 200 で返す）:
- `test('4 人の利用者を作り、作った順に id・role・apiKey を返す')`
- `test('管理者キーで利用者とメンバーを作り、記憶は dev-admin のキーで書く')`: `/admin/users`・`/projects/*/members` の `X-API-Key` が管理者キー、`/store` の `X-API-Key` が `k-dev-admin@example.com`。
- `test('dev-p1 に 50 件より多い記憶を置く')`: `scope_id === 'dev-p1'` の `/store` が 51 件以上。
- `test('todo 以外の保存はどれも headline・category・tags を持ち、headline は 80 文字以内')`
- `test('特殊文字の本文と 9,000 文字の本文を送り、1 件を廃止する')`
- `test('途中で 4xx が返ったら、経路と状態コードを含むエラーで止まる')`: `/store` の 3 回目を 422 → `rejects.toThrow(/POST \/store.*422/)`。
- `test('Memory Service に届かなければ（fetch が投げる）エラーで止まる')`

`tests/test_cli.sh`: `ISAC_WEB_DEV_DRY_RUN=1 bash web/dev.sh dev` → 出力に `MEMORY_SERVICE_URL=http://127.0.0.1:8231`、`ISAC_WEB_DEV_MS_PORT=8299` で `8299`。

- [ ] **Step 2: テストが落ちることを確かめる**

Run: `cd web && npx vitest run scripts/` と `bash tests/test_cli.sh 2>&1 | tail -20`
Expected: FAIL

- [ ] **Step 3: `seedDev` と CLI の入口、`dev.sh` の `dev` を実装する**

- [ ] **Step 4: テスト・型検査が通ることを確かめる**

Run: `cd web && npx vitest run && npx tsc --noEmit` と `bash tests/test_cli.sh 2>&1 | tail -20`
Expected: PASS

- [ ] **Step 5: 本物で動かして確かめる**

Run: `bash web/dev.sh dev`（別のターミナルで）→ 出力に 4 人のキー → `curl -s http://127.0.0.1:8231/health` に `"auth_required":true` → ブラウザか Playwright（`chromium.launch()`）で `http://localhost:5299/login` に管理者キーでログインし、一覧にページ送りが出る → alice のキーでログインし直して `dev-p2` の記憶が見えない → Ctrl+C の後 `docker ps -a --filter name=isac-memory-webdev` が空。
Expected: どれもそのとおり。結果を PR の説明に書く。

- [ ] **Step 6: コミット**

```bash
git add web/scripts web/tsconfig.json web/dev.sh tests/test_cli.sh
git commit -m "web/dev.sh dev: 練習用の Memory Service（Miniflare）を起動して見本を入れる"
```

---

### Task 5: `local` を本物で確かめ、docs を更新する

**Files:**
- Modify: `web/README.md`（「ローカルでの起動」を `dev.sh` の 3 つの使い方に書き直す。`web/envs/` の書き方、`dev` の管理者キーと見本の利用者、`web/.env` に `MEMORY_SERVICE_URL` を書かないこと、`export` しない理由）
- Modify: `CLAUDE.md`（コマンドの節に `isac web <local|dev|prod>`、ディレクトリ構成の `web/` に `dev.sh`・`envs/`・`scripts/`、技術的決定事項に 2 行: 「管理画面は、つなぐ先の Memory Service が認証なし（`/health` の `auth_required: false`）なら、ログインを出さずにキーなしのセッションで入る（2026-12-08）」と「管理画面の起動の値は vite のプロセスにだけ渡し、`MEMORY_SERVICE_URL` を export しない（フック・スキルの接続先と同じ名前のため）」）
- Modify: `docs/superpowers/specs/2026-12-08-web-local-dev-design.md`（⚠️未確認の `web/.env` の項を「`dev.sh` が止まる形にしたので確かめずに済む」に直す）
- 全文を読んで食い違いを直す: `tests/README.md`（管理画面のテストの節）、`docs/TEAM_SHARING.md`（管理画面のローカル起動に触れていれば）

- [ ] **Step 1: 本物で確かめる**

Run: 手元の Docker 版（8100、認証なし）が動いている状態で `bash web/dev.sh local` → `http://localhost:5299/` を開くとログインの画面を経ずに一覧が出る・帯が出る・ログアウトのボタンが無い。`bash web/dev.sh prod`（`web/envs/prod.env` を書いて）→ ログインの画面が出る。
Expected: そのとおり。結果を PR の説明に書く。

- [ ] **Step 2: docs を更新する**（関連ドキュメントは全文を読む）

- [ ] **Step 3: 全体のテスト**

Run: `bash tests/run_all_tests.sh --web-only` と `bash tests/run_all_tests.sh --quick`
Expected: PASS（SKIPPED があれば理由を確かめて流し直す）

- [ ] **Step 4: 変異の確認**（CLAUDE.md の必須）

1 か所ずつ壊して関係するテストが落ちることを確かめ、戻す: (1) `isAuthDisabled` の `=== false` を `!== true` に (2) `fetchMemory` の空キーの判定を外す (3) `isSession` で `noAuth` でない空キーを通す (4) `dev.sh` の env ファイルの読み方を `source` に (5) `seedDev` の件数を 50 に。結果を PR の説明に書く。

- [ ] **Step 5: コミット**

```bash
git add web/README.md CLAUDE.md docs/
git commit -m "管理画面の手元での起動（dev.sh・isac web）の docs を更新する"
```
