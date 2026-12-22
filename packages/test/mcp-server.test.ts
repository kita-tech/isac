// dist/mcp.mjs を本物の子プロセスで動かし、握手・応答・終了・標準エラーを確かめる。SDK を使わない JSON-RPC で話す。
// 子プロセスにしにくいもの（想定外の例外、マスクの定義の差し替え）だけ、serve を同じプロセスで動かす。
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { buildHashFiles, computeBuildHash } from "../cli/src/buildhash";
import { serve } from "../mcp-server/src/server";
import {
  assertNoSecrets, bigFind, BODY, cleanup, codeOf, FIND, heldContext, hit, INITIALIZE, ME, memoryService, OTHER, pretendReused, row, startMcp, tempDir, until, v1Of, within, world,
  type Message,
} from "./fixtures/mcp-client";

const NONE = { me: 0, find: 0, read: 0 };

/** 受け口・設定・子プロセスをそろえる。起動時の /me は数えない。 */
async function start(t: TestContext) {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  const mcp = startMcp(t, w);
  return { svc, w, mcp };
}
async function ready(t: TestContext) {
  const r = await start(t);
  await r.mcp.handshake();
  assert.deepEqual(r.svc.count(), { ...NONE, me: 1 }, "起動時の /me は 1 回");
  r.svc.reset();
  return r;
}
type Mcp = ReturnType<typeof startMcp>;

/**
 * 終わるのを待ち、終了値と、残ったプロセスが無いことと、終わるまでの時間（since から）を確かめる。
 * 出力に未完の行が無いことも確かめる。試験がわざと標準出力を読まない・閉じるときだけ cut で外す。
 */
async function ends(mcp: Mcp, code: number, since: number, ms: number, cut?: "cut") {
  const e = await within(mcp.exited, "終了", 15_000);
  assert.deepEqual({ code: e.code, signal: e.signal }, { code, signal: null }, mcp.stderr());
  assert.ok(e.at - since < ms, `${ms} ms 以内に終わる: ${e.at - since}`);
  await until(() => !mcp.groupAlive(), "子プロセスが残らない");
  if (!cut) await mcp.complete();
}
/** 標準エラーが決めた形の行だけで、合成の値を含まないこと。 */
function cleanStderr(r: { mcp: Mcp; svc: { url: string }; w: Parameters<typeof assertNoSecrets>[1] }) {
  assert.match(r.mcp.stderr(), /^(isac mcp (find|read) (ok|[A-Z_]+) \d+ms\n)*$/);
  assertNoSecrets(r.mcp.stderr(), r.w, r.svc.url);
}
/** 標準入力を閉じて、正常に終わらせる。 */
async function finish(r: Parameters<typeof cleanStderr>[0]) {
  const at = performance.now();
  r.mcp.end();
  await ends(r.mcp, 0, at, 1_000);
  cleanStderr(r);
}

/** ハッシュの対象だけの、ISAC のソースの写し。 */
function sourceCopy(t: TestContext) {
  const root = tempDir(t);
  for (const file of buildHashFiles("..")) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join("..", file), join(root, file));
  }
  return root;
}

