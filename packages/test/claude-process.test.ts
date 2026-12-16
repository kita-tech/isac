// プロセスでの確認（Phase 3C Task 13）。試験用の入口 fixtures/hook-test-main.ts を esbuild で 1 つのファイルに束ね、
// `node <束ねた入口> claude <Event>` を本物の別プロセスで起動する。接続先はループバックの node:http のスタブ（fixtures/stub-server.ts）、
// HOME・ISAC_GLOBAL_DIR は一時ディレクトリ、マスクは試験用（SYNTH-SECRET-[0-9a-f]{8} → [MASKED:test]）。
// 時間は親の時計で「起動から子の終了まで」を測る（WSL2 ではプロセスの間で時計が数百 ms ずれるので、子の時刻は子の中の差だけを使う）。
// 残ったプロセスは、Hook のプロセスグループ（判定の保持者・git は同じグループ）、入口が書いた子の PID、状態表示の受け口が
// 一時の HOME に書いた PID・PGID で確かめる（statusEnv が環境を落とすので /proc の環境変数には頼らない）。Linux だけ（macOS は ⚠️未検証）。
// どの試験も、失敗しても、起動したプロセスとグループを KILL で片付ける。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_DEADLINE_MS } from "../adapters/claude/src/hook";
import { lockSupportFile, lockSupportFor } from "../adapters/claude/src/probe";
import type { TrialRecord } from "../adapters/claude/src/trial";
import type { SessionState } from "../runtime/src/turn/model";
import { statePaths, type StatePaths } from "../runtime/src/turn/store";
import { createTestHookIo, type HookTestConfig } from "./fixtures/hook-test-io";
import type { StubRow } from "./fixtures/memory-stub";
import { startStubServer, type ServerMode, type StubServer } from "./fixtures/stub-server";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(PKG, "test", "fixtures");
const STATUS = join(FIX, "status");
const HOLDER = join(FIX, "lock-holder.mjs");
const KEY = "k-a-SYNTH";
const SID = "sess-proc-1";
const SYNTH_EMAIL = "someone@example.invalid";
const TRIAL: TrialRecord = { v: 1, combos: [{ permissionMode: "acceptEdits", style: "heredoc", entry: "path" }] };
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
/** Hook の全体の予算（決めること 10）。 */
const BUDGET_MS = 5_000;
/** 最後の出力のバイトから終了まで。 */
const EXIT_AFTER_OUTPUT_MS = 300;
/** 失敗した試験でも待ち続けないための上限（予算よりずっと長い）。 */
const HARD_KILL_MS = 20_000;

