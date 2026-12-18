// PostToolUse（Edit / Write）の編集の記録と、PreCompact・SessionEnd の無副作用（Phase 3D Task 6）。
// 一時の HOME・ISAC_GLOBAL_DIR・ISAC_BACKUP_DIR、偽の Memory Service（fixtures/memory-stub.ts）、試験用のマスクだけを使い、
// 本物のサービスには接続しない。要約の登録（on-auto-summary.sh）は一時ディレクトリへコピーして、偽のワーカーで動かす。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { nodeConfigFs, runHook, type HookIo } from "../adapters/claude/src/hook";
import { EDIT_STORE_MS } from "../adapters/claude/src/edit";
import { cacheFiles, identityStore, type IdentityStore } from "../adapters/claude/src/identity";
import { MAX_INPUT_BYTES, type ClaudeHookName } from "../adapters/claude/src/input";
import { TEST_TRIAL_SELECTION as TRIAL } from "./fixtures/trial-fixture";
import { lockSupportFile } from "../adapters/claude/src/probe";
import type { ProbeResult } from "../runtime/src/turn/lock";
import { keyFingerprint, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import type { RouteState, SessionState } from "../runtime/src/turn/model";
import {
  fingerprintSalt, lockFile, statePaths, writeOriginRecord, writeRoute, type StatePaths,
} from "../runtime/src/turn/store";
import { acceptUsage, runSpawnedDrain } from "./fixtures/drain-child";
import { json, memoryStub, type StubAction, type StubRequest, type StubUser } from "./fixtures/memory-stub";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(PKG, "..");
const HOLDER = join(PKG, "test", "fixtures", "lock-holder.mjs");
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const T0 = Date.parse("2026-12-16T00:00:00Z");
const URL_ = "http://stub.test";
const KEY_A = "k-a-SYNTH";
const KEY_B = "k-b-SYNTH";
const KEY_SHARED = "k-shared-SYNTH";
const SID = "sess-edit-1";
const AGENT = "claude-code";
const RIDX = routeIndex(AGENT, SID);
const SECRET = "SYNTH-SECRET-0123abcd";
const GIT_EMAIL = "someone@example.invalid";

const dirs: string[] = [];
const children: ChildProcess[] = [];
test.after(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

type World = {
  dir: string; home: string; gd: string; origin: string; paths: StatePaths;
  env: NodeJS.ProcessEnv;
  stub: ReturnType<typeof memoryStub>;
  on: ((req: StubRequest) => StubAction | undefined) | null;
  t: number;
  diags: { op: string; reason: string; count: 1 }[];
  spawned: string[];
  probeCalls: number;
  probeOk: boolean;
  maskCalls: number;
  gitCalls: number;
  io(over?: Partial<HookIo>): HookIo;
  run(name: ClaudeHookName, input: unknown, over?: Partial<HookIo>): Promise<string>;
};

type WorldOptions = { key?: string | null; noLockCache?: boolean };

function writeLockCache(paths: StatePaths, ok: boolean): void {
  const st = statSync(paths.locks);
  writeFileSync(lockSupportFile(paths), JSON.stringify({ realpath: realpathSync(paths.locks), dev: st.dev, ok, at: new Date(T0).toISOString() }), {
    mode: 0o600,
  });
}

function makeOrigin(dir: string, name: string, project = "demo"): string {
  const o = join(dir, name);
  mkdirSync(o, { recursive: true });
  writeFileSync(join(o, ".isac.yaml"), `project_id: ${project}\n`);
  return o;
}

function world(o: WorldOptions = {}): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-edit-")));
  dirs.push(dir);
  const home = join(dir, "home");
  const gd = join(dir, "global");
  mkdirSync(home, { recursive: true });
  const origin = makeOrigin(dir, "proj");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  for (let p = paths.locks; p.length > gd.length - 1; p = dirname(p)) chmodSync(p, 0o700);
  if (!o.noLockCache) writeLockCache(paths, true);
  const key = o.key === undefined ? KEY_A : o.key;
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, ISAC_BACKUP_DIR: join(dir, "backups"), CLAUDE_PROJECT_DIR: origin, ISAC_V1_TURN_CLI: "1",
    MEMORY_SERVICE_URL: URL_, PATH: process.env.PATH,
  };
  if (key !== null) env.ISAC_MEMORY_API_KEY = key;
  const keys: Record<string, StubUser> = {
    [KEY_A]: { userId: "u1", teamId: "t1", shared: false },
    [KEY_B]: { userId: "u2", teamId: "t2", shared: false },
    [KEY_SHARED]: { userId: "admin", teamId: "t1", shared: true },
  };
  let n = 0;
  const w: World = {
    dir, home, gd, origin, paths, env, stub: undefined as unknown as World["stub"], on: null, t: T0,
    diags: [], spawned: [], probeCalls: 0, probeOk: true, maskCalls: 0, gitCalls: 0,
    io(over = {}) {
      return {
        stdin: "", env: w.env, fs: nodeConfigFs, originFs: nodeOriginFs,
        now: () => w.t, clock: Date.now,
        fetch: w.stub.fetch,
        mask: async (s: string) => { w.maskCalls++; return s.replace(/SYNTH-SECRET-[0-9a-f]{8}/g, "[MASKED:test]"); },
        random8: () => (0xa0000000 + ++n).toString(16),
        trial: () => null, stopRegistered: () => true, entryPresent: () => true,
        entry: { kind: "path" },
        statusFile: null,
        gitEmail: async () => { w.gitCalls++; return GIT_EMAIL; },
        probe: async (locksDir: string): Promise<ProbeResult> => {
          w.probeCalls++;
          mkdirSync(locksDir, { recursive: true, mode: 0o700 });
          writeLockCache(w.paths, w.probeOk);
          return w.probeOk ? { ok: true } : { ok: false, reason: "no-contention" };
        },
        spawnBackground: (kind: "usage") => { w.spawned.push(kind); },
        diag: (d) => { w.diags.push(d); },
        ...over,
      };
    },
    async run(name, input, over = {}) {
      const r = await runHook(name, { ...w.io(over), stdin: typeof input === "string" ? input : JSON.stringify(input) });
      assert.equal(r.exitCode, 0);
      return r.stdout;
    },
  };
  w.stub = memoryStub({
    keys,
    on: (req) => {
      const a = w.on?.(req);
      if (a !== undefined) return a;
      if (req.method === "POST" && req.path === "/store") return json({ id: "m-new", created: true, revision: 1, warnings: [] });
      return undefined;
    },
  });
  return w;
}

