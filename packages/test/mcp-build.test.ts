// MCP サーバーの引数、SDK を束ねた生成物、ほかの生成物との隔離を確かめる。
// 子プロセスの環境は空から作り、本人の設定・接続先・鍵を渡さない。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { IsacError } from "../client/src/errors";
import { buildHashFiles } from "../cli/src/buildhash";
import { parseServeArgs } from "../mcp-server/src/args";

const MCP = resolve("dist/mcp.mjs");

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "isac mcp '試験' "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cleanEnv = (home: string) => ({ HOME: home, ISAC_GLOBAL_DIR: join(home, ".isac"), PATH: "/usr/bin:/bin" });

test("parseServeArgs: 受け付ける形", () => {
  for (const [argv, projectDir] of [
    [["serve", "--stdio"], null],
    [["serve", "--stdio", "--project-dir", "/a"], "/a"],
    [["serve", "--stdio", "--project-dir=/a"], "/a"],
    [["serve", "--project-dir", "/a", "--stdio"], "/a"],
    [["serve", "--stdio", "--project-dir", "/空白 と=日本語"], "/空白 と=日本語"],
    [["serve", "--stdio", "--project-dir=/空白 と=日本語"], "/空白 と=日本語"],
  ] as Array<[string[], string | null]>) {
    assert.deepEqual(parseServeArgs(argv), { projectDir }, JSON.stringify(argv));
  }
});

test("parseServeArgs: 使えない形は INVALID_INPUT", () => {
  for (const argv of [
    [], ["--stdio"], ["--stdio", "serve"], ["run", "--stdio"],
    ["serve"], ["serve", "--project-dir", "/a"],
    ["serve", "--stdio", "--stdio"],
    ["serve", "--stdio", "--project-dir", "/a", "--project-dir", "/a"],
    ["serve", "--stdio", "--project-dir=/a", "--project-dir=/b"],
    ["serve", "--stdio", "--project-dir"], ["serve", "--stdio", "--project-dir="], ["serve", "--stdio", "--project-dir", ""],
    ["serve", "--project-dir", "--stdio"],
    ["serve", "--stdio", "--project-dir", "a"], ["serve", "--stdio", "--project-dir=./a"], ["serve", "--stdio", "--project-dir", "~/a"],
    ["serve", "--stdio", "--allow-store"], ["serve", "--stdio", "--port", "1"], ["serve", "--stdio=1"],
    ["serve", "--stdio", "余分"], ["serve", "serve", "--stdio"], ["serve", "--stdio", "--"], ["serve", "--stdio", ""],
  ]) {
    assert.throws(() => parseServeArgs(argv), (e) => e instanceof IsacError && e.code === "INVALID_INPUT", JSON.stringify(argv));
  }
});

/** initialize を 1 件送り、応答を受けてから標準入力を閉じる。終わらなければ 10 秒で止めて失敗にする。 */
async function initialize(t: TestContext, file: string) {
  const home = temp(t);
  const child = spawn(process.execPath, [file, "serve", "--stdio"], { cwd: home, env: cleanEnv(home), stdio: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  t.after(() => { clearTimeout(timer); child.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) => {
    child.on("close", (code, signal) => ok({ code, signal }));
  });
  const line = new Promise<void>((ok) => {
    child.stdout.setEncoding("utf8").on("data", (s: string) => { stdout += s; if (stdout.includes("\n")) ok(); });
  });
  child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
  child.stdin.on("error", () => { /* 先に終わったときは、下の終了値で分かる */ });
  child.stdin.write(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "isac-test", version: "0" } },
  }) + "\n");
  await Promise.race([line, exited]);
  const aliveBeforeEof = child.exitCode === null && child.signalCode === null;
  child.stdin.end();
  const end = await exited;
  return { stdout, stderr, aliveBeforeEof, ...end };
}

function assertInitialized(r: Awaited<ReturnType<typeof initialize>>) {
  assert.equal(r.stderr, "");
  const lines = r.stdout.split("\n");
  assert.equal(lines.length, 2, "応答は 1 行だけ");
  assert.equal(lines[1], "");
  const message = JSON.parse(lines[0]);
  assert.equal(message.jsonrpc, "2.0");
  assert.equal(message.id, 1);
  assert.equal(message.result.protocolVersion, "2025-11-25");
  assert.equal(message.result.serverInfo.name, "isac-memory");
  assert.deepEqual(message.result.capabilities, { tools: {} });
  assert.ok(r.aliveBeforeEof, "標準入力が開いている間は動き続ける");
  assert.deepEqual({ code: r.code, signal: r.signal }, { code: 0, signal: null });
}

test("mcp.mjs は initialize に応答し、標準入力の終わりで終了する", async (t) => {
  assertInitialized(await initialize(t, MCP));
});

test("mcp.mjs の引数の誤りは、標準出力 0 バイト・固定の 1 行・終了 2", (t) => {
  const home = temp(t);
  const r = spawnSync(process.execPath, [MCP, "serve", "--stdio", "--project-dir", "relative-secret"], {
    cwd: home, env: cleanEnv(home), encoding: "utf8", input: "", timeout: 10_000,
  });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, "isac mcp start INVALID_INPUT\n");
});

