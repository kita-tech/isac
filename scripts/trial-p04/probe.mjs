#!/usr/bin/env node
// serve.sh の代わりに登録する小さな stdio の相手（U1・U2）。通信はしない。
// probe.jsonl に、起動の番号（プロセス）、変数の有無、届いた要求の method と版、答えた版だけを残す。知らない値は other にして、中身を残さない。
//   --mark            今の行数を出す
//   --report <行数>   その行より後の記録から、ホストが提案した版・こちらが答えた版・受け入れた根拠を出す。
//                     1 つの起動が initialize → initialized → tools/list まで届いていなければ終了 2
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const log = resolve(import.meta.dirname, "../../../probe.jsonl");
const record = (row) => appendFileSync(log, JSON.stringify({ run: process.pid, ...row }) + "\n");
const ANSWERED = "2025-11-25";

/** 終了値。 */
function inspect([mode, from, ...rest]) {
  try {
    const rows = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : [];
    if (mode === "--mark" && from === undefined) {
      console.log(rows.length);
      return 0;
    }
    if (mode !== "--report" || !/^\d+$/.test(from ?? "") || rest.length > 0 || Number(from) > rows.length) return 2;
    const launches = new Map(); // 起動の行から始まるものだけを見る（前からの続きは数えない）
    for (const row of rows.slice(Number(from))) {
      if (row.env) launches.set(row.run, []);
      else launches.get(row.run)?.push(row);
    }
    const lines = new Set();
    for (const launch of launches.values()) {
      const first = launch.findIndex((row) => row.method === "initialize");
      const next = launch.findIndex((row, i) => first >= 0 && i > first && row.method === "notifications/initialized");
      if (next < 0 || !launch.slice(next).some((row) => row.method === "tools/list")) continue;
      lines.add(`proposed ${launch[first].version}\nanswered ${launch[first].answered}\naccepted notifications/initialized tools/list`);
    }
    for (const line of lines) console.log(line);
    if (lines.size > 0) return 0;
    console.error("trial-p04 probe: この起動では tools/list まで届いていません");
  } catch {
    console.error("trial-p04 probe: 記録を読めません");
  }
  return 2;
}
if (process.argv.length > 2) process.exit(inspect(process.argv.slice(2)));

const has = (name) => name in process.env || name.toLowerCase() in process.env;
record({ env: Object.fromEntries(
  ["HOME", "PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].map((name) => [name, has(name)])) });

const METHODS = new Set(["server/discover", "initialize", "ping", "tools/list", "tools/call", "resources/list",
  "resources/templates/list", "prompts/list", "notifications/initialized", "notifications/cancelled"]);
const versionOf = (params) => {
  const value = params?.protocolVersion ?? params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  if (value === undefined) return null;
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "other";
};
const RESULTS = {
  initialize: { protocolVersion: ANSWERED, capabilities: { tools: {} }, serverInfo: { name: "isac-trial-probe", version: "1" } },
  "tools/list": { tools: [] },
  ping: {},
};

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (typeof message?.method !== "string") continue;
  const method = METHODS.has(message.method) ? message.method : "other";
  record({ method, version: versionOf(message.params), ...(method === "initialize" && { answered: ANSWERED }) });
  if (message.id === undefined) continue;
  const answer = Object.hasOwn(RESULTS, method) ? { result: RESULTS[method] } : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }) + "\n");
}
