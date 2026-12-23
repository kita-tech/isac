// MCP サーバーの試験の道具。SDK を使わない JSON-RPC の子プロセス、127.0.0.1 の受け口、一時の HOME とプロジェクト。
// 子プロセスの環境は空から作る。普段の設定・鍵・接続先は使わない。
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** 試験の中で時計を差し替えても、待ちの上限は本物の時計で数える。 */
const { setTimeout: realTimeout, clearTimeout: realClear } = globalThis;

export const cleanEnv = (home: string) => ({ HOME: home, ISAC_GLOBAL_DIR: join(home, ".isac"), PATH: "/usr/bin:/bin" });

const cleanups = new WeakMap<TestContext, Array<() => unknown>>();
/**
 * 試験の後始末を足す。後に足した物から、1 つが失敗しても残りを全部流す。
 * t.after を並べると、Node は最初の失敗で残りを飛ばすので、受け口の検査が失敗しただけで子プロセスが残る。
 */
export function cleanup(t: TestContext, fn: () => unknown) {
  const known = cleanups.get(t);
  if (known) { known.push(fn); return; }
  const fns = [fn];
  cleanups.set(t, fns);
  t.after(async () => {
    const errors: unknown[] = [];
    for (const f of [...fns].reverse()) {
      try { await f(); } catch (e) { errors.push(e); }
    }
    if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "後始末の失敗");
  });
}

export function tempDir(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac mcp '試験' ")));
  cleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** p を期限まで待つ。過ぎたら何を待っていたかを示して失敗する。どちらでもタイマーを残さない。 */
export async function within<T>(p: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_ok, ng) => { timer = realTimeout(() => ng(new Error(`${what}: ${ms} ms 以内に終わらない`)), ms); });
  try {
    return await Promise.race([p, late]);
  } finally {
    realClear(timer);
  }
}

/** 本物のパイプ。read を呼ぶまで 1 バイトも読まない（Node の子の標準出力は、読まなくても 64 KiB まで先に読む）。 */
export function openPipe(t: TestContext, dir: string) {
  const path = join(dir, "stdout.fifo");
  const made = spawnSync("mkfifo", [path], { env: cleanEnv(dir), encoding: "utf8" });
  if (made.status !== 0) throw new Error(`mkfifo: ${made.stderr}`);
  const readFd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const writeFd = openSync(path, constants.O_WRONLY);
  let socket: Socket | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (socket) socket.destroy();
    else closeSync(readFd);
  };
  cleanup(t, close);
  return {
    writeFd,
    read: () => (socket ??= new Socket({ fd: readFd, readable: true, writable: false })),
    /** 読み手がいなくなった形にする。 */
    close,
  };
}

/** cond が真になるまで待つ。 */
export async function until(cond: () => boolean, what: string, ms = 5_000) {
  const end = performance.now() + ms;
  while (!cond() && performance.now() < end) await new Promise((ok) => realTimeout(ok, 5));
  assert.ok(cond(), `${what}: ${ms} ms 以内にならない`);
}

/**
 * detached で起動した子のグループ。起動した直後に呼ぶ。後始末で、終わっていない子と残った子だけを止め、無くなるまで待つ。
 * 番号は、グループが無くなると無関係なグループに使い回されうる。無くなったのを子の終了と同時（残った子がいれば 5 ms ごと）に見て、
 * 見た後はその番号を調べも止めもしない。
 * 無くなったと扱うのは ESRCH だけ。ほかの失敗（EPERM など）は番号の持ち主が分からないので、覚えて番号には二度と触れず、
 * alive・empty・後始末の失敗として試験へ伝える。そのとき止められるのは、起動した子だけ（孫は残りうる）。
 */
export function ownGroup(t: TestContext, child: ChildProcess) {
  const pid = child.pid!;
  assert.ok(Number.isInteger(pid) && pid > 1);
  let gone = false;
  let failure: unknown;
  let timer: NodeJS.Timeout | undefined;
  /** 残っていれば送り、残っているかを返す。0 は調べるだけ。 */
  const send = (signal: 0 | "SIGKILL") => {
    if (failure !== undefined) throw failure;
    if (gone) return false;
    try {
      process.kill(-pid, signal);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw failure = e;
      gone = true;
      return false;
    }
  };
  const watch = () => {
    try {
      if (send(0)) timer = realTimeout(watch, 5);
    } catch { /* ここで投げると未捕捉の例外になる。failure に残り、alive・empty・後始末で伝わる */ }
  };
  child.once("exit", watch);
  const alive = () => send(0);
  const empty = () => until(() => !alive(), "子のグループが残らない");
  cleanup(t, async () => {
    try {
      if (send("SIGKILL")) await empty();
    } finally {
      realClear(timer);
      // 番号ではなく子のハンドルで止める。終わった子には何も送らない
      if (failure !== undefined) child.kill("SIGKILL");
    }
  });
  return { pid, alive, empty };
}

export function latch() {
  let open!: () => void;
  const opened = new Promise<void>((ok) => { open = ok; });
  return { open, opened };
}

