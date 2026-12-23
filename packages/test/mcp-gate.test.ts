// SDK と標準入出力の間の関門（gate.ts）。段階・応答の順番書き・ID の確定・終了を、送信の完了を試験が決める偽の wire で確かめる。
// 1 本目は前提（U7）の確認: 読まれない標準出力でも時計が動き、write のコールバックは渡し終えるまで来ない。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { Writable } from "node:stream";
import { resolve } from "node:path";
import type { JSONRPCMessage, RequestId, Transport } from "@modelcontextprotocol/server";
import { fsReader } from "../cli/src/io";
import { createMask } from "../runtime/src/mask";
import { loadLocal } from "../mcp-server/src/connection";
import { ackWritable, ConnectionGate, type CloseReason, type Phase } from "../mcp-server/src/gate";
import { Limiter } from "../mcp-server/src/limiter";
import { PresentedIds } from "../mcp-server/src/presented";
import { createMcpServer } from "../mcp-server/src/server";
import {
  cleanEnv, codeOf, FIND, INITIALIZE, latch, ME, memoryService, openPipe, OTHER, row, tempDir, until, within, world, type Message,
} from "./fixtures/mcp-client";

// ---- 前提（U7） ----

const MIB = 1_048_576;
/** 1 MiB を 1 回で書き、書き終わりと 50 ms ごとの時計を標準エラーに出す。 */
const WRITER = `
  let ticks = 0;
  setInterval(() => process.stderr.write("tick " + ++ticks + "\\n"), 50);
  const ret = process.stdout.write(Buffer.alloc(${MIB}, 97), () => { process.stderr.write("written\\n"); setTimeout(() => process.exit(0), 100); });
  process.stderr.write("returned " + ret + "\\n");
`;

for (const kind of ["socket", "pipe"] as const) {
  test(`前提（U7）: 読まれない標準出力（${kind}）に 1 MiB を書いても時計が動き、コールバックは読み始めるまで来ない`, async (t: TestContext) => {
    const home = tempDir(t);
    // socket は Node の親が渡す組、pipe は本物のパイプ（ほかの言語で書かれたホスト）
    const pipe = kind === "pipe" ? openPipe(t, home) : null;
    const child = spawn(process.execPath, ["-e", WRITER], { cwd: home, env: cleanEnv(home), stdio: ["ignore", pipe ? pipe.writeFd : "pipe", "pipe"] });
    t.after(() => { child.kill("SIGKILL"); });
    if (pipe) closeSync(pipe.writeFd);
    let log = "";
    child.stderr!.setEncoding("utf8").on("data", (s: string) => { log += s; });
    const exited = new Promise<number | null>((ok) => child.on("close", (code) => ok(code)));
    const ticks = () => log.split("\n").filter((l) => l.startsWith("tick")).length;

    await within(new Promise<void>((ok) => child.stderr!.on("data", () => { if (ticks() >= 20) ok(); })), "読まない間の時計", 20_000);
    assert.match(log, /^returned false$/m);
    assert.doesNotMatch(log, /written/, "読む前に書き終わりを知らせない");
    t.diagnostic(`Node ${process.version} ${kind}: 読まない間の時計 ${ticks()} 回、コールバック 0 回`);

    const stdout = pipe ? pipe.read() : child.stdout!;
    let bytes = 0;
    stdout.on("data", (c: Buffer) => { bytes += c.length; });
    assert.equal(await within(exited, "読み始めた後の終了", 20_000), 0);
    assert.equal(bytes, MIB);
    assert.match(log, /^written$/m);
  });
}

// ---- ackWritable ----

/** write のコールバックを試験が呼ぶ出力。 */
function heldOutput() {
  const callbacks: Array<(e?: Error | null) => void> = [];
  const written: string[] = [];
  const out = new Writable({ highWaterMark: 1 << 20, write(c: Buffer, _e, cb) { written.push(c.toString()); callbacks.push(cb); } });
  return { out, callbacks, written };
}
const turn = () => new Promise<void>((ok) => { setImmediate(ok); });

