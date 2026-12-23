#!/usr/bin/env node
// serve.sh の代わりに登録する小さな stdio の相手（U1・U2）。通信はしない。
// probe.jsonl に、起動の番号（乱数）、変数の有無、届いた物の method・版・形が正しいか、書き終えた答えの版、
// 起動から最初の一覧の応答を書き終えるまでのミリ秒だけを残す。届いた物は届いた時点で、答えは書き終えた時点で残すので、
// 行の順は、ホストが答えを読めるようになる前に送ったかを表す（ホストが実際に読んだかは、こちらからは分からない）。
// 知らない値は other にして、中身と ID は残さない。
//   --mark            今の行数を出す
//   --report <行数>   その行より後の記録から、起動ごとに、ホストが提案した版・こちらが答えた版・受け入れた根拠・
//                     一覧までの時間（測れなければ unknown）を出す。1 つの起動で、正しい initialize に答えを書き終え、
//                     その後に正しい notifications/initialized、その後に正しい tools/list の要求、の順に届いていなければ終了 2。
//                     答えを書き終える前に initialized・tools/list・次の initialize が届いた起動は、後で送り直しても認めない
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const log = resolve(import.meta.dirname, "../../../probe.jsonl");
const run = randomUUID();
const record = (row) => appendFileSync(log, JSON.stringify({ run, ...row }) + "\n");
const ANSWERED = "2025-11-25";
const HOLD_MS = 50; // initialize に答える前に待つ時間。答えを待たずに続けて送るホストの分を、答える前に受け取る

/** initialize の答えを読んでから送る物。ping だけは先に送ってよい。 */
const FOLLOWS = new Set(["initialize", "notifications/initialized", "tools/list"]);
/** 1 つの起動の行から、受け入れまで届いたときの [提案した版, 答えた版, 一覧までのミリ秒]。届いていなければ null。 */
function accepted(rows) {
  let proposed = null;
  let answered = null;
  let ready = false;
  let lists = 0;
  for (const row of rows) {
    if (row.answered) answered = row.answered;
    else if (proposed !== null && answered === null && FOLLOWS.has(row.method)) return null; // 答えを待たずに送った
    else if (!row.valid) continue;
    else if (row.method === "initialize") [proposed, answered, ready] = [row.version, null, false];
    else if (row.method === "notifications/initialized") ready = answered !== null;
    else if (row.method === "tools/list") {
      lists += 1;
      // 応答は届いた順に書くので、n 件目の一覧の時間は n 件目の listed
      if (ready) return [proposed, answered, rows.filter((r) => Number.isInteger(r.listed))[lists - 1]?.listed ?? "unknown"];
    }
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
    const found = [];
    for (const launch of launches.values()) {
      const versions = accepted(launch);
      if (versions) found.push(`proposed ${versions[0]}\nanswered ${versions[1]}\naccepted notifications/initialized tools/list\ntools-list-ms ${versions[2]}`);
    }
    for (const text of found) console.log(text);
    if (found.length > 0) return 0;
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

let writing = Promise.resolve(); // 応答は、届いた順に 1 つずつ書く
/** 1 行を受けた時点で記録し、応答を順番待ちに足す。書き終わりは待たない。 */
function receive(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message?.method !== "string") return;
  const method = METHODS.has(message.method) ? message.method : "other";
  const kind = kindOf(message);
  const valid = kind !== null && (method !== "initialize" || canInitialize(message.params));
  record({ method, version: versionOf(message.params), valid });
  if (kind !== "request") return; // 返す先の ID が無い
  const answer = !valid ? { error: { code: -32602, message: "Invalid params" } }
    : Object.hasOwn(RESULTS, method) ? { result: RESULTS[method] } : { error: { code: -32601, message: "Method not found" } };
  writing = writing.then(async () => {
    if (valid && method === "initialize") await sleep(HOLD_MS);
    if (!(await send({ id: message.id, ...answer }))) process.exit(1);
    // 書き終えた後にだけ残す
    if (valid && method === "initialize") record({ answered: ANSWERED });
    if (valid && method === "tools/list") record({ listed: Math.round(performance.now()) }); // プロセスの起動からの単調な時計
  });
}

let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  const lines = (rest + chunk).split("\n");
  rest = lines.pop(); // 改行の無い終わりは、届き切っていない
  for (const line of lines) receive(line);
});
