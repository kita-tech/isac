// MCP サーバーの引数、SDK を束ねた生成物、ほかの生成物との隔離を確かめる。
// 子プロセスの環境は空から作り、本人の設定・接続先・鍵を渡さない。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { isBuiltin, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { IsacError } from "../client/src/errors";
import { buildHashFiles } from "../cli/src/buildhash";
import { parseServeArgs } from "../mcp-server/src/args";
import { memoryService, world } from "./fixtures/mcp-client";

const MCP = resolve("dist/mcp.mjs");

// 親の環境が漏れたと分かる合成の値。起動の関数を見張り、呼んだ先が起動する子プロセスも含めて全部調べる。
Object.assign(process.env, {
  ISAC_MEMORY_API_KEY: "leak-marker", MEMORY_SERVICE_URL: "http://127.0.0.1:1/leak-marker", ISAC_TEST_LEAK: "leak-marker",
});
const PARENT_HOME = process.env.HOME;
for (const name of ["spawn", "spawnSync"] as const) {
  const original = childProcess[name] as (...args: unknown[]) => unknown;
  (childProcess as Record<string, unknown>)[name] = (...args: unknown[]) => {
    const options = args.slice(1).find((a) => typeof a === "object" && a !== null && !Array.isArray(a)) as { env?: NodeJS.ProcessEnv } | undefined;
    const env = options?.env ?? process.env;
    assert.deepEqual(Object.keys(env).sort(), ["HOME", "ISAC_GLOBAL_DIR", "PATH"], "子プロセスに親の環境を渡さない");
    assert.notEqual(env.HOME, PARENT_HOME, "子プロセスに普段の HOME を渡さない");
    assert.equal(env.ISAC_GLOBAL_DIR, join(env.HOME!, ".isac"));
    return original(...args);
  };
}
syncBuiltinESMExports();

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "isac mcp '試験' "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cleanEnv = (home: string) => ({ HOME: home, ISAC_GLOBAL_DIR: join(home, ".isac"), PATH: "/usr/bin:/bin" });

test("子プロセスは親の環境を受け取らず、env の無い起動は見張りが止める", (t) => {
  assert.throws(() => spawnSync(process.execPath, ["-e", ""]), /子プロセスに親の環境を渡さない/);
  assert.throws(() => spawn(process.execPath, ["-e", ""]), /子プロセスに親の環境を渡さない/);
  const home = temp(t);
  const r = spawnSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { env: cleanEnv(home), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("leak-marker"));
  assert.equal(JSON.parse(r.stdout).HOME, home);
});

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

/**
 * 起動時に生成物の照合・設定・/me を通すので、合成の設定と 127.0.0.1 の受け口を用意する。
 * initialize を 1 件送り、応答を受けてから標準入力を閉じる。終わらなければ 10 秒で止めて失敗にする。
 */
