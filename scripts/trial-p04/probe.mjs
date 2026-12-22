#!/usr/bin/env node
// serve.sh の代わりに登録する小さな stdio の相手（U1・U2）。通信はしない。
// probe.jsonl に、変数の有無と、届いた要求の method と版だけを残す。知らない値は other にして、中身を残さない。
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const log = resolve(import.meta.dirname, "../../../probe.jsonl");
const record = (row) => appendFileSync(log, JSON.stringify(row) + "\n");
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
  initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "isac-trial-probe", version: "1" } },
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
  record({ method, version: versionOf(message.params) });
  if (message.id === undefined) continue;
  const answer = Object.hasOwn(RESULTS, method) ? { result: RESULTS[method] } : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }) + "\n");
}
