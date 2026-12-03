// Memory Service のアプリ本体。Docker 版（entry-node.ts）と Cloudflare 版（entry-worker.ts）が同じものを使う。
import { Hono } from "hono";
import { cors } from "hono/cors";
import { type AppEnv, configOf, dbOf } from "./context";
import { HttpError } from "./core/errors";
import { candidatePressure, uptimeSeconds } from "./core/state";
import { getContext, postContext } from "./routes/context";
import { getMemory } from "./routes/memory";
import { searchMemories } from "./routes/search";
import { storeMemory } from "./routes/store";

export const VERSION = "3.0.0-dev";

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const origins = (c.env.CORS_ORIGINS ?? "*").split(",");
    return cors({ origin: origins.includes("*") ? (origin) => origin || "*" : origins, credentials: true, allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"] })(c, next);
  });
  app.use("*", async (c, next) => {
    uptimeSeconds(); // 最初のリクエストの時点を、起動の時刻として覚える
    c.set("config", configOf(c.env));
    c.set("db", dbOf(c.env));
    await next();
  });

  app.get("/health", async (c) => {
    // 検索用の列がまだ埋まっていない記憶の数（0 でなければ、その記憶は検索に当たらない）。専用の索引で数えるので行は読まない
    const rows = await c.get("db").all<{ n: number }>("SELECT COUNT(*) AS n FROM memories WHERE content_norm IS NULL");
    return c.json({
      status: "healthy",
      service: "isac-memory",
      version: VERSION,
      auth_required: c.get("config").requireAuth,
      uptime_seconds: uptimeSeconds(),
      // 照合の候補が上限に近づいた種類（無ければ空）。上限を上げるか、古い記憶を整理する目安
      candidate_pressure: candidatePressure,
      underived_memories: rows[0]?.n ?? 0,
    });
  });

  app.post("/store", storeMemory);
  app.get("/memory/:id", getMemory);
  app.get("/search", searchMemories);
  app.get("/context/:project_id", getContext);
  app.post("/context/:project_id", postContext);

  app.notFound((c) => c.json({ detail: "Not Found" }, 404));
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.detail }, error.status as 400);
    console.error(error);
    return c.text("Internal Server Error", 500);
  });
  return app;
}
