// MCP と単発の CLI の一致。dist/cli.mjs と dist/mcp.mjs を本物の子プロセスで動かし、同じ受け口・同じ設定・同じ要求で比べる。
// 応答と操作の要求（メソッド・パス・本文・鍵）は同じで、違うのは計画の「CLI との差」の D1〜D6 だけであることを見る。
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { buildHashFiles } from "../cli/src/buildhash";
import { OVERLAP_CASES } from "./fixtures/mask-corpus";
import { cleanup, heldContext, KEY, latch, ME, ownGroup, pretendReused, startMcp, tempDir, until, v1Of, within, world, type World } from "./fixtures/mcp-client";
import { checkResponse, operationCases } from "./schema-check";

type V1 = { v: 1; ok: boolean; op?: string; data?: any; error?: { code: string; message: string; retryable: boolean } };
type Request = { op: string; input: Record<string, unknown> };
/** 受け口の応答。hang は返さない、drop は接続を切る。 */
type Reply = { status?: number; body?: unknown; location?: string } | "hang" | "drop";
type Route = (n: number) => Reply | Promise<Reply>;
type Op = "me" | "find" | "read";
type Entry = { op: Op; line: string; body: string; key: unknown; accept: unknown; type: unknown };

const MIB = 1_048_576;
const FIND: Request = { op: "find", input: { scenes: ["design"], query: "記憶の取得を共通化する" } };
const READ: Request = { op: "read", input: { id: "m1" } };
const hit = (id: string, o: Record<string, unknown> = {}) =>
  ({ id, headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"], ...o });
const found = (...ids: string[]) => ({ scene: ids.map((id) => hit(id)), extra: [] });
const CONTENT = "接続先には利用者の設定を使う。";
const row = (o: Record<string, unknown> = {}) => ({
  id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: CONTENT, headline: "接続先は端末の設定から決める",
  revision: 2, review_flag: "needs_review", deprecated: false, provisional: false, access_count: 3, ...o,
});
const isOp = (e: Entry) => e.op !== "me";

/** 127.0.0.1 の受け口。届いた要求を、届いた順に全部残す。 */
async function memoryStub(t: TestContext) {
  const defaults = (): Record<Op, Route> => ({
    me: () => ({ body: ME }), find: () => ({ body: found("m1") }), read: () => ({ body: row() }),
  });
  const routes = defaults();
  let log: Entry[] = [];
  const seen: Record<Op, number> = { me: 0, find: 0, read: 0 };
  const unknown: string[] = [];
  const answer = (res: ServerResponse, reply: Reply) => {
    if (reply === "hang") return;
    if (reply === "drop") { res.destroy(); return; }
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.location ? { location: reply.location } : {}) });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}));
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("error", () => { /* 相手が切った */ });
    res.on("error", () => { /* 相手が切った */ });
    req.setEncoding("utf8").on("data", (s: string) => { body += s; });
    req.on("end", async () => {
      const line = `${req.method} ${req.url}`;
      const op: Op | null = line === "GET /me" ? "me" : line === "POST /context/demo/find" ? "find" : line.startsWith("GET /memory/") ? "read" : null;
      if (op === null) { unknown.push(line); res.writeHead(500).end(); return; }
      log.push({ op, line, body, key: req.headers["x-api-key"], accept: req.headers.accept, type: req.headers["content-type"] });
      answer(res, await routes[op](++seen[op]));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    assert.deepEqual(unknown, [], "知らない要求は来ない");
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes,
    /** ここまでの記録を返し、記録と回数を区切る。 */
    take() { const taken = log; log = []; seen.me = seen.find = seen.read = 0; return taken; },
    count: (op: Op) => log.filter((e) => e.op === op).length,
    restore() { Object.assign(routes, defaults()); },
  };
}
type Stub = Awaited<ReturnType<typeof memoryStub>>;