test("ackWritable: write はいつも false を返し、元の出力が扱い終えるまで drain しない", async () => {
  const h = heldOutput();
  const ack = ackWritable(h.out);
  let drained = 0;
  ack.on("drain", () => { drained++; });
  assert.equal(ack.write("a"), false);
  await turn();
  assert.deepEqual([h.written, drained], [["a"], 0]);
  h.callbacks[0]();
  await turn();
  assert.equal(drained, 1);
  assert.equal(ack.write("次"), false, "空いた後も false");
});

test("ackWritable: 元の出力の失敗は、書いている間でも何も書いていない間でも error で伝わる", async () => {
  for (const writing of [true, false]) {
    const h = heldOutput();
    const ack = ackWritable(h.out);
    const errors: Error[] = [];
    let drained = 0;
    ack.on("error", (e) => errors.push(e)).on("drain", () => { drained++; });
    const boom = new Error("EPIPE");
    if (writing) { ack.write("a"); h.callbacks[0](boom); } else h.out.destroy(boom);
    await turn();
    assert.deepEqual([errors, drained], [[boom], 0], `writing=${writing}`);
  }
});

// ---- gate だけ ----

type Sent = { message: Message; ok: () => void; fail: () => void };
/** 送信の完了と失敗を試験が決める wire。auto なら、すぐに成功する。 */
function fakeWire(auto: boolean) {
  const sends: Sent[] = [];
  const state = { auto, closes: 0 };
  const wire: Transport = {
    start: async () => {},
    send: (message) => new Promise<void>((ok, ng) => {
      sends.push({ message: message as Message, ok, fail: () => ng(new Error("EPIPE")) });
      if (state.auto) ok();
    }),
    close: async () => { if (state.closes++ === 0) wire.onclose?.(); },
  };
  const receive = (m: object) => wire.onmessage?.({ jsonrpc: "2.0", ...m } as JSONRPCMessage);
  /** 送った応答の要求の ID。 */
  const ids = () => sends.map((s) => s.message.id);
  return { wire, sends, state, receive, ids };
}

/** closed が解決したかを、待たずに見られるようにする。 */
function watch(gate: ConnectionGate) {
  const w: { reason: CloseReason | null } = { reason: null };
  void gate.closed.then((r) => { w.reason = r; });
  return w;
}

/** SDK の代わりに、届いた物を記録するだけの gate。 */
async function bare(auto = true) {
  const f = fakeWire(auto);
  const presented = new PresentedIds();
  const gate = new ConnectionGate({ wire: f.wire, presented, stallMs: 10_000, finalMs: 1_000 });
  const got: Message[] = [];
  const events: string[] = [];
  gate.onmessage = (m) => { got.push(m as Message); };
  gate.onclose = () => { events.push("onclose"); };
  await gate.start();
  const done = watch(gate);
  const reply = (id: RequestId, result = {}) => { void gate.send({ jsonrpc: "2.0", id, result }); };
  const fail = (id: RequestId) => { void gate.send({ jsonrpc: "2.0", id, error: { code: -32602, message: "x" } }); };
  const reach = async (phase: Phase) => {
    if (phase === "new") return;
    f.receive({ id: "init", method: "initialize", params: INITIALIZE });
    if (phase === "initializing") return;
    const { auto: was } = f.state;
    f.state.auto = true;
    reply("init");
    await turn();
    f.state.auto = was;
    if (phase === "waiting") return;
    f.receive({ method: "notifications/initialized" });
    if (phase === "closing") {
      // cause の応答を待っている間が closing
      f.receive({ id: "cause", method: "tools/call", params: {} });
      gate.terminate("principal", "cause");
    }
  };
  /** ready まで進め、記録を区切る。 */
  const ready = async () => { await reach("ready"); got.length = 0; f.sends.length = 0; };
  const show = (req: RequestId, ids: string[]) => { presented.hold(req, ids); };
  return { ...f, gate, presented, got, events, done, reply, fail, reach, ready, show };
}
const REFUSED = -32600;

