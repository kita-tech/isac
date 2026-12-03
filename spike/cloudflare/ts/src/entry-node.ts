// 検証用: Docker（Node）向けの入口。Cloudflare 向けと同じアプリ本体（index.ts の fetch）を、SQLite のファイルで動かす。
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import app from "./index";
import { NodeD1 } from "./db-node";

const db = new NodeD1(process.env.DATABASE_PATH ?? ":memory:");
if (process.env.SCHEMA_PATH) db.exec(readFileSync(process.env.SCHEMA_PATH, "utf8"));
const env = { DB: db } as any;
const port = Number(process.env.PORT ?? 8000);

createServer(async (req, res) => {
  // 1 つの不正なリクエスト（Request が受け付けないメソッド、Host の無い要求など）でプロセスが落ちないようにする
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let request: Request;
    try {
      request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: hasBody ? Buffer.concat(chunks) : undefined,
      });
    } catch (e: any) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: String(e?.message ?? e) }));
      return;
    }
    const response = await app.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e: any) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ detail: "Internal Server Error" }));
  }
}).listen(port, "0.0.0.0", () => console.log(`ready on :${port}`));