const realKill = process.kill.bind(process);
const gone = (target: number): boolean => {
  try { realKill(target, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
};
/** 送ってよい PID・PGID か（整数で 1 より大きい）。0・1・NaN・負の値に送ると、自分のグループや全プロセスに届く。 */
const killable = (n: number): boolean => Number.isInteger(n) && n > 1;
const killQuiet = (target: number): void => { try { realKill(target, "SIGKILL"); } catch { /* 既に無い */ } };
/** PID に KILL を送る（不正な値なら送らない）。 */
const killPid = (pid: number): void => { if (killable(pid)) killQuiet(pid); };
/** プロセスグループに KILL を送る（不正な値なら送らない。kill(-0)・kill(-1) にしない）。 */
const killGroup = (pgid: number): void => { if (killable(pgid)) killQuiet(-pgid); };

// ---- 束ねた入口（試験の始めに 1 回だけ作る） ----
const BUNDLE_DIR = mkdtempSync(join(tmpdir(), "isac-proc-bundle-"));
const ENTRY = join(BUNDLE_DIR, "hook-test-main.mjs");
execFileSync(join(PKG, "node_modules", ".bin", "esbuild"), [
  join(FIX, "hook-test-main.ts"), "--bundle", "--platform=node", "--format=esm", `--outfile=${ENTRY}`, "--log-level=warning",
], { stdio: ["ignore", "ignore", "inherit"] });
test.after(() => { rmSync(BUNDLE_DIR, { recursive: true, force: true }); });

type WorldOptions = {
  mode?: "index" | "summary";
  key?: string | null;
  version?: "current" | "old";
  server?: ServerMode;
  layers?: Partial<Record<"global_knowledge" | "team_knowledge" | "project_decisions" | "project_recent", StubRow[]>>;
  noLockCache?: boolean;
  statusFile?: string | null;
};

type World = {
  dir: string; home: string; gd: string; origin: string; paths: StatePaths;
  env: NodeJS.ProcessEnv;
  /** Hook の作業場所（無ければ試験のプロセスと同じ） */
  cwd?: string;
  server: StubServer;
  config: HookTestConfig;
  hook(event: string, input: unknown): Promise<HookRun>;
};

type HookRun = {
  stdout: string; code: number | null; signal: NodeJS.Signals | null;
  /** 親の時計で、起動から終了（exit と標準出力・標準エラーの close）まで */
  ms: number;
  /** 最後の出力のバイトを受けてから exit まで（出力なしは null） */
  exitAfterOutputMs: number | null;
  pid: number;
  /** 入口が書いた時刻（子の中の performance.now()。プロセスの開始から） */
  times: { preRunMs: number; runMs: number } | null;
};

function writeLockCache(paths: StatePaths): void {
  const st = statSync(paths.locks);
  writeFileSync(lockSupportFile(paths), JSON.stringify({
    realpath: realpathSync(paths.locks), dev: st.dev, ok: true, at: new Date().toISOString(),
  }), { mode: 0o600 });
}

/** 一時の世界を作る。試験の終わりに（失敗しても）サーバーを止め、記録した全プロセス・グループを KILL してから消す。 */
async function world(t: TestContext, o: WorldOptions = {}): Promise<World> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-proc-")));
  // 片付けは、この後に何かが投げても動くように先に登録する（w・server はまだ無いことがある）
  const spawned = new Set<number>();
  let w: World | undefined;
  let server: StubServer | undefined;
  t.after(async () => {
    for (const pid of spawned) { killGroup(pid); killPid(pid); }
    if (w !== undefined) {
      for (const p of childPids(w)) killPid(p);
      for (const p of statusPids(w)) { killGroup(p.pgid); killPid(p.pid); }
    }
    if (server !== undefined) await server.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  for (let p = paths.locks; p.length > gd.length - 1; p = dirname(p)) chmodSync(p, 0o700);
  if (!o.noLockCache) writeLockCache(paths);
  const key = o.key === undefined ? KEY : o.key;
  server = await startStubServer({
    version: o.version, mode: o.server ?? "normal",
    keys: { [KEY]: { userId: "u1", teamId: "t1", shared: false } },
    layers: o.layers ?? { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1" }] },
  });
  const config: HookTestConfig = {
    holder: HOLDER, statusFile: o.statusFile ?? null, trial: TRIAL, stopRegistered: true, entryPresent: true,
    style: "heredoc", entry: { kind: "path" },
    pidFile: join(dir, "child-pids"), timesFile: join(dir, "times"), spawnedFile: join(dir, "spawned"), diagFile: join(dir, "diag"),
  };
  const configFile = join(dir, "hook-test.json");
  writeFileSync(configFile, JSON.stringify(config));
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: o.mode ?? "index", ISAC_V1_TURN_CLI: "1",
    PATH: process.env.PATH, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1",
    MEMORY_SERVICE_URL: server.url, ISAC_HOOK_TEST_CONFIG: configFile,
  };
  if (key !== null) env.ISAC_MEMORY_API_KEY = key;
  const made: World = {
    dir, home, gd, origin, paths, env, server, config,
    hook: (event, input) => runHookProcess(made, event, input, spawned),
  };
  w = made;
  return made;
}

/**
 * 標準出力の読み手を先に閉じてから起動する（EPIPE）。閉じ終えた後に標準入力を渡すので、入口の書き込みはいつも閉じた後になる。
 */
function runClosedStdout(w: World, event: string, input: unknown, spawned: Set<number>): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [ENTRY, "claude", event], { env: w.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pid = child.pid;
    if (pid === undefined) { reject(new Error("起動できない")); return; }
    spawned.add(pid);
    let stderr = "";
    const hard = setTimeout(() => { killGroup(pid); killPid(pid); }, HARD_KILL_MS);
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code, signal) => { clearTimeout(hard); resolveRun({ code, signal, stderr }); });
    child.stdin.on("error", () => { /* 読まずに終わった */ });
    child.stdout.once("close", () => { child.stdin.end(JSON.stringify(input)); });
    child.stdout.destroy();
  });
}