async function initialize(t: TestContext, file: string) {
  const w = world(t, (await memoryService(t)).url);
  const child = spawn(process.execPath, [file, "serve", "--stdio"], { cwd: w.project, env: w.env, stdio: "pipe" });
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

/** 生成物の比較に使う。中身をそのまま assert で比べると、違ったときの差分の作成が終わらない。 */
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

const MCP_PACKAGES = ["@modelcontextprotocol/server", "@modelcontextprotocol/core", "zod", "@opentelemetry/api"];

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
  const env = cleanEnv(temp(t));
  const build = () => spawnSync(process.execPath, ["scripts/build.mjs"], { cwd, env, encoding: "utf8", timeout: 30_000 });
  const addPackage = (path: string, main = "index.js") => {
    mkdirSync(join(modules, path), { recursive: true });
    writeFileSync(join(modules, path, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", main }));
    writeFileSync(join(modules, path, main), 'console.log("extra");\n');
  };
  /** SDK をリンクから実体に替え、中や隣に足せるようにする。1 つだけ替えると、残りのリンク先が元の場所の実体を読む。 */
  const copySdk = () => {
    for (const name of MCP_PACKAGES) {
      rmSync(join(modules, name));
      cpSync(join("node_modules", name), join(modules, name), { recursive: true });
    }
  };
  return { cwd, modules, build, addPackage, copySdk };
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
  const { cwd, build, addPackage, copySdk } = buildFixture(t);
  const first = build();
  assert.equal(first.status, 0, first.stderr);
  const mcp = join(cwd, "dist/mcp.mjs");
  const before = digest(mcp);

  // 名前が許可したものの前方に一致するだけ、許可したパッケージの中に入れ子、許可していない同じ組織
  addPackage("left-extra");
  addPackage("zod-extra");
  addPackage("@modelcontextprotocol/client");
  addPackage("@modelcontextprotocol/server-extra");
  copySdk();
  addPackage("@opentelemetry/api/build/node_modules/nested-extra");
  // 許可したパッケージの実体の隣にある、名前が前方に一致するもの
  addPackage("@opentelemetry/api-extra");
  writeFileSync(join(cwd, "omitted.js"), 'console.log("omitted");\n');
  // src の中の node_modules は ISAC のソースではない。.ts でもハッシュの対象に入れず、依存として断る
  for (const src of ["mcp-server/src", "cli/src"]) {
    const dir = join(cwd, src, "node_modules/extra");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "extra", version: "1.0.0", main: "index.ts" }));
    writeFileSync(join(dir, "index.ts"), 'export const extra: string = "extra";\n');
  }

  const cases: Array<[entry: string, spec: string, reported: string]> = [
    ["mcp-server/src/main.ts", "left-extra", "left-extra/index.js"],
    ["mcp-server/src/main.ts", "zod-extra", "zod-extra/index.js"],
    ["mcp-server/src/main.ts", "@modelcontextprotocol/client", "@modelcontextprotocol/client/index.js"],
    ["mcp-server/src/main.ts", "@modelcontextprotocol/server-extra", "@modelcontextprotocol/server-extra/index.js"],
    ["mcp-server/src/main.ts", "../../node_modules/@opentelemetry/api/build/node_modules/nested-extra/index.js", "nested-extra/index.js"],
    ["mcp-server/src/main.ts", "@opentelemetry/api-extra", "@opentelemetry/api-extra/index.js"],
    ["mcp-server/src/main.ts", "../../omitted.js", "packages/omitted.js"],
    ["mcp-server/src/main.ts", "extra", "packages/mcp-server/src/node_modules/extra/index.ts"],
    ["cli/src/main.ts", "extra", "packages/cli/src/node_modules/extra/index.ts"],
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
    assert.equal(digest(mcp), before, "失敗したビルドは前の生成物を変えない");
    writeFileSync(path, original);
  }
  const last = build();
  assert.equal(last.status, 0, last.stderr);
});

test("許可した名前でも、packages/node_modules の直下の実体でなければビルドを止める", async (t) => {
  const { cwd, build, addPackage, copySdk } = buildFixture(t);
  copySdk();
  const first = build();
  assert.equal(first.status, 0, first.stderr);
  const dist = join(cwd, "dist");
  const snapshot = () => readdirSync(dist, { recursive: true, encoding: "utf8" }).sort()
    .map((f) => [f, statSync(join(dist, f)).isFile() ? digest(join(dist, f)) : null]);
  const before = snapshot();
  const main = join(cwd, "mcp-server/src/main.ts");
  const original = readFileSync(main);

  // 置き場所は packages/ から。spec は main.ts から見た読み込み方
  const cases: Array<[dir: string, file: string, spec: string]> = [
    ["mcp-server/src/node_modules/zod", "index.ts", "zod"],
    ["mcp-server/src/node_modules/@modelcontextprotocol/core", "index.ts", "@modelcontextprotocol/core"],
    ["mcp-server/node_modules/zod", "index.js", "zod"],
    ["../node_modules/zod", "index.js", "../../../node_modules/zod/index.js"],
    ["node_modules/left-extra/node_modules/zod", "index.js", "../../node_modules/left-extra/node_modules/zod/index.js"],
    ["node_modules/@opentelemetry/api/build/node_modules/zod", "index.js", "../../node_modules/@opentelemetry/api/build/node_modules/zod/index.js"],
  ];
  for (const [dir, file, spec] of cases) {
    await t.test(dir, () => {
      addPackage(join("..", dir), file);
      appendFileSync(main, `\nimport * as extra from ${JSON.stringify(spec)};\nconsole.log(extra);\n`);
      try {
        const r = build();
        assert.equal(r.status, 1, "ビルドが止まらない");
        assert.ok(r.stderr.includes("未登録の入力 " + join("packages", dir, file)), r.stderr);
        assert.deepEqual(snapshot(), before, "失敗したビルドは前の生成物を変えない");
      } finally {
        writeFileSync(main, original);
        rmSync(join(cwd, dir), { recursive: true });
      }
    });
  }
  const last = build();
  assert.equal(last.status, 0, last.stderr);
});

