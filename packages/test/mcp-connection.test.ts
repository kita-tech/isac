// MCP サーバーの接続先・プロジェクト・本人の固定と、呼び出しごとの fetch。
// 一時の HOME と 127.0.0.1 の受け口だけを使い、環境は引き継がずに空から作る。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fsReader } from "../cli/src/io";
import { createClient, type Client } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import type { ConfigFs } from "../runtime/src/config";
import {
  checkLocal, checkPrincipal, fetchPrincipal, loadLocal, resolveProjectDir, watchPrincipal, type Fixed,
} from "../mcp-server/src/connection";
import { createMcpFetch } from "../mcp-server/src/http";

const MAX = 4 * 1_048_576;
const ME = { user_id: "u1", team_id: "t1", is_shared_admin_key: false };
const PRINCIPAL = { userId: "u1", teamId: "t1", sharedAdmin: false };
const FIND = { scenes: ["build"], query: "q", extra: 0 };

function tempDir(t: TestContext, parent = tmpdir()) {
  const root = realpathSync(mkdtempSync(join(parent, "isac mcp '接続' ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function world(t: TestContext, url = "http://127.0.0.1:1", parent?: string) {
  const root = tempDir(t, parent);
  // 親の探索が一時領域を出たら「無い」と答える。流す端末の /tmp などにある .isac.yaml で結果を変えないため
  const fs: ConfigFs = { ...fsReader, exists: (p) => p.startsWith(root + sep) && fsReader.exists(p) };
  const project = join(root, "project");
  const config = join(root, "home/.isac/config.yaml");
  mkdirSync(join(root, "home/.isac"), { recursive: true });
  mkdirSync(project);
  const env = { HOME: join(root, "home"), ISAC_GLOBAL_DIR: join(root, "home/.isac") } as Record<string, string | undefined>;
  const writeConfig = (o: { url?: string; key?: string; rest?: string } = {}) => writeFileSync(
    config, `memory_service_url: ${o.url ?? url}\nmemory_api_key: ${o.key ?? "key-1"}\n${o.rest ?? "default_project: fallback\n"}`,
  );
  const writeProject = (text = "project_id: demo\n") => writeFileSync(join(project, ".isac.yaml"), text);
  writeConfig();
  writeProject();
  const fix = (): Fixed => ({ config: loadLocal(env, project, fs), projectDir: project, principal: PRINCIPAL });
  return { root, project, config, env, fs, writeConfig, writeProject, fix };
}

const isCode = (code: string) => (e: unknown) => e instanceof IsacError && e.code === code;

/** 照合の結果を、コードと閉じるかだけにする。 */
function brief(c: Awaited<ReturnType<typeof checkPrincipal>>) {
  return c.ok ? { ok: true } : { code: c.error.code, close: c.close };
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
/** 127.0.0.1 の受け口。受けた要求と、開いている接続を数える。 */
async function serve(t: TestContext, handler: Handler) {
  const sockets = new Set<Socket>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => { /* 相手が切った */ });
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests,
    async allClosed() {
      for (let i = 0; i < 100 && sockets.size > 0; i++) await new Promise((ok) => setTimeout(ok, 10));
      assert.equal(sockets.size, 0, "受け口の接続が閉じる");
    },
  };
}
const json = (body: unknown, status = 200): Handler => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
};
/** ヘッダーと本文の一部だけを送り、終わらせない。 */
const endless = (status: number): Handler => (_req, res) => { res.writeHead(status, { "content-type": "application/json" }).write("{"); };

/** 本番と同じ組（globalThis.fetch → createMcpFetch → createClient）。 */
function connect(url: string, o: { signal?: AbortSignal; timeoutMs?: number; base?: typeof fetch; onAuthFailure?: (s: 401 | 403) => void } = {}) {
  const auth: number[] = [];
  const client = createClient({
    baseUrl: url, apiKey: "key-1", deadline: Date.now() + (o.timeoutMs ?? 10_000), now: Date.now, actor: "agent:mcp",
    fetch: createMcpFetch({
      base: o.base ?? globalThis.fetch, signal: o.signal ?? new AbortController().signal, maxBytes: MAX,
      onAuthFailure: (s) => { auth.push(s); o.onAuthFailure?.(s); },
    }),
  });
  return { client, auth };
}
/** p を期限まで待つ。過ぎたら何を待っていたかを示して失敗する。どちらでもタイマーを残さない。 */
async function within<T>(p: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_ok, ng) => { timer = setTimeout(() => ng(new Error(`${what}: ${ms} ms 以内に終わらない`)), ms); });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** me() だけを差し替えた client。 */
const withMe = (me: Client["me"]): Client => ({ ...connect("http://127.0.0.1:1").client, me });