/** 入口を別プロセス（自分のプロセスグループ）で起動し、標準入力に input を書いて閉じ、終了まで待つ。 */
function runHookProcess(w: World, event: string, input: unknown, spawned: Set<number>): Promise<HookRun> {
  try { rmSync(w.config.timesFile!, { force: true }); } catch { /* 無くてよい */ }
  return new Promise<HookRun>((resolveRun, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [ENTRY, "claude", event], {
      env: w.env, cwd: w.cwd, stdio: ["pipe", "pipe", "pipe"], detached: true,
    });
    const pid = child.pid;
    if (pid === undefined) { reject(new Error("起動できない")); return; }
    spawned.add(pid);
    const out: Buffer[] = [];
    let lastByteAt: number | null = null;
    let exitAt: number | null = null;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let closed = 0;
    const hard = setTimeout(() => { killGroup(pid); killPid(pid); }, HARD_KILL_MS);
    child.stdout.on("data", (b: Buffer) => { out.push(b); lastByteAt = performance.now(); });
    child.stderr.on("data", () => { /* 診断は見ない（標準出力だけが Claude に渡る） */ });
    const finish = () => {
      if (exitAt === null || closed < 2) return;
      clearTimeout(hard);
      const end = performance.now();
      let times: HookRun["times"] = null;
      try { times = JSON.parse(readFileSync(w.config.timesFile!, "utf8")) as HookRun["times"]; } catch { /* 書けなかった */ }
      resolveRun({
        stdout: Buffer.concat(out).toString("utf8"), code, signal, ms: end - t0,
        exitAfterOutputMs: lastByteAt === null ? null : exitAt - lastByteAt, pid, times,
      });
    };
    child.on("exit", (c, s) => { exitAt = performance.now(); code = c; signal = s; finish(); });
    child.stdout.on("close", () => { closed++; finish(); });
    child.stderr.on("close", () => { closed++; finish(); });
    child.on("error", reject);
    child.stdin.on("error", () => { /* 読まずに終わった */ });
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

function readLines(f: string): string[] {
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== "");
}
/** 入口が書いた子（判定の保持者・git）の PID。 */
function childPids(w: World): number[] {
  return readLines(w.config.pidFile!).map((l) => Number(l.split(" ")[1])).filter((n) => Number.isInteger(n) && n > 1);
}
/** 状態表示の受け口が書いた PID・PGID。 */
function statusPids(w: World): { role: string; pid: number; pgid: number }[] {
  return readLines(join(w.home, "pids")).map((l) => {
    const [role, pid, pgid] = l.trim().split(/\s+/);
    return { role, pid: Number(pid), pgid: Number(pgid) };
  });
}
/** Hook の終了の後に、Hook のグループ・子・状態表示の受け口のグループと孫が残っていない。 */
function assertNoLeftovers(w: World, r: HookRun, label: string): void {
  assert.ok(gone(r.pid), `${label}: Hook のプロセス ${r.pid}`);
  assert.ok(gone(-r.pid), `${label}: Hook のグループ ${r.pid}（判定の保持者・git を含む）`);
  for (const p of childPids(w)) assert.ok(gone(p), `${label}: 子 ${p}`);
  for (const p of statusPids(w)) {
    assert.ok(gone(p.pid), `${label}: 状態表示の ${p.role} ${p.pid}`);
    assert.ok(Number.isInteger(p.pgid) && p.pgid > 1 && gone(-p.pgid), `${label}: 状態表示のグループ ${p.pgid}`);
  }
}
/** 予算の内（親の時計の全体と、子の中の「開始から run の入口まで」+「run」）。 */
function assertWithinBudget(r: HookRun, label: string): void {
  assert.equal(r.code, 0, `${label}: 終了 0`);
  assert.equal(r.signal, null, `${label}: シグナルで終わらない`);
  assert.ok(r.ms < BUDGET_MS, `${label}: 起動から子の終了まで ${r.ms.toFixed(0)} ms < ${BUDGET_MS}`);
  assert.ok(r.times !== null, `${label}: 入口が時刻を書いた`);
  // 期限（HOOK_DEADLINE_MS）は run の入口から数える。開始から入口までは、予算の残り（5,000 − 4,500 ms）に収まる
  assert.ok(r.times!.preRunMs < BUDGET_MS - HOOK_DEADLINE_MS,
    `${label}: プロセスの開始から run の入口まで ${r.times!.preRunMs.toFixed(0)} ms < ${BUDGET_MS - HOOK_DEADLINE_MS}`);
  assert.ok(r.times!.preRunMs + r.times!.runMs < BUDGET_MS, `${label}: 子の中で開始から run の終わりまで`);
}

const ups = (prompt: string) => ({ session_id: SID, prompt, permission_mode: "acceptEdits" });
const stopIn = () => ({ session_id: SID, stop_hook_active: false, permission_mode: "acceptEdits" });
const turnOf = (out: string): string | null => TURN_RE.exec(out)?.[1] ?? null;
const contextPosts = (s: StubServer) => s.requests.filter((q) => q.method === "POST" && q.path.startsWith("/context/"));

// ---- 試験 ----

const sessionsOf = (w: World) => (existsSync(w.paths.sessions) ? readdirSync(w.paths.sessions) : [])
  .filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(w.paths.sessions, f), "utf8")) as SessionState);