const editIn = (path: string, over: Record<string, unknown> = {}) => ({
  session_id: SID, tool_name: "Edit", tool_input: { file_path: path }, tool_response: { filePath: path, type: "update" }, ...over,
});
const ups = (prompt: string) => ({ session_id: SID, prompt });
const stores = (w: World) => w.stub.requests.filter((r) => r.method === "POST" && r.path === "/store");
const bodyOf = (w: World, i = 0) => stores(w)[i].body as Record<string, any>;

/** 編集を 1 回流して、出力が無いことを確かめ、その回の /store の数を返す。 */
async function edit(w: World, path = "/work/src/a.ts", over: Record<string, unknown> = {}, io: Partial<HookIo> = {}): Promise<number> {
  const n = stores(w).length;
  assert.equal(await w.run("PostToolUse", editIn(path, over), io), "");
  return stores(w).length - n;
}

/** ディレクトリの下の全ファイルの中身（塩・鍵・排他の判定は除く）。 */
function snap(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.name === "secret" || e.name === "locks" || e.name === "lock-support.json") continue;
      if (e.isDirectory()) walk(p);
      else if (e.isSymbolicLink()) out[p] = "<link>";
      else out[p] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

function storeOf(w: World, key: string | null = KEY_A): IdentityStore {
  const fp = key === null ? "none" : keyFingerprint(fingerprintSalt(w.paths), key);
  return identityStore(w.paths, { baseUrl: URL_, keyFingerprint: fp, projectId: "demo" });
}

/** 経路の鍵を別プロセスに持たせ、取れるまで待つ。 */
async function holdRoute(w: World): Promise<ChildProcess> {
  const c = spawn(process.execPath, [HOLDER, lockFile(w.paths, "route", RIDX)], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(c);
  let out = "";
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`鍵を取れない: ${out}`)), 3_000);
    c.stdout!.on("data", (b) => { out += String(b); if (out.includes("locked\n")) { clearTimeout(timer); res(); } });
    c.once("exit", () => { clearTimeout(timer); rej(new Error("holder exited")); });
  });
  return c;
}
async function kill(c: ChildProcess): Promise<void> {
  const done = new Promise<void>((r) => c.once("exit", () => r()));
  c.kill("SIGKILL");
  await done;
}

// ---- edit-once ----

test("edit-once: 成功で HTTP は POST /store の 1 回だけ、出力なし。セッション・経路・予約・起点の記録・キャッシュは増えず変わらない", async () => {
  assert.equal(EDIT_STORE_MS, 3_000);
  const w = world();
  // index の案内（印の発行）まで行い、セッション・経路・予約・起点の記録・本人のキャッシュを作る
  await w.run("UserPromptSubmit", { ...ups("最初の発言"), permission_mode: "acceptEdits" }, { trial: () => TRIAL });
  const before = snap(w.paths.root);
  assert.ok(Object.keys(before).some((f) => f.includes("/sessions/")), "前提: セッションがある");
  assert.ok(Object.keys(before).some((f) => f.includes("/origins/")), "前提: 起点の記録がある");
  assert.ok(Object.keys(before).some((f) => f.includes("/principals/")), "前提: 予約がある");
  const n = w.stub.requests.length;
  const path = `/work/${SECRET}/src/a.ts`;
  assert.equal(await edit(w, path), 1);
  assert.deepEqual(w.stub.log().slice(n), ["POST /store"]);
  assert.deepEqual(snap(w.paths.root), before);
  assert.deepEqual(w.spawned, []);
  assert.equal(w.gitCalls, 0, "本人のキャッシュが fresh の個人の鍵では git を呼ばない");
  const req = stores(w)[0];
  assert.equal(req.headers["x-api-key"], KEY_A);
  assert.equal(req.headers["x-isac-actor"], AGENT);
  assert.deepEqual(bodyOf(w), {
    content: "JavaScript/TypeScript: a.ts を編集",
    headline: "「a.ts」の編集の記録。このファイルの変更の経緯を追うときに要る",
    // 分類はマスク後のディレクトリから決まる（[MASKED:test] の test に当たる）
    type: "work", importance: 0.3, scope: "project", scope_id: "demo", category: "test", tags: ["javascript"],
    scenes: ["build"], source: "hook:post-edit", session_id: SID,
    metadata: {
      file: "/work/[MASKED:test]/src/a.ts", filename: "a.ts", extension: "ts", directory: "/work/[MASKED:test]/src",
      action: "edit", user: "u1", team_id: "t1",
    },
  });
  assert.ok(!JSON.stringify(w.stub.requests).includes(SECRET));
});

// ---- edit-response-shapes ----

test("edit-response-shapes: Write の公式の例・Edit の同じ形・tool_response の欠落は保存し、文字列・success:false・is_error:true は保存しない", async () => {
  const w = world();
  const p = "/work/a.py";
  const official = { filePath: p, type: "create" };
  assert.equal(await edit(w, p, { tool_name: "Write", tool_response: official }), 1, "Write の公式例");
  assert.equal(await edit(w, p, { tool_name: "Edit", tool_response: { filePath: p, type: "update" } }), 1, "Edit");
  assert.equal(await edit(w, p, { tool_response: undefined }), 1, "欠落");
  assert.equal(await edit(w, p, { tool_response: { success: true, is_error: false } }), 1, "明示の成功");
  for (const r of ["Error: failed", "", { success: false }, { is_error: true }, { filePath: p, type: "create", success: false },
    { filePath: p, is_error: true }]) {
    assert.equal(await edit(w, p, { tool_response: r }), 0, JSON.stringify(r));
  }
});

