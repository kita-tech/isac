# Void 試作（使い捨て）

管理画面（`web/`）を Void で作れるかの確認。コードは捨てる。結果と、後のタスクが従う事実だけを残す。
確認日: 2026-12-05。Node v26.14.0、npm（pnpm は無い）。

## 結論

| 確認 | 結果 |
|------|------|
| Step 1 React アプリ + `routes/api/` をローカルで起動 | ✅ |
| Step 2 D1 を持たないアプリのビルド | ✅（デプロイの dry-run は無いので ⚠️ 未確認（アカウントが要る）） |
| Step 3(a) Void の API から環境変数の URL へ fetch し `/health` が返る | ✅ |
| Step 3(b) Service Binding `MEMORY_SERVICE` を設定に書く | ✅ 書ける・ビルドに出る。ローカルで相手に届くかは ⚠️ 未確認 |
| Step 4 Set-Cookie / secret / Vitest | ✅（注意あり） |

止めるべき ❌ は無い。ただし下の「計画との食い違い」を後のタスクが踏まえること。

## 計画との食い違い（重要）

1. **版は 0.21 系ではなく 1.13.1 を使った**。npm の `void` の最新は 1.13.1（0.21.9 も在る）。公式ドキュメント（void.cloud）は 1.x の内容で、
   Node の要件（24.22 以上 / 26.12 以上）も 1.13 の `engines` と一致する（0.21 は 24.21 以上）。`package.json` は `^` なしで固定した。
   計画の「0.21 系」は、`web/` を作るタスクで 1.13.1 に読み替えるか、0.21.9 に下げるかを決めること（0.21 は試していない）。
2. **`.dev.vars` は使えない**。ローカルの値は、ルートの `.env` 1 つだけ（`.dev.vars*` や `.env.local` は非対応。`.env` は `.gitignore` 済み）。
3. **`env.ts` で必須（`string()`）にした server キーは、`.env` や環境変数に値があると dev サーバーが起動しない**
   （`Worker var SESSION_SECRET conflicts with a Cloudflare binding of the same name.`。1.13.1 の不具合に見える。
   dev では `.env` を `vars` に入れ、必須キーは secret の binding にするため、同名が衝突する）。
   回避: `SESSION_SECRET: string().optional()` にして、使う側（ルート）で未設定ならエラーにする。この形なら `.env` でも環境変数でも動く。
   本番側の必須チェック（`void deploy` が必須の secret を確かめる）は `optional()` では効かなくなる点に注意。
4. **`npm install` / `npm ci` は、Node 26 だと `better-sqlite3`（Void の依存）のネイティブビルドで失敗することがある**
   （`npm ci` で node-gyp が落ちた）。`npm install --ignore-scripts` の後に `npx void prepare` で足りた（dev・ビルド・Vitest はこれで動く）。
5. **Cookie は「暗号化」ではなく署名（Hono の `setSignedCookie`）で試した**。暗号化したい（設計書の「暗号化した HttpOnly クッキー」）なら、
   WebCrypto（AES-GCM）で自前で包む必要がある。Void に Cookie の組み込みは無い（`hono/cookie` を使う）。

## アプリの形

```
void.config.ts        # 設定（cloudflare.services もここ）
env.ts                # 環境変数のスキーマ（defineEnv）
vite.config.ts        # voidPlugin() と voidReact()
pages/index.tsx       # 画面（pages/*.tsx がページ。*.server.ts が loader/action）
routes/api/*.ts       # API。ファイルの位置が URL（routes/api/hello.ts → /api/hello）
server/*.ts           # routes/ や pages/ の外に置く普通の関数（Vitest で流す対象）
tests/*.test.ts       # Vitest
```

- `routes/` と `pages/` の中のファイルは全部が経路になる。テストと共通関数は**この外**に置く（`_` 始まりも除外される）。
- 経路ファイルは HTTP メソッド名の定数を export する:
  ```ts
  import { defineHandler } from 'void';
  export const GET = defineHandler(async (c) => ({ ... }));   // オブジェクトは JSON になる
  ```
  `c` は Hono の Context。`c.env` に Cloudflare の binding。
- **返り値がオブジェクトのとき、`Set-Cookie`（`setCookie` 等で `c` に積んだヘッダ）が落ちた**。クッキーを返す経路は `return c.json(...)` で返すこと。
- 動的な経路は `routes/api/users/[id].ts`、メソッドごとに `export const POST` などを足す。

## 環境変数と secret