test("shown-epipe: 読み手を閉じた標準出力では、終了 0・未処理の例外なし・afterWrite 0 回で、shown が付かない（読めるときは付く）", async (t) => {
  const w = await world(t);
  const spawned = new Set<number>();
  t.after(() => { for (const pid of spawned) { killGroup(pid); killPid(pid); } });
  const afterWriteFile = join(w.dir, "after-write");
  w.config.afterWriteFile = afterWriteFile;
  writeFileSync(w.env.ISAC_HOOK_TEST_CONFIG!, JSON.stringify(w.config));
  const r = await runClosedStdout(w, "UserPromptSubmit", ups("発言"), spawned);
  assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
  assert.ok(!/EPIPE|Unhandled|uncaught/i.test(r.stderr), r.stderr);
  assert.equal(readLines(afterWriteFile).length, 0, "afterWrite 0 回");
  const turns = sessionsOf(w).flatMap((s) => Object.values(s.turns));
  assert.equal(turns.length, 1, "印は発行した（書き込みまで進んだ）");
  assert.equal(turns[0].shown, undefined);
  // 対照: 読める標準出力では 1 回呼び、shown が付く
  const ok = await w.hook("UserPromptSubmit", ups("次の発言"));
  const turn = turnOf(ok.stdout);
  assert.ok(turn !== null, ok.stdout);
  assert.equal(readLines(afterWriteFile).length, 1);
  assert.equal(sessionsOf(w)[0].turns[turn!].shown, true);
});

test("process-normal: 案内あり、終了 0、5,000 ms 未満。スタブが受けた POST に X-Team-Id が無く、鍵は X-API-Key だけ", async (t) => {
  const w = await world(t);
  const r = await w.hook("UserPromptSubmit", ups("作業 SYNTH-SECRET-0123abcd を進める"));
  assertWithinBudget(r, "normal");
  assert.ok(turnOf(r.stdout) !== null, `案内あり: ${r.stdout}`);
  assert.deepEqual(w.server.log(), ["GET /me", "POST /context/demo"]);
  for (const q of w.server.requests) {
    assert.equal(q.headers["x-team-id"], undefined, `${q.method} ${q.path}: X-Team-Id を送らない`);
    assert.equal(q.headers["x-api-key"], KEY);
    for (const [k, v] of Object.entries(q.headers)) if (k !== "x-api-key") assert.ok(!v.includes(KEY), `鍵が ${k} に無い`);
    assert.ok(!q.url.includes(KEY), "鍵が URL に無い");
  }
  const body = contextPosts(w.server)[0].body as Record<string, unknown>;
  assert.equal(body.query, "作業 [MASKED:test] を進める", "試験用のマスクを通した検索語");
  assert.ok(!JSON.stringify(w.server.requests).includes("SYNTH-SECRET-0123abcd"), "秘密は送らない");
  assertNoLeftovers(w, r, "normal");
});

test("process-notification: 背景の通知は HTTP 0 回（接続 0）・出力なし・終了 0", async (t) => {
  const w = await world(t);
  for (const p of ["<task-notification>done</task-notification>", "Another Claude session sent a message: hi"]) {
    const r = await w.hook("UserPromptSubmit", ups(p));
    assertWithinBudget(r, p);
    assert.equal(r.stdout, "");
    assertNoLeftovers(w, r, p);
  }
  assert.equal(w.server.connections(), 0);
});

for (const cached of [false, true]) {
  test(`process-context-slow（キャッシュ${cached ? "あり" : "なし"}）: /context だけ 10 秒遅い → 案内あり、子の終了まで含めて 5,000 ms 未満`, async (t) => {
    const w = await world(t);
    if (cached) {
      const r0 = await w.hook("UserPromptSubmit", ups("キャッシュを作る"));
      assert.ok(turnOf(r0.stdout) !== null);
    }
    w.server.setMode("context-slow");
    const n0 = w.server.requests.length;
    const r = await w.hook("UserPromptSubmit", ups("発言"));
    assertWithinBudget(r, "context-slow");
    assert.ok(turnOf(r.stdout) !== null, `案内あり: ${r.stdout}`);
    const log = w.server.log().slice(n0);
    assert.ok(log.includes("POST /context/demo"), log.join(","));
    if (cached) {
      assert.ok(!log.includes("GET /me"), "キャッシュありは /me を呼ばない");
      assert.ok(log.includes("GET /health"), "/context の時間切れの後に /health で到達を確かめる");
    } else {
      assert.equal(log[0], "GET /me");
    }
    assertNoLeftovers(w, r, "context-slow");
  });

  test(`process-unresponsive（キャッシュ${cached ? "あり" : "なし"}）: 接続は受けるが何も返さない → 案内なし、子の終了まで含めて 5,000 ms 未満`, async (t) => {
    const w = await world(t);
    if (cached) {
      const r0 = await w.hook("UserPromptSubmit", ups("キャッシュを作る"));
      assert.ok(turnOf(r0.stdout) !== null);
    }
    w.server.setMode("unresponsive");
    const c0 = w.server.connections();
    const r = await w.hook("UserPromptSubmit", ups("発言"));
    assertWithinBudget(r, "unresponsive");
    assert.equal(r.stdout, "", "案内なし");
    assert.ok(w.server.connections() > c0, "接続はした");
    assertNoLeftovers(w, r, "unresponsive");
  });
}