/** 後始末を登録するだけの代わりの t。run でその場で流す。途中で失敗しても、本物の t の後始末で必ず流れる。 */
export function heldContext(t: TestContext) {
  const hooks: Array<() => unknown> = [];
  const run = async () => { for (const hook of hooks) await hook(); };
  t.after(run);
  /** 流し終えた後始末を外す。必ず失敗する後始末を確かめた後に、本物の t でもう一度流さないために使う。 */
  const drop = () => { hooks.length = 0; };
  return { t: { after: (hook: () => unknown) => { hooks.push(hook); } } as unknown as TestContext, run, drop };
}

/**
 * pid の番号が無関係なグループに使い回された形にする。この番号への送信は、実際には送らずに記録して成功を返す。
 * reply は記録した後に呼ぶ。投げれば送信の失敗になる（別の利用者のグループなら EPERM）。
 */
export function pretendReused(t: TestContext, pid: number, reply: (n: number, signal: unknown) => void = () => {}) {
  const sent: Array<[target: number, signal: unknown]> = [];
  const real = process.kill.bind(process);
  t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | 0) => {
    if (Math.abs(target) !== pid) return real(target, signal);
    sent.push([target, signal]);
    reply(sent.length, signal);
    return true;
  });
  return sent;
}

// ---- 合成のデータ。どれも標準エラーに出てはいけない ----

export const KEY = "synth-key-1";
export const QUERY = "合成の検索語";
export const BODY = "合成の本文\n2 行目";
export const HEAD = "合成の見出し";
export const ME = { user_id: "synth-user", team_id: "synth-team", is_shared_admin_key: false };
export const OTHER = { ...ME, user_id: "synth-other" };
export const FIND = { scenes: ["build"], query: QUERY, extra: 0 };
export const hit = (id: string, headline = HEAD) => ({ id, headline, review_flag: null, scenes: ["build"] });
export const row = (o: Record<string, unknown> = {}) => ({
  id: "synth-m1", scope: "project", scope_id: "demo", type: "knowledge", content: BODY, headline: HEAD,
  revision: 1, review_flag: null, deprecated: false, provisional: false, ...o,
});
/** JSON で 1 MiB を超える find の応答。標準出力を読まなければ、書いている途中で止まる。 */
export const bigFind = () => ({ scene: Array.from({ length: 100 }, (_, i) => hit(`synth-m${i + 1}`, "見".repeat(4_000))), extra: [] });

type Reply = { status?: number; body?: unknown };
/** n は、その操作の何回目か（1 から）。"hang" は応答を返さない。 */
type Route = (n: number) => Reply | "hang" | Promise<Reply | "hang">;
type Op = "me" | "find" | "read";

/** 127.0.0.1 の受け口。操作ごとの応答は試験が差し替える。 */
export async function memoryService(t: TestContext) {
  const routes: Record<Op, Route> = {
    me: () => ({ body: ME }), find: () => ({ body: { scene: [hit("synth-m1")], extra: [] } }), read: () => ({ body: row() }),
  };
  const total: Record<Op, number> = { me: 0, find: 0, read: 0 };
  /** find の要求の本文。 */
  const bodies: string[] = [];
  const unknown: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (s: string) => { body += s; });
    req.on("error", () => { /* 相手が切った */ });
    req.on("end", async () => {
      const path = `${req.method} ${req.url}`;
      const op: Op | null = path === "GET /me" ? "me" : path === "POST /context/demo/find" ? "find" : path.startsWith("GET /memory/") ? "read" : null;
      if (op === null) { unknown.push(path); res.writeHead(500).end(); return; }
      if (op === "find") bodies.push(body);
      const reply = await routes[op](++total[op]);
      if (reply === "hang") return;
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}));
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => { /* 相手が切った */ });
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    assert.deepEqual(unknown, [], "知らない要求は来ない");
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes, bodies,
    count: () => ({ ...total }),
    /** 数を区切る。起動時の /me を除くために使う。 */
    reset() { total.me = total.find = total.read = 0; },
    open: () => sockets.size,
  };
}
export type Service = Awaited<ReturnType<typeof memoryService>>;

/** 一時の HOME の設定と、一時のプロジェクト。設定の探索は project の .isac.yaml で止まり、外へ出ない。 */
export function world(t: TestContext, url: string) {
  const root = tempDir(t);
  const home = join(root, "home");
  const project = join(root, "合成の project");
  mkdirSync(join(home, ".isac"), { recursive: true });
  mkdirSync(project);
  const setProject = (text: string) => writeFileSync(join(project, ".isac.yaml"), text);
  writeFileSync(join(home, ".isac/config.yaml"), `memory_service_url: ${url}\nmemory_api_key: ${KEY}\n`);
  setProject("project_id: demo\n");
  return { root, home, project, env: cleanEnv(home), setProject };
}
export type World = ReturnType<typeof world>;

/** 標準エラーと起動の失敗に出てはいけない値が無いことを確かめる。 */
export function assertNoSecrets(text: string, w: World, url: string) {
  for (const s of [KEY, QUERY, HEAD, BODY.split("\n")[0], "synth-", url, "127.0.0.1", w.root, "合成"]) {
    assert.ok(!text.includes(s), `出してはいけない値 ${s}: ${text}`);
  }
}