test("段階: 表の全部の組", async () => {
  const phases: Phase[] = ["new", "initializing", "waiting", "ready", "closing"];
  // forward は SDK に渡す、refuse は -32600、drop は応答なし
  const table: Record<string, [params: object | undefined, isRequest: boolean, ...string[]]> = {
    "tools/list": [undefined, true, "refuse", "refuse", "refuse", "forward", "drop"],
    "tools/call": [{ name: "memory_find" }, true, "refuse", "refuse", "refuse", "forward", "drop"],
    initialize: [INITIALIZE, true, "forward", "refuse", "refuse", "refuse", "drop"],
    ping: [undefined, true, "forward", "forward", "forward", "forward", "drop"],
    "server/discover": [undefined, true, "forward", "forward", "forward", "forward", "drop"],
    "notifications/initialized": [undefined, false, "drop", "drop", "forward", "forward", "drop"],
  };
  for (const [method, [params, isRequest, ...expected]] of Object.entries(table)) {
    for (const [i, phase] of phases.entries()) {
      const b = await bare();
      await b.reach(phase);
      assert.equal(b.gate.phase, phase, `${method} の前の段階`);
      b.got.length = b.sends.length = 0;
      b.receive({ ...(isRequest ? { id: "x" } : {}), method, params });
      await turn();
      const what = `${phase} の ${method}`;
      assert.deepEqual(b.got.map((m) => (m as { method?: string }).method), expected[i] === "forward" ? [method] : [], what);
      assert.deepEqual(b.sends.map((s) => [s.message.id, s.message.error?.code]), expected[i] === "refuse" ? [["x", REFUSED]] : [], what);
      const after = method === "initialize" && phase === "new" ? "initializing" : method === "notifications/initialized" && phase === "waiting" ? "ready" : phase;
      assert.equal(b.gate.phase, after, `${what} の後の段階`);
      if (phase !== "closing") assert.equal(b.gate.closeSignal.aborted, false, what);
    }
  }
});

test("段階: waiting・new へは、応答を渡された時ではなく書き始めた時に進む", async () => {
  for (const ok of [true, false]) {
    const b = await bare(false);
    b.receive({ id: "p", method: "ping" });
    b.receive({ id: "init", method: "initialize", params: INITIALIZE });
    b.reply("p");
    if (ok) b.reply("init"); else b.fail("init");
    await turn();
    assert.deepEqual([b.gate.phase, b.ids()], ["initializing", ["p"]]);
    b.sends[0].ok();
    await turn();
    assert.deepEqual([b.gate.phase, b.ids()], [ok ? "waiting" : "new", ["p", "init"]]);
  }
});

test("取り消し: initialize の ID を指すものは initializing の間だけ無視し、型だけ違う ID は SDK に渡す", async () => {
  const b = await bare();
  b.receive({ id: 1, method: "initialize", params: INITIALIZE });
  b.receive({ method: "notifications/cancelled", params: { requestId: 1 } });
  b.receive({ method: "notifications/cancelled", params: { requestId: "1" } });
  assert.deepEqual(b.got.map((m) => (m as any).params.requestId), [undefined, "1"]);
  b.reply(1);
  await turn();
  assert.deepEqual([b.ids(), b.gate.phase], [[1], "waiting"]);
  // 進んだ後は忘れる
  b.receive({ method: "notifications/cancelled", params: { requestId: 1 } });
  assert.equal(b.got.length, 3);
});

test("応答は 1 件ずつ、渡された順に書く", async () => {
  const b = await bare(false);
  await b.ready();
  for (const id of ["a", "b", "c"]) b.receive({ id, method: "tools/call" });
  for (const id of ["b", "a", "c"]) b.reply(id);
  await turn();
  assert.deepEqual(b.ids(), ["b"]);
  b.sends[0].ok();
  await turn();
  assert.deepEqual(b.ids(), ["b", "a"]);
  b.sends[1].ok();
  await turn();
  assert.deepEqual(b.ids(), ["b", "a", "c"]);
});