test("process-offline: 閉じたポート → 案内なし。続けて 30 秒以内の 2 回目は HTTP 0 回", async (t) => {
  const w = await world(t);
  await w.server.stop();
  const t0 = performance.now();
  const r1 = await w.hook("UserPromptSubmit", ups("発言 1"));
  assertWithinBudget(r1, "offline 1");
  assert.equal(r1.stdout, "");
  // 同じポートで待ち受けを戻し、2 回目が接続しないことを数える
  await w.server.start();
  const r2 = await w.hook("UserPromptSubmit", ups("発言 2"));
  assert.ok(performance.now() - t0 < 30_000, "30 秒以内");
  assertWithinBudget(r2, "offline 2");
  assert.equal(r2.stdout, "");
  assert.equal(w.server.connections(), 0, "2 回目は接続 0");
  assertNoLeftovers(w, r2, "offline");
});

test("process-old-service-summary: 旧版の形・鍵なし・summary → POST 405 → GET 200 → 合成した記憶の本文。GET の URL に session_id があり owner が無い", async (t) => {
  const w = await world(t, {
    mode: "summary", key: null, version: "old", layers: { project_recent: [{ id: "m1", content: "OLD-BODY-m1-SYNTH" }] },
  });
  // 鍵なし（anonymous）は git のメールアドレスを owner に使う。POST には入り、互換 GET の URL には入らないことを見る
  writeFileSync(join(w.home, ".gitconfig"), `[user]\n\temail = ${SYNTH_EMAIL}\n`);
  const r = await w.hook("UserPromptSubmit", ups("発言"));
  assertWithinBudget(r, "old-service");
  assert.deepEqual(w.server.log(), ["GET /health", "POST /context/demo", "GET /context/demo"]);
  assert.ok(r.stdout.includes("OLD-BODY-m1-SYNTH"), r.stdout);
  const post = w.server.requests[1];
  assert.equal((post.body as Record<string, unknown>).owner, SYNTH_EMAIL, "POST には owner がある（git の値）");
  const get = new URL(w.server.requests[2].url);
  assert.equal(get.searchParams.get("session_id"), SID);
  assert.equal(get.searchParams.has("owner"), false);
  assert.ok(!w.server.requests[2].url.includes("example.invalid"), "メールアドレスを URL に出さない");
  for (const q of w.server.requests) assert.equal(q.headers["x-api-key"], undefined, "鍵なし");
  assert.ok(childPids(w).length >= 1, "git を子として起動した");
  assertNoLeftovers(w, r, "old-service");
});

test("process-first-probe: 判定のキャッシュが無い最初の UserPromptSubmit → 本物の判定（保持者の子）と案内を合わせて 5,000 ms 未満、子は残らない", async (t) => {
  const w = await world(t, { noLockCache: true });
  assert.equal(existsSync(lockSupportFile(w.paths)), false);
  const r = await w.hook("UserPromptSubmit", ups("発言"));
  assertWithinBudget(r, "first-probe");
  assert.ok(turnOf(r.stdout) !== null, `案内あり: ${r.stdout}`);
  const cache = JSON.parse(readFileSync(lockSupportFile(w.paths), "utf8")) as { ok: boolean; at: string };
  assert.equal(cache.ok, true);
  assert.ok(Math.abs(Date.parse(cache.at) - Date.now()) < 60_000, "判定のキャッシュの時刻は壁時計（期限と同じ時計）");
  assert.ok(readLines(w.config.pidFile!).some((l) => l.startsWith("holder ")), "保持者の子を起動した");
  assertNoLeftovers(w, r, "first-probe");
});

for (const [name, file, ignoreTerm] of [
  ["出力を開いたまま TERM を無視する孫", "open-grandchild.sh", false],
  ["出力を閉じて TERM を無視する孫", "closed-grandchild.sh", true],
] as const) {
  test(`process-status-grandchild（${name}）: Hook は 5,000 ms 未満で終わり、記録した PGID が ESRCH`, async (t) => {
    const w = await world(t, { statusFile: join(STATUS, file) });
    if (ignoreTerm) writeFileSync(join(w.home, "ignore_term"), "");
    const r = await w.hook("UserPromptSubmit", ups("isac status"));
    assertWithinBudget(r, name);
    const ps = statusPids(w);
    assert.ok(ps.some((p) => p.role === "leader") && ps.some((p) => p.role === "grandchild"), JSON.stringify(ps));
    assert.ok(!r.stdout.includes("SHOULD-NOT-SHOW"), r.stdout);
    assert.equal(contextPosts(w.server).length, 0, "index の状態表示は /context 0 回");
    assertNoLeftovers(w, r, name);
  });
}