test("SDK は mcp.mjs だけに入り、ほかの生成物には入らない", () => {
  assert.ok(existsSync(MCP));
  const others = ["cli.mjs", "init.mjs", "check.mjs", ...readdirSync("dist/runtime").map((f) => join("runtime", f))];
  assert.ok(others.length > 3);
  for (const file of others) {
    assert.ok(!readFileSync(join("dist", file), "utf8").includes("modelcontextprotocol"), file);
  }
});

/** ソースの写し。node_modules は中身を 1 つずつリンクし、パッケージを足せるようにする。 */
function buildFixture(t: TestContext) {
  const root = temp(t);
  for (const file of buildHashFiles("..")) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join("..", file), join(root, file));
  }
  const cwd = join(root, "packages");
  const modules = join(cwd, "node_modules");
  const link = (name: string) => symlinkSync(resolve("node_modules", name), join(modules, name), "dir");
  mkdirSync(modules);
  for (const name of readdirSync("node_modules")) {
    if (name.startsWith(".")) continue;
    if (!name.startsWith("@")) { link(name); continue; }
    mkdirSync(join(modules, name));
    for (const sub of readdirSync(join("node_modules", name))) link(join(name, sub));
  }
  const build = () => spawnSync(process.execPath, ["scripts/build.mjs"], { cwd, encoding: "utf8", timeout: 30_000 });
  const addPackage = (path: string) => {
    mkdirSync(join(modules, path), { recursive: true });
    writeFileSync(join(modules, path, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", main: "index.js" }));
    writeFileSync(join(modules, path, "index.js"), 'console.log("extra");\n');
  };
  return { cwd, modules, build, addPackage };
}

test("mcp.mjs は node_modules が無い場所でも動く", async (t) => {
  const { cwd, modules, build } = buildFixture(t);
  const r = build();
  assert.equal(r.status, 0, r.stderr);
  rmSync(modules, { recursive: true });
  const file = join(cwd, "dist/mcp.mjs");
  assert.ok(statSync(file).isFile());
  for (const m of readFileSync(file, "utf8").matchAll(/^import\s[^;]*?from\s*"([^"]+)";$/gm)) assert.ok(isBuiltin(m[1]), m[1]);
  assertInitialized(await initialize(t, file));
});

test("許可していない依存と未登録の入力は、mcp でもほかの入口でもビルドを止める", (t) => {
  const { cwd, modules, build, addPackage } = buildFixture(t);
  const first = build();
  assert.equal(first.status, 0, first.stderr);
  const mcp = join(cwd, "dist/mcp.mjs");
  const before = readFileSync(mcp);

  // 名前が許可したものの前方に一致するだけ、許可したパッケージの中に入れ子、許可していない同じ組織
  addPackage("left-extra");
  addPackage("zod-extra");
  addPackage("@modelcontextprotocol/client");
  addPackage("@modelcontextprotocol/server-extra");
  rmSync(join(modules, "@opentelemetry/api"));
  cpSync("node_modules/@opentelemetry/api", join(modules, "@opentelemetry/api"), { recursive: true });
  addPackage("@opentelemetry/api/build/node_modules/nested-extra");
  writeFileSync(join(cwd, "omitted.js"), 'console.log("omitted");\n');

  const cases: Array<[entry: string, spec: string, reported: string]> = [
    ["mcp-server/src/main.ts", "left-extra", "left-extra/index.js"],
    ["mcp-server/src/main.ts", "zod-extra", "zod-extra/index.js"],
    ["mcp-server/src/main.ts", "@modelcontextprotocol/client", "@modelcontextprotocol/client/index.js"],
    ["mcp-server/src/main.ts", "@modelcontextprotocol/server-extra", "@modelcontextprotocol/server-extra/index.js"],
    ["mcp-server/src/main.ts", "../../node_modules/@opentelemetry/api/build/node_modules/nested-extra/index.js", "nested-extra/index.js"],
    ["mcp-server/src/main.ts", "../../omitted.js", "packages/omitted.js"],
    // SDK を許すのは mcp だけ
    ["cli/src/main.ts", "@modelcontextprotocol/server", "@modelcontextprotocol/server/"],
    ["adapters/claude/src/main.ts", "zod", "zod/"],
  ];
  for (const [entry, spec, reported] of cases) {
    const path = join(cwd, entry);
    const original = readFileSync(path);
    appendFileSync(path, `\nimport * as extra from ${JSON.stringify(spec)};\nconsole.log(extra);\n`);
    const r = build();
    assert.equal(r.status, 1, `${entry} ← ${spec}`);
    assert.match(r.stderr, /未登録の入力/, `${entry} ← ${spec}`);
    assert.ok(r.stderr.includes(reported), `${entry} ← ${spec}: ${r.stderr}`);
    assert.deepEqual(readFileSync(mcp), before, "失敗したビルドは前の生成物を変えない");
    writeFileSync(path, original);
  }
  const last = build();
  assert.equal(last.status, 0, last.stderr);
});