// 待つ時間がほとんどなので、4 件ずつ並べて流す
describe("子プロセス", { concurrency: 4 }, () => {
// ---- 握手 ----

test("握手: 2025-11-25 で始め、ツール 2 件を返す。能力は tools だけ", async (t) => {
  const r = await start(t);
  const init = await r.mcp.handshake();
  assert.equal(init.result?.protocolVersion, "2025-11-25");
  assert.deepEqual(init.result?.capabilities, { tools: {} });
  assert.equal(init.result?.serverInfo?.name, "isac-memory");
  const list = await r.mcp.request("tools/list");
  assert.deepEqual(list.result?.tools?.map((x) => x.name), ["memory_find", "memory_read"]);
  assert.deepEqual(r.svc.count(), { ...NONE, me: 1 });
  await finish(r);
  assert.equal(r.mcp.stderr(), "");
});

test("握手: ほかの版を求められても 2025-11-25 を返し、切断されたら終了 0", async (t) => {
  await Promise.all(["2025-06-18", "2024-11-05", "2026-07-28", "1.0.0"].map(async (protocolVersion) => {
    const r = await start(t);
    const init = await r.mcp.request("initialize", { ...INITIALIZE, protocolVersion });
    assert.equal(init.result?.protocolVersion, "2025-11-25", protocolVersion);
    r.svc.reset();
    await finish(r);
    assert.deepEqual(r.svc.count(), NONE);
  }));
});

test("握手: server/discover は -32601 で、続けて initialize できる", async (t) => {
  const r = await start(t);
  assert.equal((await r.mcp.request("server/discover", {})).error?.code, -32601);
  await r.mcp.handshake();
  assert.equal((await r.mcp.request("tools/list")).result?.tools?.length, 2);
  await finish(r);
});

test("握手: initialized の前の tools/* は -32600 で通信せず、後なら成功する", async (t) => {
  const r = await start(t);
  const early = [await r.mcp.request("tools/list"), await r.mcp.call("memory_find", FIND)];
  await r.mcp.request("initialize", INITIALIZE);
  early.push(await r.mcp.request("tools/list"), await r.mcp.call("memory_find", FIND));
  assert.deepEqual(early.map((m) => m.error?.code), [-32600, -32600, -32600, -32600]);
  assert.deepEqual(r.svc.count(), { ...NONE, me: 1 });
  r.mcp.notify("notifications/initialized");
  assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
  await finish(r);
});

test("握手: initialize と同じ ID の取り消しを 1 回の書き込みで送っても、応答して tools/list まで通る", async (t) => {
  const r = await start(t);
  r.mcp.writeRaw(r.mcp.line({ id: "i", method: "initialize", params: INITIALIZE }) + r.mcp.line({ method: "notifications/cancelled", params: { requestId: "i" } }));
  assert.ok((await r.mcp.response("i")).result);
  r.mcp.notify("notifications/initialized");
  assert.equal((await r.mcp.request("tools/list")).result?.tools?.length, 2);
  await finish(r);
});

// ---- 呼び出しと応答 ----

test("呼び出し: 成功も業務の失敗も v1 の JSON のテキスト 1 件。知らない名前だけがプロトコルのエラー", async (t) => {
  const r = await ready(t);
  for (const name of ["memory_store", "memory_report", "合成の名前", "toString"]) {
    const m = await r.mcp.call(name, {});
    assert.deepEqual([m.error?.code, m.result], [-32602, undefined], name);
    assert.ok(!m.error!.message.includes(name), "名前を写さない");
  }
  const bad: Array<[string, object | undefined]> = [
    ["memory_find", undefined], ["memory_find", { ...FIND, url: "http://x" }], ["memory_find", { ...FIND, scenes: ["x"] }], ["memory_read", {}],
  ];
  for (const [name, args] of bad) assert.equal(codeOf(await r.mcp.call(name, args)), "INVALID_INPUT", JSON.stringify(args));
  assert.equal(codeOf(await r.mcp.call("memory_read", { id: "synth-m1" })), "DENIED", "まだ返していない ID");
  assert.deepEqual(r.svc.count(), NONE);

  const found = v1Of(await r.mcp.call("memory_find", FIND));
  assert.deepEqual([found.op, found.data.scene.map((h: { id: string }) => h.id)], ["find", ["synth-m1"]]);
  const read = v1Of(await r.mcp.call("memory_read", { id: "synth-m1" }));
  assert.deepEqual([read.op, read.data.content], ["read", BODY], "改行を含む本文");
  r.svc.routes.read = () => ({ status: 404 });
  assert.equal(codeOf(await r.mcp.call("memory_read", { id: "synth-m1" })), "NOT_FOUND");
  await finish(r);
  assert.deepEqual(r.mcp.stderr().replace(/\d+ms/g, "Nms").trimEnd().split("\n"), [
    ...Array(3).fill("isac mcp find INVALID_INPUT Nms"), "isac mcp read INVALID_INPUT Nms", "isac mcp read DENIED Nms",
    "isac mcp find ok Nms", "isac mcp read ok Nms", "isac mcp read NOT_FOUND Nms",
  ]);
});

test("呼び出し: 名前が無い・文字列でない、引数がオブジェクトでない tools/call は -32602 で通信せず、次の要求は成功する", async (t) => {
  const r = await ready(t);
  const bad: Array<object | undefined> = [
    undefined, {}, { arguments: FIND },
    ...[null, 1, true, ["memory_find"], { name: "memory_find" }].map((name) => ({ name, arguments: FIND })),
    ...["memory_find", "memory_read"].flatMap((name) => [[], [FIND], "合成の引数", "", null, 1, false].map((args) => ({ name, arguments: args }))),
  ];
  for (const params of bad) {
    const m = await r.mcp.request("tools/call", params);
    assert.deepEqual([m.error?.code, m.result], [-32602, undefined], JSON.stringify(params));
  }
  assert.deepEqual(r.svc.count(), NONE);
  assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
  await finish(r);
});

test("ID の表は接続ごと: 別の接続が返した ID は読めない", async (t) => {
  const r = await ready(t);
  assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
  const other = startMcp(t, r.w);
  await other.handshake();
  r.svc.reset();
  assert.equal(codeOf(await other.call("memory_read", { id: "synth-m1" })), "DENIED");
  assert.deepEqual(r.svc.count(), NONE);
  await finish({ ...r, mcp: other });
  await finish(r);
});

// JSON.parse は __proto__ を自分のキーとして残すが、SDK の検証は落とす。JSON の文字列で送り、キーが消えないようにする
test("呼び出し: 引数の未知のキー __proto__ も INVALID_INPUT で、通信せず値も出さない。次の要求は成功する", async (t) => {
  const r = await ready(t);
  assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
  r.svc.reset();
  const valid = { memory_find: JSON.stringify(FIND), memory_read: '{"id":"synth-m1"}' };
  let id = 0;
  for (const [name, args] of Object.entries(valid)) {
    for (const value of ['"synth-proto"', '{"synth-proto":1}', "null"]) {
      const sent = `raw${++id}`;
      const withKey = args.replace(/}$/, `,"__proto__":${value}}`);
      assert.ok(Object.hasOwn(JSON.parse(withKey), "__proto__"));
      r.mcp.writeRaw(`{"jsonrpc":"2.0","id":"${sent}","method":"tools/call","params":{"name":"${name}","arguments":${withKey}}}\n`);
      const m = await r.mcp.response(sent);
      assert.equal(codeOf(m), "INVALID_INPUT", withKey);
      assert.ok(!/synth|__proto__/.test(JSON.stringify(m)), "入力を写さない");
    }
    assert.deepEqual(r.svc.count(), NONE, name);
    // 直後の正しい要求は成功する
    assert.equal(codeOf(await r.mcp.call(name, JSON.parse(args))), "OK");
    r.svc.reset();
  }
  await finish(r);
});

test("取り消し: その要求には応答せず、次の要求は成功する", async (t) => {
  const r = await ready(t);
  r.svc.routes.find = (n) => (n === 1 ? "hang" : { body: { scene: [hit("synth-m2")], extra: [] } });
  const id = r.mcp.sendCall("memory_find", FIND);
  await until(() => r.svc.count().find === 1, "通信中");
  r.mcp.notify("notifications/cancelled", { requestId: id });
  assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
  await until(() => r.svc.open() <= 1, "取り消した通信の接続が閉じる");
  assert.equal(r.mcp.answered(id), undefined);
  await finish(r);
  assert.equal(r.mcp.answered(id), undefined);
});

// ---- 入力の形と大きさ ----

test("入力: 読めない行・JSON-RPC でない JSON の後も続ける。3 行を 1 回で送れば 1 回ずつ応答する", async (t) => {
  const r = await ready(t);
  r.mcp.writeRaw('{壊れた行\n{"合成":1}\n');
  r.mcp.writeRaw(["a", "b", "c"].map((id) => r.mcp.line({ id, method: "ping" })).join(""));
  for (const id of ["a", "b", "c"]) assert.deepEqual((await r.mcp.response(id)).result, {});
  assert.equal((await r.mcp.request("tools/list")).result?.tools?.length, 2);
  assert.deepEqual(r.mcp.messages().slice(1).map((m) => m.id).slice(0, 3), ["a", "b", "c"]);
  assert.equal(r.mcp.messages().length, 5);
  await finish(r);
});

test("入力: 改行込みで 1,048,576 バイトの 1 行に応答する", async (t) => {
  const r = await ready(t);
  const build = (pad: string) => r.mcp.line({ id: "big", method: "ping", params: { _meta: { pad } } });
  const text = build("x".repeat(1_048_576 - build("").length));
  assert.equal(Buffer.byteLength(text), 1_048_576);
  r.mcp.writeRaw(text);
  assert.deepEqual((await r.mcp.response("big")).result, {});
  await finish(r);
});

test("入力: 改行の無い 1,114,113 バイトは終了 5、通信なし", async (t) => {
  const r = await ready(t);
  r.mcp.writeRaw(Buffer.alloc(1_114_113, 120));
  await ends(r.mcp, 5, performance.now(), 5_000);
  assert.deepEqual(r.svc.count(), NONE);
  cleanStderr(r);
});

test("入力: 処理中の要求と同じ ID の要求は終了 5", async (t) => {
  const r = await ready(t);
  r.svc.routes.find = () => "hang";
  r.mcp.sendCall("memory_find", FIND, "dup");
  await until(() => r.svc.count().find === 1, "通信中");
  const at = performance.now();
  r.mcp.send("ping", undefined, "dup");
  await ends(r.mcp, 5, at, 1_000);
  assert.equal(r.mcp.answered("dup"), undefined);
});

// ---- 終了 ----

test("終了: find の途中で stdin が閉じたら 1 秒以内、SIGINT・SIGTERM なら 400 ms 以内に終了 0", async (t) => {
  for (const [how, ms] of [["stdin", 1_000], ["SIGINT", 400], ["SIGTERM", 400]] as const) {
    const r = await ready(t);
    r.svc.routes.find = () => "hang";
    const id = r.mcp.sendCall("memory_find", FIND);
    await until(() => r.svc.count().find === 1, "通信中");
    const at = performance.now();
    if (how === "stdin") r.mcp.end(); else r.mcp.kill(how);
    await ends(r.mcp, 0, at, ms);
    await until(() => r.svc.open() === 0, "受け口の接続が閉じる");
    assert.equal(r.mcp.answered(id), undefined, how);
    cleanStderr(r);
  }
});

test("終了: 起動時の /me を待つ間のシグナルでも、何も出さずに終了 0", async (t) => {
  const svc = await memoryService(t);
  svc.routes.me = () => "hang";
  const w = world(t, svc.url);
  const mcp = startMcp(t, w);
  await until(() => svc.count().me === 1, "起動中", 10_000);
  const at = performance.now();
  mcp.kill("SIGTERM");
  await ends(mcp, 0, at, 400);
  assert.deepEqual([mcp.bytes(), mcp.stderr()], [0, ""]);
});

/** 標準出力を読まずに、1 MiB を超える find の応答を書いている途中にする。 */
async function stuck(t: TestContext) {
  const r = await ready(t);
  r.mcp.pauseStdout();
  r.svc.routes.find = () => ({ body: bigFind() });
  r.mcp.sendCall("memory_find", FIND, "big");
  await until(() => r.mcp.stderr().includes("find ok"), "find の処理が終わる");
  await new Promise((ok) => setTimeout(ok, 100));
  r.svc.reset();
  return r;
}

test("終了: 書いている途中で標準出力の読み手が閉じたら 1 秒以内に終了 0。書き終わりを待つ read は通信しない", async (t) => {
  const r = await stuck(t);
  r.mcp.sendCall("memory_read", { id: "synth-m1" });
  await new Promise((ok) => setTimeout(ok, 100));
  const at = performance.now();
  r.mcp.closeStdout();
  await ends(r.mcp, 0, at, 1_000, "cut");
  assert.deepEqual(r.svc.count(), NONE);
  cleanStderr(r);
});

test("終了: 標準出力を読まなくても、本人の変化を見つけたら 2 秒以内に終了 3", async (t) => {
  const r = await stuck(t);
  let found = 0;
  r.svc.routes.me = () => { found = performance.now(); return { body: OTHER }; };
  r.mcp.sendCall("memory_find", FIND);
  await until(() => found > 0, "/me が届く");
  await ends(r.mcp, 3, found, 2_000, "cut");
  assert.deepEqual(r.svc.count(), { ...NONE, me: 1 });
  cleanStderr(r);
});

test("終了: 標準出力を読まないまま 10 秒たてば終了 5", async (t) => {
  const at = performance.now();
  const r = await stuck(t);
  await ends(r.mcp, 5, at, 13_000, "cut");
  cleanStderr(r);
});

test("終了: 本人が変わったら、エラーの応答 1 件の後に終了 3。並んでいた find の応答は出ない", async (t) => {
  for (const op of ["find", "read"] as const) {
    const r = await ready(t);
    assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), "OK");
    r.svc.reset();
    r.svc.routes.find = () => "hang";
    const beside = r.mcp.sendCall("memory_find", FIND);
    await until(() => r.svc.count().find === 1, "並んだ find が通信中");
    // find は前の /me（通算 2 回目）、read は execute の中の /me（3 回目）で変わる
    r.svc.routes.me = (n) => ({ body: n === (op === "find" ? 2 : 3) ? { ...ME, team_id: "synth-team-2" } : ME });
    r.svc.routes.read = () => ({ body: row({ scope: "team", scope_id: "synth-team-2" }) });
    const m = await (op === "find" ? r.mcp.call("memory_find", FIND) : r.mcp.call("memory_read", { id: "synth-m1" }));
    assert.equal(codeOf(m), "DENIED");
    await ends(r.mcp, 3, performance.now(), 1_000);
    assert.equal(r.mcp.answered(beside), undefined);
    assert.ok(!JSON.stringify(m).includes("本文"));
    cleanStderr(r);
  }
});