test("process-exit-after-output: 最後の出力のバイトから終了まで 300 ms 以内（案内・Stop の JSON）", async (t) => {
  const w = await world(t);
  const r1 = await w.hook("UserPromptSubmit", ups("発言"));
  assert.ok(turnOf(r1.stdout) !== null);
  assert.ok(r1.exitAfterOutputMs !== null && r1.exitAfterOutputMs <= EXIT_AFTER_OUTPUT_MS, `案内: ${r1.exitAfterOutputMs} ms`);
  const r2 = await w.hook("Stop", stopIn());
  assert.ok(r2.stdout !== "");
  assert.ok(r2.exitAfterOutputMs !== null && r2.exitAfterOutputMs <= EXIT_AFTER_OUTPUT_MS, `Stop: ${r2.exitAfterOutputMs} ms`);
  assertNoLeftovers(w, r2, "exit-after-output");
});

test("process-stop-block: 未報告の印の Stop の出力は 1 行の JSON（decision: block）だけ。HTTP 0 回", async (t) => {
  const w = await world(t);
  const turn = turnOf((await w.hook("UserPromptSubmit", ups("発言"))).stdout);
  assert.ok(turn !== null);
  const n = w.server.requests.length;
  const r = await w.hook("Stop", stopIn());
  assertWithinBudget(r, "stop");
  assert.equal(w.server.requests.length, n, "Stop は HTTP 0 回");
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  assert.equal(lines.length, 1, r.stdout);
  assert.ok(!r.stdout.replace(/\n$/, "").includes("\n"), "改行を含まない（末尾の 1 つを除く）");
  const j = JSON.parse(lines[0]) as { decision: string; reason: string };
  assert.equal(j.decision, "block");
  assert.ok(j.reason.includes(turn!), "印を含む");
  assertNoLeftovers(w, r, "stop");
});

test("compact-end-noop: PreCompact・SessionEnd は要約の有効・無効に関わらず、出力・HTTP・起動・状態の変更が 0 で、1,500 ms 未満で終わる", async (t) => {
  const w = await world(t);
  const listing = () => readdirSync(w.gd, { recursive: true }).map(String).sort();
  const before = listing();
  for (const enabled of ["1", "0"]) {
    w.env.ISAC_AUTO_SUMMARY = enabled;
    for (const event of ["PreCompact", "SessionEnd"]) {
      const r = await w.hook(event, { session_id: SID, trigger: "auto", reason: "clear" });
      const label = `${event} ${enabled}`;
      assert.deepEqual([r.code, r.signal, r.stdout], [0, null, ""], label);
      assert.ok(r.ms < 1_500, `${label}: 起動から終了まで ${r.ms.toFixed(0)} ms`);
      assertNoLeftovers(w, r, label);
    }
  }
  assert.equal(w.server.connections(), 0);
  assert.deepEqual(readLines(w.config.spawnedFile!), []);
  assert.deepEqual(listing(), before);
});

// ---- 入口の組み立て（同じプロセスで。HOOK_DEADLINE_MS と判定の時計） ----

