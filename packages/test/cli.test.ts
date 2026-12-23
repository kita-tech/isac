// 生成物 dist/cli.mjs を子プロセスで起動し、標準入出力・終了値・接続先の決め方を確かめる。
// 接続先は 127.0.0.1 の node:http のスタブ。HOME・ISAC_GLOBAL_DIR・cwd は一時ディレクトリで、
// 本人の MEMORY_SERVICE_URL・ISAC_MEMORY_API_KEY は子に渡さない。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { checkResponse } from "./schema-check";
import { buildHashFiles, computeBuildHash } from "../cli/src/buildhash";
import { cacheFiles } from "../adapters/claude/src/identity";
import { statePaths } from "../runtime/src/turn/store";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ISAC = resolve(PKG, "..");
const CLI = join(PKG, "dist", "cli.mjs");

const TMP = mkdtempSync(join(tmpdir(), "isac-cli-test-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

type Rec = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Handler = (r: Rec, res: ServerResponse) => void;

/** 要求を記録するスタブ。handler が無いパスは 500。 */
async function stub(handler: Handler) {
  const reqs: Rec[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const r = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      reqs.push(r);
      handler(r, res);
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    reqs,
    close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }),
  };
}
const sendJson = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** プロジェクト（.isac.yaml）と HOME を一時ディレクトリに作る。 */
function workspace(projectId = "demo", configYaml = "") {
  const root = mkdtempSync(join(TMP, "ws-"));
  const home = join(root, "home");
  const globalDir = join(home, ".isac");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "config.yaml"), configYaml);
  const proj = join(root, "proj");
  const sub = join(proj, "sub", "deeper");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(proj, ".isac.yaml"), `project_id: ${projectId}\n`);
  return { home, globalDir, proj, sub };
}

type RunOpts = { url?: string; cwd: string; home: string; globalDir: string; args?: string[]; stdin: string | Buffer };
type RunResult = { code: number | null; stdout: string; stderr: string; ms: number };

function baseEnv(home: string, globalDir: string, url?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, ISAC_GLOBAL_DIR: globalDir, LANG: "C.UTF-8" };
  if (url) env.MEMORY_SERVICE_URL = url;
  return env;
}

function runRaw(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin: string | Buffer): Promise<RunResult> {
  const t0 = Date.now();
  return new Promise((ok, ng) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.stdin.on("error", () => {});
    child.on("error", ng);
    child.on("close", (code) =>
      ok({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), ms: Date.now() - t0 }));
    child.stdin.end(stdin);
  });
}

function run(o: RunOpts): Promise<RunResult> {
  return runRaw(process.execPath, [CLI, ...(o.args ?? ["--json"])], o.cwd, baseEnv(o.home, o.globalDir, o.url), o.stdin);
}

const STDERR_RE = /^isac memory (find|read|save|report|-) (ok|[A-Z_]+) \d+ms\n$/;

/** (f) 標準出力は応答 1 件と改行だけ・形は response.schema.json・標準エラーは 1 行。 */
function parseOut(r: RunResult): any {
  assert.ok(r.stdout.endsWith("\n"), "末尾は改行");
  assert.equal(r.stdout.indexOf("\n"), r.stdout.length - 1, "標準出力は 1 行だけ");
  const res = JSON.parse(r.stdout);
  assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
  assert.match(r.stderr, STDERR_RE, `標準エラーは 1 行: ${JSON.stringify(r.stderr)}`);
  assert.ok(!/at .*\(.*:\d+:\d+\)/.test(r.stdout + r.stderr), "スタックを出さない");
  return res;
}
function expectError(r: RunResult, code: string, exit: number) {
  const res = parseOut(r);
  assert.equal(res.ok, false, r.stdout);
  assert.equal(res.error.code, code, r.stdout);
  assert.equal(r.code, exit);
  assert.ok(r.stderr.includes(` ${code} `));
  return res;
}

const FIND_ONE = { v: 1, op: "find", input: { scenes: ["design"], query: "記憶の取得を共通化する" } };
const SAVE_NEW = {
  v: 1, op: "save",
  input: { type: "knowledge", content: "試験環境で同じ記憶を読み返せた。", headline: "引き継ぎ試験の結果", category: "test", tags: ["agent-runtime"], scenes: ["test"] },
};
const findOneStub: Handler = (_r, res) =>
  sendJson(res, { scene: [{ id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] }], extra: [] });