test("終了: 動いている間に設定が変わったら終了 2、鍵が無効になったら終了 3", async (t) => {
  for (const [change, code, exit] of [["設定", "DENIED", 2], ["401", "AUTH", 3]] as const) {
    const r = await ready(t);
    if (change === "設定") r.w.setProject("project_id: other\n"); else r.svc.routes.me = () => ({ status: 401 });
    assert.equal(codeOf(await r.mcp.call("memory_find", FIND)), code);
    await ends(r.mcp, exit, performance.now(), 1_000);
    assert.equal(r.svc.count().find, 0);
  }
});

// ---- 試験の道具 ----

test("試験の道具: 改行の無い出力も数え、未完の行を見逃さない", async (t) => {
  const w = world(t, "http://127.0.0.1:1");
  const run = async (name: string, code: string) => {
    const file = join(w.root, `${name}.mjs`);
    writeFileSync(file, code);
    const mcp = startMcp(t, w, { file });
    await within(mcp.closed, name);
    return mcp;
  };
  const line = '{"jsonrpc":"2.0","id":1,"result":{}}\\n';
  const none = await run("none", "");
  assert.equal(none.bytes(), 0);
  await none.complete();
  const whole = await run("whole", `process.stdout.write('${line}')`);
  assert.equal(whole.bytes(), line.length - 1);
  await whole.complete();
  // 1 文字、文字の途中で切れた余り、BOM。どれも、単独でも行の後でも見つける
  for (const [name, tail, size] of [["x", "'x'", 1], ["cut", "Buffer.from([0xe5])", 1], ["bom", "Buffer.from([0xef, 0xbb, 0xbf])", 3]] as const) {
    const only = await run(name, `process.stdout.write(${tail})`);
    assert.equal(only.bytes(), size, name);
    await assert.rejects(only.complete(), /未完の行/, name);
    const after = await run(`${name}-after`, `process.stdout.write('${line}'); process.stdout.write(${tail})`);
    assert.equal(after.bytes(), line.length - 1 + size, name);
    await assert.rejects(after.complete(), /未完の行/, name);
  }
});