test("entry-probe-same-clock: 入口の io.probe は io.clock と同じ時計で期限を見る（時計がずれた入口でも、判定は期限の内で ok）", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-proc-clock-")));
  try {
    const paths = statePaths(join(dir, "global"));
    mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
    const pidFile = join(dir, "child-pids");
    // 壁時計から大きくずれた時計（期限は io.clock で作る。判定が別の時計で見ると、期限を過ぎた・まだ先と誤る）
    for (const skew of [-10_000_000, 10_000_000]) {
      rmSync(lockSupportFile(paths), { force: true });
      const io = createTestHookIo({
        config: {
          holder: HOLDER, statusFile: null, trial: TRIAL, stopRegistered: true, entryPresent: true, style: "heredoc",
          entry: { kind: "path" }, pidFile, timesFile: null, spawnedFile: null, diagFile: null,
        },
        env: { HOME: dir, PATH: process.env.PATH }, stdin: "", clock: () => Date.now() + skew,
      });
      const t0 = performance.now();
      const ok = await lockSupportFor("UserPromptSubmit", null, paths, io, io.clock() + HOOK_DEADLINE_MS);
      const took = performance.now() - t0;
      assert.equal(ok, true, `skew ${skew}: 判定は ok`);
      assert.ok(took < 1_600, `skew ${skew}: 判定の合計 ${took.toFixed(0)} ms ≤ 1,500 + 余裕`);
      const cache = JSON.parse(readFileSync(lockSupportFile(paths), "utf8")) as { ok: boolean };
      assert.equal(cache.ok, true);
    }
    for (const l of readLines(pidFile)) assert.ok(gone(Number(l.split(" ")[1])), `保持者 ${l}`);
  } finally {
    for (const l of readLines(join(dir, "child-pids"))) killPid(Number(l.split(" ")[1]));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 裏の起動（Phase 3D Task 7）。送信役の本体は Task 4 なので、記録して少し動き続けるだけの偽の起動先を使う ----

/** 子が動き続ける時間（ms）。Hook はこれより先に終わらなければならない。 */
const CHILD_RUNS_MS = 3_000;
type ChildRec = { pid: number; pgrp: number; argv: string[]; cwd: string; devNull: boolean[]; globalDir: string | null };

/**
 * 偽の送信役。引数・グループ・作業場所・ISAC_GLOBAL_DIR・標準入出力が /dev/null かを HOME に書き、CHILD_RUNS_MS だけ動いて終わる。
 * /proc は macOS に無いので、グループは ps、標準入出力の先は fstat で確かめる。
 */
function writeFakeDrain(w: World): { entry: string; record: string } {
  const entry = join(w.dir, "fake-drain.mjs");
  const record = join(w.home, "drain-child.json");
  writeFileSync(entry, `
    import { execFileSync } from "node:child_process";
    import { fstatSync, renameSync, statSync, writeFileSync } from "node:fs";
    const nul = statSync("/dev/null").rdev;
    const rec = {
      pid: process.pid, pgrp: Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim()),
      argv: process.argv.slice(1), cwd: process.cwd(), globalDir: process.env.ISAC_GLOBAL_DIR ?? null,
      devNull: [0, 1, 2].map((n) => { const s = fstatSync(n); return s.isCharacterDevice() && s.rdev === nul; }),
    };
    writeFileSync(${JSON.stringify(record)} + ".tmp", JSON.stringify(rec));
    renameSync(${JSON.stringify(record)} + ".tmp", ${JSON.stringify(record)});
    setTimeout(() => {}, ${CHILD_RUNS_MS});
  `);
  return { entry, record };
}
function useLaunch(w: World, launch: { execPath: string; drainEntry: string }): void {
  w.config.launch = launch;
  writeFileSync(w.env.ISAC_HOOK_TEST_CONFIG!, JSON.stringify(w.config));
}
async function waitFor(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`待ちきれない: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("spawn-detached: 子が 3 秒動いても Hook は待たず、子の標準入出力は Hook のものでない。引数に鍵・URL・参照・発言が無く、子は残らない", async (t) => {
  const w = await world(t);
  const drain = writeFakeDrain(w);
  useLaunch(w, { execPath: process.execPath, drainEntry: drain.entry });
  const pids: number[] = [];
  t.after(() => { for (const p of pids) { killGroup(p); killPid(p); } });
  // 前の報告を確定する発言（参照と発言がある呼び出し）
  const turn = turnOf((await w.hook("UserPromptSubmit", ups("発言 SYNTH-SECRET-0123abcd"))).stdout);
  assert.ok(turn !== null);
  const file = readdirSync(w.paths.sessions).find((f) => f.endsWith(".json"))!;
  const state = JSON.parse(readFileSync(join(w.paths.sessions, file), "utf8")) as SessionState;
  state.turns[turn!] = { ...state.turns[turn!], searched: true, report: { use: [], skip: [], unread: "rest", at: new Date().toISOString() } };
  writeFileSync(join(w.paths.sessions, file), JSON.stringify(state), { mode: 0o600 });
  assert.equal(existsSync(drain.record), false, "確定が無ければ起こさない");

  for (const [event, input] of [["UserPromptSubmit", ups("次の発言")], ["SessionStart", { session_id: SID, source: "resume" }]] as const) {
    rmSync(drain.record, { force: true });
    const r = await w.hook(event, input);
    await waitFor(() => existsSync(drain.record), `${event}: 子の記録`);
    const child = JSON.parse(readFileSync(drain.record, "utf8")) as ChildRec;
    pids.push(child.pid);
    assert.equal(r.code, 0, event);
    assert.ok(r.ms < CHILD_RUNS_MS, `${event}: Hook は子を待たない（${r.ms.toFixed(0)} ms）`);
    assert.ok(!gone(child.pid), `${event}: Hook の終了の後も子は動いている`);
    assert.equal(child.pgrp, child.pid, `${event}: 子は別のプロセスグループ`);
    assert.deepEqual(child.devNull, [true, true, true], `${event}: 子の標準入出力は /dev/null`);
    assert.equal(child.cwd, w.gd, `${event}: 作業場所は global のディレクトリ`);
    assert.deepEqual(child.argv, [drain.entry, "drain"], `${event}: 引数`);
    for (const secret of [KEY, w.server.url, turn!, file.replace(/\.json$/, ""), SID, "次の発言"]) {
      assert.ok(!child.argv.join("\n").includes(secret), `${event}: 引数に ${secret} を入れない`);
    }
    await waitFor(() => gone(child.pid), `${event}: 子の終了`);
    assertNoLeftovers(w, r, event);
  }
  assert.deepEqual(readLines(w.config.spawnedFile!), ["usage", "usage"]);
});

test("spawn-relative-global: ISAC_GLOBAL_DIR が相対指定でも、送信役とバックアップは Hook が読んだ場所を指す", async (t) => {
  const w = await world(t);
  const drain = writeFakeDrain(w);
  useLaunch(w, { execPath: process.execPath, drainEntry: drain.entry });
  const pids: number[] = [];
  t.after(() => { for (const p of pids) { killGroup(p); killPid(p); } });
  // 偽のバックアップの道具。引数・作業場所・ISAC_GLOBAL_DIR を HOME に書くだけ（docker は呼ばない）
  const script = join(w.gd, "hooks", "memory-backup.py");
  const record = join(w.home, "backup-child.json");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, [
    "import json, os, sys",
    'rec = os.path.join(os.environ["HOME"], "backup-child.json")',
    'with open(rec + ".tmp", "w") as f:',
    '    json.dump({"pid": os.getpid(), "argv": sys.argv, "cwd": os.getcwd(), "globalDir": os.environ.get("ISAC_GLOBAL_DIR")}, f)',
    'os.replace(rec + ".tmp", rec)',
    "",
  ].join("\n"));
  w.cwd = w.dir;
  w.env.ISAC_GLOBAL_DIR = "global";
  const r = await w.hook("SessionStart", { session_id: SID, source: "startup" });
  assert.equal(r.code, 0);
  assert.deepEqual(readLines(w.config.spawnedFile!), ["backup", "usage"]);
  await waitFor(() => existsSync(record) && existsSync(drain.record), "子の記録");
  const backup = JSON.parse(readFileSync(record, "utf8")) as { pid: number; argv: string[]; cwd: string; globalDir: string | null };
  const usage = JSON.parse(readFileSync(drain.record, "utf8")) as ChildRec;
  pids.push(backup.pid, usage.pid);
  assert.deepEqual([backup.argv, backup.cwd, backup.globalDir], [[script, "--if-older-than-hours", "24", "--quiet"], w.gd, w.gd]);
  assert.deepEqual([usage.argv, usage.cwd, usage.globalDir], [[drain.entry, "drain"], w.gd, w.gd]);
  await waitFor(() => gone(backup.pid) && gone(usage.pid), "子の終了");
  assertNoLeftovers(w, r, "relative-global");
});

test("spawn-missing-binary: 起動先が無くても終了 0・標準出力は同じで、確定は残る", async (t) => {
  const outputs: string[] = [];
  for (const missing of [false, true]) {
    const w = await world(t);
    if (missing) useLaunch(w, { execPath: join(w.dir, "no-such-node"), drainEntry: join(w.dir, "no-such-drain.mjs") });
    const turn = turnOf((await w.hook("UserPromptSubmit", ups("発言"))).stdout);
    assert.ok(turn !== null);
    const file = join(w.paths.sessions, readdirSync(w.paths.sessions).find((f) => f.endsWith(".json"))!);
    const state = JSON.parse(readFileSync(file, "utf8")) as SessionState;
    state.turns[turn!] = { ...state.turns[turn!], searched: true, report: { use: [], skip: [], unread: "rest", at: new Date().toISOString() } };
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
    const r = await w.hook("UserPromptSubmit", ups("次の発言"));
    assertWithinBudget(r, `missing ${missing}`);
    assert.ok(turnOf(r.stdout) !== null, r.stdout);
    const after = JSON.parse(readFileSync(file, "utf8")) as SessionState;
    assert.deepEqual([after.turns[turn!].status, after.turns[turn!].send], ["reported", "queued"], "確定は残る");
    assert.deepEqual(readLines(w.config.spawnedFile!), ["usage"], "起動は 1 回試した");
    // 印と参照は世界ごとに違うので、記号に置き換えて比べる
    outputs.push(r.stdout.replace(/\b[0-9a-f]{64}\b/g, "<REF>").replace(/\b[0-9a-f]{8}\b/g, "<TURN>").replaceAll(w.dir, "<DIR>"));
    assertNoLeftovers(w, r, "missing-binary");
  }
  assert.equal(outputs[1], outputs[0], "標準出力は同じ");
});