/** 単発の CLI を 1 回呼ぶ。環境は MCP の子と同じ物を空から作る。 */
async function cli(t: TestContext, w: World, request: Request, file = resolve("dist/cli.mjs")) {
  const child = spawn(process.execPath, [file, "--json"], { cwd: w.project, env: w.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  const group = ownGroup(t, child);
  const out: Buffer[] = [];
  let stderr = "";
  child.stdout.on("data", (b: Buffer) => { out.push(b); });
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  child.stdin.on("error", () => { /* 終了値で分かる */ });
  const closed = new Promise<number | null>((ok, ng) => { child.on("error", ng); child.on("close", (code) => ok(code)); });
  child.stdin.end(JSON.stringify({ v: 1, ...request }));
  const exit = await within(closed, "CLI の終了", 30_000);
  await group.empty();
  const text = Buffer.concat(out).toString("utf8");
  assert.match(text, /^[^\n]+\n$/, `応答は 1 行だけ: ${stderr}`);
  return { res: JSON.parse(text) as V1, exit, pid: group.pid };
}

type Mcp = ReturnType<typeof startMcp>;
const TOOLS: Record<string, string> = { find: "memory_find", read: "memory_read", save: "memory_store", report: "memory_report" };
/** ツールを 1 回呼び、v1 の応答にする。応答の形も Schema で見る。 */
async function call(mcp: Mcp, { op, input }: Request): Promise<V1> {
  const res = v1Of(await mcp.response(mcp.sendCall(TOOLS[op], input), 15_000)) as V1;
  assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
  return res;
}

async function rig(t: TestContext) {
  const svc = await memoryStub(t);
  const w = world(t, svc.url);
  return { svc, w };
}
/** 握手まで済ませた接続。present の ID は、先に find で返しておく。その分の記録は残さない。 */
async function connect(t: TestContext, svc: Stub, w: World, present: string[] = [], o: Parameters<typeof startMcp>[2] = {}) {
  const mcp = startMcp(t, w, o);
  await mcp.handshake();
  if (present.length > 0) {
    const { find } = svc.routes;
    svc.routes.find = () => ({ body: found(...present) });
    const res = await call(mcp, FIND);
    assert.deepEqual(res.data.scene.map((h: { id: string }) => h.id), present);
    svc.routes.find = find;
  }
  svc.take();
  return mcp;
}
/** 接続が続いていることを確かめてから、標準入力を閉じて終わらせる。 */
async function stillOpen(mcp: Mcp) {
  assert.deepEqual((await mcp.request("ping")).result, {}, "接続は続いている");
  mcp.end();
  await ends(mcp, 0);
}
async function ends(mcp: Mcp, code: number) {
  const e = await within(mcp.exited, "終了");
  assert.deepEqual([e.code, e.signal], [code, null], mcp.stderr());
  await mcp.complete();
  await until(() => !mcp.groupAlive(), "子プロセスが残らない");
}
const sent = (log: Entry[]) => log.filter(isOp);
const order = (log: Entry[]) => log.map((e) => e.op);
const error = (res: V1) => { assert.equal(res.ok, false, JSON.stringify(res)); return [res.error!.code, res.error!.retryable]; };

/**
 * 同じ要求を CLI、MCP の順に流し、応答の全体と、操作の要求が同じことを確かめる。
 * read は先に同じ ID を find で返しておく（D6）。me は MCP の /me の回数（起動時と、先に流す find の分は除く）。
 */
async function same(t: TestContext, r: { svc: Stub; w: World }, request: Request, want: { me: number; cliMe?: number; exit?: number }) {
  const mcp = await connect(t, r.svc, r.w, request.op === "read" ? [String(request.input.id)] : []);
  const direct = await cli(t, r.w, request);
  const cliLog = r.svc.take();
  const res = await call(mcp, request);
  const mcpLog = r.svc.take();
  assert.deepEqual(checkResponse(direct.res), []);
  assert.deepEqual(res, direct.res, "応答は全体が同じ（並び順・文を含む）");
  assert.deepEqual(sent(mcpLog), sent(cliLog), "操作の要求は、パスも本文も鍵も同じ");
  assert.ok(mcpLog.every((e) => e.key === KEY));
  assert.deepEqual([order(cliLog).filter((o) => o === "me").length, order(mcpLog).filter((o) => o === "me").length], [want.cliMe ?? 0, want.me], "/me の回数");
  if (want.exit === undefined) await stillOpen(mcp);
  else await ends(mcp, want.exit);
  return { res, cliExit: direct.exit, cliLog, mcpLog };
}

// 待つ時間がほとんどなので、4 件ずつ並べて流す。受け口も設定も試験ごとに別
describe("CLI との一致", { concurrency: 4 }, () => {
// ---- operations.json ----

const READS = operationCases.filter((c) => c.request.op === "find" || c.request.op === "read");
/** 例ごとの受け口の応答と、MCP の /me の回数。 */
const EXAMPLES: Record<string, { me: number; ops: number; routes?: Partial<Record<Op, Route>> }> = {
  "find-one": { me: 2, ops: 1 },
  "find-empty": { me: 2, ops: 1, routes: { find: () => ({ body: { scene: [], extra: [] } }) } },
  "read-review": { me: 2, ops: 1 },
  "find-empty-scenes": { me: 0, ops: 0 },
  "read-denied": { me: 1, ops: 1, routes: { read: () => ({ body: row({ scope_id: "other-project" }) }) } },
  "read-not-found": { me: 1, ops: 1, routes: { read: () => ({ status: 404, body: { detail: "not found" } }) } },
  "find-timeout": { me: 1, ops: 1, routes: { find: () => "hang" } },
};

test("例: find・read の 7 件に、応答と回数の対応がそろっている", () => {
  assert.deepEqual(READS.map((c) => c.name).sort(), Object.keys(EXAMPLES).sort());
  assert.equal(operationCases.length, 20);
});

for (const c of READS) {
  test(`例: ${c.name}`, async (t) => {
    const want = EXAMPLES[c.name];
    assert.ok(want, "対応が無い");
    const r = await rig(t);
    Object.assign(r.svc.routes, want.routes);
    const at = performance.now();
    const { res, cliExit, mcpLog } = await same(t, r, c.request, { me: want.me });
    assert.equal(sent(mcpLog).length, want.ops);
    assert.equal(cliExit, c.exit);
    assert.equal(res.ok, c.response.ok);
    if (res.ok) assert.deepEqual([res.op, res.data], [c.response.op, c.response.data]);
    else assert.deepEqual(error(res), [c.response.error.code, c.response.error.retryable]);
    if (c.name === "find-timeout") assert.ok(performance.now() - at > 19_000, "どちらも 10 秒の期限まで待つ");
  });
}

test("例: save・report はツールが無いので -32602、HTTP 0 回", async (t) => {
  const r = await rig(t);
  const mcp = await connect(t, r.svc, r.w);
  const rest = operationCases.filter((c) => !READS.includes(c));
  assert.equal(rest.length, 13);
  for (const c of rest) {
    const m = await mcp.call(TOOLS[c.request.op], c.request.input);
    assert.deepEqual([m.error?.code, m.result], [-32602, undefined], c.name);
  }
  assert.deepEqual(r.svc.take(), []);
  await stillOpen(mcp);
});

// ---- 例に無い組 ----

test("一致: 重なる ID・100 件の上限・特殊文字の見出しと検索語も、同じ並びと同じ本文になる", async (t) => {
  const r = await rig(t);
  const special = "改行なし \"二重\" '単' \\ ` $X \t <b>&amp; 日本語 😀";
  const scene = Array.from({ length: 120 }, (_, i) => hit(`s${120 - i}`, i === 0 ? { headline: special, review_flag: "needs_review" } : {}));
  const extra = [hit("s1"), hit("e2", { scenes: [] }), hit("e1"), hit("e2")];
  r.svc.routes.find = () => ({ body: { scene, extra } });
  const query = `1 行目\n2 行目 ${special}\u2028終わり`;
  const { res, mcpLog } = await same(t, r, { op: "find", input: { scenes: ["test", "design"], query, extra: 50 } }, { me: 2 });
  assert.deepEqual(res.data.extra.map((h: { id: string }) => h.id), ["e2", "e1"]);
  assert.deepEqual(res.data.scene.map((h: { id: string }) => h.id), scene.slice(0, 98).map((h) => h.id));
  assert.deepEqual([res.data.truncated, res.data.scene[0].headline], [true, special]);
  assert.deepEqual(JSON.parse(sent(mcpLog)[0].body), { scenes: ["test", "design"], query, extra: 50 });
});

test("一致: 廃止・要確認・見出しなし・特殊文字の本文、global と team の記憶の read", async (t) => {
  const r = await rig(t);
  const content = "1 行目\r\n\"2\" '行' \\ ` $X\t<b>&\u2028😀\n";
  r.svc.routes.read = () => ({ body: row({ scope: "global", scope_id: null, content, headline: null, deprecated: true }) });
  const { res } = await same(t, r, READ, { me: 2 });
  assert.deepEqual([res.data.content, res.data.headline, res.data.deprecated, res.data.revision], [content, null, true, 2]);
  // team の read は、CLI も execute の中で /me を 1 回呼ぶ（MCP は前後と合わせて 3 回）
  r.svc.routes.read = () => ({ body: row({ scope: "team", scope_id: ME.team_id }) });
  const own = await same(t, r, READ, { me: 3, cliMe: 1 });
  assert.deepEqual([own.res.ok, order(own.mcpLog)], [true, ["me", "read", "me", "me"]]);
  r.svc.routes.read = () => ({ body: row({ scope: "team", scope_id: "synth-team-2" }) });
  const other = await same(t, r, READ, { me: 2, cliMe: 1 });
  assert.deepEqual([error(other.res), order(other.mcpLog)], [["DENIED", false], ["me", "read", "me"]]);
});

test("一致: 操作の失敗は、状態コード・切断・不正な応答のどれでも同じエラー。401・403 だけ接続を閉じる", async (t) => {
  const r = await rig(t);
  const cases: Array<[name: string, reply: Reply, find: string, read: string, exit?: number]> = [
    ["400", { status: 400 }, "INVALID_INPUT", "INVALID_INPUT"],
    ["401", { status: 401 }, "AUTH", "AUTH", 3],
    ["403", { status: 403 }, "DENIED", "DENIED", 3],
    ["404", { status: 404 }, "UNSUPPORTED", "NOT_FOUND"],
    ["409", { status: 409 }, "CONFLICT", "CONFLICT"],
    ["422", { status: 422 }, "INVALID_INPUT", "INVALID_INPUT"],
    ["429", { status: 429 }, "RATE_LIMITED", "RATE_LIMITED"],
    ["500", { status: 500 }, "UNAVAILABLE", "UNAVAILABLE"],
    ["503", { status: 503 }, "UNAVAILABLE", "UNAVAILABLE"],
    ["302", { status: 302, location: "/me" }, "INVALID_RESPONSE", "INVALID_RESPONSE"],
    ["切断", "drop", "UNAVAILABLE", "UNAVAILABLE"],
    ["不正な JSON", { body: "{" }, "INVALID_RESPONSE", "INVALID_RESPONSE"],
    ["項目の不足", { body: {} }, "INVALID_RESPONSE", "INVALID_RESPONSE"],
  ];
  for (const [name, reply, find, read, exit] of cases) {
    for (const [request, code] of [[FIND, find], [READ, read]] as const) {
      r.svc.routes[request.op as Op] = () => reply;
      const { res, mcpLog } = await same(t, r, request, { me: 1, exit });
      assert.deepEqual(error(res), [code, code === "UNAVAILABLE" || code === "RATE_LIMITED"], `${name} ${request.op}`);
      assert.deepEqual(order(mcpLog), ["me", request.op], "失敗の後に /me を足さない");
      r.svc.restore();
    }
  }
});

// ---- D1〜D6: 承認された差 ----

const ME_FAILURES: Array<[name: string, reply: Reply, code: string, retryable: boolean, exit?: number]> = [
  ["401", { status: 401 }, "AUTH", false, 3],
  ["403", { status: 403 }, "DENIED", false, 3],
  ["本人の違い", { body: { ...ME, user_id: "synth-other" } }, "DENIED", false, 3],
  ["404", { status: 404 }, "UNSUPPORTED", false],
  ["429", { status: 429 }, "RATE_LIMITED", true],
  ["500", { status: 500 }, "UNAVAILABLE", true],
  ["不正な JSON", { body: "{" }, "INVALID_RESPONSE", false],
];

for (const request of [FIND, READ]) {
  test(`D1: ${request.op} の前後の /me が失敗すると、CLI の成功に対して /me の側のコードになる`, async (t) => {
    const r = await rig(t);
    for (const when of ["前", "後"] as const) {
      for (const [name, reply, code, retryable, exit] of ME_FAILURES) {
        const label = `${when}の /me が ${name}`;
        const mcp = await connect(t, r.svc, r.w, request.op === "read" ? ["m1"] : []);
        r.svc.routes.me = (n) => (n === (when === "前" ? 1 : 2) ? reply : { body: ME });
        const direct = await cli(t, r.w, request);
        const cliLog = r.svc.take();
        assert.deepEqual([direct.exit, direct.res.ok, order(cliLog)], [0, true, [request.op]], label);
        const res = await call(mcp, request);
        const mcpLog = r.svc.take();
        assert.deepEqual(error(res), [code, retryable], label);
        // 前なら操作を送らない。後なら操作は届いている（read のアクセス数は増える）が、結果は出さない
        assert.deepEqual(order(mcpLog), when === "前" ? ["me"] : ["me", request.op, "me"], label);
        if (when === "後") assert.deepEqual(sent(mcpLog), sent(cliLog));
        const text = mcp.lines().at(-1)!;
        for (const s of [CONTENT, "接続先は端末の設定から決める"]) assert.ok(!text.includes(s), `${label}: 結果を出さない`);
        r.svc.restore();
        if (exit === undefined && request.op === "find") {
          // 捨てた find の ID は読めないまま
          assert.deepEqual(error(await call(mcp, READ)), ["DENIED", false], label);
          assert.deepEqual(r.svc.take(), []);
        }
        if (exit === undefined) await stillOpen(mcp); else await ends(mcp, exit);
      }
    }
  });
}

test("D1: 操作が失敗したら、後の /me が壊れていても CLI と同じエラーのまま", async (t) => {
  const r = await rig(t);
  for (const [request, status, code] of [[FIND, 404, "UNSUPPORTED"], [FIND, 429, "RATE_LIMITED"], [READ, 404, "NOT_FOUND"], [READ, 500, "UNAVAILABLE"]] as const) {
    for (const broken of [{ status: 401 }, { status: 500 }, { body: { ...ME, team_id: null } }]) {
      const mcp = await connect(t, r.svc, r.w, request.op === "read" ? ["m1"] : []);
      r.svc.routes[request.op as Op] = () => ({ status });
      r.svc.routes.me = (n) => (n === 1 ? { body: ME } : broken);
      const direct = await cli(t, r.w, request);
      const cliLog = r.svc.take();
      const res = await call(mcp, request);
      const mcpLog = r.svc.take();
      assert.deepEqual(res, direct.res);
      assert.equal(res.error!.code, code);
      assert.deepEqual([order(mcpLog), sent(mcpLog)], [["me", request.op], sent(cliLog)]);
      r.svc.restore();
      await stillOpen(mcp);
    }
  }
});

test("D2: 10 秒に前の /me も入るので、CLI なら間に合う応答が UNAVAILABLE になる", async (t) => {
  const r = await rig(t);
  const after = (ms: number, body: unknown) => new Promise<Reply>((ok) => { setTimeout(() => ok({ body }), ms).unref(); });
  const mcp = await connect(t, r.svc, r.w);
  r.svc.routes.me = () => after(5_000, ME);
  r.svc.routes.find = () => after(6_500, found("m1"));
  const direct = await cli(t, r.w, FIND);
  const cliLog = r.svc.take();
  assert.deepEqual([direct.exit, direct.res.ok], [0, true]);
  const at = performance.now();
  const res = await call(mcp, FIND);
  const ms = performance.now() - at;
  const mcpLog = r.svc.take();
  assert.deepEqual(error(res), ["UNAVAILABLE", true]);
  assert.ok(ms > 9_500 && ms < 11_400, `受け取りから 10 秒で切る: ${ms}`);
  assert.deepEqual([order(mcpLog), sent(mcpLog)], [["me", "find"], sent(cliLog)], "送り直さない");
  await stillOpen(mcp);
});

test("D3: 伏せ字の後に一部が残る検索語は、CLI は伏せて送り、MCP は FILTER_FAILED で送らない", async (t) => {
  const r = await rig(t);
  const request = { op: "find", input: { scenes: ["design"], query: OVERLAP_CASES[0].text } };
  const mcp = await connect(t, r.svc, r.w);
  const direct = await cli(t, r.w, request);
  const cliLog = r.svc.take();
  assert.deepEqual([direct.exit, order(cliLog)], [0, ["find"]]);
  assert.match(cliLog[0].body, /\[MASKED:/);
  const res = await call(mcp, request);
  assert.deepEqual(error(res), ["FILTER_FAILED", false]);
  assert.deepEqual(order(r.svc.take()), ["me"]);
  await stillOpen(mcp);
  // 伏せ切れる秘密なら、どちらも同じ伏せ字を送る
  const plain = await same(t, r, { op: "find", input: { scenes: ["design"], query: "接続 password=SYNTHpass0123 の件" } }, { me: 2 });
  assert.equal(JSON.parse(sent(plain.mcpLog)[0].body).query, "接続 [MASKED:password] の件");
});

test("D3: 残りを調べ切れない検索語（検査の予算の超過）も、CLI は送り、MCP は FILTER_FAILED", async (t) => {
  const r = await rig(t);
  // 検出の定義だけを合成の物に替えた、ソースの写し。生成物のハッシュは定義も見るので、写しの中で作り直す
  const root = tempDir(t);
  for (const file of [...buildHashFiles(".."), ".claude/hooks/sensitive-filter.sh"]) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join("..", file), join(root, file));
  }
  writeFileSync(join(root, ".claude/hooks/sensitive-patterns.json"), JSON.stringify({ v: 1, patterns: [{ name: "synthetic", regex: "z+" }] }));
  await rebuild(t, root);
  const dist = (name: string) => join(root, "packages/dist", name);
  const mcp = await connect(t, r.svc, r.w, [], { file: dist("mcp.mjs") });
  for (const [length, code] of [[20, "OK"], [200, "FILTER_FAILED"]] as const) {
    const request = { op: "find", input: { scenes: ["design"], query: "z".repeat(length) } };
    const direct = await cli(t, r.w, request, dist("cli.mjs"));
    const cliLog = r.svc.take();
    assert.equal(direct.exit, 0, JSON.stringify(direct.res));
    assert.equal(JSON.parse(cliLog[0].body).query, "[MASKED:synthetic]");
    const res = await call(mcp, request);
    const mcpLog = r.svc.take();
    if (code === "OK") {
      assert.deepEqual([res, sent(mcpLog)], [direct.res, cliLog], "対照: 予算の中なら同じ");
    } else {
      assert.deepEqual([error(res), order(mcpLog)], [[code, false], ["me"]]);
    }
  }
  await stillOpen(mcp);
});

test("D4: 1 MiB を超える正常な応答と 4 MiB ちょうどは一致し、4 MiB + 1 バイトは MCP だけ INVALID_RESPONSE", async (t) => {
  const r = await rig(t);
  const all = Array.from({ length: 2_000 }, (_, i) => hit(String(i).padStart(128, "x"), {
    headline: "😀".repeat(80), review_flag: "needs_review", scenes: ["design", "build", "test", "review", "release", "investigate", "operate"],
  }));
  const big = JSON.stringify({ scene: all, extra: [] });
  assert.ok(Buffer.byteLength(big) > MIB && Buffer.byteLength(big) < 4 * MIB);
  const pad = (body: unknown, bytes: number) => { const s = JSON.stringify(body); return s + " ".repeat(bytes - Buffer.byteLength(s)); };
  r.svc.routes.find = () => ({ body: big });
  const res = (await same(t, r, FIND, { me: 2 })).res;
  assert.deepEqual([res.data.scene.length, res.data.truncated], [100, true]);

  for (const [request, body] of [[FIND, found("m1")], [READ, row()]] as const) {
    r.svc.routes[request.op as Op] = () => ({ body: pad(body, 4 * MIB) });
    assert.equal((await same(t, r, request, { me: 2 })).res.ok, true);
    r.svc.routes[request.op as Op] = () => ({ body: pad(body, 4 * MIB + 1) });
    const mcp = await connect(t, r.svc, r.w, request.op === "read" ? ["m1"] : []);
    assert.equal((await cli(t, r.w, request)).exit, 0);
    const cliLog = r.svc.take();
    assert.deepEqual(error(await call(mcp, request)), ["INVALID_RESPONSE", false]);
    const mcpLog = r.svc.take();
    assert.deepEqual([order(mcpLog), sent(mcpLog)], [["me", request.op], sent(cliLog)]);
    r.svc.restore();
    // /me の応答も対象
    r.svc.routes.me = () => ({ body: pad(ME, 4 * MIB + 1) });
    assert.deepEqual(error(await call(mcp, request)), ["INVALID_RESPONSE", false]);
    assert.deepEqual(order(r.svc.take()), ["me"]);
    r.svc.restore();
    await stillOpen(mcp);
  }
});

test("D6: CLI はどの ID も読め、MCP は返していない ID を DENIED にして送らない", async (t) => {
  const r = await rig(t);
  const mcp = await connect(t, r.svc, r.w, ["m2"]);
  assert.equal((await cli(t, r.w, READ)).exit, 0);
  assert.deepEqual(r.svc.take().map((e) => e.line), ["GET /memory/m1"]);
  assert.deepEqual(error(await call(mcp, READ)), ["DENIED", false]);
  assert.deepEqual(r.svc.take(), []);
  // 返した後なら同じ結果になる
  assert.equal((await call(mcp, FIND)).ok, true);
  assert.deepEqual(await call(mcp, READ), (await cli(t, r.w, READ)).res);
  await stillOpen(mcp);
});

test("D6: .isac.yaml が無いとき、CLI は default_project を使い、MCP は起動せず終了 2", async (t) => {
  const r = await rig(t);
  writeFileSync(join(r.w.home, ".isac/config.yaml"), `memory_service_url: ${r.svc.url}\nmemory_api_key: ${KEY}\ndefault_project: demo\n`);
  rmSync(join(r.w.project, ".isac.yaml"));
  for (let dir = r.w.project; dir !== dirname(dir); dir = dirname(dir)) assert.ok(!existsSync(join(dir, ".isac.yaml")), "前提: 親にも無い");
  assert.equal((await cli(t, r.w, FIND)).exit, 0);
  assert.deepEqual(order(r.svc.take()), ["find"]);
  const mcp = startMcp(t, r.w);
  await ends(mcp, 2);
  assert.deepEqual([mcp.bytes(), mcp.stderr(), r.svc.take()], [0, "isac mcp start CONFIG\n", []]);
});
});

/** ソースの写しの packages/ で、その中身に合う生成物を作る。依存は元の node_modules をリンクで使う。 */
async function rebuild(t: TestContext, root: string) {
  symlinkSync(resolve("node_modules"), join(root, "packages/node_modules"));
  const child = spawn(process.execPath, ["scripts/build.mjs"], { cwd: join(root, "packages"), env: { HOME: root, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "ignore", "pipe"] });
  cleanup(t, () => { child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  const code = await within(new Promise<number | null>((ok, ng) => { child.on("error", ng); child.on("close", ok); }), "ビルド", 60_000);
  assert.equal(code, 0, stderr);
}

// ---- 試験の道具の後始末。process.kill を差し替えるので、並べずに流す ----

test("後始末: 正常に終わった CLI の番号には、使い回されていても何も送らない", async (t) => {
  const r = await rig(t);
  const ctx = heldContext(t);
  const { exit, pid } = await cli(ctx.t, r.w, FIND);
  assert.equal(exit, 0);
  const sent = pretendReused(t, pid);
  await ctx.run();
  assert.deepEqual(sent, []);
});

// ---- 数で差が出るもの。37 個の子が他の試験の期限を遅らせないよう、最後に 1 件だけで流す ----

test("D5: 同時の 37 件は、CLI は全部成功し、MCP は 37 件目を送らずに RATE_LIMITED", async (t) => {
  const r = await rig(t);
  const N = 37;
  const mcp = await connect(t, r.svc, r.w, ["m1"]);
  const all = latch();
  r.svc.routes.read = async () => { await all.opened; return { body: row() }; };
  const direct = Array.from({ length: N }, () => cli(t, r.w, READ));
  await until(() => r.svc.count("read") === N, "CLI の 37 件が同時に通信中", 9_000);
  all.open();
  const results = await Promise.all(direct);
  assert.deepEqual(results.map((x) => x.exit), Array(N).fill(0));
  r.svc.take();

  const held = latch();
  r.svc.routes.read = async () => { await held.opened; return { body: row() }; };
  const ids = Array.from({ length: N }, () => mcp.sendCall("memory_read", READ.input));
  const last = v1Of(await mcp.response(ids[N - 1])) as V1;
  assert.deepEqual(error(last), ["RATE_LIMITED", true]);
  await until(() => r.svc.count("read") === 4, "動くのは 4 件");
  assert.equal(ids.filter((id) => mcp.answered(id)).length, 1, "ほかの 36 件は待っている");
  held.open();
  for (const id of ids.slice(0, -1)) assert.deepEqual(v1Of(await mcp.response(id)), results[0].res);
  assert.deepEqual([r.svc.count("read"), r.svc.count("me")], [36, 72], "断った 1 件は送らない");
  assert.equal((await call(mcp, READ)).ok, true, "枠は空いている");
  await stillOpen(mcp);
});