test("(a) 環境変数の URL だけに送り、サブディレクトリから親の project_id を 1 回だけエンコードする", async () => {
  const envStub = await stub(findOneStub);
  const cfgStub = await stub(findOneStub);
  try {
    const ws = workspace("demo+%E3", `memory_service_url: ${cfgStub.url}\n`);
    const r = await run({ ...ws, url: envStub.url, cwd: ws.sub, stdin: JSON.stringify(FIND_ONE) });
    const res = parseOut(r);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(res.ok, true);
    assert.equal(res.data.scene[0].id, "m1");
    assert.equal(envStub.reqs.length, 1);
    assert.equal(envStub.reqs[0].url, "/context/demo%2B%25E3/find");
    assert.equal(cfgStub.reqs.length, 0, "config.yaml 側には送らない");
    // 環境変数が無ければ config.yaml の URL を使う（対照）
    const r2 = await run({ ...ws, cwd: ws.sub, stdin: JSON.stringify(FIND_ONE) });
    assert.equal(r2.code, 0, r2.stdout);
    assert.equal(cfgStub.reqs.length, 1);
    assert.equal(envStub.reqs.length, 1);
  } finally {
    await envStub.close();
    await cfgStub.close();
  }
});

test("(b) save-new → find → read で ID・本文・revision が一致し、/usage/report は 0 回", async () => {
  const saved = new Map<string, any>();
  const s = await stub((r, res) => {
    if (r.method === "POST" && r.url === "/store") {
      const b = JSON.parse(r.body);
      const id = `mem_${saved.size + 1}`;
      saved.set(id, { ...b, id, revision: 1 });
      return sendJson(res, { id, created: true, revision: 1, warnings: [] });
    }
    if (r.method === "POST" && r.url === "/context/demo/find") {
      const b = JSON.parse(r.body);
      const scene = [...saved.values()]
        .filter((m) => m.scenes.some((x: string) => b.scenes.includes(x)))
        .map((m) => ({ id: m.id, headline: m.headline, review_flag: null, scenes: m.scenes }));
      return sendJson(res, { scene, extra: [] });
    }
    const m = /^\/memory\/([^/?]+)$/.exec(r.url);
    if (r.method === "GET" && m && saved.has(m[1])) {
      const x = saved.get(m[1]);
      return sendJson(res, {
        id: x.id, scope: x.scope, scope_id: x.scope_id, type: x.type, content: x.content, headline: x.headline,
        revision: x.revision, review_flag: null, deprecated: false, provisional: false,
      });
    }
    sendJson(res, { detail: "no route" }, 404);
  });
  try {
    const ws = workspace();
    const opts = { ...ws, url: s.url, cwd: ws.proj, args: ["--json", "--agent", "codex"] };
    const r1 = parseOut(await run({ ...opts, stdin: JSON.stringify(SAVE_NEW) }));
    assert.equal(r1.ok, true, JSON.stringify(r1));
    const id = r1.data.id;
    const storeReq = s.reqs.find((x) => x.url === "/store")!;
    assert.equal(storeReq.headers["x-isac-actor"], "agent:codex");
    assert.equal(JSON.parse(storeReq.body).source, "agent:codex");

    const r2 = parseOut(await run({ ...opts, stdin: JSON.stringify({ v: 1, op: "find", input: { scenes: ["test"], query: "引き継ぎ試験" } }) }));
    assert.deepEqual(r2.data.scene.map((h: any) => h.id), [id]);

    const r3 = parseOut(await run({ ...opts, args: ["--json", "--agent=codex"], stdin: JSON.stringify({ v: 1, op: "read", input: { id } }) }));
    assert.equal(r3.data.id, id);
    assert.equal(r3.data.content, SAVE_NEW.input.content);
    assert.equal(r3.data.revision, r1.data.revision);
    assert.equal(s.reqs.filter((x) => x.url.startsWith("/usage/report")).length, 0);
    assert.equal(s.reqs.length, 3);
  } finally {
    await s.close();
  }
});