test("取り消し: 書き始める前なら書かずに discard、書き始めた後なら書き終えて commit", async () => {
  const b = await bare(false);
  await b.ready();
  for (const id of ["a", "b", "c"]) {
    b.receive({ id, method: "tools/call" });
    b.show(id, [`m-${id}`]);
    b.reply(id);
  }
  const queued = b.gate.send({ jsonrpc: "2.0", id: "later", result: {} }); // 受けていない要求への応答は捨てる
  await turn();
  assert.deepEqual(b.ids(), ["a"]);
  assert.deepEqual([b.presented.known("m-a"), b.presented.known("m-b")], [true, false], "書き始めた分だけが待てる");
  for (const id of ["a", "b"]) b.receive({ method: "notifications/cancelled", params: { requestId: id } });
  await within(queued, "捨てた応答の send も終わる");
  b.sends[0].ok();
  await turn();
  assert.deepEqual(b.ids(), ["a", "c"], "b は書かない");
  b.sends[1].ok();
  await turn();
  const never = new AbortController().signal;
  assert.deepEqual(await Promise.all(["m-a", "m-b", "m-c"].map((id) => b.presented.allows(id, never))), [true, false, true]);
  // 取り消した要求の応答が後から来ても書かない
  b.receive({ id: "d", method: "tools/call" });
  b.receive({ method: "notifications/cancelled", params: { requestId: "d" } });
  b.reply("d");
  await turn();
  assert.deepEqual(b.ids(), ["a", "c"]);
  assert.equal(b.done.reason, null);
});

test("エラーの応答では ID を確定しない", async () => {
  const b = await bare();
  await b.ready();
  b.receive({ id: "a", method: "tools/call" });
  b.show("a", ["m"]);
  b.fail("a");
  await turn();
  assert.equal(b.presented.known("m"), false);
});

test("送信の失敗: discard し、待ち行列を出さずに output で閉じる", async () => {
  const b = await bare(false);
  await b.ready();
  for (const id of ["a", "b"]) { b.receive({ id, method: "tools/call" }); b.show(id, [`m-${id}`]); b.reply(id); }
  const waiting = b.presented.allows("m-a", new AbortController().signal);
  b.sends[0].fail();
  assert.equal(await within(b.gate.closed, "closed"), "output");
  assert.equal(await within(waiting, "書き込み待ち"), false);
  assert.deepEqual([b.ids(), b.state.closes, b.events], [["a"], 1, ["onclose"]]);
});

test("処理中の要求と同じ ID の要求は input で閉じる。型が違う ID と、書き終えた ID は閉じない", async () => {
  const b = await bare(false);
  await b.ready();
  b.receive({ id: 1, method: "tools/call" });
  b.receive({ id: "1", method: "tools/call" });
  b.reply(1);
  await turn();
  b.sends[0].ok();
  await turn();
  b.receive({ id: 1, method: "tools/call" });
  assert.equal(b.gate.phase, "ready");
  b.receive({ id: "1", method: "ping" });
  assert.equal(await within(b.gate.closed, "closed"), "input");
  assert.equal(b.got.length, 3, "重なった要求は渡さない");
  assert.deepEqual(b.ids(), [1]);
});

test("wire が閉じた: 先に理由が無ければ input、あればその理由", async () => {
  const a = await bare();
  await a.ready();
  await a.wire.close();
  assert.equal(await within(a.gate.closed, "closed"), "input");
  const b = await bare();
  await b.ready();
  b.gate.terminate("host", null);
  b.gate.terminate("principal", null);
  assert.equal(await within(b.gate.closed, "closed"), "host");
  assert.deepEqual([b.state.closes, b.events], [1, ["onclose"]]);
});

test("終了: 同期で closing にし、ID を捨て、信号を立てる。後の要求は捨てる", async () => {
  const b = await bare(false);
  await b.ready();
  b.receive({ id: "a", method: "tools/call" });
  b.receive({ id: "q", method: "tools/call" });
  b.show("q", ["m"]);
  b.presented.writing("q");
  b.presented.commit("q");
  assert.ok(b.presented.known("m"));
  b.gate.terminate("principal", "a");
  assert.deepEqual([b.gate.phase, b.gate.closeSignal.aborted, b.presented.known("m")], ["closing", true, false]);
  b.got.length = 0;
  b.receive({ id: "n", method: "tools/call" });
  b.reply("q");
  b.reply("a");
  await turn();
  assert.deepEqual([b.ids(), b.got.length], [["a"], 0]);
  assert.equal(b.done.reason, null, "書き終えるまで閉じない");
  b.sends[0].ok();
  assert.equal(await within(b.gate.closed, "closed"), "principal");
});

