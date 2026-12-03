// Cloudflare Workers 向けの入口。
import { createApp } from "./app";
import type { Bindings } from "./context";

const app = createApp();

export default {
  fetch(request: Request, env: Bindings, ctx: ExecutionContext): Response | Promise<Response> {
    // インターネットに公開されるので、認証は必ず有効にする（認証なしでは、キーを送らない呼び出しがすべて管理者になる）。
    // 手元の検証（wrangler dev）だけ、ALLOW_NO_AUTH=true で外せる
    const allowNoAuth = (env as Bindings & { ALLOW_NO_AUTH?: string }).ALLOW_NO_AUTH === "true";
    const requireAuth = allowNoAuth ? env.REQUIRE_AUTH ?? "false" : "true";
    return app.fetch(request, { ...env, REQUIRE_AUTH: requireAuth, CLIENT_IP_HEADER: "CF-Connecting-IP" }, ctx);
  },
};
