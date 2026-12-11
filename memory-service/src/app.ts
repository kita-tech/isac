// Memory Service のアプリ本体。Docker 版（entry-node.ts）と Cloudflare 版（entry-worker.ts）が同じものを使う。
import { Hono } from "hono";
import { cors } from "hono/cors";
import { type AppEnv, configOf, dbOf } from "./context";
import { HttpError } from "./core/errors";
import { candidatePressure, uptimeSeconds } from "./core/state";
import { cleanupExpired, createTeam, createUser, exportMemories, getAuditLogs, importMemories, listTeams, listUsers, regenerateApiKey, updateUser, deleteUser } from "./routes/admin";
import { auditAutoChange, auditStats, autoChanges, autoChangesSample, autoChangesSummary } from "./routes/auto_changes";
import { getContext, postContext } from "./routes/context";
import { postFind } from "./routes/find";
import { addProjectMember, getMyTodos, getStats, listCategories, listProjectMembers, listProjects, listTags, removeProjectMember, suggestProject } from "./routes/projects";
import { batchOperations } from "./routes/batch";
import { importAsNew } from "./routes/import_new";
import { getMe } from "./routes/me";
import { listMemories } from "./routes/list";
import { getMemory } from "./routes/memory";
import { deleteMemory, deprecateMemory, getMemoryRevisions, memoryFeedback, updateMemory } from "./routes/update";
import { searchMemories } from "./routes/search";
import { storeMemory } from "./routes/store";
import { getUsageDaily, getUsageMemories, getUsageScenes, postUsageReport } from "./routes/usage";

export const VERSION = "3.0.0";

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

  app.get("/me", getMe);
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
  app.post("/batch", batchOperations);
  app.get("/memory/:id", getMemory);
  app.patch("/memory/:id", updateMemory);
  app.delete("/memory/:id", deleteMemory);
  app.patch("/memory/:id/deprecate", deprecateMemory);
  app.get("/memory/:id/revisions", getMemoryRevisions);
  app.post("/memory/:id/feedback", memoryFeedback);
  app.get("/search", searchMemories);
  app.get("/memories", listMemories);
  app.get("/context/:project_id", getContext);
  app.post("/context/:project_id", postContext);
  app.post("/context/:project_id/find", postFind);
  app.post("/usage/report", postUsageReport);
  app.get("/usage/daily", getUsageDaily);
  app.get("/usage/memories", getUsageMemories);
  app.get("/usage/scenes", getUsageScenes);
  app.get("/auto-changes/summary", autoChangesSummary);
  app.get("/auto-changes", autoChanges);
  app.get("/auto-changes/sample", autoChangesSample);
  app.post("/auto-changes/audit", auditAutoChange);
  app.get("/auto-changes/audit-stats", auditStats);
  app.post("/admin/teams", createTeam);
  app.get("/admin/teams", listTeams);
  app.post("/admin/users", createUser);
  app.get("/admin/users", listUsers);
  app.patch("/admin/users/:user_id", updateUser);
  app.delete("/admin/users/:user_id", deleteUser);
  app.post("/admin/users/:user_id/regenerate-key", regenerateApiKey);
  app.get("/admin/audit-logs", getAuditLogs);
  app.post("/projects/:project_id/members", addProjectMember);
  app.delete("/projects/:project_id/members/:user_id", removeProjectMember);
  app.get("/projects/:project_id/members", listProjectMembers);
  app.get("/categories", listCategories);
  app.get("/tags/:scope_id", listTags);
  app.get("/my/todos", getMyTodos);
  app.get("/projects", listProjects);
  app.get("/projects/suggest", suggestProject);
  app.get("/stats/:project_id", getStats);
  app.post("/cleanup", cleanupExpired);
  app.get("/export/:project_id", exportMemories);
  app.post("/import", importMemories);
  app.post("/projects/:project_id/import", importAsNew);

  // 登録してある経路に、違うメソッドで来たら 405、末尾に / を付けて来たら 307（FastAPI と同じ）。Hono はどちらも「無い経路」として扱う
  const registered = app.routes.filter((r) => r.method !== "ALL").map((r) => ({
    method: r.method,
    pattern: new RegExp(`^${r.path.replace(/:[^/]+/g, "[^/]+")}$`),
  }));
  app.notFound((c) => {
    const url = new URL(c.req.url);
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
      const trimmed = url.pathname.slice(0, -1);
      if (registered.some((r) => r.pattern.test(trimmed))) {
        url.pathname = trimmed;
        return c.body(null, 307, { Location: url.toString() });
      }
    }
    const methods = [...new Set(registered.filter((r) => r.pattern.test(url.pathname)).map((r) => r.method))];
    if (methods.length) return c.json({ detail: "Method Not Allowed" }, 405, { Allow: methods.join(", ") });
    return c.json({ detail: "Not Found" }, 404);
  });
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ detail: error.detail }, error.status as 400);
    console.error(error);
    return c.json({ detail: "Internal Server Error" }, 500);
  });
  return app;
}