test("設定: 作業ディレクトリの親の .isac.yaml を使い、CLAUDE_PROJECT は見ない", (t) => {
  const w = world(t);
  const deep = join(w.project, "空白 と/deep");
  mkdirSync(deep, { recursive: true });
  const c = loadLocal({ ...w.env, CLAUDE_PROJECT: "other" }, resolveProjectDir(null, deep), w.fs);
  assert.deepEqual(
    { projectId: c.projectId, projectSource: c.projectSource, baseUrl: c.baseUrl, apiKey: c.apiKey },
    { projectId: "demo", projectSource: "local", baseUrl: "http://127.0.0.1:1", apiKey: "key-1" },
  );
});

test("設定: .isac.yaml の project_id が無ければ、default_project があっても CONFIG で、HTTP を送らない", async (t) => {
  const s = await serve(t, json(ME));
  const w = world(t, s.url);
  w.writeProject("# project_id なし\n");
  assert.throws(() => loadLocal(w.env, w.project, w.fs), isCode("CONFIG"));
  rmSync(join(w.project, ".isac.yaml"));
  assert.throws(() => loadLocal(w.env, w.project, w.fs), isCode("CONFIG"));
  assert.throws(() => loadLocal({ ...w.env, CLAUDE_PROJECT: "demo" }, w.project, w.fs), isCode("CONFIG"));
  assert.deepEqual(s.requests, []);
});

test("設定: 一時領域の外の .isac.yaml は試験に影響せず、中の親の探索とリンク切れの検出は本物のまま", (t) => {
  const outside = tempDir(t);
  writeFileSync(join(outside, ".isac.yaml"), "project_id: outside\n");
  const w = world(t, undefined, outside);
  const yaml = join(w.project, ".isac.yaml");
  unlinkSync(yaml);
  assert.equal(loadLocal(w.env, w.project, fsReader).projectId, "outside", "前提: 素の fsReader は外まで探す");
  assert.throws(() => loadLocal(w.env, w.project, w.fs), isCode("CONFIG"));
  writeFileSync(join(w.root, ".isac.yaml"), "project_id: parent\n");
  assert.equal(loadLocal(w.env, w.project, w.fs).projectId, "parent");
  symlinkSync(join(w.root, "missing"), yaml);
  assert.throws(() => loadLocal(w.env, w.project, w.fs), isCode("CONFIG"), "リンク切れを無いとみなして親へ進まない");
});

test("--project-dir: 作業ディレクトリより優先し、無い場所・ファイル・リンク切れは CONFIG（パスを文に入れない）", (t) => {
  const w = world(t);
  assert.equal(resolveProjectDir(w.project, w.root), w.project);
  writeFileSync(join(w.root, "file"), "");
  symlinkSync(join(w.root, "missing"), join(w.root, "broken"));
  for (const name of ["missing", "file", "broken", "file/below"]) {
    assert.throws(() => resolveProjectDir(join(w.root, name), w.project), (e) => isCode("CONFIG")(e) && !(e as Error).message.includes(w.root), name);
  }
});

test("--project-dir: リンクの直後の .. は、OS と同じくリンク先の親をたどる。途中が無ければ、後の .. で消える所でも CONFIG", (t) => {
  const w = world(t);
  for (const [dir, id] of [["a", "lexical"], ["b", "linked"]] as const) {
    mkdirSync(join(w.root, dir, "project"), { recursive: true });
    writeFileSync(join(w.root, dir, "project/.isac.yaml"), `project_id: ${id}\n`);
  }
  mkdirSync(join(w.root, "b/sub"));
  symlinkSync(join(w.root, "b/sub"), join(w.root, "a/link"));
  writeFileSync(join(w.root, "a/file"), "");
  // join は .. を文字の上で消すので、生の文字列で渡す
  const raw = `${w.root}/a/link/../project`;
  for (const projectDir of [resolveProjectDir(raw, w.project), resolveProjectDir(null, raw)]) {
    assert.equal(projectDir, join(w.root, "b/project"));
    assert.equal(loadLocal(w.env, projectDir, w.fs).projectId, "linked");
  }
  assert.equal(resolveProjectDir(`${w.root}/a/../a/./project`, w.project), join(w.root, "a/project"), "リンクの無い .. はそのまま使える");
  for (const name of ["missing", "file"]) {
    assert.throws(() => resolveProjectDir(`${w.root}/a/${name}/../project`, w.project), isCode("CONFIG"), name);
  }
});