test("(c) stdin-edge: 空・2 件・1 MiB 超・不正な UTF-8・BOM 2 つは INVALID_INPUT で送信 0 回、BOM 1 つと 1 MiB ちょうどは受理", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const base = { ...ws, url: s.url, cwd: ws.proj };
    const one = JSON.stringify(FIND_ONE);
    const LIMIT = 1_048_576;
    const bad: (string | Buffer)[] = [
      "",
      "  \n\t ",
      "{}{}",
      `${one}${one}`,
      one + " ".repeat(LIMIT + 1 - Buffer.byteLength(one)),
      "\uFEFF\uFEFF" + one,
      Buffer.concat([Buffer.from('{"v":1,"op":"find","input":{"scenes":["design"],"query":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}}')]),
    ];
    for (const input of bad) {
      const r = await run({ ...base, stdin: input });
      expectError(r, "INVALID_INPUT", 2);
    }
    // 10 MiB を流しても上限で読むのをやめて終わる
    const big = await run({ ...base, stdin: Buffer.alloc(10 * LIMIT, 0x20) });
    expectError(big, "INVALID_INPUT", 2);
    assert.equal(s.reqs.length, 0, "不正な入力では送らない");

    const ok1 = parseOut(await run({ ...base, stdin: "\uFEFF" + one }));
    assert.equal(ok1.ok, true);
    const exact = one + " ".repeat(LIMIT - Buffer.byteLength(one));
    assert.equal(Buffer.byteLength(exact), LIMIT);
    const ok2 = parseOut(await run({ ...base, stdin: exact }));
    assert.equal(ok2.ok, true);
    assert.equal(s.reqs.length, 2);
  } finally {
    await s.close();
  }
});

test("(d) 引数: --json 必須、--agent は cli|claude-code|codex だけ", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const base = { ...ws, url: s.url, cwd: ws.proj, stdin: JSON.stringify(FIND_ONE) };
    const bad = [
      ["--json", "--agent", "gemini"],
      ["--json", "--agent=gemini"],
      // mcp は Runtime の実行元の型にはあるが、利用者が名乗ることはできない
      ["--json", "--agent", "mcp"],
      ["--json", "--agent=mcp"],
      ["--json", "--agent"],
      ["--json", "--agent="],
      [],
      ["--agent", "codex"],
      ["--json", "--json"],
      ["--json", "extra"],
      ["--json", "--agent", "codex", "--agent", "cli"],
    ];
    for (const args of bad) expectError(await run({ ...base, args }), "INVALID_INPUT", 2);
    assert.equal(s.reqs.length, 0);
    for (const args of [["--json"], ["--json", "--agent", "cli"], ["--agent=claude-code", "--json"]]) {
      const r = await run({ ...base, args });
      assert.equal(parseOut(r).ok, true, `${args.join(" ")}: ${r.stdout}`);
    }
  } finally {
    await s.close();
  }
});

test("(e) ビルドの後にソースが変わると CONFIG で再ビルドを案内し、送信しない", async () => {
  const s = await stub(findOneStub);
  const target = join(PKG, "runtime", "src", "limits.ts");
  const orig = readFileSync(target);
  try {
    const ws = workspace();
    appendFileSync(target, "\n");
    const r = await run({ ...ws, url: s.url, cwd: ws.proj, stdin: JSON.stringify(FIND_ONE) });
    const res = expectError(r, "CONFIG", 2);
    assert.ok(res.error.message.includes(`cd ${ISAC}/packages && npm ci && npm run build`), res.error.message);
    assert.equal(s.reqs.length, 0);
  } finally {
    writeFileSync(target, orig);
    await s.close();
  }
});

