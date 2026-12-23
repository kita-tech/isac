import { nodeProbe } from "../adapters/claude/src/probe";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildHashFiles } from "../cli/src/buildhash";
import { buildManifest, verifyManifest } from "../cli/src/manifest";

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
  const dir = mkdtempSync(join(tmpdir(), "配布 '版' "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 子プロセスの環境は空から作り、本人の設定・接続先・鍵を渡さない。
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

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("配布物はパスのバイト順。版は改行込みの SHA-256。変更・余分・欠落・形式不正を区別", t => {
  const dir = temp(t);
  cpSync("dist/runtime", dir, { recursive: true });
  const manifest = join(dir, "manifest.json");
  const bytes = readFileSync(manifest);
  const names = ["hook-body.mjs", "hook.mjs", "lock-holder.mjs", "sensitive-patterns.json", "turn.mjs"];
  const files = names.map(path => ({ path, sha256: sha(readFileSync(join(dir, path))) }));
  const { inputDigest } = JSON.parse(bytes.toString());
  assert.match(inputDigest, /^[0-9a-f]{64}$/);
  assert.equal(bytes.toString(), JSON.stringify({ format: 1, inputDigest, files }) + "\n");
  assert.deepEqual(verifyManifest(dir), { ok: true, hash: sha(bytes) });
  const fails = (reason: string) => assert.deepEqual(verifyManifest(dir), { ok: false, reason });
  for (const bad of ["{", bytes.toString().trim(), bytes.toString().replace(inputDigest, "x"),
    JSON.stringify({ format: 1, inputDigest, files: files.slice(1) }) + "\n"]) {
    writeFileSync(manifest, bad);
    fails("format");
  }
  writeFileSync(manifest, bytes);
  const extra = join(dir, ".extra");
  writeFileSync(extra, "");
  fails("extra");
  rmSync(extra);
  const turn = join(dir, "turn.mjs");
  appendFileSync(turn, " ");
  fails("changed");
  rmSync(turn);
  fails("missing");
  symlinkSync(resolve("dist/runtime/turn.mjs"), turn);
  fails("format");
});

test("マスク定義が壊れていれば manifest を作り直しても self-test は失敗", t => {
  const dir = temp(t);
  cpSync("dist/runtime", dir, { recursive: true });
  writeFileSync(join(dir, "sensitive-patterns.json"), "{}");
  writeFileSync(join(dir, "manifest.json"), buildManifest(dir, "a".repeat(64)));
  assert.ok(verifyManifest(dir).ok);
  assert.equal(spawnSync(process.execPath, [join(dir, "hook.mjs"), "--self-test"], { env: cleanEnv(temp(t)) }).status, 1);
});

function buildFixture(t: TestContext) {
  const root = temp(t);
  for (const file of buildHashFiles("..")) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join("..", file), join(root, file));
  }
  const cwd = join(root, "packages");
  symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "dir");
  const env = cleanEnv(temp(t));
  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 15000 });
  const build = () => {
    const r = run("scripts/build.mjs");
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(cwd, "dist/runtime/manifest.json"));
  };
  const check = (status: 0 | 2 | 3, args = [root]) => {
    const r = run("dist/check.mjs", ...args);
    assert.equal(r.status, status, r.stderr);
    assert.equal(r.stdout, { 0: "current\n", 2: "unreadable\n", 3: "stale\n" }[status]);
    assert.equal(r.stderr, "");
  };
  return { root, cwd, env, run, build, check };
}