test("--project-dir のリンクは実体パスに固定し、後でリンク先を変えても固定した場所を見る", (t) => {
  const w = world(t);
  const other = join(w.root, "other");
  mkdirSync(other);
  writeFileSync(join(other, ".isac.yaml"), "project_id: other\n");
  const link = join(w.root, "link");
  symlinkSync(w.project, link);
  const projectDir = resolveProjectDir(link, w.root);
  assert.equal(projectDir, w.project);
  assert.equal(resolveProjectDir(null, link), w.project, "作業ディレクトリのリンクも同じ");
  const fixed: Fixed = { config: loadLocal(w.env, projectDir, w.fs), projectDir, principal: PRINCIPAL };
  unlinkSync(link);
  symlinkSync(other, link);
  assert.deepEqual(checkLocal(fixed, w.env, w.fs), { ok: true });
  assert.equal(loadLocal(w.env, fixed.projectDir, w.fs).projectId, "demo");
});

test("checkLocal: 起動後に URL・鍵・プロジェクト ID のどれかが変われば DENIED で閉じる", (t) => {
  const w = world(t);
  const fixed = w.fix();
  const changes: Array<[string, () => void]> = [
    ["鍵", () => w.writeConfig({ key: "key-2" })],
    ["鍵が無くなる", () => w.writeConfig({ key: "" })],
    ["URL", () => w.writeConfig({ url: "http://127.0.0.1:2" })],
    ["ID", () => w.writeProject("project_id: demo2\n")],
  ];
  for (const [name, change] of changes) {
    change();
    assert.deepEqual(brief(checkLocal(fixed, w.env, w.fs)), { code: "DENIED", close: true }, name);
    w.writeConfig();
    w.writeProject();
    assert.deepEqual(checkLocal(fixed, w.env, w.fs), { ok: true }, `${name}: 戻す`);
  }
});

test("checkLocal: 設定を解決できなくなれば CONFIG で閉じる", (t) => {
  const w = world(t);
  const fixed = w.fix();
  renameSync(w.config, w.config + ".old");
  symlinkSync(join(w.root, "missing"), w.config);
  assert.deepEqual(brief(checkLocal(fixed, w.env, w.fs)), { code: "CONFIG", close: true }, "config.yaml のリンク切れ");
  unlinkSync(w.config);
  w.writeConfig({ rest: "default_project: demo\n" });
  rmSync(join(w.project, ".isac.yaml"));
  assert.deepEqual(brief(checkLocal(fixed, w.env, w.fs)), { code: "CONFIG", close: true }, "同じ ID の default_project には落ちない");
});

test("checkLocal: 関係の無い行だけの変更は同じとみなす", (t) => {
  const w = world(t);
  const fixed = w.fix();
  w.writeConfig({ rest: "default_project: changed\ncontext_mode: summary\n" });
  w.writeProject("# 注記\nproject_id: demo\nteam_id: x\n");
  assert.deepEqual(checkLocal(fixed, w.env, w.fs), { ok: true });
});

const DIFFERENT: Array<[string, Record<string, unknown>]> = [
  ["user_id", { user_id: "u2" }], ["team_id", { team_id: "t2" }], ["team_id が null", { team_id: null }],
  ["is_shared_admin_key", { is_shared_admin_key: true }], ["is_shared_admin_key が無い", { is_shared_admin_key: undefined }],
];

test("本人: 起動時に 3 項目を固定し、どれかが変われば DENIED で閉じる", async (t) => {
  const w = world(t);
  let me: Record<string, unknown> = ME;
  const s = await serve(t, (req, res) => json(me)(req, res));
  const { client } = connect(s.url);
  const fixed: Fixed = { ...w.fix(), principal: await fetchPrincipal(client) };
  assert.deepEqual(fixed.principal, PRINCIPAL);
  assert.deepEqual(await checkPrincipal(fixed, client), { ok: true });
  for (const [name, change] of DIFFERENT) {
    me = { ...ME, ...change };
    assert.deepEqual(brief(await checkPrincipal(fixed, client)), { code: "DENIED", close: true }, name);
  }
  // null で固定した後に値が付くのも違い
  me = { ...ME, team_id: null };
  const noTeam: Fixed = { ...fixed, principal: await fetchPrincipal(client) };
  assert.equal(noTeam.principal.teamId, null);
  assert.deepEqual(await checkPrincipal(noTeam, client), { ok: true });
  me = ME;
  assert.deepEqual(brief(await checkPrincipal(noTeam, client)), { code: "DENIED", close: true });
  // M4 の検知の範囲の外
  me = { ...ME, role: "admin", is_admin: true, projects: [{ project_id: "demo", role: "viewer" }] };
  assert.deepEqual(await checkPrincipal(fixed, client), { ok: true });
});

