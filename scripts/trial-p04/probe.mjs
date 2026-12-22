#!/usr/bin/env node
// serve.sh の代わりに登録する小さな stdio の相手（U1・U2）。通信はしない。
// probe.jsonl に、起動の番号（乱数）、変数の有無、届いた物の method・版・形が正しいか、書き終えた答えの版だけを残す。
// 知らない値は other にして、中身と ID は残さない。
//   --mark            今の行数を出す
//   --report <行数>   その行より後の記録から、ホストが提案した版・こちらが答えた版・受け入れた根拠を出す。
//                     1 つの起動で、正しい initialize に答えを書き、その後に正しい notifications/initialized、
//                     その後に正しい tools/list の要求、の順に届いていなければ終了 2
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const log = resolve(import.meta.dirname, "../../../probe.jsonl");
const run = randomUUID();
const record = (row) => appendFileSync(log, JSON.stringify({ run, ...row }) + "\n");
const ANSWERED = "2025-11-25";

/** 1 つの起動の行から、受け入れまで届いたときの [提案した版, 答えた版]。届いていなければ null。 */
function accepted(rows) {
  let proposed = null;
  let answered = null;
  let ready = false;
  for (const row of rows) {
    if (row.answered) answered = row.answered;
    else if (!row.valid) continue;
    else if (row.method === "initialize") [proposed, answered, ready] = [row.version, null, false];
    else if (row.method === "notifications/initialized") ready = answered !== null;
    else if (row.method === "tools/list" && ready) return [proposed, answered];
  }
  return null;
}

/** 終了値。 */
function inspect([mode, from, ...rest]) {
  try {
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [""];
    if (lines.pop() !== "") throw new Error("途中で切れた行");
    const rows = lines.map((line) => JSON.parse(line));
    if (!rows.every((row) => typeof row?.run === "string")) throw new Error("形の違う行");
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
    const found = new Set();
    for (const launch of launches.values()) {
      const versions = accepted(launch);
      if (versions) found.add(`proposed ${versions[0]}\nanswered ${versions[1]}\naccepted notifications/initialized tools/list`);
    }
    for (const text of found) console.log(text);
    if (found.size > 0) return 0;
    console.error("trial-p04 probe: この起動では、正しい順に tools/list まで届いていません");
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

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const usedIds = new Set(); // メモリの中だけ。同じ起動で使い回した ID は正しくない
/** 正しい JSON-RPC の要求なら "request"、通知なら "notification"、ほかは null。 */
function kindOf(message) {
  if (message.jsonrpc !== "2.0" || (message.params !== undefined && !isObject(message.params))) return null;
  const notifies = message.method.startsWith("notifications/");
  if (!("id" in message)) return notifies ? "notification" : null;
  if (notifies || !(typeof message.id === "string" || Number.isInteger(message.id)) || usedIds.has(message.id)) return null;
  usedIds.add(message.id);
  return "request";
}
/** 2025-11-25 の initialize に要る項目がそろっているか。 */
const canInitialize = (params) => ![null, "other"].includes(versionOf({ protocolVersion: params?.protocolVersion })) &&
  isObject(params.capabilities) && typeof params.clientInfo?.name === "string" && typeof params.clientInfo.version === "string";
/** 1 行書く。書けたら真。 */
const send = (message) => new Promise((done) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n", (error) => done(!error));
});
process.stdout.on("error", () => {}); // 書けなかったことは send の戻り値で見る

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    continue;
  }
  if (typeof message?.method !== "string") continue;
  const method = METHODS.has(message.method) ? message.method : "other";
  const kind = kindOf(message);
  const valid = kind !== null && (method !== "initialize" || canInitialize(message.params));
  record({ method, version: versionOf(message.params), valid });
  if (kind !== "request") continue; // 返す先の ID が無い
  const answer = !valid ? { error: { code: -32602, message: "Invalid params" } }
    : Object.hasOwn(RESULTS, method) ? { result: RESULTS[method] } : { error: { code: -32601, message: "Method not found" } };
  if (!(await send({ id: message.id, ...answer }))) process.exit(1);
  if (valid && method === "initialize") record({ answered: ANSWERED }); // 書き終えた後にだけ残す
}
