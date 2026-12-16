// 要約の登録（on-auto-summary.sh）と v1 の Hook の同時実行（Phase 3D Task 8）。
// v1 の Hook は束ねた試験用の入口（fixtures/hook-test-main.ts）を別プロセスで、要約の登録は本物の on-auto-summary.sh の
// コピー（fixtures/summary-shell.ts。隣と $ISAC_GLOBAL_DIR/hooks の両方が偽のワーカー）を、v1 が先・要約が先・並列の 3 通りで動かす。
// 「登録の数」（リポジトリの設定）・「Hook の呼び出しの数」（この試験の記録）・「ワーカーの起動の数」（偽のワーカーと python3 の記録）は
// 別々に数える。接続先はループバックのスタブだけで、HOME・ISAC_GLOBAL_DIR・ISAC_BACKUP_DIR は一時ディレクトリ。
// 本物の docker・claude は起こさない（PATH の先頭に記録するだけの偽物を置く）。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { lockSupportFile } from "../adapters/claude/src/probe";
import type { TrialRecord } from "../adapters/claude/src/trial";
import { runTurnCli } from "../cli/src/turn";
import type { SessionState } from "../runtime/src/turn/model";
import { statePaths, type StatePaths } from "../runtime/src/turn/store";
import type { HookTestConfig } from "./fixtures/hook-test-io";
import { json } from "./fixtures/memory-stub";
import { startStubServer, type StubServer } from "./fixtures/stub-server";
import {
  REAL_SUMMARY_SHELL, REAL_SUMMARY_WORKER, createSummaryShell, type SummaryShell,
} from "./fixtures/summary-shell";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(PKG, "..");
const FIX = join(PKG, "test", "fixtures");
const HOLDER = join(FIX, "lock-holder.mjs");
const KEY = "k-a-SYNTH";
const SID = "sess-reg-1";
const TRIAL: TrialRecord = { v: 1, combos: [{ permissionMode: "acceptEdits", style: "heredoc", entry: "path" }] };
const ORDERS = ["v1-first", "summary-first", "parallel"] as const;
type Order = (typeof ORDERS)[number];
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PostToolUse", "PreCompact", "SessionEnd"] as const;
type Ev = (typeof EVENTS)[number];
const PYTHON3 = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
const LIMIT = { timeout: 120_000 };

// ---- 束ねた入口と、全部の試験で共有する python3 の起動の記録 ----
const SHARED = realpathSync(mkdtempSync(join(tmpdir(), "isac-reg-shared-")));
const ENTRY = join(SHARED, "hook-test-main.mjs");
const PYTHON_LOG = join(SHARED, "python.log");
execFileSync(join(PKG, "node_modules", ".bin", "esbuild"), [
  join(FIX, "hook-test-main.ts"), "--bundle", "--platform=node", "--format=esm", `--outfile=${ENTRY}`, "--log-level=warning",
], { stdio: ["ignore", "ignore", "inherit"] });
test.after(() => { rmSync(SHARED, { recursive: true, force: true }); });

const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l !== "") : []);
/** python3 が要約のワーカーを起こした記録（起こしたスクリプトのパス）。 */
const workerStarts = (): string[] => lines(PYTHON_LOG).filter((p) => p.endsWith("auto-summary-worker.py"));

/** 要約の登録（リポジトリの設定と bin/isac の定義が同じであることを確かめて、イベントごとの引数の列にする）。 */
function summaryRegistrations(): Record<Ev, string[]> {
  type Group = { matcher?: string; hooks: { command: string }[] };
  const settings = (JSON.parse(readFileSync(join(REPO, ".claude", "settings.json"), "utf8")) as { hooks: Record<string, Group[]> }).hooks;
  const distributed = JSON.parse(execFileSync("bash", ["-c", 'source <(sed -n "/^isac_hooks_json()/,/^}/p" "$1"); isac_hooks_json', "-", join(REPO, "bin", "isac")], { encoding: "utf8" })) as Record<string, Group[]>;
  assert.deepEqual(settings, distributed, "bin/isac の isac_hooks_json と .claude/settings.json の hooks が同じ");
  return Object.fromEntries(EVENTS.map((e) => [e, (settings[e] ?? []).flatMap((g) => g.hooks)
    .map((h) => /on-auto-summary\.sh (\S+)$/.exec(h.command)?.[1]).filter((x): x is string => x !== undefined)])) as Record<Ev, string[]>;
}