test("mcp に束ねる 4 つの実体が package-lock.json と違う・無いときは、dist に触れる前に止めて npm ci を案内する", async (t) => {
  const real = () => MCP_PACKAGES.map((name) => digest(join("node_modules", name, "package.json")));
  const originals = real();
  const { cwd, modules, build, copySdk } = buildFixture(t);
  copySdk(); // 書き換えるのは写しだけ
  const dist = join(cwd, "dist");
  const snapshot = () => readdirSync(dist, { recursive: true, encoding: "utf8" }).sort()
    .map((f) => [f, statSync(join(dist, f)).isFile() ? digest(join(dist, f)) : null]);
  const lock = join(cwd, "package-lock.json");
  const manifest = (name: string) => join(modules, name, "package.json");
  const edit = (file: string, change: (json: any) => void) => {
    const json = JSON.parse(readFileSync(file, "utf8"));
    change(json);
    writeFileSync(file, JSON.stringify(json));
  };
  const refused = (name: string) => {
    const r = build();
    assert.equal(r.status, 1, "ビルドが止まらない");
    assert.ok(r.stderr.includes(`package-lock.json と合いません: ${name}`), r.stderr);
    assert.match(r.stderr, /npm ci/);
  };

  // 初めてのビルドでも、dist を作らない
  const zod = readFileSync(manifest("zod"));
  edit(manifest("zod"), (json) => { json.version = "0.0.1"; });
  refused("zod");
  assert.ok(!existsSync(dist));
  writeFileSync(manifest("zod"), zod);

  const first = build();
  assert.equal(first.status, 0, first.stderr);
  const before = snapshot();
  const cases: Array<[label: string, change: (name: string) => void]> = [
    ["実体が古い", (name) => edit(manifest(name), (json) => { json.version = "0.0.1"; })],
    ["実体の名前が違う", (name) => edit(manifest(name), (json) => { json.name += "-other"; })],
    ["実体に版が無い", (name) => edit(manifest(name), (json) => { delete json.version; })],
    ["lock だけを更新した", (name) => edit(lock, (json) => { json.packages[`node_modules/${name}`].version += "-next"; })],
    ["lock の名前が違う", (name) => edit(lock, (json) => { json.packages[`node_modules/${name}`].name = "other"; })],
    ["lock の版と実体の版が両方無い", (name) => {
      edit(lock, (json) => { delete json.packages[`node_modules/${name}`].version; });
      edit(manifest(name), (json) => { delete json.version; });
    }],
    ["lock に無い", (name) => edit(lock, (json) => { delete json.packages[`node_modules/${name}`]; })],
    ["package.json が無い", (name) => rmSync(manifest(name))],
    ["package.json が壊れている", (name) => writeFileSync(manifest(name), "{")],
    ["実体が無い", (name) => rmSync(join(modules, name), { recursive: true })],
    ["古い実体へのリンク", (name) => {
      const old = join(temp(t), "old");
      cpSync(join(modules, name), old, { recursive: true });
      edit(join(old, "package.json"), (json) => { json.version = "0.0.1"; });
      rmSync(join(modules, name), { recursive: true });
      symlinkSync(old, join(modules, name), "dir");
    }],
  ];
  const lockBytes = readFileSync(lock);
  for (const name of MCP_PACKAGES) {
    for (const [label, change] of cases) {
      change(name);
      try {
        refused(name);
        assert.deepEqual(snapshot(), before, "失敗したビルドは前の生成物を変えない");
      } catch (e) {
        throw new Error(`${name}: ${label}`, { cause: e });
      } finally {
        writeFileSync(lock, lockBytes);
        rmSync(join(modules, name), { recursive: true, force: true });
        cpSync(join("node_modules", name), join(modules, name), { recursive: true });
      }
    }
  }
  const last = build();
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(real(), originals, "本物の依存に書かない");
});