/** 時計を差し替え、A が原因で終わる直前（D の応答を書いている途中）にする。 */
async function closingBehindD(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const b = await bare(false);
  await b.ready();
  for (const id of ["a", "d", "e"]) b.receive({ id, method: "tools/call" });
  b.reply("d");
  b.reply("e");
  await turn();
  b.gate.terminate("principal", "a");
  b.reply("a");
  await turn();
  assert.deepEqual(b.ids(), ["d"]);
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await turn(); };
  return { ...b, tick };
}

test("終了: 別の応答の書き込みが止まったままなら、terminate から 1 秒で閉じる", async (t) => {
  const b = await closingBehindD(t);
  await b.tick(999);
  assert.equal(b.done.reason, null);
  await b.tick(1);
  assert.deepEqual([b.done.reason, b.ids()], ["principal", ["d"]]);
});

test("終了: 別の応答が 300 ms 後に書き終われば、原因の応答を出してすぐ閉じる。1 秒は延びない", async (t) => {
  for (const finish of [true, false]) {
    await t.test(finish ? "書き終える" : "原因の応答が終わらない", async (tt) => {
      const b = await closingBehindD(tt);
      await b.tick(300);
      b.sends[0].ok();
      await turn();
      assert.deepEqual(b.ids(), ["d", "a"], "待ち行列にあった e は出ない");
      if (finish) { b.sends[1].ok(); await turn(); } else {
        await b.tick(699);
        assert.equal(b.done.reason, null);
        await b.tick(1);
      }
      assert.equal(b.done.reason, "principal");
    });
  }
});

test("終了: 原因の応答の失敗、原因の取り消し、stdin の終わりなら、すぐに閉じる。理由は変わらない", async () => {
  const cases: Record<string, (b: Awaited<ReturnType<typeof bare>>) => void> = {
    "送信の失敗": (b) => { b.reply("a"); b.sends[0].fail(); },
    "取り消し": (b) => { b.receive({ method: "notifications/cancelled", params: { requestId: "a" } }); },
    "stdin の終わり": (b) => { b.gate.terminate("host", null); void b.wire.close(); },
  };
  for (const [name, act] of Object.entries(cases)) {
    const b = await bare(false);
    await b.ready();
    for (const id of ["a", "b"]) b.receive({ id, method: "tools/call" });
    b.gate.terminate("auth", "a");
    b.receive({ method: "notifications/cancelled", params: { requestId: "b" } });
    await turn();
    assert.equal(b.done.reason, null, `${name}: 原因でない要求の取り消しでは変わらない`);
    act(b);
    await turn();
    assert.equal(b.done.reason, "auth", name);
  }
});

test("終了: 原因の要求が取り消し済みなら、応答を待たずにすぐ閉じる", async () => {
  const b = await bare(false);
  await b.ready();
  b.receive({ id: "a", method: "tools/call" });
  b.receive({ method: "notifications/cancelled", params: { requestId: "a" } });
  b.gate.terminate("principal", "a");
  await turn();
  assert.deepEqual([b.done.reason, b.gate.closeSignal.aborted, b.ids()], ["principal", true, []]);
});

test("停滞: 普通の応答が 10 秒書き終わらなければ stalled。書き終えた分の時計は残らない", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const b = await bare(false);
  await b.ready();
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await turn(); };
  for (const id of ["a", "b"]) { b.receive({ id, method: "tools/call" }); b.reply(id); }
  await tick(9_999);
  b.sends[0].ok();
  await turn();
  await tick(9_999);
  assert.equal(b.done.reason, null, "1 件ごとに数える");
  await tick(1);
  assert.deepEqual([b.done.reason, b.ids()], ["stalled", ["a", "b"]]);
});

// ---- 本物の SDK とツールをつなぐ ----