type World = {
  dir: string; home: string; gd: string; origin: string; paths: StatePaths; env: NodeJS.ProcessEnv;
  server: StubServer; summary: SummaryShell;
  /** この世界で Hook を呼んだ回数（v1 と、要約の登録のシェル） */
  calls: { v1: number; summary: number };
  spawned(): string[];
  stores(): number;
  state(): SessionState[];
};

type Fired = { v1: { stdout: string; code: number | null }; shells: { code: number | null; stdout: string }[] };

/** グループが空になるまで待つ（v1 の Hook が切り離さない子を起こしていれば、ここで待つ）。 */
async function groupGone(pgid: number): Promise<void> {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error(`不正なプロセスグループ: ${pgid}`);
  const end = Date.now() + 10_000;
  for (;;) {
    try { process.kill(-pgid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return; }
    if (Date.now() >= end) {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* 終わっている */ }
      throw new Error("Hook の子が終わらない");
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function runV1(w: World, event: Ev, input: unknown, env: NodeJS.ProcessEnv): Promise<Fired["v1"]> {
  w.calls.v1++;
  const child = spawn(process.execPath, [ENTRY, "claude", event], { cwd: w.origin, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  let stdout = "";
  child.stdout.on("data", (b: Buffer) => { stdout += b.toString("utf8"); });
  child.stdin.on("error", () => { /* 読まずに終わる場合の EPIPE */ });
  child.stdin.end(JSON.stringify(input));
  const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* 終わっている */ } }, 30_000);
  const code = await new Promise<number | null>((res, rej) => { child.on("error", rej); child.on("close", (c) => res(c)); });
  clearTimeout(timer);
  await groupGone(child.pid ?? 0);
  return { stdout, code };
}

const regs = summaryRegistrations();

/** 1 つのイベントを、v1 と要約の登録の順で起こす。 */
async function fire(w: World, order: Order, event: Ev, input: unknown, env: NodeJS.ProcessEnv = w.env): Promise<Fired> {
  const shells = async () => {
    const out: Fired["shells"] = [];
    for (const arg of regs[event]) {
      w.calls.summary++;
      out.push(await w.summary.run(arg, input, env));
    }
    return out;
  };
  let v1: Fired["v1"];
  let done: Fired["shells"];
  if (order === "v1-first") {
    v1 = await runV1(w, event, input, env);
    done = await shells();
  } else if (order === "summary-first") {
    done = await shells();
    v1 = await runV1(w, event, input, env);
  } else {
    [v1, done] = await Promise.all([runV1(w, event, input, env), shells()]);
  }
  assert.equal(v1.code, 0, `${order} ${event}: v1 の終了値`);
  assert.deepEqual(done.map((r) => [r.code, r.stdout]), regs[event].map(() => [0, ""]), `${order} ${event}: 要約の登録の終了値・出力`);
  return { v1, shells: done };
}

/** find・store を返し、ほかは memory-stub に任せるスタブ。 */
function route(req: { method: string; path: string }): Response | undefined {
  if (req.method === "POST" && req.path === "/context/demo/find") {
    return json({ scene: [{ id: "3f9a1c2e", headline: "H-find", scenes: ["build"], review_flag: null }], extra: [] });
  }
  if (req.method === "POST" && req.path === "/store") return json({ id: "stored-1", warnings: [] });
  return undefined;
}

async function world(t: TestContext, o: { summary?: "env" | "config" | "off"; worker?: boolean } = {}): Promise<World> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-reg-")));
  let server: StubServer | undefined;
  t.after(async () => {
    if (server !== undefined) await server.stop().catch(() => undefined);
    try {
      assert.deepEqual(lines(join(dir, "forbidden")), [], "本物の docker・claude は起こさない");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  const bin = join(dir, "bin");
  for (const d of [home, gd, origin, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  for (let p = paths.locks; p.length > gd.length - 1; p = dirname(p)) chmodSync(p, 0o700);
  const st = statSync(paths.locks);
  writeFileSync(lockSupportFile(paths), JSON.stringify({ realpath: realpathSync(paths.locks), dev: st.dev, ok: true, at: new Date().toISOString() }), { mode: 0o600 });
  if (o.summary === "config") writeFileSync(join(gd, "config.yaml"), "auto_summary_enabled: true\n");
  const summary = createSummaryShell(dir, gd);
  // バックアップは起こすことだけを確かめる（v1 は起動を記録するだけで、実行しない）
  writeFileSync(join(gd, "hooks", "memory-backup.py"), "# 試験用の置き場の印\n");
  writeFileSync(join(bin, "python3"), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${PYTHON_LOG}"\nexec "${PYTHON3}" "$@"\n`);
  for (const name of ["docker", "claude"]) writeFileSync(join(bin, name), `#!/bin/sh\necho "$0 $*" >> "${join(dir, "forbidden")}"\nexit 1\n`);
  for (const f of ["python3", "docker", "claude"]) chmodSync(join(bin, f), 0o700);
  server = await startStubServer({ keys: { [KEY]: { userId: "u1", teamId: "t1", shared: false } }, on: route });
  const config: HookTestConfig = {
    holder: HOLDER, statusFile: null, trial: TRIAL, stopRegistered: true, entryPresent: true, style: "heredoc", entry: { kind: "path" },
    pidFile: join(dir, "child-pids"), timesFile: null, spawnedFile: join(dir, "spawned"), diagFile: join(dir, "diag"),
  };
  const configFile = join(dir, "hook-test.json");
  writeFileSync(configFile, JSON.stringify(config));
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, ISAC_BACKUP_DIR: join(dir, "backups"), CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: "index",
    ISAC_V1_TURN_CLI: "1", PATH: `${bin}${delimiter}${process.env.PATH}`, LANG: "C.UTF-8", TZ: "UTC", GIT_CONFIG_NOSYSTEM: "1",
    MEMORY_SERVICE_URL: server.url, ISAC_HOOK_TEST_CONFIG: configFile, ISAC_MEMORY_API_KEY: KEY,
  };
  if (o.summary === undefined || o.summary === "env") env.ISAC_AUTO_SUMMARY = "1";
  if (o.worker) env.ISAC_AUTO_SUMMARY_WORKER = "1";
  const w: World = {
    dir, home, gd, origin, paths, env, server, summary, calls: { v1: 0, summary: 0 },
    spawned: () => lines(join(dir, "spawned")),
    stores: () => w.server.requests.filter((r) => r.method === "POST" && r.path === "/store").length,
    state: () => (existsSync(paths.sessions) ? readdirSync(paths.sessions).filter((f) => f.endsWith(".json")) : [])
      .map((f) => JSON.parse(readFileSync(join(paths.sessions, f), "utf8")) as SessionState),
  };
  return w;
}

const transcript = (w: World): string => join(w.home, ".claude", "projects", "demo", `${SID}.jsonl`);
const promptIn = { session_id: SID, prompt: "設定の確認", permission_mode: "acceptEdits" };
const stopIn = (w: World, active = false) =>
  ({ session_id: SID, stop_hook_active: active, transcript_path: transcript(w), cwd: w.origin, permission_mode: "acceptEdits" });

/** 一時の状態のツリー（パス → 中身）。v1 が副作用を起こしていないかを見る。 */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = readFileSync(p, "latin1");
    }
  };
  walk(dir);
  return out;
}

/** 発言を流して印を作り、report が真ならターン付き CLI の find・report まで行う。 */
async function issue(w: World, order: Order, report: boolean): Promise<string> {
  const r = await fire(w, order, "UserPromptSubmit", promptIn);
  const turn = /この発言の印: ([0-9a-f]{8})/.exec(r.v1.stdout)?.[1];
  const ref = /--session ([0-9a-f]{64})/.exec(r.v1.stdout)?.[1];
  assert.ok(turn && ref, `${order}: 印と参照が出る\n${r.v1.stdout}`);
  if (!report) return turn;
  const cli = async (req: unknown) => {
    const x = await runTurnCli(["--json", "--session", ref, "--agent", "claude-code"], {
      stdin: Readable.from([Buffer.from(JSON.stringify(req), "utf8")]), env: w.env, cwd: w.origin,
      mask: async (s: string) => s, fetch, now: Date.now,
    });
    if (x.afterWrite) await x.afterWrite();
    assert.equal(x.exitCode, 0, x.stdout);
  };
  await cli({ v: 1, op: "find", input: { turn, scenes: ["build"], query: "設定" } });
  await cli({ v: 1, op: "report", input: { turn, use: ["3f9a1c2e"], skip: [], unread: "rest" } });
  return turn;
}

/** Stop の結果（v1 の block の理由の種類と、印の確定の状態）。 */
type StopResult = { block: "find" | "report" | null; status: string; blocked: boolean; send: string };
function stopResult(w: World, turn: string, stdout: string): StopResult {
  const block = stdout === "" ? null
    : ((JSON.parse(stdout) as { decision: string; reason: string }).reason.includes("見出しをまだ出していません") ? "find" : "report");
  const t = w.state()[0].turns[turn];
  return { block, status: t.status, blocked: t.blocked, send: t.send };
}

test("reg-stop: 報告なし・報告済み・stop_hook_active・要約無効で、ワーカーは 1・1・0・0 回。v1 の block と確定は 3 通りで同じ", LIMIT, async (t) => {
  assert.equal(regs.Stop.length, 1, "Stop の要約の登録は 1 つ");
  const cases = [
    { name: "報告なし", report: false, active: false, summary: "env" as const, workers: 1 },
    { name: "報告済み", report: true, active: false, summary: "env" as const, workers: 1 },
    { name: "stop_hook_active", report: false, active: true, summary: "env" as const, workers: 0 },
    { name: "要約無効", report: false, active: false, summary: "off" as const, workers: 0 },
  ];
  for (const c of cases) {
    const results: StopResult[] = [];
    for (const order of ORDERS) {
      const w = await world(t, { summary: c.summary });
      const turn = await issue(w, order, c.report);
      const before = { records: w.summary.records().length, python: workerStarts().length, summary: w.calls.summary, v1: w.calls.v1 };
      const r = await fire(w, order, "Stop", stopIn(w, c.active));
      assert.equal(w.calls.v1 - before.v1, 1, `${c.name} ${order}: v1 の呼び出し`);
      assert.equal(w.calls.summary - before.summary, 1, `${c.name} ${order}: 要約の登録の呼び出し`);
      assert.equal(w.summary.records().length - before.records, c.workers, `${c.name} ${order}: ワーカーの起動`);
      assert.equal(workerStarts().length - before.python, c.workers, `${c.name} ${order}: python3 の記録`);
      if (c.workers === 1) {
        assert.deepEqual(w.summary.records().at(-1)!.argv,
          ["--event", "stop", "--session-id", SID, "--transcript", transcript(w), "--project-dir", w.origin], `${c.name} ${order}`);
      }
      results.push(stopResult(w, turn, r.v1.stdout));
    }
    assert.deepEqual(results[1], results[0], `${c.name}: 要約が先でも v1 は同じ`);
    assert.deepEqual(results[2], results[0], `${c.name}: 並列でも v1 は同じ`);
    // v1 は stop_hook_active を見ずに自分の blocked だけで決める（報告なしは 1 回止める）
    assert.deepEqual(results[0], c.report
      ? { block: null, status: "reported", blocked: false, send: "queued" }
      : { block: "find", status: "open", blocked: true, send: "none" }, c.name);
  }
});

test("reg-compact-end: PreCompact・SessionEnd は要約の登録とワーカーが 1 回ずつで、v1 は呼ばれても副作用 0", LIMIT, async (t) => {
  for (const [event, arg] of [["PreCompact", "pre-compact"], ["SessionEnd", "session-end"]] as const) {
    assert.deepEqual(regs[event], [arg]);
    for (const order of ORDERS) {
      const w = await world(t);
      await issue(w, order, true);   // 状態がある（未確定の報告がある）ときも触れない
      const before = { gd: tree(w.gd), requests: w.server.requests.length, spawned: w.spawned(), records: w.summary.records().length,
        python: workerStarts().length, summary: w.calls.summary, v1: w.calls.v1, pids: lines(join(w.dir, "child-pids")) };
      const input = { session_id: SID, transcript_path: transcript(w), cwd: w.origin, trigger: "auto", reason: "exit" };
      const r = await fire(w, order, event, input);
      assert.equal(r.v1.stdout, "", `${event} ${order}`);
      assert.equal(w.calls.v1 - before.v1, 1, `${event} ${order}: v1 の呼び出し`);
      assert.equal(w.calls.summary - before.summary, 1, `${event} ${order}: 要約の登録の呼び出し`);
      assert.equal(w.summary.records().length - before.records, 1, `${event} ${order}: ワーカーの起動`);
      assert.equal(workerStarts().length - before.python, 1, `${event} ${order}: python3 の記録`);
      assert.deepEqual(w.summary.records().at(-1)!.argv,
        ["--event", arg, "--session-id", SID, "--transcript", transcript(w), "--project-dir", w.origin], `${event} ${order}`);
      assert.deepEqual(tree(w.gd), before.gd, `${event} ${order}: 状態・ログを変えない`);
      assert.equal(w.server.requests.length, before.requests, `${event} ${order}: 通信 0 回`);
      assert.deepEqual(w.spawned(), before.spawned, `${event} ${order}: 起動 0 回`);
      assert.deepEqual(lines(join(w.dir, "child-pids")), before.pids, `${event} ${order}: 子 0 個`);
    }
  }
});

test("reg-start: SessionStart は要約の登録が登録の数だけ呼ばれてワーカー 0 回。usage 1 回、バックアップ 1 回", LIMIT, async (t) => {
  assert.equal(regs.SessionStart.length, 1);
  for (const source of ["startup", "resume", "clear", "compact"]) {
    for (const order of ORDERS) {
      const w = await world(t);
      await fire(w, order, "SessionStart", { session_id: SID, source, transcript_path: transcript(w), cwd: w.origin });
      assert.equal(w.calls.v1, 1, `${source} ${order}`);
      assert.equal(w.calls.summary, regs.SessionStart.length, `${source} ${order}: 要約の登録の呼び出し`);
      assert.deepEqual(w.summary.records(), [], `${source} ${order}: ワーカーの起動`);
      assert.deepEqual([...w.spawned()].sort(), ["backup", "usage"], `${source} ${order}: v1 の起動`);
    }
  }
});

test("reg-edit: 要約が有効なら編集の保存 0 回、無効なら 1 回。PostToolUse ではワーカーを起こさない", LIMIT, async (t) => {
  assert.equal(regs.PostToolUse.length, 0, "PostToolUse に要約の登録は無い");
  for (const [summary, stores] of [["env", 0], ["config", 0], ["off", 1]] as const) {
    for (const order of ORDERS) {
      const w = await world(t, { summary });
      const python = workerStarts().length;
      await fire(w, order, "PostToolUse", {
        session_id: SID, tool_name: "Edit", tool_input: { file_path: join(w.origin, "src", "a.py") }, cwd: w.origin,
      });
      assert.equal(w.calls.v1, 1, `${summary} ${order}`);
      assert.equal(w.calls.summary, 0, `${summary} ${order}`);
      assert.equal(w.stores(), stores, `${summary} ${order}: 保存`);
      assert.deepEqual(w.summary.records(), [], `${summary} ${order}: ワーカーの起動`);
      assert.equal(workerStarts().length, python, `${summary} ${order}`);
    }
  }
});

test("reg-worker: ワーカーの中では、全部のイベントで起動・保存・送信が 0 回", LIMIT, async (t) => {
  for (const order of ORDERS) {
    const w = await world(t, { worker: true });
    const before = { gd: tree(w.gd), python: workerStarts().length };
    for (const event of EVENTS) {
      const input = {
        session_id: SID, source: "startup", prompt: "設定の確認", permission_mode: "acceptEdits", stop_hook_active: false,
        transcript_path: transcript(w), cwd: w.origin, tool_name: "Edit", tool_input: { file_path: join(w.origin, "a.py") },
      };
      const r = await fire(w, order, event, input);
      assert.equal(r.v1.stdout, "", `${order} ${event}: 出力`);
    }
    assert.equal(w.calls.v1, EVENTS.length, order);
    assert.equal(w.calls.summary, EVENTS.reduce((n, e) => n + regs[e].length, 0), `${order}: 要約の登録は呼ばれる`);
    assert.deepEqual(w.summary.records(), [], `${order}: ワーカーの起動`);
    assert.equal(workerStarts().length, before.python, order);
    assert.equal(w.server.requests.length, 0, `${order}: 通信 0 回`);
    assert.equal(w.stores(), 0, order);
    assert.deepEqual(w.spawned(), [], `${order}: 起動 0 回`);
    assert.deepEqual(tree(w.gd), before.gd, `${order}: 状態を作らない`);
  }
});

test("reg-isolated: 使うシェルは一時ディレクトリの本物と同じコピーで、隣と global のワーカーは偽物。本物のワーカーの起動は 0 回", LIMIT, async (t) => {
  const real = readFileSync(REAL_SUMMARY_SHELL);
  const worker = readFileSync(REAL_SUMMARY_WORKER, "utf8");
  const w = await world(t);
  const within = (p: string) => realpathSync(p).startsWith(w.dir + sep);
  assert.ok(within(w.summary.script), w.summary.script);
  assert.ok(readFileSync(w.summary.script).equals(real), "コピーのバイト列は本物と同じ");
  for (const f of w.summary.workers) {
    assert.ok(within(f), f);
    assert.notEqual(readFileSync(f, "utf8"), worker, `${f} は偽物`);
  }
  // 隣の偽物を使い、隣が無ければ global の偽物を使う（どちらもこの世界の中）
  await w.summary.run("pre-compact", { session_id: SID, transcript_path: transcript(w), cwd: w.origin }, w.env);
  assert.equal(w.summary.records().at(-1)!.file, w.summary.workers[0]);
  rmSync(w.summary.workers[0]);
  await w.summary.run("pre-compact", { session_id: SID, transcript_path: transcript(w), cwd: w.origin }, w.env);
  assert.equal(w.summary.records().at(-1)!.file, w.summary.workers[1]);
  // 前の試験を含むすべての起動は、一時ディレクトリの中の偽物だけ
  const starts = workerStarts();
  assert.ok(starts.length > 0, "記録がある");
  const tmp = realpathSync(tmpdir()) + sep;
  for (const p of starts) {
    assert.notEqual(p, REAL_SUMMARY_WORKER, "本物のワーカーは起こさない");
    assert.ok(resolve(p).startsWith(tmp) && !p.startsWith(REPO + sep), p);
  }
});
