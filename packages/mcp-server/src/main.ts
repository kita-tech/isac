// isac mcp serve --stdio の入口。標準出力は MCP のメッセージだけに使い、起動の失敗は標準エラーの 1 行で知らせる。
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { IsacError, exitCodeOf } from "../../client/src/errors";
import { parseServeArgs } from "./args";

try {
  parseServeArgs(process.argv.slice(2));
  // 対応する版は 1 つだけ。ほかの版を求められたら、SDK がこの版を返す
  const server = new Server(
    { name: "isac-memory", version: "1.0.0" },
    { capabilities: { tools: {} }, supportedProtocolVersions: ["2025-11-25"] },
  );
  await server.connect(new StdioServerTransport());
} catch (e) {
  const code = e instanceof IsacError ? e.code : "INTERNAL";
  process.stderr.write(`isac mcp start ${code}\n`);
  process.exitCode = exitCodeOf(code);
}