export type Message = {
  jsonrpc: "2.0"; id?: string | number;
  result?: { protocolVersion?: string; capabilities?: unknown; serverInfo?: { name: string }; tools?: Array<{ name: string }>; content?: Array<{ type: string; text: string }>; isError?: boolean };
  error?: { code: number; message: string };
};
type Id = string | number;

export const INITIALIZE = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "isac-test", version: "0" } };

/** mcp.mjs を本物の子プロセスで起動する。応答を待たない send と、待つ request がある。後始末でグループごと止める。 */
export function startMcp(t: TestContext, w: World, o: { file?: string; args?: string[]; cwd?: string } = {}) {
  const child = spawn(process.execPath, [o.file ?? resolve("dist/mcp.mjs"), ...(o.args ?? ["serve", "--stdio"])], {
    cwd: o.cwd ?? w.project, env: w.env, stdio: "pipe", detached: true,
  });
  const group = ownGroup(t, child);
  let stdout = "";
  let bytes = 0;
  let stderr = "";
  let ended = false;
  const decoder = new StringDecoder("utf8");
  child.stdout.on("data", (b: Buffer) => { bytes += b.length; stdout += decoder.write(b); });
  child.stdout.on("end", () => { stdout += decoder.end(); });
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  child.stdout.on("error", () => { /* 読み手を閉じた */ });
  child.stdin.on("error", () => { /* 先に終わったときは、終了値で分かる */ });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((ok) => {
    child.on("exit", (code, signal) => { ended = true; ok({ code, signal, at: performance.now() }); });
  });
  const closed = new Promise<void>((ok) => child.on("close", () => ok()));
  /** 届き終えた行。末尾の未完の行は含まないので、終わった後は complete でも確かめる。 */
  const lines = () => stdout.split("\n").slice(0, -1);
  const messages = () => lines().map((l) => JSON.parse(l) as Message);
  /** 出力を最後まで読み終えるのを待ち、全部が改行で終わる JSON-RPC の行だと確かめる。 */
  const complete = async () => {
    await within(closed, "出力の終わり");
    assert.ok(stdout === "" || stdout.endsWith("\n"), `未完の行がある: 全部で ${bytes} バイト`);
    for (const m of messages()) assert.equal(m.jsonrpc, "2.0");
  };
  let next = 0;
  const line = (m: object) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n";
  const send = (method: string, params?: object, id: Id = ++next): Id => { child.stdin.write(line({ id, method, params })); return id; };
  const answered = (id: Id) => messages().find((m) => m.id === id && !("method" in m));
  const response = async (id: Id, ms = 10_000): Promise<Message> => {
    await until(() => answered(id) !== undefined || ended, `応答 ${id}`, ms);
    if (!answered(id)) await within(closed, "出力の終わり");
    const m = answered(id);
    assert.ok(m, `応答 ${id} の前に終わった: ${stderr}`);
    return m;
  };
  const request = (method: string, params?: object, id?: Id) => response(send(method, params, id));
  const notify = (method: string, params?: object) => { child.stdin.write(line({ method, params })); };
  return {
    pid: group.pid, groupAlive: group.alive, line, send, response, request, notify, lines, messages, complete, exited, closed, answered,
    call: (name: string, args?: object, id?: Id) => request("tools/call", { name, arguments: args }, id),
    sendCall: (name: string, args?: object, id?: Id) => send("tools/call", { name, arguments: args }, id),
    async handshake() {
      const r = await request("initialize", INITIALIZE);
      notify("notifications/initialized");
      return r;
    },
    writeRaw: (bytes: string | Buffer) => { child.stdin.write(bytes); },
    pauseStdout: () => { child.stdout.pause(); },
    resumeStdout: () => { child.stdout.resume(); },
    closeStdout: () => { child.stdout.destroy(); },
    /** 標準出力から受け取ったバイト数。改行の無い分も数える。 */
    bytes: () => bytes,
    stderr: () => stderr,
    end: () => { child.stdin.end(); },
    kill: (signal: NodeJS.Signals) => { child.kill(signal); },
  };
}

/** ツールの結果の中の v1 の応答。テキスト 1 件で、isError が !ok と一致することも確かめる。 */
export function v1Of(m: Message): { ok: boolean; op?: string; data?: any; error?: { code: string; message: string; retryable: boolean } } {
  assert.ok(m.result, JSON.stringify(m));
  assert.equal(m.result.content?.length, 1);
  assert.equal(m.result.content![0].type, "text");
  const v1 = JSON.parse(m.result.content![0].text);
  assert.equal(v1.v, 1);
  assert.equal(m.result.isError, !v1.ok);
  assert.deepEqual(Object.keys(m.result).sort(), ["content", "isError"]);
  return v1;
}
/** 結果を「OK」か v1 のコードにする。 */
export const codeOf = (m: Message) => { const r = v1Of(m); return r.ok ? "OK" : r.error!.code; };