// ---- edit-input-limit ----

const TOO_LARGE = { op: "edit", reason: "INPUT_TOO_LARGE", count: 1 } as const;
const LIMIT_PATH = "/work/private/SYNTH-SECRET-0123abcd.ts";

/** 有効な Write の入力を、UTF-8 でちょうど bytes バイトにする（unit の繰り返しで埋め、端数は ASCII）。 */
function writeInput(bytes: number, unit: string): string {
  const make = (content: string) => JSON.stringify({
    session_id: SID, tool_name: "Write", tool_input: { file_path: LIMIT_PATH, content }, tool_response: { filePath: LIMIT_PATH, type: "create" },
  });
  const rest = bytes - Buffer.byteLength(make(""), "utf8");
  const size = Buffer.byteLength(unit, "utf8");
  const s = make(unit.repeat(Math.floor(rest / size)) + "x".repeat(rest % size));
  assert.equal(Buffer.byteLength(s, "utf8"), bytes);
  return s;
}

const LIMIT_FORMS: [string, (s: string) => string | Uint8Array][] = [
  ["string", (s) => s],
  ["Uint8Array", (s) => new TextEncoder().encode(s)],
];

test("edit-input-limit: 1 MiB ちょうどの有効な Write は保存し、診断を残さない（文字列・バイト列・マルチバイト）", async () => {
  for (const unit of ["a", "あ", "😀"]) {
    for (const [form, to] of LIMIT_FORMS) {
      const w = world();
      const r = await runHook("PostToolUse", { ...w.io(), stdin: to(writeInput(MAX_INPUT_BYTES, unit)) });
      assert.deepEqual(r, { stdout: "", exitCode: 0 }, `${unit} ${form}`);
      assert.equal(stores(w).length, 1, `${unit} ${form}`);
      assert.deepEqual(w.diags, [], `${unit} ${form}`);
    }
  }
});

test("edit-input-limit: 1 MiB を 1 バイトでも超えた Write は、通信も出力も無く、入力を含まない診断を 1 回だけ残す", async () => {
  for (const unit of ["a", "あ", "😀"]) {
    for (const [form, to] of LIMIT_FORMS) {
      const w = world();
      const input = writeInput(MAX_INPUT_BYTES + 1, unit);
      // マルチバイトは、UTF-16 の長さでは上限以下（バイト数で数えないと見逃す）
      if (unit !== "a") assert.ok(input.length <= MAX_INPUT_BYTES);
      const before = snap(w.dir);
      const r = await runHook("PostToolUse", { ...w.io(), stdin: to(input) });
      assert.deepEqual(r, { stdout: "", exitCode: 0 }, `${unit} ${form}`);
      // 項目は op・reason・count だけ（パス・本文・session_id は入らない）
      assert.deepEqual(w.diags, [TOO_LARGE], `${unit} ${form}`);
      assert.equal(w.stub.requests.length, 0, `${unit} ${form}`);
      assert.deepEqual([w.maskCalls, w.gitCalls, w.probeCalls, w.spawned.length], [0, 0, 0, 0], `${unit} ${form}`);
      assert.deepEqual(snap(w.dir), before, `${unit} ${form}`);
    }
  }
});

test("edit-input-limit: ワーカーの中では、上限を超えても診断を含めて何もしない", async () => {
  const w = world();
  w.env.ISAC_AUTO_SUMMARY_WORKER = "1";
  for (const [, to] of LIMIT_FORMS) {
    const r = await runHook("PostToolUse", { ...w.io(), stdin: to(writeInput(MAX_INPUT_BYTES + 1, "a")) });
    assert.deepEqual(r, { stdout: "", exitCode: 0 });
  }
  assert.deepEqual(w.diags, []);
  assert.equal(w.stub.requests.length, 0);
});

test("edit-input-limit: 上限内の不正な入力と、PostToolUse 以外の上限超えでは、この診断を残さない", async () => {
  const w = world();
  for (const input of ["{", "[]", JSON.stringify(editIn("relative.ts")), writeInput(MAX_INPUT_BYTES, "a").slice(1)]) {
    assert.equal(await w.run("PostToolUse", input), "");
  }
  const big = writeInput(MAX_INPUT_BYTES + 1, "a");
  for (const name of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"] as const) {
    assert.equal(await w.run(name, big), "");
  }
  assert.deepEqual(w.diags, []);
  assert.equal(w.stub.requests.length, 0);
});

test("edit-input-limit: 診断が例外を投げても、出力なし・終了 0", async () => {
  const w = world();
  let calls = 0;
  const r = await runHook("PostToolUse", {
    ...w.io({ diag: () => { calls++; throw new Error("diag failed"); } }), stdin: writeInput(MAX_INPUT_BYTES + 1, "a"),
  });
  assert.deepEqual(r, { stdout: "", exitCode: 0 });
  assert.equal(calls, 1);
  assert.equal(w.stub.requests.length, 0);
});

// ---- edit-not-applied ----

test("edit-not-applied: PostToolUseFailure・Read・MultiEdit・除外ファイル・ワーカー内では HTTP 0 回", async () => {
  const w = world();
  assert.equal(await w.run("PostToolUseFailure" as ClaudeHookName, editIn("/work/a.ts")), "");
  for (const tool_name of ["Read", "MultiEdit", "edit", "write", "", "Bash", "NotebookEdit"]) {
    assert.equal(await edit(w, "/work/a.ts", { tool_name }), 0, tool_name);
  }
  for (const p of ["/work/.env", "/work/.env.local", "/work/x.pem", "/work/y.key", "/work/credentials.json", "/work/secrets.yaml",
    "/work/my-secret.txt", "/work/aws_credential_x"]) {
    assert.equal(await edit(w, p), 0, p);
  }
  w.env.ISAC_AUTO_SUMMARY_WORKER = "1";
  assert.equal(await edit(w), 0, "ワーカー内");
  delete w.env.ISAC_AUTO_SUMMARY_WORKER;
  assert.deepEqual(w.stub.requests, [], "HTTP 0 回");
  assert.equal(w.maskCalls, 0);
  // 対照
  assert.equal(await edit(w, "/work/key.ts"), 1);
});