test("再ビルドで余分なファイルを除き、リンク先と無関係な成果物を保つ", t => {
  const { cwd, run, build, check } = buildFixture(t);
  const dist = join(cwd, "dist");
  const runtime = join(dist, "runtime");
  const outside = temp(t);
  const marker = join(outside, "keep");
  writeFileSync(marker, "original");
  build();
  writeFileSync(join(dist, "other"), "other");
  writeFileSync(join(runtime, ".extra"), "");
  check(3);
  build();
  check(0);

  for (const path of ["runtime/hook.mjs", "runtime/turn.mjs", "runtime/manifest.json", "check.mjs", "mcp.mjs"]) {
    rmSync(join(dist, path));
    symlinkSync(marker, join(dist, path));
  }
  build();
  assert.equal(readFileSync(marker, "utf8"), "original");
  check(0);

  rmSync(runtime, { recursive: true });
  check(2);
  symlinkSync(outside, runtime, "dir");
  build();
  check(0);
  assert.deepEqual(readdirSync(outside), ["keep"]);
  assert.equal(readFileSync(join(dist, "other"), "utf8"), "other");

  renameSync(dist, join(cwd, "saved"));
  mkdirSync(join(outside, "runtime"));
  writeFileSync(join(outside, "runtime/keep"), "original");
  symlinkSync(outside, dist, "dir");
  assert.equal(run("scripts/build.mjs").status, 1);
  assert.deepEqual(readdirSync(outside).sort(), ["keep", "runtime"]);
  assert.deepEqual(readdirSync(join(outside, "runtime")), ["keep"]);
  assert.equal(readFileSync(join(outside, "runtime/keep"), "utf8"), "original");
});

test("再ビルドの再現性・入力ごとの版変更・check の終了値・未登録の import", t => {
  const { root, cwd, env, run, build, check } = buildFixture(t);
  const base = build();
  const empty = spawnSync(process.execPath, ["packages/dist/check.mjs", ""], { cwd: root, env, encoding: "utf8" });
  assert.equal(empty.status, 2);
  assert.equal(empty.stdout, "unreadable\n");
  assert.equal(empty.stderr, "");
  check(2, []);
  check(2, [root, root]);
  const checker = join(cwd, "dist/check.mjs");
  const oldChecker = readFileSync(checker);
  assert.deepEqual(build(), base);
  check(0);
  for (const file of ["packages/adapters/claude/src/main.ts", "packages/mcp-server/src/main.ts",
    "docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/request.schema.json", ".claude/hooks/sensitive-patterns.json",
    "packages/scripts/build.mjs", "packages/adapters/claude/entry/hook.mjs"]) {
    const path = join(root, file);
    appendFileSync(path, "\n");
    check(3);
    assert.notEqual(sha(build()), sha(base), file);
    check(0);
    writeFileSync(checker, oldChecker);
    check(3);
    cpSync(join("..", file), path);
  }
  build();
  const runtime = join(cwd, "dist/runtime");
  writeFileSync(join(runtime, "manifest.json"), buildManifest(runtime, "0".repeat(64)));
  check(3);
  writeFileSync(join(runtime, "manifest.json"), base);
  appendFileSync(join(runtime, "turn.mjs"), " ");
  check(3);
  writeFileSync(join(cwd, "omitted.js"), "console.log(1)");
  appendFileSync(join(cwd, "cli/src/main.ts"), '\nimport "../../omitted.js";');
  const before = readFileSync(join(runtime, "turn.mjs"));
  const failed = run("scripts/build.mjs");
  assert.equal(failed.status, 1);
  assert.deepEqual(readFileSync(join(runtime, "turn.mjs")), before);
  assert.match(failed.stderr, /packages\/omitted\.js/);
  rmSync(join(root, ".claude/hooks/sensitive-patterns.json"));
  check(2);
});

test("配布版の保持者で鍵の競合と終了後の再取得を確認できる", async t => {
  const locks = join(temp(t), "locks");
  mkdirSync(locks);
  // nodeProbe は env を受け取らず process.env を引き継ぐので、この試験の間だけ差し替える
  const parentEnv = process.env;
  t.after(() => { process.env = parentEnv; });
  process.env = cleanEnv(temp(t));
  const probe = nodeProbe(resolve("dist/runtime/lock-holder.mjs"), Date.now);
  assert.deepEqual(await probe(locks, Date.now() + 4500), { ok: true });
});

test("版ディレクトリ名が manifest のハッシュと違う turn は CONFIG を返す", t => {
  const r = spawnSync(process.execPath, ["dist/runtime/turn.mjs"], { env: cleanEnv(temp(t)), encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.equal(r.stderr, "isac memory - CONFIG 0ms\n");
  const result = JSON.parse(r.stdout);
  assert.equal(result.error.code, "CONFIG");
  assert.equal(result.error.retryable, false);
});
