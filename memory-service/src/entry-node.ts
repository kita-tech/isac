// Docker（Node）向けの入口。SQLite のファイルを開き、マイグレーションを当ててから HTTP サーバーを始める。
import { createServer } from "node:http";
import { createApp } from "./app";
import type { Bindings } from "./context";
import { applyMigrations, backfillDerivedColumns } from "./db/migrate";
import { SqliteDb } from "./db/sqlite";

const CLIENT_IP_HEADER = "x-isac-client-ip";
const databasePath = process.env.DATABASE_PATH ?? "/data/memory.db";
const migrationsDir = process.env.MIGRATIONS_DIR ?? "migrations";
const port = Number(process.env.PORT ?? 8000);

const db = new SqliteDb(databasePath);
for (const name of applyMigrations(db, migrationsDir)) console.log(`[migration] ${name} を当てた`);
// 検索用の列を埋め終えてから受け付ける（空のままだと、その記憶は検索に黙って当たらない）
// REBUILD_DERIVED_COLUMNS=true で起動すると、すべての記憶の検索用の列を作り直す（Python 版に戻してから、また切り替えたとき用。
// Python 版で本文を書き換えた記憶は、検索用の列が古いままになる。作り直したら、この環境変数は外す）
const filled = backfillDerivedColumns(db, { all: (process.env.REBUILD_DERIVED_COLUMNS ?? "").toLowerCase() === "true" });
if (filled) console.log(`[migration] 記憶 ${filled} 件の検索用の列を埋めた`);

const env: Bindings = {
  db,
  REQUIRE_AUTH: process.env.REQUIRE_AUTH,
  ADMIN_API_KEY: process.env.ADMIN_API_KEY,
  RATE_LIMIT_REQUESTS: process.env.RATE_LIMIT_REQUESTS,
  RATE_LIMIT_WINDOW: process.env.RATE_LIMIT_WINDOW,
  CANDIDATE_WARN_RATIO: process.env.CANDIDATE_WARN_RATIO,
  CORS_ORIGINS: process.env.CORS_ORIGINS,
  CLIENT_IP_HEADER,
};
const app = createApp();

const server = createServer(async (req, res) => {
  // 1 つの不正なリクエスト（Request が受け付けないメソッドなど）でプロセスが落ちないようにする
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let request: Request;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      // 呼び出し元の IP アドレスは、接続から取った値で上書きする（利用者が送ったヘッダを信じない）
      headers.set(CLIENT_IP_HEADER, req.socket.remoteAddress ?? "unknown");
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, {
        method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined,
      });
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: String((e as Error).message) }));
      return;
    }
    const response = await app.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    if (res.headersSent) { res.end(); return; }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: "Internal Server Error" }));
  }
});
server.listen(port, "0.0.0.0", () => console.log(`ISAC Memory Service ready on :${port}`));

// コンテナの中では PID 1 で動くので、止める合図を自分で受ける（受けないと、docker stop が 10 秒待ってから強制終了する）。
// DB を閉じて、WAL を本体に書き戻してから終わる
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => {
      db.raw.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