// ---- edit-auto-summary ----

/** on-auto-summary.sh を一時ディレクトリにコピーし、隣と global の両方に引数を記録するだけの偽のワーカーを置く。 */
function summaryShell(w: World): { run(env: NodeJS.ProcessEnv): boolean } {
  const hookDir = join(w.dir, "summary-hooks");
  const globalHooks = join(w.gd, "hooks");
  mkdirSync(hookDir, { recursive: true });
  mkdirSync(globalHooks, { recursive: true });
  const script = join(hookDir, "on-auto-summary.sh");
  copyFileSync(join(REPO, ".claude", "hooks", "on-auto-summary.sh"), script);
  const log = join(w.dir, "worker-calls");
  const fake = `import sys\nopen(${JSON.stringify(log)}, "a").write(" ".join(sys.argv[1:]) + "\\n")\n`;
  writeFileSync(join(hookDir, "auto-summary-worker.py"), fake);
  writeFileSync(join(globalHooks, "auto-summary-worker.py"), fake);
  const bin = join(w.dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["docker", "claude"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(log)}.forbidden\n`, { mode: 0o755 });
  }
  return {
    run(env) {
      rmSync(log, { force: true });
      // EXIT の後で wait して、裏で起動したワーカーが書き終えるのを待つ（起動しなければすぐ終わる）
      execFileSync("bash", ["-c", 'trap wait EXIT; . "$1" "$2"', "_", script, "stop"], {
        env: { ...env, PATH: `${bin}:${process.env.PATH}` },
        input: JSON.stringify({ session_id: SID, transcript_path: join(w.dir, "t.jsonl"), cwd: w.origin, stop_hook_active: false }),
      });
      assert.equal(existsSync(`${log}.forbidden`), false, "docker・claude を起こさない");
      return existsSync(log);
    },
  };
}

test("edit-auto-summary: 環境変数と設定の組み合わせで、保存の有無は on-auto-summary.sh がワーカーを起こすかのちょうど逆", async () => {
  const w = world();
  const shell = summaryShell(w);
  const envs: (string | undefined)[] = [undefined, "1", "true", "yes", "0", "", "TRUE"];
  const configs: [string, string | null][] = [
    ["無し", null],
    ["設定なし", "memory_url_unused: 1\n"],
    ["true", "auto_summary_enabled: true\n"],
    ["false", "auto_summary_enabled: false\n"],
    ["2 行（false, true）", "auto_summary_enabled: false\nauto_summary_enabled: true\n"],
    ["2 行（true, false）", "auto_summary_enabled: true\nauto_summary_enabled: false\n"],
    ["引用符とコメント", 'auto_summary_enabled: "yes"   # c\n'],
    ["CR 付き", "auto_summary_enabled: 1\r\n"],
    ["コメントだけ", "auto_summary_enabled: # true\n"],
    ["後ろに詰めた #", "auto_summary_enabled: true#x\n"],
  ];
  const cfgFile = join(w.gd, "config.yaml");
  const seen = new Set<boolean>();
  for (const [name, text] of configs) {
    if (text === null) rmSync(cfgFile, { force: true });
    else writeFileSync(cfgFile, text);
    for (const v of envs) {
      if (v === undefined) delete w.env.ISAC_AUTO_SUMMARY;
      else w.env.ISAC_AUTO_SUMMARY = v;
      const launched = shell.run(w.env);
      const saved = (await edit(w)) === 1;
      assert.equal(saved, !launched, `設定 ${name}・環境変数 ${JSON.stringify(v)}: saved=${saved} launched=${launched}`);
      seen.add(launched);
    }
  }
  assert.deepEqual([...seen].sort(), [false, true], "起動する場合としない場合の両方を通った");
  delete w.env.ISAC_AUTO_SUMMARY;
  writeFileSync(cfgFile, "auto_summary_enabled: true\n");
  assert.equal(await edit(w), 0, "設定で有効なら保存しない");
});

// ---- edit-exclude-before-mask ----

test("edit-exclude-before-mask: 除外はマスクより先に元のファイル名で決め、マスクの呼び出しも 0 回", async () => {
  const w = world();
  const calls: string[] = [];
  const mask = async (s: string) => { calls.push(s); return s.replace("credentials.json", "config.json").replace(".env", "env.txt"); };
  assert.equal(await edit(w, "/work/credentials.json", {}, { mask }), 0);
  assert.equal(await edit(w, "/work/.env", {}, { mask }), 0);
  assert.deepEqual(calls, []);
  assert.equal(await edit(w, "/work/config.json", {}, { mask }), 1);
  assert.equal(calls.length, 1);
});

// ---- edit-origin-* ----

const originHashOf = (p: string) => sha(p);
const routeState = (originHash: string | undefined): RouteState => ({
  v: 1, utterance: "u-1", sessionRef: null, stopTurn: null, updatedAt: new Date(T0).toISOString(),
  ...(originHash === undefined ? {} : { originHash }),
});
const record = (originHash: string) => ({ v: 1 as const, originHash, confirmedAt: new Date(T0).toISOString() });

test("edit-origin-mismatch: 起点 A に固定した session_id の編集が起点 B から来る（経路だけ・起点の記録だけ・両方）→ 保存 0 回、何も書かない", async () => {
  const cases: [string, (w: World, a: string) => void][] = [
    ["経路だけ", (w, a) => writeRoute(w.paths, RIDX, routeState(a))],
    ["起点の記録だけ", (w, a) => writeOriginRecord(w.paths, RIDX, record(a))],
    ["両方", (w, a) => { writeRoute(w.paths, RIDX, routeState(a)); writeOriginRecord(w.paths, RIDX, record(a)); }],
  ];
  for (const [name, put] of cases) {
    const w = world();
    const other = makeOrigin(w.dir, "other");
    put(w, originHashOf(w.origin));
    w.env.CLAUDE_PROJECT_DIR = other;
    const before = snap(w.paths.root);
    assert.equal(await edit(w), 0, name);
    assert.deepEqual(snap(w.paths.root), before, name);
    w.env.CLAUDE_PROJECT_DIR = w.origin;
    assert.equal(await edit(w), 1, `${name}: 元の起点からは保存する`);
  }
  // 経路と記録が食い違うとき、どちらが違っても 0 回
  for (const swap of [false, true]) {
    const w = world();
    const here = originHashOf(w.origin);
    const there = originHashOf(makeOrigin(w.dir, "other"));
    writeRoute(w.paths, RIDX, routeState(swap ? there : here));
    writeOriginRecord(w.paths, RIDX, record(swap ? here : there));
    assert.equal(await edit(w), 0, `swap=${swap}`);
  }
  // 実際の発言で固定した会話
  const w = world();
  await w.run("UserPromptSubmit", ups("起点 A の発言"));
  w.env.CLAUDE_PROJECT_DIR = makeOrigin(w.dir, "other");
  assert.equal(await edit(w), 0, "実際の発言で固定した会話");
});

test("edit-origin-unreadable: 経路か起点の記録が壊れている・未知の版・リンク・読めない → 0 回で、バイト列も場所も変わらない", async () => {
  const kinds: [string, (file: string, good: string) => void][] = [
    ["壊れた JSON", (f) => writeFileSync(f, '{"v":1,')],
    ["形が違う", (f) => writeFileSync(f, '{"v":1}')],
    ["未知の版", (f, good) => writeFileSync(f, good.replace('"v":1', '"v":2'))],
    ["リンク", (f, good) => { writeFileSync(`${f}.target`, good); symlinkSync(`${f}.target`, f); }],
    ["ディレクトリ", (f) => mkdirSync(f)],
  ];
  if (!IS_ROOT) kinds.push(["読めない", (f, good) => { writeFileSync(f, good); chmodSync(f, 0o000); }]);
  for (const target of ["route", "origin"] as const) {
    for (const [name, put] of kinds) {
      const w = world();
      const here = originHashOf(w.origin);
      const dir = target === "route" ? w.paths.routes : w.paths.origins;
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${RIDX}.json`);
      put(file, JSON.stringify(target === "route" ? routeState(here) : record(here)));
      // もう一方は今の起点で正常
      if (target === "route") writeOriginRecord(w.paths, RIDX, record(here));
      else writeRoute(w.paths, RIDX, routeState(here));
      const listing = () => readdirSync(dir).sort();
      const names = listing();
      const st = statSync(file, { throwIfNoEntry: false });
      const label = `${target}: ${name}`;
      assert.equal(await edit(w), 0, label);
      assert.deepEqual(listing(), names, `${label}: 場所は変わらない`);
      assert.equal(existsSync(w.paths.quarantine), false, `${label}: 隔離しない`);
      const after = statSync(file, { throwIfNoEntry: false });
      assert.equal(after?.ino, st?.ino, `${label}: 同じファイル`);
      assert.equal(after?.mtimeMs, st?.mtimeMs, `${label}: 書き換えない`);
      if (name === "読めない") chmodSync(file, 0o600);
    }
  }
  // 起点の値を持たない経路（3B の形）しか無い → 0 回。起点の記録が合えば保存する
  const w = world();
  writeRoute(w.paths, RIDX, routeState(undefined));
  assert.equal(await edit(w), 0, "起点の値の無い経路だけ");
  writeOriginRecord(w.paths, RIDX, record(originHashOf(w.origin)));
  assert.equal(await edit(w), 1, "起点の記録が合う");
});