- `env.ts`: `defineEnv({ NAME: url().default('...'), SESSION_SECRET: string().optional() })`（`string/url/number/boolean/oneOf/json`）。
- 経路で読む: `import { env } from 'void/env'; env.MEMORY_SERVICE_URL`。
- ローカル: ルートの `.env`（git に入れない）。または `SESSION_SECRET=... npx vite` のようにシェルの環境変数。
- 本番: `void secret put SESSION_SECRET`（アカウントが要る。**未実行**）。`env.ts` のサーバーキーを `worker.vars` に書くとビルドが拒否する。
- 前提: `tsconfig.json` の `types` に `void/env` がある（`void init --tsconfig` が足す）。

## Memory Service の呼び出し

- (a) `fetch(new URL('/health', env.MEMORY_SERVICE_URL))` で、Docker 上の Cloudflare 版（`wrangler dev`、ポート 8212）から
  `{"status":"healthy","service":"isac-memory",...}` が返った（`routes/api/upstream.ts`、`server/upstream.ts`）。
- (b) `void.config.ts` に次を書くと、ビルドの生成設定（`dist/ssr/wrangler.json`）に `"services":[{"binding":"MEMORY_SERVICE","service":"isac-memory"}]` が出る。
  ```ts
  cloudflare: { services: [{ binding: 'MEMORY_SERVICE', service: 'isac-memory' }] },
  ```
  経路では `c.env.MEMORY_SERVICE.fetch(...)`。型を付けるなら `CloudBindings` を拡張する（`node_modules/void/docs/guide/type-safety.md`）。
  ローカルの dev では `Worker "isac-memory" not found. Make sure it is running locally.`（503）になった。
  Docker 内の `wrangler dev` には当然届かない。ホストで同じ名前の `wrangler dev`（ポート 8213）を並べても届かなかった。
  本番（同じアカウントの別 Worker への束縛）は ⚠️ 未確認（アカウントが要る）。計画どおり、(b) は §11 の担当に任せ、(a) の URL 呼び出しを基本にしてよい。

## クッキー

`routes/api/cookie.ts`: `setSignedCookie` で `httpOnly: true, secure: true, sameSite: 'Strict', path: '/'` を指定すると、
`set-cookie: isac_session=...; Path=/; HttpOnly; Secure; SameSite=Strict` が返った。
署名つき値は `getSignedCookie(c, secret, name)` で読め、改ざんした値は `null`（✅ curl で確認）。
curl の cookie jar では `Secure` つきの値を http://localhost に送り返すので、確認は `-H "Cookie: ..."` で行った
（ブラウザは localhost の http でも Secure クッキーを受ける）。

## テスト

`vitest run`（`npm test`）。Void の `void/*` の import は追加設定なしで解決されるが、Worker は起動せず Node で動くので、
`vi.mock('void/env', ...)` で差し替える（`tests/session.test.ts`）。`fetch` は `vi.stubGlobal` で差し替える。2 件とも ✅。
テストは `routes/`・`pages/` の外に置く。

## ビルドとデプロイの準備（Step 2）

- `npx vite build` が通る。生成設定（`dist/ssr/wrangler.json`、`.cloudflare/output/v1/workers/default/worker.config.json`）の binding は
  `ASSETS`（静的ファイル）だけで、D1・KV・R2 は無い（`void/db` を import していないため）。`void.lock.json` も作られない。
- `void deploy` に dry-run は無い（フラグは `--skip-build` `--skip-migrations` `--preview` など）。`void deploy` は
  ブラウザで Cloudflare にログインし、足りない資源を作るので、**実行していない**。
  ⚠️ 未確認（アカウントが要る）: 実際のデプロイで D1 を作らないこと。ビルドの生成設定に D1 が無いことで代用した。
- `void deploy --platform cloudflare` は、設定の `cloudflare.name` が無いと package の `name` を Worker 名にする。

## 起動コマンド

```bash
cd spike/void-web
npm install --ignore-scripts && npx void prepare   # Node 26 では better-sqlite3 のビルドを避ける
printf 'SESSION_SECRET=...\nMEMORY_SERVICE_URL=http://127.0.0.1:8212\n' > .env   # git に入れない
npx vite --port 5199                               # 開発サーバー（既定 5173）
npm test                                           # Vitest
npx vite build                                     # 生成設定は dist/ssr/wrangler.json
```

Memory Service（Cloudflare 版）は `tests/test_service_worker.sh` と同じ形で、`docker build --target build -t isac-memory-build memory-service` した上で
`wrangler d1 migrations apply DB --local && wrangler dev --ip 0.0.0.0 --port 8787 --var ALLOW_NO_AUTH:true` をコンテナで動かし、`-p 127.0.0.1:8212:8787` で公開した。