async function full(t: TestContext) {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  const f = fakeWire(true);
  const presented = new PresentedIds();
  const gate = new ConnectionGate({ wire: f.wire, presented, stallMs: 10_000, finalMs: 1_000 });
  const reports: Array<{ line: string; at: number }> = [];
  const server = createMcpServer(gate, {
    fixed: { config: loadLocal(w.env, w.project, fsReader), projectDir: w.project, principal: { userId: ME.user_id, teamId: ME.team_id, sharedAdmin: false } },
    presented, limiter: new Limiter({ running: 4, waiting: 32 }), mask: createMask(resolve("../.claude/hooks/sensitive-patterns.json")),
    env: w.env, fs: fsReader, now: Date.now, fetch: globalThis.fetch,
  }, (op, code) => { reports.push({ line: `${op} ${code}`, at: performance.now() }); });
  await server.connect(gate);
  t.after(() => { gate.terminate("host", null); });
  const answer = (id: RequestId) => f.sends.find((s) => s.message.id === id)?.message;
  const answered = async (id: RequestId) => { await until(() => answer(id) !== undefined, `応答 ${id}`); return answer(id)!; };
  const call = (id: RequestId, name: string, args: object) => f.receive({ id, method: "tools/call", params: { name, arguments: args } });
  const handshake = async () => {
    f.receive({ id: "init", method: "initialize", params: INITIALIZE });
    assert.equal((await answered("init")).result?.protocolVersion, "2025-11-25");
    f.receive({ method: "notifications/initialized" });
    await turn();
  };
  return { ...f, svc, w, gate, presented, reports, answer, answered, call, handshake, done: watch(gate) };
}

test("SDK: 不正な initialize のエラーの後の正しい initialize は成功する", async (t) => {
  const r = await full(t);
  r.receive({ id: "bad", method: "initialize", params: {} });
  assert.ok((await r.answered("bad")).error);
  assert.equal(r.gate.phase, "new");
  await r.handshake();
  assert.equal(r.gate.phase, "ready");
});

test("SDK: 応答の前に同じ ID の取り消しが来ても、initialize に応答して先へ進む", async (t) => {
  for (const params of [INITIALIZE, {}]) {
    const r = await full(t);
    r.receive({ id: 1, method: "initialize", params });
    r.receive({ method: "notifications/cancelled", params: { requestId: 1 } });
    r.receive({ method: "notifications/cancelled", params: { requestId: "1" } });
    const first = await r.answered(1);
    if (params === INITIALIZE) {
      assert.ok(first.result);
      assert.equal(r.gate.phase, "waiting");
      r.receive({ method: "notifications/initialized" });
    } else {
      assert.ok(first.error);
      assert.equal(r.gate.phase, "new");
      await r.handshake();
    }
    r.receive({ id: 2, method: "tools/list" });
    assert.equal((await r.answered(2)).result?.tools?.length, 2);
  }
});

test("SDK: ready の後の initialize は断り、確定した ID はそのまま読める", async (t) => {
  const r = await full(t);
  await r.handshake();
  r.call(1, "memory_find", FIND);
  assert.equal(codeOf(await r.answered(1)), "OK");
  r.receive({ id: 2, method: "initialize", params: { ...INITIALIZE, protocolVersion: "2024-11-05" } });
  assert.equal((await r.answered(2)).error?.code, REFUSED);
  r.call(3, "memory_read", { id: "synth-m1" });
  assert.equal(codeOf(await r.answered(3)), "OK");
});

test("find の応答を書いている間の read は書き終わりを待つ。失敗したら output で閉じ、何も出さない", async (t) => {
  for (const succeeds of [true, false]) {
    const r = await full(t);
    await r.handshake();
    r.state.auto = false;
    r.call("f", "memory_find", FIND);
    await r.answered("f");
    r.svc.reset();
    r.sends.length = 1 + r.sends.findIndex((s) => s.message.id === "f");
    const sent = r.sends.length;
    r.call("r", "memory_read", { id: "synth-m1" });
    r.receive({ id: "p", method: "ping" });
    await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([r.svc.count().read, r.sends.length], [0, sent], "書き終わりを待つ");
    r.state.auto = true;
    if (succeeds) {
      r.sends[sent - 1].ok();
      assert.equal(codeOf(await r.answered("r")), "OK");
      assert.equal(r.svc.count().read, 1);
    } else {
      r.sends[sent - 1].fail();
      assert.equal(await within(r.gate.closed, "closed"), "output");
      await new Promise((ok) => setTimeout(ok, 50));
      assert.deepEqual([r.svc.count(), r.sends.length], [{ me: 0, find: 0, read: 0 }, sent]);
    }
  }
});