test("edit-origin-first: どちらの記録も無い会話は 1 回保存し、記録は作られない", async () => {
  const w = world();
  assert.equal(await edit(w), 1);
  for (const d of [w.paths.routes, w.paths.origins, w.paths.sessions, w.paths.principals, w.paths.quarantine]) {
    assert.equal(existsSync(d) ? readdirSync(d).length : 0, 0, d);
  }
});

test("edit-origin-readonly: 経路の鍵を別プロセスが持つ・排他が使えない → 0 回。POST /store の間は経路の鍵を放している", async () => {
  const w = world();
  const holder = await holdRoute(w);
  assert.equal(await edit(w), 0, "鍵を取れない");
  await kill(holder);
  assert.equal(await edit(w), 1, "放せば保存する");

  // 排他が使えない（判定のキャッシュが失敗・判定が失敗）
  const failed = world();
  writeLockCache(failed.paths, false);
  assert.equal(await edit(failed), 0);
  assert.equal(failed.probeCalls, 0, "PostToolUse では判定し直さない");
  const probing = world({ noLockCache: true });
  probing.probeOk = false;
  assert.equal(await edit(probing), 0);
  assert.equal(probing.probeCalls, 1);

  // POST の間に別プロセスが経路の鍵を取れる
  const g = world();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  g.on = (q) => (q.path === "/store" ? { kind: "gate", wait: gate, then: () => json({ id: "m", created: true, revision: 1, warnings: [] }) } : undefined);
  const running = edit(g);
  const end = Date.now() + 3_000;
  while (g.stub.pending() === 0) {
    assert.ok(Date.now() < end, "POST が始まらない");
    await sleep(5);
  }
  await kill(await holdRoute(g));
  release();
  assert.equal(await running, 1);
});

// ---- edit-no-retry ----

/**
 * 案内を出せて報告もした印を、次の発言で確定して送信待ちにする（送信役が実際に送る対象）。
 * 戻りは、その印の今の send を読む関数。ここまでの起動の記録は消す。
 */