// ---- 起動の失敗 ----

test("起動の失敗: 標準出力は 0 バイトで、標準エラーは決めた行だけ", async (t) => {
  const svc = await memoryService(t);
  const url = svc.url;
  const GUIDE = "isac mcp の生成物を使えません。ISAC のソースの packages で npm ci && npm run build を実行してください\n";
  const cases: Array<[name: string, exit: number, stderr: string, me: number, prepare: (w: ReturnType<typeof world>) => Parameters<typeof startMcp>[2]]> = [
    ["設定なし", 2, "isac mcp start CONFIG\n", 0, (w) => { w.setProject("# なし\n"); return {}; }],
    ["project-dir が無い", 2, "isac mcp start CONFIG\n", 0, (w) => ({ args: ["serve", "--stdio", "--project-dir", join(w.root, "合成のなし")] })],
    ["生成物が古い", 2, `isac mcp start CONFIG\n${GUIDE}`, 0, () => {
      const root = sourceCopy(t);
      cpSync("dist/mcp.mjs", join(root, "packages/dist/mcp.mjs"));
      appendFileSync(join(root, "packages/mcp-server/src/args.ts"), "\n// 変えた\n");
      return { file: join(root, "packages/dist/mcp.mjs") };
    }],
    ["401", 3, "isac mcp start AUTH\n", 1, () => { svc.routes.me = () => ({ status: 401 }); return {}; }],
    ["接続拒否", 4, "isac mcp start UNAVAILABLE\n", 0, (w) => {
      writeFileSync(join(w.home, ".isac/config.yaml"), "memory_service_url: http://127.0.0.1:1\nmemory_api_key: synth-key-1\n");
      return {};
    }],
  ];
  for (const [name, exit, stderr, me, prepare] of cases) {
    svc.reset();
    const w = world(t, url);
    const mcp = startMcp(t, w, prepare(w));
    const e = await within(mcp.exited, name, 15_000);
    await within(mcp.closed, "出力の終わり");
    assert.deepEqual([e.code, mcp.bytes(), mcp.stderr(), svc.count()], [exit, 0, stderr, { ...NONE, me }], name);
    assertNoSecrets(mcp.stderr(), w, url);
  }
});