test("watchPrincipal: 違うときだけ、値を返す前に onChange を 1 回呼び、戻り値と例外は変えない", async (t) => {
  const fixed = world(t).fix();
  const events: string[] = [];
  const watch = (me: Client["me"]) => watchPrincipal(withMe(me), fixed, () => { events.push("change"); });

  const same = { ...ME };
  assert.equal(await watch(async () => same).me(), same);
  assert.equal(events.length, 0);

  for (const [name, change] of DIFFERENT) {
    const value = { ...ME, ...change } as Awaited<ReturnType<Client["me"]>>;
    if (value.is_shared_admin_key === undefined) value.is_shared_admin_key = null;
    events.length = 0;
    const got = await watch(async () => value).me().then((v) => { events.push("returned"); return v; });
    assert.equal(got, value, name);
    assert.deepEqual(events, ["change", "returned"], name);
  }

  events.length = 0;
  const error = new IsacError("UNAVAILABLE", "x");
  await assert.rejects(watch(async () => { throw error; }).me(), (e) => e === error);
  assert.equal(events.length, 0);
});

test("watchPrincipal: me 以外の操作はそのまま通す", async (t) => {
  const fixed = world(t).fix();
  const s = await serve(t, json({ scene: [], extra: [] }));
  const { client } = connect(s.url);
  const watched = watchPrincipal(client, fixed, () => assert.fail("呼ばない"));
  assert.deepEqual(await watched.find("demo", FIND), { scene: [], extra: [] });
  assert.deepEqual(s.requests, ["POST /context/demo/find"]);
});

test("/me の失敗の分類と、接続を閉じるかどうか", async (t) => {
  const fixed = world(t).fix();
  const cases: Array<[string, Handler, string, boolean]> = [
    ["401", json({}, 401), "AUTH", true],
    ["403", json({}, 403), "DENIED", true],
    ["500", json({}, 500), "UNAVAILABLE", false],
    ["429", json({}, 429), "RATE_LIMITED", false],
    ["404（古いサービス）", json({}, 404), "UNSUPPORTED", false],
    ["不正な JSON", json("{"), "INVALID_RESPONSE", false],
    ["形の違う JSON", json({ team_id: null }), "INVALID_RESPONSE", false],
    ["空の本文", json(""), "INVALID_RESPONSE", false],
    ["応答なしの時間切れ", () => { /* 返さない */ }, "UNAVAILABLE", false],
    ["本文の途中の時間切れ", endless(200), "UNAVAILABLE", false],
    ["接続の切断", (_req, res) => { res.destroy(); }, "UNAVAILABLE", false],
  ];
  for (const [name, handler, code, close] of cases) {
    const s = await serve(t, handler);
    const timeoutMs = name.includes("時間切れ") ? 200 : 10_000;
    assert.deepEqual(brief(await checkPrincipal(fixed, connect(s.url, { timeoutMs }).client)), { code, close }, name);
    // 起動時の取得でも、同じコードで失敗する
    await assert.rejects(fetchPrincipal(connect(s.url, { timeoutMs }).client), isCode(code), name);
    assert.deepEqual(s.requests, ["GET /me", "GET /me"], `${name}: 送り直さない`);
  }
});

test("本文の上限: 4 MiB − 1 バイトとちょうどは通り、1 バイト超えると INVALID_RESPONSE（文字数ではなくバイト数）", async (t) => {
  let bytes = 0;
  // 3 バイトの文字で埋める。文字数で数える実装は、上限を超えても通してしまう
  const s = await serve(t, (req, res) => {
    const base = req.url === "/me" ? ME : { scene: [], extra: [] };
    const room = bytes - Buffer.byteLength(JSON.stringify({ ...base, pad: "" }));
    const text = JSON.stringify({ ...base, pad: "あ".repeat(Math.floor(room / 3)) + "a".repeat(room % 3) });
    assert.equal(Buffer.byteLength(text), bytes);
    json(text)(req, res);
  });
  const { client } = connect(s.url);
  for (bytes of [MAX - 1, MAX]) {
    assert.deepEqual(await client.find("demo", FIND), { scene: [], extra: [] }, String(bytes));
    assert.deepEqual(await client.me(), ME, String(bytes));
  }
  bytes = MAX + 1;
  await assert.rejects(client.find("demo", FIND), isCode("INVALID_RESPONSE"));
  await assert.rejects(client.me(), isCode("INVALID_RESPONSE"));
});