async function queueShownTurn(w: World): Promise<() => string> {
  const first = await runHook("UserPromptSubmit", {
    ...w.io({ trial: () => TRIAL }), stdin: JSON.stringify({ ...ups("報告する発言"), permission_mode: "acceptEdits" }),
  });
  const turn = /この発言の印: ([0-9a-f]{8})/.exec(first.stdout)?.[1];
  assert.ok(turn !== undefined && first.afterWrite !== undefined, `前提: index の案内: ${first.stdout}`);
  await first.afterWrite();
  const ref = sessionRef({ url: URL_, principal: "user:u1", projectId: "demo", agent: AGENT, sessionId: SID });
  const file = join(w.paths.sessions, `${ref}.json`);
  const read = () => JSON.parse(readFileSync(file, "utf8")) as SessionState;
  const s = read();
  s.turns[turn] = { ...s.turns[turn], searched: true, report: { use: [], skip: [], unread: "rest", at: new Date(w.t).toISOString() } };
  writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
  await w.run("UserPromptSubmit", ups("次の発言"));
  assert.equal(read().turns[turn].send, "queued", "前提: 送信待ち");
  assert.equal(read().turns[turn].shown, true, "前提: 案内を出せた印");
  w.spawned.length = 0;
  return () => read().turns[turn].send;
}

test("edit-no-retry: 受理後の切断・500・時間切れ・422 は 1 回だけで、次の編集・SessionStart・送信役の実行でも前の分を送らない", async () => {
  const cases: [string, () => StubAction][] = [
    ["受理後の切断", () => { throw Object.assign(new Error("reset"), { name: "TransportError", phase: "response", reason: "error" }); }],
    ["500", () => json({ detail: "x" }, 500)],
    ["422", () => json({ detail: "x" }, 422)],
    ["時間切れ", () => ({ kind: "hang" })],
  ];
  for (const [name, action] of cases) {
    const w = world();
    let fail = true;
    w.on = (q) => (fail && q.path === "/store" ? action() : acceptUsage(q));
    const sendState = await queueShownTurn(w);
    // 送信役は別のプロセスなので、拾えるのはファイルに残ったものだけ。状態の置き場に限らず、一時の世界の全体を照らす
    const before = snap(w.dir);
    const t0 = Date.now();
    assert.equal(await edit(w, "/work/first.ts"), 1, name);
    const took = Date.now() - t0;
    if (name === "時間切れ") assert.ok(took >= EDIT_STORE_MS - 100 && took < EDIT_STORE_MS + 900, `期限は 3 秒: ${took}`);
    assert.deepEqual(snap(w.dir), before, `${name}: 失敗した分はどこにも残さない`);
    assert.deepEqual(w.spawned, [], `${name}: 編集の記録から送信役を起こさない`);
    fail = false;
    const n = w.stub.requests.length;
    assert.equal(await edit(w, "/work/second.ts"), 1, `${name}: 次の編集`);
    assert.equal(bodyOf(w, 1).metadata.filename, "second.ts");
    await w.run("SessionStart", { session_id: SID, source: "startup" });
    assert.equal(stores(w).length, 2, `${name}: SessionStart でも前の分を送らない`);
    assert.deepEqual(w.spawned, ["usage"], `${name}: SessionStart は送信役を起こす`);
    await runSpawnedDrain(w.spawned[0], w);
    assert.equal(w.stub.requests.filter((r) => r.path === "/usage/report").length, 1, `${name}: 送信役は実際に送っている`);
    assert.equal(sendState(), "sent", name);
    assert.equal(stores(w).length, 2, `${name}: 送信役でも前の分を送らない`);
    assert.ok(!JSON.stringify(w.stub.requests.slice(n)).includes("first.ts"), `${name}: どの要求にも前の分が無い`);
    assert.ok(!JSON.stringify(snap(w.dir)).includes("first.ts"), `${name}: 手元に残さない`);
  }
});

test("edit-no-retry: 期限は残り時間と 3 秒の短い方", async () => {
  const w = world();
  w.on = (q) => (q.path === "/store" ? { kind: "hang" } : undefined);
  const t0 = Date.now();
  assert.equal(await edit(w, "/work/a.ts", {}, { mask: async (s) => { await sleep(2_500); return s; } }), 1);
  const took = Date.now() - t0;
  // 呼び出しの期限（4,500 ms）で中断する。POST の開始から 3 秒を数えると 5,500 ms になる
  assert.ok(took < 5_100, `呼び出しの全体の期限を超えない: ${took}`);
});

// ---- edit-held ----

test("edit-held: revoked・通信失敗の記録がある間は 0 回。401・403 は 1 回で無効にする", async () => {
  const revoked = world();
  await revoked.run("UserPromptSubmit", ups("発言"));
  assert.equal(await storeOf(revoked).revoke(), "revoked");
  assert.equal(await edit(revoked), 0, "revoked");

  const off = world();
  storeOf(off).markOffline(off.t);
  assert.equal(await edit(off), 0, "通信失敗の記録");
  off.t += 30_000;
  assert.equal(await edit(off), 1, "30 秒たてば送る");

  for (const status of [401, 403]) {
    const w = world();
    await w.run("UserPromptSubmit", ups("発言"));
    assert.equal(storeOf(w).read(w.t).state, "fresh");
    w.on = (q) => (q.path === "/store" ? json({ detail: "x" }, status) : undefined);
    assert.equal(await edit(w), 1, String(status));
    assert.equal(storeOf(w).read(w.t).state, "revoked", `${status}: 無効にする`);
    w.on = null;
    assert.equal(await edit(w), 0, `${status}: 次は 0 回`);
  }
  // 401・403 でない失敗では無効にしない
  const w = world();
  await w.run("UserPromptSubmit", ups("発言"));
  w.on = (q) => (q.path === "/store" ? json({ detail: "x" }, 500) : undefined);
  await edit(w);
  assert.equal(storeOf(w).read(w.t).state, "fresh");
});

// ---- edit-mask-all-fields ----