test("起動: --project-dir があれば、作業ディレクトリの設定は見ない", async (t) => {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  const mcp = startMcp(t, w, { cwd: w.home, args: ["serve", "--stdio", "--project-dir", w.project] });
  await mcp.handshake();
  assert.equal(codeOf(await mcp.call("memory_find", FIND)), "OK");
  await finish({ mcp, w, svc });
});

test("起動: --project-dir のリンクの直後の .. は、リンク先の側の設定を使う。途中が無ければ通信せずに終了 2", async (t) => {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  // 受け口は demo だけを知っているので、a の側を選ぶと知らない要求になる
  for (const [dir, id] of [["a", "lexical"], ["b", "demo"]] as const) {
    mkdirSync(join(w.root, dir, "project"), { recursive: true });
    writeFileSync(join(w.root, dir, "project/.isac.yaml"), `project_id: ${id}\n`);
  }
  mkdirSync(join(w.root, "b/sub"));
  symlinkSync(join(w.root, "b/sub"), join(w.root, "a/link"));
  const at = (raw: string) => startMcp(t, w, { args: ["serve", "--stdio", "--project-dir", raw] });
  const mcp = at(`${w.root}/a/link/../project`);
  await mcp.handshake();
  assert.equal(codeOf(await mcp.call("memory_find", FIND)), "OK");
  await finish({ mcp, w, svc });

  svc.reset();
  const missing = at(`${w.root}/a/missing/../project`);
  await ends(missing, 2, performance.now(), 15_000);
  assert.deepEqual([missing.bytes(), missing.stderr(), svc.count()], [0, "isac mcp start CONFIG\n", NONE]);
});
});