test("(e2) 生成物が古いときは、入力が不正でも INVALID_INPUT ではなく CONFIG で再ビルドを案内する（入力の検査より先に確かめる）", async () => {
  const s = await stub(findOneStub);
  const target = join(PKG, "runtime", "src", "limits.ts");
  const orig = readFileSync(target);
  try {
    const ws = workspace();
    appendFileSync(target, "\n");
    // v が 2・知らない op: 生成物が新しければ INVALID_INPUT になる要求
    const r = await run({ ...ws, url: s.url, cwd: ws.proj, stdin: JSON.stringify({ v: 2, op: "find", input: {} }) });
    const res = expectError(r, "CONFIG", 2);
    assert.ok(res.error.message.includes("npm run build"), res.error.message);
    assert.equal(s.reqs.length, 0);
  } finally {
    writeFileSync(target, orig);
    await s.close();
  }
  // 戻した後は同じ要求が INVALID_INPUT（生成物は新しい）
  const ws = workspace();
  expectError(await run({ ...ws, cwd: ws.proj, stdin: JSON.stringify({ v: 2, op: "find", input: {} }) }), "INVALID_INPUT", 2);
});

test("接続先の URL が不正（スキーム無し・利用者名とパスワード入り・クエリ・フラグメント）は CONFIG で終了 2、送信 0 回、URL を出さない", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const port = new URL(s.url).port;
    for (const url of [
      `127.0.0.1:${port}`,
      `http://u:p@127.0.0.1:${port}/`,
      `http://127.0.0.1:${port}/?x=1`,
      `http://127.0.0.1:${port}#f`,
    ]) {
      for (const stdin of [FIND_ONE, SAVE_NEW]) {
        const r = await run({ ...ws, url, cwd: ws.proj, stdin: JSON.stringify(stdin) });
        const res = expectError(r, "CONFIG", 2);
        assert.equal(res.error.retryable, false);
        assert.ok(!r.stdout.includes("127.0.0.1") && !r.stderr.includes("127.0.0.1"), r.stdout);
        assert.ok(!r.stdout.includes("u:p"), r.stdout);
      }
    }
    assert.equal(s.reqs.length, 0);
  } finally {
    await s.close();
  }
});

test("computeBuildHash: 対象のファイルが欠けていれば null、そろっていれば 64 桁の 16 進", () => {
  assert.equal(computeBuildHash(mkdtempSync(join(TMP, "empty-"))), null);
  const h = computeBuildHash(ISAC);
  assert.match(h ?? "", /^[0-9a-f]{64}$/);
  const files = buildHashFiles(ISAC);
  for (const f of ["packages/package-lock.json", "packages/package.json", "packages/scripts/build.mjs", "packages/tsconfig.json", "packages/cli/src/main.ts"]) {
    assert.ok(files.includes(f), f);
  }
  assert.deepEqual([...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), files, "パスの順に並ぶ");
});

test("(g) 403 の find は終了 3（DENIED）、期限切れは終了 4（UNAVAILABLE・retryable）", async () => {
  const denied = await stub((_r, res) => sendJson(res, { detail: "forbidden" }, 403));
  const hang = await stub(() => { /* 応答しない */ });
  try {
    const ws = workspace();
    const r = await run({ ...ws, url: denied.url, cwd: ws.proj, stdin: JSON.stringify(FIND_ONE) });
    const res = expectError(r, "DENIED", 3);
    assert.equal(res.error.retryable, false);
    const r2 = await run({ ...ws, url: hang.url, cwd: ws.proj, stdin: JSON.stringify(FIND_ONE) });
    const res2 = expectError(r2, "UNAVAILABLE", 4);
    assert.equal(res2.error.retryable, true);
    assert.equal(hang.reqs.length, 1, "送り直さない");
    assert.ok(r2.ms >= 9_000 && r2.ms < 15_000, `期限は 10 秒: ${r2.ms}ms`);
  } finally {
    await denied.close();
    await hang.close();
  }
});

test("ログに検索語・本文を出さない。report とターン付きは UNSUPPORTED", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const base = { ...ws, url: s.url, cwd: ws.proj };
    const r = await run({ ...base, stdin: JSON.stringify(FIND_ONE) });
    assert.equal(parseOut(r).ok, true);
    assert.ok(!r.stderr.includes("記憶の取得"));
    assert.equal(r.stderr.split(" ").slice(0, 4).join(" "), "isac memory find ok");
    const rep = await run({ ...base, stdin: JSON.stringify({ v: 1, op: "report", input: { turn: "abcd1234", use: [], skip: [], unread: "rest" } }) });
    expectError(rep, "UNSUPPORTED", 2);
    const turn = await run({ ...base, stdin: JSON.stringify({ v: 1, op: "find", input: { ...FIND_ONE.input, turn: "abcd1234" } }) });
    expectError(turn, "UNSUPPORTED", 2);
    expectError(await run({ ...base, stdin: "[1]" }), "INVALID_INPUT", 2);
    assert.equal(s.reqs.length, 1);
  } finally {
    await s.close();
  }
});