test("edit-mask-all-fields: 保存する全項目はマスク後のパスから作り、元の値は要求のどこにも出ない", async () => {
  // [元のパス, 検出対象, 期待する file・filename・extension・directory, 要求に残ってはいけない値]
  const cases: [string, string, [string, string, string, string], string[]][] = [
    ["/work/special-123.ts", "special-123",
      ["/work/[MASKED:test].ts", "[MASKED:test].ts", "ts", "/work"], ["special-123"]],
    ["/work/special-123/a.ts", "special-123",
      ["/work/[MASKED:test]/a.ts", "a.ts", "ts", "/work/[MASKED:test]"], ["special-123"]],
    ["/work/a.special123", "special123",
      ["/work/a.[MASKED:test]", "a.[MASKED:test]", "[MASKED:test]", "/work"], ["special123"]],
    ["/work/alpha-dir/beta-name.ts", "alpha-dir/beta-name",
      ["/work/[MASKED:test].ts", "[MASKED:test].ts", "ts", "/work"], ["alpha-dir", "beta-name"]],
  ];
  for (const [path, target, [file, filename, extension, directory], gone] of cases) {
    const w = world();
    const inputs: string[] = [];
    const mask = async (s: string) => { inputs.push(s); return s.replace(target, "[MASKED:test]"); };
    assert.equal(await edit(w, path, {}, { mask }), 1, path);
    assert.deepEqual(inputs, [path], "マスクには元の全パスを 1 回渡す");
    const body = bodyOf(w);
    assert.deepEqual(
      [body.metadata.file, body.metadata.filename, body.metadata.extension, body.metadata.directory],
      [file, filename, extension, directory], path,
    );
    assert.ok(body.content.includes(filename), `content: ${body.content}`);
    assert.ok(body.headline.includes(filename), `headline: ${body.headline}`);
    const sent = JSON.stringify(w.stub.requests);
    for (const g of gone) assert.ok(!sent.includes(g), `${path}: 要求に ${g} が残っている`);
  }
});

// ---- edit-mask-failure ----

test("edit-mask-failure: マスクの例外・空・相対パスの戻り値 → 0 回。診断に元の値が無い", async () => {
  const w = world();
  const path = `/work/${SECRET}/a.ts`;
  const masks: [string, (s: string) => Promise<string>][] = [
    ["例外", async (s) => { throw new Error(`mask failed: ${s}`); }],
    ["空", async () => ""],
    ["相対", async () => "work/a.ts"],
    ["文字列でない", async () => undefined as unknown as string],
  ];
  for (const [name, mask] of masks) assert.equal(await edit(w, path, {}, { mask }), 0, name);
  const d = JSON.stringify(w.diags);
  assert.ok(!d.includes("SYNTH") && !d.includes("a.ts") && !d.includes("/work"), d);
  assert.ok(w.diags.length >= masks.length, d);
});

test("edit-metadata-limit: metadata が大きすぎれば送らず、診断に理由を残す", async () => {
  const w = world();
  assert.equal(await edit(w, `/${"d".repeat(2_048)}/a.ts`), 0);
  assert.deepEqual(w.diags.filter((d) => d.op === "edit").map((d) => d.reason), ["METADATA_LIMIT"]);
});

// ---- edit-config-changed ----

test("edit-config-changed: マスクと git の email の取得の間に、接続先・鍵・起点・プロジェクト・自動要約・無効化の世代・通信失敗の記録が変われば 0 回", async () => {
  const changes: [string, (w: World) => Promise<void> | void][] = [
    ["接続先", (w) => { w.env.MEMORY_SERVICE_URL = "http://other.test"; }],
    ["鍵", (w) => { w.env.ISAC_MEMORY_API_KEY = KEY_B; }],
    ["起点", (w) => { w.env.CLAUDE_PROJECT_DIR = makeOrigin(w.dir, "moved"); }],
    ["プロジェクト", (w) => writeFileSync(join(w.origin, ".isac.yaml"), "project_id: other\n")],
    ["自動要約（環境変数）", (w) => { w.env.ISAC_AUTO_SUMMARY = "1"; }],
    ["自動要約（設定）", (w) => writeFileSync(join(w.gd, "config.yaml"), "auto_summary_enabled: true\n")],
    ["無効化の世代", async (w) => { assert.equal(await storeOf(w).revoke(), "revoked"); }],
    ["通信失敗の記録", (w) => storeOf(w).markOffline(w.t)],
    ["設定が壊れる", (w) => { delete w.env.MEMORY_SERVICE_URL; mkdirSync(join(w.gd, "config.yaml")); }],
  ];
  for (const at of ["mask", "git"] as const) {
    for (const [name, change] of changes) {
      const w = world();
      // 起点の固定などの記録は無い初回の会話。本人のキャッシュも無いので git の email を取りに行く
      const io: Partial<HookIo> = at === "mask"
        ? { mask: async (s) => { await change(w); return s; } }
        : { gitEmail: async () => { await change(w); return GIT_EMAIL; } };
      assert.equal(await edit(w, "/work/a.ts", {}, io), 0, `${at}: ${name}`);
    }
    // 対照
    const w = world();
    assert.equal(await edit(w), 1, `${at}: 変化が無ければ保存する`);
  }
});

test("edit-config-changed: キャッシュを読んだ直後を含め、POST の前のどの時点で無効化の世代が変わっても 0 回（古い本人と新しい世代を組み合わせない）", async () => {
  // at 回目の now() の呼び出しで、別プロセスの無効化と同じく世代のファイルを切り替える（0 は切り替えない）。
  // キャッシュの read の直後にも now() が呼ばれるので、順に全部の時点を試せば、その間の無効化も通る
  const run = async (at: number): Promise<{ sent: number; calls: number }> => {
    const w = world();
    await w.run("UserPromptSubmit", ups("発言"));
    assert.equal(storeOf(w).read(w.t).state, "fresh", "前提: 本人のキャッシュが fresh");
    const gen = cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), KEY_A), projectId: "demo" }).gen;
    let calls = 0;
    const now = (): number => {
      if (++calls === at) writeFileSync(gen, JSON.stringify({ v: 1, gen: "f".repeat(32) }));
      return w.t;
    };
    const sent = await edit(w, "/work/a.ts", {}, { now });
    return { sent, calls };
  };
  const base = await run(0);
  assert.equal(base.sent, 1, "対照: 変化が無ければ保存する");
  assert.ok(base.calls >= 2, `前提: now() の呼び出し ${base.calls}`);
  for (let at = 1; at <= base.calls; at++) {
    assert.equal((await run(at)).sent, 0, `${at} 回目の now() で無効化`);
  }
});