// ---- 試験の道具の後始末。process.kill を差し替えるので、並べずに流す ----

test("後始末: 正常に終わった子の番号には、使い回されていても何も送らない", async (t) => {
  const w = world(t, "http://127.0.0.1:1");
  const file = join(w.root, "done.mjs");
  writeFileSync(file, "");
  const ctx = heldContext(t);
  const mcp = startMcp(ctx.t, w, { file });
  assert.equal((await within(mcp.exited, "終了")).code, 0);
  await until(() => !mcp.groupAlive(), "子プロセスが残らない");
  const sent = pretendReused(t, mcp.pid);
  assert.equal(mcp.groupAlive(), false, "無くなったと分かった後は、調べ直さない");
  mcp.kill("SIGTERM");
  await ctx.run();
  assert.deepEqual(sent, []);
});

test("後始末: 1 つが失敗しても残りを流し、後に足した物から流す", async (t) => {
  const ctx = heldContext(t);
  const ran: number[] = [];
  const error = new Error("合成の失敗");
  cleanup(ctx.t, () => { ran.push(1); });
  cleanup(ctx.t, () => { ran.push(2); if (ran.length === 2) throw error; });
  cleanup(ctx.t, async () => { ran.push(3); });
  await assert.rejects(ctx.run(), (e) => e === error);
  assert.deepEqual(ran, [3, 2, 1]);
});