test("cli-none-unsupported: 単発の none は UNSUPPORTED。--session は今と同じ INVALID_INPUT、report は今と同じ UNSUPPORTED", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const base = { ...ws, url: s.url, cwd: ws.proj };
    const none = JSON.stringify({ v: 1, op: "none", input: { turn: "abcd1234" } });
    const r = expectError(await run({ ...base, stdin: none }), "UNSUPPORTED", 2);
    assert.equal(r.error.message, "none は --session を付けたときだけ使えます");
    // 入力の正しさに関わらず
    expectError(await run({ ...base, stdin: JSON.stringify({ v: 1, op: "none", input: {} }) }), "UNSUPPORTED", 2);
    const withSession = expectError(await run({ ...base, args: ["--json", "--session", "a".repeat(64)], stdin: none }), "INVALID_INPUT", 2);
    assert.equal(withSession.error.message, "使える引数は --json と --agent だけです");
    const rep = JSON.stringify({ v: 1, op: "report", input: { turn: "abcd1234", use: [], skip: [], unread: "rest" } });
    expectError(await run({ ...base, stdin: rep }), "UNSUPPORTED", 2);
    assert.equal(s.reqs.length, 0);
  } finally {
    await s.close();
  }
});

test("oneshot-cli-ignores-offline: 通信失敗の記録がある一時 HOME でも、単発の find・read・save は通信し、記録のファイルは変わらない", async () => {
  const s = await stub((r, res) => {
    if (r.method === "POST" && r.url === "/store") return sendJson(res, { id: "mem_1", created: true, revision: 1, warnings: [] });
    if (r.method === "GET" && r.url === "/memory/m1") {
      return sendJson(res, {
        id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "本文", headline: "見出し",
        revision: 1, review_flag: null, deprecated: false, provisional: false,
      });
    }
    return findOneStub(r, res);
  });
  try {
    const ws = workspace();
    // Hook と同じ置き場・名前の記録（鍵なしの指紋は "none"）。30 秒の間は Hook なら通信を省く
    const off = cacheFiles(statePaths(ws.globalDir), { baseUrl: s.url, keyFingerprint: "none", projectId: "demo" }).offline;
    mkdirSync(dirname(off), { recursive: true });
    const rec = JSON.stringify({ v: 1, at: Date.now() });
    writeFileSync(off, rec);
    const base = { ...ws, url: s.url, cwd: ws.proj };
    assert.equal(parseOut(await run({ ...base, stdin: JSON.stringify(FIND_ONE) })).ok, true);
    assert.equal(parseOut(await run({ ...base, stdin: JSON.stringify({ v: 1, op: "read", input: { id: "m1" } }) })).ok, true);
    assert.equal(parseOut(await run({ ...base, stdin: JSON.stringify(SAVE_NEW) })).ok, true);
    assert.deepEqual(s.reqs.map((x) => `${x.method} ${x.url}`), ["POST /context/demo/find", "GET /memory/m1", "POST /store"]);
    assert.equal(readFileSync(off, "utf8"), rec, "記録のファイルは変わらない");
  } finally {
    await s.close();
  }
});