for (const kind of ["前の /me", "team の read の内部の /me"] as const) {
  test(`本人の変化（${kind}）: 原因の応答だけを出し、通信中・枠待ち・待ち行列の要求は止める`, async (t) => {
    const r = await full(t);
    await r.handshake();
    r.call("show", "memory_find", FIND);
    await r.answered("show");
    // X の応答を書いている間に、D の応答を待ち行列に置く
    r.state.auto = false;
    r.receive({ id: "x", method: "ping" });
    await r.answered("x");
    r.call("d", "memory_find", FIND);
    await until(() => r.reports.length === 2, "D の処理が終わる");
    const sent = r.sends.length;
    r.svc.reset();

    // A が違いを見つける直前で止め、B の 3 件を通信中、C を枠待ちにする
    const found = latch();
    const team = kind !== "前の /me";
    const at = team ? 2 : 1;
    r.svc.routes.me = async (n) => { if (n === at) { await found.opened; return { body: OTHER }; } return { body: ME }; };
    r.svc.routes.read = () => ({ body: row({ scope: "team", scope_id: OTHER.team_id }) });
    r.svc.routes.find = () => "hang";
    if (team) r.call("a", "memory_read", { id: "synth-m1" }); else r.call("a", "memory_find", FIND);
    await until(() => r.svc.count().me === at, "A が /me を待つ");
    for (const id of ["b1", "b2", "b3"]) r.call(id, "memory_find", FIND);
    await until(() => r.svc.count().find === 3, "B が通信中");
    r.call("c", "memory_find", FIND);
    await turn();
    const before = r.svc.count();
    assert.equal(before.me, at + 3, "C は枠を待つ");

    let stoppedAt = 0;
    r.gate.closeSignal.addEventListener("abort", () => { stoppedAt = performance.now(); });
    found.open();
    await until(() => r.reports.length === 7, "全部の処理が終わる");
    for (const p of r.reports.slice(2)) assert.ok(p.at - stoppedAt < 100, `100 ms 以内に止まる: ${p.line} ${p.at - stoppedAt}`);
    assert.deepEqual(r.svc.count(), before, "C は通信しない");
    assert.equal(r.presented.known("synth-m1"), false);
    assert.equal(r.sends.length, sent, "X を書いている間は出さない");
    r.sends[sent - 1].ok();
    assert.equal(codeOf(await r.answered("a")), "DENIED");
    r.sends[sent].ok();
    assert.equal(await within(r.gate.closed, "closed"), "principal");
    assert.equal(r.sends.length, sent + 1, "A の応答だけ");
  });
}

test("2 つの要求が同時に違いを見つけたら、最初の 1 件の応答だけを出す", async (t) => {
  const r = await full(t);
  await r.handshake();
  const found = latch();
  r.svc.routes.me = async () => { await found.opened; return { body: OTHER }; };
  const sent = r.sends.length;
  for (const id of ["a", "b"]) r.call(id, "memory_find", FIND);
  await until(() => r.svc.count().me === 2, "両方が /me を待つ");
  found.open();
  assert.equal(await within(r.gate.closed, "closed"), "principal");
  await until(() => r.reports.length === 2, "両方の処理が終わる");
  await turn();
  assert.equal(r.sends.length, sent + 1);
  assert.equal(codeOf(r.sends[sent].message), "DENIED");
  assert.equal(r.svc.count().find, 0);
});

test("原因の要求が取り消し済みでも、違いを見つけたらほかの要求を止めて閉じる", async (t) => {
  const r = await full(t);
  await r.handshake();
  // 取り消した要求の通信は止まるので、違いは残った要求が見つける。取り消し済みの要求の ID では待たない
  r.svc.routes.find = () => "hang";
  r.call("b", "memory_find", FIND);
  await until(() => r.svc.count().find === 1, "B が通信中");
  const sent = r.sends.length;
  r.call("a", "memory_find", FIND);
  r.receive({ method: "notifications/cancelled", params: { requestId: "a" } });
  r.gate.terminate("principal", "a");
  assert.equal(await within(r.gate.closed, "すぐ閉じる", 500), "principal");
  await until(() => r.reports.length === 2, "B も止まる");
  assert.equal(r.sends.length, sent);
});