test("後始末: 終わらない子と、親が終わった後に残った子は止め、無くなるまで待つ。止まらなければ期限で失敗する", async (t) => {
  const w = world(t, "http://127.0.0.1:1");
  const wait = "setTimeout(() => {}, 60_000);";
  const files = {
    stays: `process.stdout.write("up\\n"); ${wait}`,
    leaves: `import { spawn } from "node:child_process";
      spawn(process.execPath, ["-e", ${JSON.stringify(wait)}], { stdio: "ignore" }).unref(); process.stdout.write("up\\n");`,
  };
  for (const [name, code] of Object.entries(files)) {
    const file = join(w.root, `${name}.mjs`);
    writeFileSync(file, code);
    const ctx = heldContext(t);
    const mcp = startMcp(ctx.t, w, { file });
    await until(() => mcp.lines().length === 1, "起動");
    if (name === "leaves") {
      assert.equal((await within(mcp.exited, "終了")).code, 0);
      const kill = t.mock.method(process, "kill", () => true);
      try {
        const at = performance.now();
        await assert.rejects(ctx.run(), /子のグループが残らない/);
        assert.ok(performance.now() - at < 7_000, "期限で終わる");
      } finally {
        kill.mock.restore();
      }
    }
    assert.equal(mcp.groupAlive(), true, "前提: 残っている");
    await ctx.run();
    assert.equal(mcp.groupAlive(), false, name);
    if (name === "stays") assert.equal((await within(mcp.exited, "終了")).signal, "SIGKILL");
  }
});

test("後始末: 番号を調べられない・止められない失敗は、消滅と扱わずに試験へ伝え、その後は番号に触れず、残りの後始末を流す", async (t) => {
  const w = world(t, "http://127.0.0.1:1");
  const eperm = () => Object.assign(new Error("合成の EPERM"), { code: "EPERM" });
  const wait = "setTimeout(() => {}, 60_000);";
  const cases: Array<{ name: string; code: string; failAt: number; sent: unknown[] }> = [
    { name: "子の終了と同時に調べたとき", code: "", failAt: 1, sent: [0] },
    { name: "タイマーで調べ直したとき", code: "", failAt: 2, sent: [0, 0] },
    { name: "後始末で止めるとき", code: `process.stdout.write("up\\n"); ${wait}`, failAt: 1, sent: ["SIGKILL"] },
  ];
  // リスナーとタイマーから漏れた例外は、試験の失敗ではなくここで数える
  const leaked: unknown[] = [];
  process.setUncaughtExceptionCaptureCallback((e) => { leaked.push(e); });
  try {
    for (const { name, code, failAt, sent: expected } of cases) {
      const file = join(w.root, "fail.mjs");
      writeFileSync(file, code);
      const ctx = heldContext(t);
      const ran: string[] = [];
      cleanup(ctx.t, () => { ran.push("先"); });
      const mcp = startMcp(ctx.t, w, { file });
      cleanup(ctx.t, () => { ran.push("後"); });
      const error = eperm();
      const sent = pretendReused(t, mcp.pid, (n) => { if (n === failAt) throw error; });
      try {
        if (code === "") {
          await within(mcp.exited, "終了");
          await until(() => sent.length === failAt, "失敗する送信");
          assert.throws(() => mcp.groupAlive(), (e) => e === error, `${name}: 消滅と扱わない`);
        } else {
          await until(() => mcp.lines().length === 1, "起動");
        }
        await assert.rejects(ctx.run(), (e) => e === error, name);
        assert.deepEqual(ran, ["後", "先"], name);
        // 番号を使わずに、起動した子だけは止める
        assert.equal((await within(mcp.exited, "子の終了")).signal, code === "" ? null : "SIGKILL", name);
        await new Promise((ok) => setTimeout(ok, 50));
        assert.throws(() => mcp.groupAlive(), (e) => e === error, `${name}: 失敗を忘れない`);
        assert.deepEqual(sent, expected.map((signal) => [-mcp.pid, signal]), `${name}: 失敗の後は番号に触れない`);
        assert.deepEqual(leaked, [], name);
        ctx.drop();
      } finally {
        t.mock.restoreAll();
        mcp.kill("SIGKILL");
      }
    }
  } finally {
    process.setUncaughtExceptionCaptureCallback(null);
  }
});