test("設定の不備（project_id が無い）は CONFIG", async () => {
  const s = await stub(findOneStub);
  try {
    const ws = workspace();
    const cwd = mkdtempSync(join(TMP, "noproj-"));
    expectError(await run({ ...ws, url: s.url, cwd, stdin: JSON.stringify(FIND_ONE) }), "CONFIG", 2);
    assert.equal(s.reqs.length, 0);
  } finally {
    await s.close();
  }
});

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
test("一番近い .isac.yaml が読めない（chmod 000）と、親の project_id を使わずに CONFIG・終了 2、送信 0 回", {
  skip: IS_ROOT ? "root では chmod 000 でも読めるので確かめられない" : false,
}, async () => {
  const s = await stub(findOneStub);
  const ws = workspace("parentproj");
  const child = join(ws.proj, "sub");
  const yaml = join(child, ".isac.yaml");
  writeFileSync(yaml, "project_id: childproj\n");
  chmodSync(yaml, 0o000);
  try {
    for (const stdin of [FIND_ONE, SAVE_NEW]) {
      const r = await run({ ...ws, url: s.url, cwd: ws.sub, stdin: JSON.stringify(stdin) });
      const res = expectError(r, "CONFIG", 2);
      assert.ok(!r.stdout.includes("parentproj") && !r.stdout.includes("childproj"), r.stdout);
    }
    assert.equal(s.reqs.length, 0);
  } finally {
    chmodSync(yaml, 0o644);
    await s.close();
  }
});

test("一番近い .isac.yaml がリンク切れ・ディレクトリなら、親の project_id を使わずに CONFIG・終了 2、送信 0 回。普通のファイルへのリンクは使う", async () => {
  const s = await stub(findOneStub);
  try {
    const cases: [string, (p: string) => void][] = [
      ["dangling", (p) => symlinkSync(join(p, "..", "no-such-file.yaml"), p)],
      ["directory", (p) => mkdirSync(p)],
    ];
    for (const [name, make] of cases) {
      const ws = workspace("parentproj");
      make(join(ws.proj, "sub", ".isac.yaml"));
      for (const stdin of [FIND_ONE, SAVE_NEW]) {
        const r = await run({ ...ws, url: s.url, cwd: ws.sub, stdin: JSON.stringify(stdin) });
        expectError(r, "CONFIG", 2);
        assert.ok(!r.stdout.includes("parentproj"), `${name}: ${r.stdout}`);
      }
    }
    assert.equal(s.reqs.length, 0);
    // 普通のファイルへのリンクは、リンクの先の project_id を使う
    const ws = workspace("parentproj");
    const target = join(ws.proj, "real.yaml");
    writeFileSync(target, "project_id: linked\n");
    symlinkSync(target, join(ws.proj, "sub", ".isac.yaml"));
    const r = await run({ ...ws, url: s.url, cwd: ws.sub, stdin: JSON.stringify(FIND_ONE) });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(s.reqs.length, 1);
    assert.equal(s.reqs[0].url, "/context/linked/find");
  } finally {
    await s.close();
  }
});

test("config.yaml がリンク切れ・ディレクトリのとき: 環境変数と .isac.yaml で決まれば見ずに成功、URL が要れば CONFIG・送信 0 回", async () => {
  const s = await stub(findOneStub);
  try {
    const cases: [string, (p: string) => void][] = [
      ["dangling", (p) => symlinkSync(join(p, "..", "no-such-config.yaml"), p)],
      ["directory", (p) => mkdirSync(p)],
    ];
    for (const [name, make] of cases) {
      const ws = workspace();
      const cfgPath = join(ws.globalDir, "config.yaml");
      rmSync(cfgPath);
      make(cfgPath);
      // URL が要る（環境変数に無い）→ CONFIG。送らない
      const before = s.reqs.length;
      const bad = await run({ ...ws, cwd: ws.proj, stdin: JSON.stringify(FIND_ONE) });
      expectError(bad, "CONFIG", 2);
      assert.equal(s.reqs.length, before, name);
      // 環境変数に URL と鍵があり、.isac.yaml で決まる → 見ないので成功
      const r = await runRaw(process.execPath, [CLI, "--json"], ws.proj,
        { ...baseEnv(ws.home, ws.globalDir, s.url), ISAC_MEMORY_API_KEY: "k-env" }, JSON.stringify(FIND_ONE));
      assert.equal(r.code, 0, `${name}: ${r.stdout}${r.stderr}`);
    }
    assert.equal(s.reqs.length, 2);
  } finally {
    await s.close();
  }
});