test("本文の上限: 終わらない本文は、超えた時点で失敗し、接続を閉じる", async (t) => {
  const s = await serve(t, (_req, res) => { res.writeHead(200).write(Buffer.alloc(MAX + 1, 0x20)); });
  await assert.rejects(connect(s.url).client.me(), isCode("INVALID_RESPONSE"));
  await s.allClosed();
});

test("失敗の応答: 本文が終わらなくても状態コードで決まり、接続を閉じる", async (t) => {
  for (const [status, code] of [
    [400, "INVALID_INPUT"], [401, "AUTH"], [403, "DENIED"], [404, "NOT_FOUND"], [429, "RATE_LIMITED"], [500, "UNAVAILABLE"], [503, "UNAVAILABLE"],
    [600, "UNAVAILABLE"], [999, "UNAVAILABLE"],
  ] as Array<[number, string]>) {
    const s = await serve(t, endless(status));
    const start = performance.now();
    await assert.rejects(connect(s.url).client.find("demo", FIND), isCode(code), String(status));
    assert.ok(performance.now() - start < 2_000, `${status}: 期限（10 秒）を待たない`);
    await s.allClosed();
  }
});

test("リダイレクトは追わずに INVALID_RESPONSE", async (t) => {
  const s = await serve(t, (_req, res) => { res.writeHead(302, { location: "/elsewhere" }).end(); });
  await assert.rejects(connect(s.url).client.me(), isCode("INVALID_RESPONSE"));
  assert.deepEqual(s.requests, ["GET /me"]);
});

test("401・403 は、本文を待たず、呼び出し元が失敗を受け取る前に 1 回だけ知らせる", async (t) => {
  for (const status of [401, 403] as const) {
    const s = await serve(t, endless(status));
    const events: string[] = [];
    // 知らせを受けて接続全体の信号が立っても、原因の要求は通信の中断ではなく元のコードで失敗する
    const closing = new AbortController();
    const { client } = connect(s.url, { signal: closing.signal, onAuthFailure: (x) => { events.push(`auth ${x}`); closing.abort(); } });
    await client.find("demo", FIND).catch((e: unknown) => { events.push(`rejected ${(e as IsacError).code}`); });
    assert.deepEqual(events, [`auth ${status}`, `rejected ${status === 401 ? "AUTH" : "DENIED"}`]);
  }
  for (const status of [200, 400, 402, 404, 429, 500]) {
    const s = await serve(t, json(ME, status));
    const { client, auth } = connect(s.url);
    await client.me().catch(() => { /* 分類は別の試験で見る */ });
    assert.deepEqual(auth, [], String(status));
  }
});

test("閉じる信号: 送信中の要求が 100 ms 以内に失敗し、受け口の接続が閉じる", async (t) => {
  for (const [name, handler] of [["ヘッダーの前", () => { /* 返さない */ }], ["本文の途中", endless(200)]] as Array<[string, Handler]>) {
    let started!: () => void;
    const inFlight = new Promise<void>((ok) => { started = ok; });
    const s = await serve(t, (req, res) => { handler(req, res); if (name === "ヘッダーの前") started(); });
    const base: typeof fetch = async (...a) => { const r = await fetch(...a); if (name === "本文の途中") started(); return r; };
    const closing = new AbortController();
    try {
      // 成否を値にして、待つ前に失敗しても未処理の例外にしない
      const outcome = connect(s.url, { signal: closing.signal, base }).client.find("demo", FIND)
        .then(() => "成功", (e: unknown) => (e instanceof IsacError ? e.code : String(e)));
      const early = outcome.then((r) => assert.fail(`${name}: 中断する前に要求が終わった（${r}）`));
      await within(Promise.race([inFlight, early]), `${name}: 要求の開始`);
      // 開始の直後に自分で失敗した要求を、中断による失敗と取り違えない。タイマーは中断で消える
      await Promise.race([early, sleep(20, undefined, { signal: closing.signal })]);
      const start = performance.now();
      closing.abort();
      const result = await within(outcome, `${name}: 中断した要求`);
      const elapsed = performance.now() - start;
      assert.equal(result, "UNAVAILABLE", name);
      assert.ok(elapsed < 100, `${name}: ${elapsed} ms`);
    } finally {
      closing.abort();
    }
    await s.allClosed();
  }
});

test("閉じる信号が立った後の要求は送らない", async (t) => {
  const s = await serve(t, json(ME));
  await assert.rejects(connect(s.url, { signal: AbortSignal.abort() }).client.me(), isCode("UNAVAILABLE"));
  assert.deepEqual(s.requests, []);
});