// ---- edit-user-team ----

test("edit-user-team: 本人と所属は fresh のときだけ使う。user は個人の鍵なら user_id、ほかは git の email → USER → unknown", async () => {
  type Want = [user: string, team: string];
  const cases: [string, string | null, "fresh" | "expired" | "absent", Want][] = [
    ["個人・fresh", KEY_A, "fresh", ["u1", "t1"]],
    ["個人・expired", KEY_A, "expired", [GIT_EMAIL, ""]],
    ["個人・absent", KEY_A, "absent", [GIT_EMAIL, ""]],
    ["匿名・fresh", null, "fresh", [GIT_EMAIL, ""]],
    ["匿名・expired", null, "expired", [GIT_EMAIL, ""]],
    ["匿名・absent", null, "absent", [GIT_EMAIL, ""]],
    ["共有・fresh", KEY_SHARED, "fresh", [GIT_EMAIL, "t1"]],
    ["共有・expired", KEY_SHARED, "expired", [GIT_EMAIL, ""]],
    ["共有・absent", KEY_SHARED, "absent", [GIT_EMAIL, ""]],
  ];
  for (const [name, key, state, [user, team]] of cases) {
    const w = world({ key });
    if (state !== "absent") {
      await w.run("UserPromptSubmit", ups("発言"));
      assert.equal(storeOf(w, key).read(w.t).state, "fresh", `${name}: 前提`);
    }
    if (state === "expired") w.t += 300_000;
    assert.equal(storeOf(w, key).read(w.t).state, state, `${name}: 前提`);
    assert.equal(await edit(w), 1, name);
    assert.deepEqual([bodyOf(w).metadata.user, bodyOf(w).metadata.team_id], [user, team], name);
  }
  const fallback: [string, string | undefined, string][] = [["USER", "yamada", "yamada"], ["USER 無し", undefined, "unknown"], ["USER 空", "", "unknown"]];
  for (const [name, USER, want] of fallback) {
    for (const email of [null, ""]) {
      const w = world();
      if (USER !== undefined) w.env.USER = USER;
      assert.equal(await edit(w, "/work/a.ts", {}, { gitEmail: async () => email }), 1, name);
      assert.equal(bodyOf(w).metadata.user, want, `${name} ${JSON.stringify(email)}`);
    }
  }
  const w = world();
  w.env.USER = "yamada";
  assert.equal(await edit(w, "/work/a.ts", {}, { gitEmail: async () => { throw new Error("git"); } }), 1);
  assert.equal(bodyOf(w).metadata.user, "yamada", "git の失敗");
});

// ---- compact-end-noop（プロセスの 1.5 秒は claude-process.test.ts） ----

test("compact-end-noop: PreCompact・SessionEnd は、要約の有効・無効に関わらず、出力・HTTP・起動・状態の変更が 0", async () => {
  for (const enabled of ["1", "0"]) {
    const w = world();
    w.env.ISAC_AUTO_SUMMARY = enabled;
    const before = snap(w.dir);
    for (const name of ["PreCompact", "SessionEnd"] as const) {
      assert.equal(await w.run(name, { session_id: SID, trigger: "auto", reason: "clear" }), "", name);
    }
    assert.deepEqual(w.stub.requests, []);
    assert.deepEqual(w.spawned, []);
    assert.equal(w.probeCalls, 0);
    assert.deepEqual(snap(w.dir), before);
    assert.equal(existsSync(w.paths.secret), false, "塩も作らない");
  }
});

test("edit-newer-format: 経路が指すセッションが版 2 の会話は、編集を記録しない（Phase 3F D4）", async () => {
  const w = world();
  const ref = "d".repeat(64);
  writeRoute(w.paths, RIDX, {
    v: 1, utterance: "u", sessionRef: ref, stopTurn: null, updatedAt: new Date(T0).toISOString(), originHash: sha(w.origin),
  });
  mkdirSync(w.paths.sessions, { recursive: true, mode: 0o700 });
  const file = join(w.paths.sessions, `${ref}.json`);
  writeFileSync(file, '{"v":2}');
  assert.equal(await edit(w), 0);
  assert.equal(readFileSync(file, "utf8"), '{"v":2}');
  assert.deepEqual(w.diags.map((d) => [d.op, d.reason]), [["edit", "UNKNOWN_FORMAT"]]);
  // 対照: そのファイルが無ければ記録する
  unlinkSync(file);
  assert.equal(await edit(w), 1);
});

test("非常停止後の編集の認証エラーで本人を無効にしない", async () => {
  for (const code of [401, 403]) {
    const w = world();
    await w.run("UserPromptSubmit", ups("発言"));
    const gen = storeOf(w).genNow();
    let active = true;
    w.on = () => { active = false; return json({}, code); };
    assert.equal(await edit(w, "/work/src/a.ts", {}, { allowed: () => active }), 1);
    assert.equal(storeOf(w).genNow(), gen);
  }
});

test("編集の鍵を取る直前の停止では鍵を作らず、LOCK_ERROR も出さない", async () => {
  const w = world();
  let armed = false, active = true;
  assert.equal(await edit(w, "/work/src/a.ts", {}, {
    gitEmail: async () => { armed = true; return GIT_EMAIL; },
    allowed: () => {
      if (!active) return false;
      if (armed) active = false;
      return true;
    },
  }), 0);
  assert.equal(active,false);
  assert.equal(existsSync(lockFile(w.paths,"route",RIDX)),false);
  assert.deepEqual(w.diags,[]);
  w.paths.allowed = () => false;
  const store = identityStore(w.paths,{baseUrl:URL_,keyFingerprint:"none",projectId:"demo"},
    {diag: d => w.diags.push(d)});
  assert.equal(await store.hold(Date.now()+5000),null);
  assert.deepEqual(w.diags,[]);
});