test("config.yaml が読めない（chmod 000）とき: 環境変数と .isac.yaml で決まれば読まずに成功、URL が要れば CONFIG", {
  skip: IS_ROOT ? "root では chmod 000 でも読めるので確かめられない" : false,
}, async () => {
  const s = await stub(findOneStub);
  const ws = workspace();
  const cfgPath = join(ws.globalDir, "config.yaml");
  chmodSync(cfgPath, 0o000);
  try {
    const env = { ...baseEnv(ws.home, ws.globalDir, s.url), ISAC_MEMORY_API_KEY: "k-env" };
    const ok = await runRaw(process.execPath, [CLI, "--json"], ws.proj, env, JSON.stringify(FIND_ONE));
    assert.equal(parseOut(ok).ok, true, ok.stdout);
    assert.equal(s.reqs.length, 1);
    assert.equal(s.reqs[0].headers["x-api-key"], "k-env");
    const noUrl = { ...baseEnv(ws.home, ws.globalDir), ISAC_MEMORY_API_KEY: "k-env" };
    expectError(await runRaw(process.execPath, [CLI, "--json"], ws.proj, noUrl, JSON.stringify(FIND_ONE)), "CONFIG", 2);
    assert.equal(s.reqs.length, 1);
  } finally {
    chmodSync(cfgPath, 0o644);
    await s.close();
  }
});

// ---- bin/isac memory（Bash の分岐） ----

/** node を含まない PATH 用に、bin/isac が使うコマンドだけを置いたディレクトリ。 */
function toolDir(extra: Record<string, string> = {}): string {
  const d = mkdtempSync(join(TMP, "bin-"));
  for (const t of ["bash", "dirname", "readlink", "cat"]) {
    const p = execFileSync("bash", ["-c", `command -v ${t}`]).toString().trim();
    symlinkSync(p, join(d, t));
  }
  for (const [name, body] of Object.entries(extra)) {
    writeFileSync(join(d, name), body);
    chmodSync(join(d, name), 0o755);
  }
  return d;
}
const CONFIG_LINE_RE = /^\{"v":1,"ok":false,"error":\{"code":"CONFIG","message":"[^"\\]+","retryable":false\}\}\n$/;

test("bin/isac memory: node が無い・Node 23・生成物が無いと CONFIG の JSON 1 行で終了 2", async () => {
  const ws = workspace();
  const stdin = JSON.stringify(FIND_ONE);
  const isacBin = join(ISAC, "bin", "isac");
  const env = (path: string) => ({ PATH: path, HOME: ws.home, ISAC_GLOBAL_DIR: ws.globalDir });

  const nn = toolDir();
  const noNode = await runRaw(join(nn, "bash"), [isacBin, "memory", "--json"], ws.proj, env(nn), stdin);
  assert.equal(noNode.code, 2);
  assert.match(noNode.stdout, CONFIG_LINE_RE);
  assert.deepEqual(checkResponse(JSON.parse(noNode.stdout)), []);

  const old = toolDir({ node: "#!/bin/bash\nif [ \"$1\" = \"-p\" ]; then echo 23.11.0; exit 0; fi\necho CALLED >&2; exit 0\n" });
  const r23 = await runRaw(join(old, "bash"), [isacBin, "memory", "--json"], ws.proj, env(old), stdin);
  assert.equal(r23.code, 2);
  assert.match(r23.stdout, CONFIG_LINE_RE);
  assert.ok(!r23.stderr.includes("CALLED"), "Node 23 では cli.mjs を起動しない");

  // 生成物の無い ISAC（bin/isac だけを写す）
  const fake = mkdtempSync(join(TMP, "isac-src-"));
  mkdirSync(join(fake, "bin"));
  copyFileSync(isacBin, join(fake, "bin", "isac"));
  const noDist = await runRaw("bash", [join(fake, "bin", "isac"), "memory", "--json"], ws.proj, env(process.env.PATH ?? ""), stdin);
  assert.equal(noDist.code, 2);
  assert.match(noDist.stdout, CONFIG_LINE_RE);

  // そろっていれば cli.mjs に引数ごと渡す（不正な --agent は cli.mjs の INVALID_INPUT）
  const pass = await runRaw("bash", [isacBin, "memory", "--json", "--agent", "gemini"], ws.proj, env(process.env.PATH ?? ""), stdin);
  expectError(pass, "INVALID_INPUT", 2);
});