// ---- 同じプロセスで serve を動かす ----

function inProcess(t: TestContext, w: ReturnType<typeof world>, o: Partial<Parameters<typeof serve>[1]> = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.setEncoding("utf8").on("data", (s: string) => { out += s; });
  stderr.setEncoding("utf8").on("data", (s: string) => { err += s; });
  const isacDir = o.isacDir ?? resolve("..");
  const code = serve(["serve", "--stdio"], { stdin, stdout, stderr, env: w.env, cwd: w.project, isacDir, buildHash: computeBuildHash(isacDir), ...o });
  cleanup(t, () => { stdin.end(); });
  const messages = () => out.split("\n").slice(0, -1).map((l) => JSON.parse(l) as Message);
  const request = async (id: number, method: string, params?: object) => {
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await until(() => messages().some((m) => m.id === id), `応答 ${id}: ${err}`);
    return messages().find((m) => m.id === id)!;
  };
  const handshake = async () => {
    await request(1, "initialize", INITIALIZE);
    stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  };
  /** 標準入力を閉じて終わらせ、終了値を返す。残りの出力に未完の行が無いことも確かめる。 */
  const finish = async () => {
    stdin.end();
    const exit = await within(code, "終了");
    const read = new Promise<void>((ok) => stdout.on("end", () => ok()));
    stdout.end();
    await within(read, "出力の終わり");
    assert.match(out, /\n$/, "未完の行が無い");
    return exit;
  };
  return { code, request, handshake, finish, out: () => out, err: () => err };
}

test("想定外の例外: 呼び出しの途中でも起動の途中でも INTERNAL の固定の文で、例外の文を出さない", async (t) => {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  let broken = false;
  const env = new Proxy(w.env, { get: (o, k) => { if (broken) throw new Error("合成の例外の文"); return Reflect.get(o, k); } });
  const signals = () => process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
  const before = signals();
  const p = inProcess(t, w, { env });
  await p.handshake();
  broken = true;
  const m = await p.request(2, "tools/call", { name: "memory_find", arguments: FIND });
  assert.deepEqual(v1Of(m).error, { code: "INTERNAL", message: "内部エラーが発生しました", retryable: false });
  assert.equal(await p.finish(), 0);
  assert.match(p.err(), /^isac mcp find INTERNAL \d+ms\n$/);
  assert.equal(signals(), before, "シグナルの受け手を残さない");

  const q = inProcess(t, w, { env });
  assert.equal(await within(q.code, "終了"), 5);
  assert.deepEqual([q.out(), q.err()], ["", "isac mcp start INTERNAL\n"]);
});

test("マスクの定義は起動時に読む: 後で消えても伏せ字は効き、起動時に読めなければ通信の前に終了 5", async (t) => {
  const svc = await memoryService(t);
  const w = world(t, svc.url);
  const isacDir = sourceCopy(t);
  const defs = join(isacDir, ".claude/hooks/sensitive-patterns.json");
  const p = inProcess(t, w, { isacDir });
  await p.handshake();
  rmSync(defs);
  const secret = "合成 password=Synth-Secret-12345";
  assert.equal(codeOf(await p.request(2, "tools/call", { name: "memory_find", arguments: { ...FIND, query: secret } })), "OK");
  assert.match(svc.bodies[0], /\[MASKED:/);
  assert.ok(!svc.bodies[0].includes("Synth-Secret"));
  assert.equal(await p.finish(), 0);

  svc.reset();
  writeFileSync(defs, "{");
  const q = inProcess(t, w, { isacDir });
  assert.equal(await within(q.code, "終了"), 5);
  assert.deepEqual([q.out(), q.err(), svc.count()], ["", "isac mcp start FILTER_FAILED\n", NONE]);
});
