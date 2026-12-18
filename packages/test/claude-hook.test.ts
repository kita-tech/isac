// Claude Adapter の本体（packages/adapters/claude/src/hook.ts・probe.ts。Phase 3C Task 10）。
// 一時の HOME と ISAC_GLOBAL_DIR、偽の Memory Service（fixtures/memory-stub.ts）、試験用のマスクだけを使い、本物のサービスには接続しない。
// 経路・セッション・本人のキャッシュは一時ディレクトリの本物のファイルと鍵で確かめる。状態表示は fixtures/status/ の受け口を本物のプロセスで起動する。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  accessSync, chmodSync, constants as fsc, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { HOOK_DEADLINE_MS, nodeConfigFs, runHook, type HookIo } from "../adapters/claude/src/hook";
import { cacheFiles, identityStore, resolveIdentity, type IdentityStore } from "../adapters/claude/src/identity";
import type { ClaudeHookName } from "../adapters/claude/src/input";
import {
  PROBE_STAGE_MS, PROBE_TOTAL_MS, lockSupportFile, lockSupportFor, nodeProbe, readLockSupport,
} from "../adapters/claude/src/probe";
import type { StatusResult } from "../adapters/claude/src/status";
import { TEST_TRIAL_SELECTION, TEST_COMBO, uniform } from "./fixtures/trial-fixture";
import { handleDetailed, type HandleOptions } from "../runtime/src/turn/handle";
import { keyFingerprint, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import type { ProbeResult } from "../runtime/src/turn/lock";
import type { RouteState, SessionState } from "../runtime/src/turn/model";
import { fingerprintSalt, lockFile, statePaths, type StatePaths } from "../runtime/src/turn/store";
import { acceptUsage, runSpawnedDrain } from "./fixtures/drain-child";
import { json, memoryStub, type StubAction, type StubRequest, type StubRow, type StubTodo, type StubUser } from "./fixtures/memory-stub";

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const ROOT_SKIP = IS_ROOT ? "root はファイルの権限を無視するので、書けなくする試験は意味を持たない（CI は root でない）" : false;

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATUS = join(PKG, "test", "fixtures", "status");
const HOLDER = join(PKG, "test", "fixtures", "lock-holder.mjs");
const T0 = Date.parse("2026-12-15T00:00:00Z");
const URL_ = "http://stub.test";
const KEY_A = "k-a-SYNTH";
const KEY_B = "k-b-SYNTH";
const SID = "sess-1";
const AGENT = "claude-code";
const RIDX = routeIndex(AGENT, SID);
const SECRET = "SYNTH-SECRET-0123abcd";
const TRIAL = { ...TEST_TRIAL_SELECTION, record: { v: 1 as const, combos: [TEST_COMBO, { ...TEST_COMBO, permissionMode: "auto" }] } };
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
const REVIEW_1 = "関連する記憶に要確認が 1 件あります";

const dirs: string[] = [];
const pgids = new Set<number>();
test.after(() => {
  for (const g of pgids) { try { process.kill(-g, "SIGKILL"); } catch { /* 消えている */ } }
  for (const d of dirs) {
    const fix = (p: string) => {
      try { chmodSync(p, 0o700); } catch { return; }
      try { for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) fix(join(p, e.name)); } catch { /* 読めない */ }
    };
    fix(d);
    rmSync(d, { recursive: true, force: true });
  }
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("待ちきれない");
    await sleep(2);
  }
}
/** 同じプロセスの別の接続で鍵を持つ。 */
function hold(file: string): { release(): void } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}

type WorldOptions = {
  mode?: "index" | "summary";
  key?: string | null;
  /** 接続先・鍵・プロジェクトを config.yaml だけで決める（.isac.yaml・環境変数を使わない） */
  viaConfig?: boolean;
  version?: "current" | "old";
  authRequired?: boolean;
  todos?: StubTodo[];
  layers?: Partial<Record<"global_knowledge" | "team_knowledge" | "project_decisions" | "project_recent", StubRow[]>>;
  /** 排他の判定のキャッシュを置かない */
  noLockCache?: boolean;
};

type World = {
  dir: string; home: string; gd: string; origin: string; paths: StatePaths;
  env: NodeJS.ProcessEnv;
  keys: Record<string, StubUser>;
  layers: NonNullable<WorldOptions["layers"]>;
  stub: ReturnType<typeof memoryStub>;
  on: ((req: StubRequest) => StubAction | undefined) | null;
  t: number; skew: number;
  diags: { op: string; reason: string; count: 1 }[];
  spawned: string[];
  probeCalls: number;
  probeOk: boolean;
  io(over?: Partial<HookIo>): HookIo;
  run(name: ClaudeHookName, input: unknown, over?: Partial<HookIo>): Promise<string>;
};

function writeLockCache(paths: StatePaths, o: { ok: boolean; realpath?: string; dev?: number }): void {
  const st = statSync(paths.locks);
  writeFileSync(lockSupportFile(paths), JSON.stringify({
    realpath: o.realpath ?? realpathSync(paths.locks), dev: o.dev ?? st.dev, ok: o.ok, at: new Date(T0).toISOString(),
  }), { mode: 0o600 });
}

function world(o: WorldOptions = {}): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-hook-")));
  dirs.push(dir);
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  for (let p = paths.locks; p.length > gd.length - 1; p = dirname(p)) chmodSync(p, 0o700);
  const key = o.key === undefined ? KEY_A : o.key;
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: o.mode ?? "index", ISAC_V1_TURN_CLI: "1",
    PATH: process.env.PATH,
  };
  if (o.viaConfig) {
    writeFileSync(join(gd, "config.yaml"), `memory_service_url: ${URL_}\nmemory_api_key: ${key}\ndefault_project: demo\n`);
  } else {
    writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
    env.MEMORY_SERVICE_URL = URL_;
    if (key !== null) env.ISAC_MEMORY_API_KEY = key;
  }
  const keys: Record<string, StubUser> = {
    [KEY_A]: { userId: "u1", teamId: "t1", shared: false },
    [KEY_B]: { userId: "u2", teamId: "t1", shared: false },
  };
  const layers = o.layers ?? { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1" }] };
  let n = 0;
  const w: World = {
    dir, home, gd, origin, paths, env, keys, layers,
    stub: undefined as unknown as World["stub"],
    on: null, t: T0, skew: 0, diags: [], spawned: [], probeCalls: 0, probeOk: true,
    io(over = {}) {
      return {
        stdin: "", env: w.env, fs: nodeConfigFs, originFs: nodeOriginFs,
        now: () => w.t, clock: () => Date.now() + w.skew,
        fetch: w.stub.fetch,
        mask: async (s: string) => s.replace(/SYNTH-SECRET-[0-9a-f]{8}/g, "[MASKED:test]"),
        random8: () => (0xa0000000 + ++n).toString(16),
        trial: () => TRIAL, stopRegistered: () => true, entryPresent: () => true,
        entry: { kind: "path" },
        statusFile: null,
        gitEmail: async () => null,
        probe: async (locksDir: string): Promise<ProbeResult> => {
          w.probeCalls++;
          mkdirSync(locksDir, { recursive: true, mode: 0o700 });
          writeLockCache(w.paths, { ok: w.probeOk });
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
      // 本物の入口と同じく、標準出力に書けた後に afterWrite を呼ぶ（呼ばない場面は rawRun）
      if (r.stdout !== "") await r.afterWrite?.();
      return r.stdout;
    },
  };
  w.stub = memoryStub({
    version: o.version, authRequired: o.authRequired, keys, todos: o.todos, layers, on: (req) => w.on?.(req),
  });
  if (!o.noLockCache) writeLockCache(paths, { ok: true });
  return w;
}

const ups = (prompt: string, pm: string | null = "acceptEdits") =>
  ({ session_id: SID, prompt, ...(pm === null ? {} : { permission_mode: pm }) });
const stopIn = (pm: string | null = "acceptEdits") =>
  ({ session_id: SID, stop_hook_active: false, ...(pm === null ? {} : { permission_mode: pm }) });
const ssIn = (source: string) => ({ session_id: SID, source });

function readJsonFile<T>(f: string): T | null {
  try { return JSON.parse(readFileSync(f, "utf8")) as T; } catch { return null; }
}
const routeOf = (w: World) => readJsonFile<RouteState>(join(w.paths.routes, `${RIDX}.json`));
const refOf = (principal = "user:u1") => sessionRef({ url: URL_, principal, projectId: "demo", agent: AGENT, sessionId: SID });
const sessionOf = (w: World, principal = "user:u1") => readJsonFile<SessionState>(join(w.paths.sessions, `${refOf(principal)}.json`));
/** 経路・セッション・予約のファイルの中身（前後で同じかを見る）。 */
function snap(w: World): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of [w.paths.routes, w.paths.sessions, w.paths.principals]) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      try { out[join(d, f)] = readFileSync(join(d, f), "utf8"); } catch { /* ディレクトリなど */ }
    }
  }
  return out;
}
const turnOf = (out: string): string | null => TURN_RE.exec(out)?.[1] ?? null;
function storeOf(w: World, key = KEY_A): IdentityStore {
  return identityStore(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), key), projectId: "demo" });
}
function bodyFile(w: World, key = KEY_A): string {
  return cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), key), projectId: "demo" }).body;
}
/** 別の処理の 401 の後に、同じ本人・同じ所属を /me で取り直して保存する（世代が進む）。 */
async function reacquire(w: World, key = KEY_A): Promise<void> {
  const s = storeOf(w, key);
  assert.equal(await s.revoke(), "revoked");
  const r = await resolveIdentity(s, { baseUrl: URL_, apiKey: key }, {
    now: () => w.t, clock: Date.now, deadline: Date.now() + 2000, fetch: w.stub.fetch, force: true,
  });
  assert.equal(r.kind, "ok");
}
/** 印に空でない報告を書く（ターン付き CLI の report の代わり。状態のファイルを直接直す）。 */
function markReported(w: World, turn: string, principal = "user:u1"): void {
  const f = join(w.paths.sessions, `${refOf(principal)}.json`);
  const s = JSON.parse(readFileSync(f, "utf8")) as SessionState;
  s.turns[turn] = { ...s.turns[turn], searched: true, report: { use: [], skip: [], unread: "rest", at: new Date(w.t).toISOString() } };
  writeFileSync(f, JSON.stringify(s), { mode: 0o600 });
}
const posts = (w: World) => w.stub.requests.filter((r) => r.method === "POST" && r.path.startsWith("/context/"));
const lastPostBody = (w: World) => posts(w).at(-1)?.body as Record<string, unknown> | undefined;
function statusSpawns(w: World): number {
  const f = join(w.home, "pids");
  if (!existsSync(f)) return 0;
  const lines = readFileSync(f, "utf8").trim().split("\n").filter((l) => l.startsWith("leader "));
  for (const l of lines) { const g = Number(l.split(" ")[2]); if (g > 1) pgids.add(g); }
  return lines.length;
}
/** 1 回発言して印を出す（index）。 */
async function issueOne(w: World, prompt = "作業 1"): Promise<string> {
  const out = await w.run("UserPromptSubmit", ups(prompt));
  const t = turnOf(out);
  assert.ok(t !== null, `印が出る: ${out}`);
  return t!;
}

// ---- 区切り（レビュー A） ----

test("a-switch-b-me-fails-cache-empty: B のキャッシュが空で /me に接続できなくても経路は進み、A のセッションは変わらず、A の Stop は出力なし", async () => {
  const w = world();
  const a1 = await issueOne(w);
  assert.equal(routeOf(w)!.stopTurn, a1);
  const u0 = routeOf(w)!.utterance;
  const sA = readFileSync(join(w.paths.sessions, `${refOf()}.json`), "utf8");
  w.env.ISAC_MEMORY_API_KEY = KEY_B;
  w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("B の発言")), "");
  const r = routeOf(w)!;
  assert.notEqual(r.utterance, u0, "経路の発言が変わる");
  assert.equal(r.stopTurn, null);
  assert.equal(readFileSync(join(w.paths.sessions, `${refOf()}.json`), "utf8"), sA, "A のセッションは前後で同じ");
  assert.equal(sessionOf(w, "user:u2"), null);
  w.env.ISAC_MEMORY_API_KEY = KEY_A;
  w.on = null;
  assert.equal(await w.run("Stop", stopIn()), "");
});

test("a-switch-b-me-fails-cached: B の期限切れのキャッシュがあっても /me に接続できなければ経路だけが進み、A・B のセッションは変わらず、A の Stop は出力なし", async () => {
  const w = world();
  w.env.ISAC_MEMORY_API_KEY = KEY_B;
  await issueOne(w, "B の最初の発言");
  w.t += 300_000;   // B のキャッシュは期限切れ
  w.env.ISAC_MEMORY_API_KEY = KEY_A;
  const a1 = await issueOne(w);
  assert.equal(routeOf(w)!.stopTurn, a1);
  const before = snap(w);
  const u0 = routeOf(w)!.utterance;
  w.env.ISAC_MEMORY_API_KEY = KEY_B;
  w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("B の次の発言")), "");
  const after = snap(w);
  const r = routeOf(w)!;
  assert.notEqual(r.utterance, u0);
  assert.equal(r.stopTurn, null);
  for (const p of ["user:u1", "user:u2"]) {
    const f = join(w.paths.sessions, `${refOf(p)}.json`);
    assert.equal(after[f], before[f], `${p} のセッションは前後で同じ`);
  }
  w.env.ISAC_MEMORY_API_KEY = KEY_A;
  w.on = null;
  assert.equal(await w.run("Stop", stopIn()), "");
});

test("slow-me-reordered: 発言 1 の /me を止めている間に Stop と発言 2 → 発言 1 は出力なし、t2 が Stop の対象のまま", async () => {
  const w = world();
  const gate = deferred();
  let gated = false;
  w.on = (q) => {
    if (q.path === "/me" && !gated) { gated = true; return { kind: "gate", wait: gate.promise }; }
    return undefined;
  };
  const p1 = w.run("UserPromptSubmit", ups("発言 1"));
  await until(() => w.stub.pending() === 1);
  assert.equal(await w.run("Stop", stopIn()), "", "キャッシュが無いので Stop は何もしない");
  const out2 = await w.run("UserPromptSubmit", ups("発言 2"));
  const t2 = turnOf(out2);
  assert.ok(t2);
  gate.resolve();
  assert.equal(await p1, "", "発言 1 は出力なし");
  assert.equal(routeOf(w)!.stopTurn, t2);
  const s = sessionOf(w)!;
  assert.deepEqual(Object.keys(s.turns), [t2], "発言 1 の印は無い");
  const stop = await w.run("Stop", stopIn());
  assert.equal(JSON.parse(stop).decision, "block");
  assert.ok(JSON.parse(stop).reason.includes(t2!));
});

test("malformed-no-boundary: 不正な入力・不正な session_id・背景の通知では経路もセッションも変わらず、HTTP 0 回", async () => {
  const w = world();
  await issueOne(w);
  const before = snap(w);
  const n = w.stub.requests.length;
  for (const input of ["{not json", JSON.stringify({ session_id: "bad id!", prompt: "x" }), JSON.stringify({ session_id: SID }),
    JSON.stringify(ups("<task-notification>終わりました")), JSON.stringify(ups("  Another Claude session sent a message: x"))]) {
    assert.equal(await w.run("UserPromptSubmit", input), "", input);
  }
  assert.deepEqual(snap(w), before);
  assert.equal(w.stub.requests.length, n);
});

test("boundary-passed-once: 人の発言の前半の結果を handle に 1 回だけ渡し、handle は前半を繰り返さない", async () => {
  const w = world();
  const calls: (HandleOptions | undefined)[] = [];
  const spy: typeof handleDetailed = (ctx, ports, ev, o) => { calls.push(o); return handleDetailed(ctx, ports, ev, o); };
  const out = await w.run("UserPromptSubmit", ups("作業"), { handle: spy });
  const t = turnOf(out);
  assert.ok(t);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.boundary, "前半の結果を渡す");
  assert.equal(calls[0]!.boundary!.kind, "user_message");
  // 渡した前半の発言の値が経路の値で、発行した印の発言の値でもある（handle が前半をもう一度行えば値が変わる）
  assert.equal(routeOf(w)!.utterance, calls[0]!.boundary!.utterance);
  assert.equal(sessionOf(w)!.turns[t!].utterance, calls[0]!.boundary!.utterance);
  // startup / clear も 1 回
  calls.length = 0;
  await w.run("SessionStart", ssIn("clear"), { handle: spy });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.boundary!.kind, "clear");
  assert.equal(routeOf(w)!.resetAll, calls[0]!.boundary!.utterance);
});

test("boundary-null-utterance: 区切りの前半が発言を記録できなかった（utterance:null）なら、経路の値が null でも出力しない", async () => {
  const w = world();
  await issueOne(w);
  // handle の中で、前半の結果を「経路に書けなかった」（utterance:null）にし、経路の値も null にする。
  // 案内（todos）を返しても、記録できていない発言の出力は出さない
  const spy: typeof handleDetailed = async (_ctx, _ports, _ev, o) => {
    o!.boundary!.utterance = null;
    const f = join(w.paths.routes, `${RIDX}.json`);
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), utterance: null }), { mode: 0o600 });
    return { effect: { guidance: { mode: "todos", todos: [{ id: "t1", content: "TODO-SHOULD-NOT-SHOW", review_flag: null }] }, enqueue: [] }, queued: [] } as never;
  };
  assert.equal(await w.run("UserPromptSubmit", ups("作業 2"), { handle: spy }), "");
  // 対照: 前半の値と経路の値が同じ文字列なら出す
  const spy2: typeof handleDetailed = async () =>
    ({ effect: { guidance: { mode: "todos", todos: [{ id: "t1", content: "TODO-SHOWN", review_flag: null }] }, enqueue: [] }, queued: [] }) as never;
  assert.match(await w.run("UserPromptSubmit", ups("作業 3"), { handle: spy2 }), /TODO-SHOWN/);
});

test("session-start-boundary: キャッシュが無い clear は経路だけ（stopTurn null・新しい resetAll・HTTP 0）。キャッシュがあればその参照に当てる。compact・resume は経路に触れない", async () => {
  const w = world();
  assert.equal(await w.run("SessionStart", ssIn("clear")), "");
  let r = routeOf(w)!;
  assert.equal(r.stopTurn, null);
  assert.equal(typeof r.resetAll, "string");
  assert.equal(r.resetAll, r.utterance);
  assert.equal(w.stub.requests.length, 0);
  const a1 = await issueOne(w);
  const reset0 = routeOf(w)!.resetAll;
  const n = w.stub.requests.length;
  assert.equal(await w.run("SessionStart", ssIn("clear")), "");
  r = routeOf(w)!;
  assert.equal(r.stopTurn, null);
  assert.notEqual(r.resetAll, reset0, "新しい resetAll");
  const s = sessionOf(w)!;
  assert.equal(s.resetApplied, r.resetAll, "キャッシュの本人の参照に当てる");
  assert.equal(s.latest, null);
  assert.ok(s.turns[a1]);
  assert.equal(w.stub.requests.length, n, "HTTP 0 回");
  for (const src of ["compact", "resume"]) {
    const before = readFileSync(join(w.paths.routes, `${RIDX}.json`), "utf8");
    assert.equal(await w.run("SessionStart", ssIn(src)), "");
    assert.equal(readFileSync(join(w.paths.routes, `${RIDX}.json`), "utf8"), before, `${src} は経路に触れない`);
  }
  assert.equal(w.stub.requests.length, n);
});

test("session-start-no-cache-no-session: キャッシュの本人が無い startup は前半だけで、セッションに触れない", async () => {
  const w = world();
  await issueOne(w);
  const before = readFileSync(join(w.paths.sessions, `${refOf()}.json`), "utf8");
  unlinkSync(bodyFile(w));
  assert.equal(await w.run("SessionStart", ssIn("startup")), "");
  assert.equal(routeOf(w)!.stopTurn, null);
  assert.equal(readFileSync(join(w.paths.sessions, `${refOf()}.json`), "utf8"), before);
});

// ---- 起点（再レビュー 1） ----

test("origin-switch-hook: 同じ sessionId で起点だけが違う発言・startup・clear・Stop は HTTP 0 回・出力なしで何も変えない。元の起点の Stop は 1 回 block", async () => {
  const w = world();
  const a1 = await issueOne(w);
  const o2 = join(w.dir, "proj2");
  mkdirSync(o2);
  writeFileSync(join(o2, ".isac.yaml"), "project_id: demo\n");
  const before = snap(w);
  const n = w.stub.requests.length;
  w.env.CLAUDE_PROJECT_DIR = o2;
  assert.equal(await w.run("UserPromptSubmit", ups("別の起点")), "");
  assert.equal(await w.run("SessionStart", ssIn("startup")), "");
  assert.equal(await w.run("SessionStart", ssIn("clear")), "");
  assert.equal(await w.run("Stop", stopIn()), "");
  assert.equal(w.stub.requests.length, n, "HTTP 0 回");
  assert.deepEqual(snap(w), before, "経路とセッションは前後で同じ");
  assert.ok(w.diags.some((d) => d.reason === "ORIGIN_MISMATCH"));
  w.env.CLAUDE_PROJECT_DIR = w.origin;
  const stop = await w.run("Stop", stopIn());
  assert.equal(JSON.parse(stop).decision, "block");
  assert.ok(JSON.parse(stop).reason.includes(a1));
  assert.equal(await w.run("Stop", stopIn()), "", "block は 1 回");
});

// ---- 所属と無効化（再レビュー 2・3） ----

test("team-change-first-context: 所属が変わった最初の /context に exclude_ids を送らない。印の発行で所属の固定と新しい世代を保存する", async () => {
  const w = world({ mode: "summary" });
  const out1 = await w.run("UserPromptSubmit", ups("要約の発言"));
  assert.ok(out1.includes("BODY-m1"));
  assert.deepEqual(sessionOf(w)!.injected, ["m1"]);
  const gen0 = sessionOf(w)!.displayGen;
  w.keys[KEY_A] = { userId: "u1", teamId: "t2", shared: false };
  w.t += 300_000;   // キャッシュが期限切れになり /me で取り直す
  w.env.ISAC_CONTEXT_MODE = "index";
  const out2 = await w.run("UserPromptSubmit", ups("次の発言"));
  const t = turnOf(out2);
  assert.ok(t);
  assert.equal(lastPostBody(w)!.exclude_ids, undefined, "旧い所属の injected を送らない");
  const s = sessionOf(w)!;
  assert.equal(s.binding.teamId, "t2");
  assert.equal(s.turns[t!].team, "t2");
  assert.ok(s.displayGen > gen0, "新しい表示の世代");
  assert.ok(!s.injected.includes("m1"));
});

test("summary-exclude-sent（Task 3 からの引き継ぎ）: summary で見せた m1 は、同じ所属の次の発言の /context に exclude_ids として送られる", async () => {
  const w = world({ mode: "summary" });
  await w.run("UserPromptSubmit", ups("1 回目"));
  assert.equal(lastPostBody(w)!.exclude_ids, undefined);
  await w.run("UserPromptSubmit", ups("2 回目"));
  assert.deepEqual(lastPostBody(w)!.exclude_ids, ["m1"]);
});

for (const mode of ["index", "summary"] as const) {
  test(`stale-after-reacquire-hook (${mode}, a): /context の最中に 401 → 同じ本人を取り直す → 発言 1 は出力 0・印 0・injected の追加 0・古い値の再保存なし`, async () => {
    const w = world({ mode, todos: TODO_T1, layers: { project_recent: [] } });
    await w.run("UserPromptSubmit", ups("準備"));
    const sBefore = sessionOf(w)!;
    // 発言 1 の応答にだけ m1 が入る
    w.layers.project_recent = [{ id: "m1", content: "BODY-m1", headline: "H-m1" }];
    const gate = deferred();
    let hit = false;
    w.on = (q) => {
      if (q.method === "POST" && !hit) { hit = true; return { kind: "gate", wait: gate.promise }; }
      return undefined;
    };
    const p = w.run("UserPromptSubmit", ups("発言 1"));
    await until(() => w.stub.pending() === 1);
    const uMid = routeOf(w)!.utterance;
    await reacquire(w);
    const body = readFileSync(bodyFile(w), "utf8");
    gate.resolve();
    assert.equal(await p, "", "発言 1 は出力 0 件");
    w.on = null;
    assert.equal(routeOf(w)!.utterance, uMid, "先に行った区切りは残る");
    assert.equal(routeOf(w)!.stopTurn, null, "新しい印 0 件");
    const sAfter = sessionOf(w)!;
    assert.deepEqual(Object.keys(sAfter.turns), Object.keys(sBefore.turns));
    assert.deepEqual(sAfter.injected, sBefore.injected, "発言 1 の応答からの injected の追加 0 件");
    assert.equal(readFileSync(bodyFile(w), "utf8"), body, "古い値を再保存しない");
    assert.equal(await w.run("Stop", stopIn()), "", "続く Stop は block しない");
    if (mode === "summary") {
      await w.run("UserPromptSubmit", ups("次の発言"));
      assert.ok(!((lastPostBody(w)!.exclude_ids ?? []) as string[]).includes("m1"), "m1 は exclude_ids に入らない");
    }
  });

  test(`stale-after-reacquire-hook (${mode}, b): 書き込みの鍵を待つ間に 401 → 同じ本人を取り直す → 発言 1 は出力 0・印 0・injected の追加 0`, async () => {
    const w = world({ mode });
    const gate = deferred();
    let hit = false;
    w.on = (q) => {
      if (q.method === "POST" && !hit) { hit = true; return { kind: "gate", wait: gate.promise }; }
      return undefined;
    };
    const p = w.run("UserPromptSubmit", ups("発言 1"));
    await until(() => w.stub.pending() === 1);
    const uMid = routeOf(w)!.utterance;
    const h = hold(lockFile(w.paths, "route", RIDX));
    gate.resolve();
    await sleep(200);   // 発行・summary の記録が経路の鍵を待っている
    await reacquire(w);
    const body = readFileSync(bodyFile(w), "utf8");
    h.release();
    assert.equal(await p, "");
    w.on = null;
    assert.equal(routeOf(w)!.utterance, uMid);
    assert.equal(routeOf(w)!.stopTurn, null);
    const s = sessionOf(w);
    assert.deepEqual(Object.keys(s?.turns ?? {}), []);
    assert.deepEqual(s?.injected ?? [], []);
    assert.equal(readFileSync(bodyFile(w), "utf8"), body);
    assert.equal(await w.run("Stop", stopIn()), "");
    if (mode === "summary") {
      await w.run("UserPromptSubmit", ups("次の発言"));
      assert.equal(lastPostBody(w)!.exclude_ids, undefined, "m1 は exclude_ids に入らない");
    }
  });
}

test("revoke-failed-hook: 世代の置換も削除もできない 401 → 出力 0 件、その後の通信 0 回、診断 REVOKE_FAILED", { skip: ROOT_SKIP }, async () => {
  const w = world();
  await issueOne(w);
  w.on = (q) => (q.method === "POST" ? json({ detail: "x" }, 401) : undefined);
  chmodSync(w.paths.root, 0o500);
  try {
    const n = w.stub.requests.length;
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
    assert.deepEqual(w.stub.log().slice(n), ["POST /context/demo"], "401 の後の通信 0 回");
    assert.ok(w.diags.some((d) => d.reason === "REVOKE_FAILED"));
    assert.equal(w.spawned.length, 0);
  } finally {
    chmodSync(w.paths.root, 0o700);
  }
});

test("sweep-stale-body: 無効にした本体は次の発言の /me の前に掃除する（/me に接続できなくても残らない）", async () => {
  const w = world();
  await issueOne(w);
  assert.equal(await storeOf(w).revoke(), "revoked");
  assert.ok(existsSync(bodyFile(w)));
  w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
  assert.equal(existsSync(bodyFile(w)), false);
});

test("silent-vs-slow-hook: 無応答は案内なし、/context だけ遅いのは案内あり（キャッシュあり・なし）。どれも 5,000 ms の内", async () => {
  const silent = () => ({ kind: "hang" as const });
  const slowContext = (q: StubRequest) => (q.path.startsWith("/context/") ? { kind: "hang" as const } : undefined);
  for (const cached of [false, true]) {
    for (const [name, on, guided] of [["無応答", silent, false], ["/context だけ遅い", slowContext, true]] as const) {
      const w = world();
      if (cached) await issueOne(w, "キャッシュを作る");
      w.on = on;
      const t0 = Date.now();
      const out = await w.run("UserPromptSubmit", ups("発言"));
      const took = Date.now() - t0;
      assert.ok(took < 5000, `${name}・キャッシュ${cached}: ${took} ms`);
      assert.equal(turnOf(out) !== null, guided, `${name}・キャッシュ${cached}: ${out}`);
    }
  }
});

// ---- B5〜B9（events.md「発言時の案内」） ----

const TODO_T1: StubTodo[] = [{ id: "t1", content: "自分の todo の行", createdBy: "u1", owner: null }];

test("b5-unwritable-todos: セッションと予約に書けなければ todo の行だけ（コマンドなし）。戻してから Stop → 出力なし", { skip: ROOT_SKIP }, async () => {
  const w = world({ todos: TODO_T1 });
  for (const d of [w.paths.sessions, w.paths.principals]) mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(w.paths.sessions, 0o500);
  chmodSync(w.paths.principals, 0o500);
  let out: string;
  try {
    out = await w.run("UserPromptSubmit", ups("発言"));
  } finally {
    chmodSync(w.paths.sessions, 0o700);
    chmodSync(w.paths.principals, 0o700);
  }
  assert.ok(out.includes("自分の todo の行"));
  assert.ok(!out.includes("memory --json"), "コマンドなし");
  assert.equal(turnOf(out), null);
  accessSync(w.paths.sessions, fsc.W_OK);
  accessSync(w.paths.principals, fsc.W_OK);
  assert.equal(await w.run("Stop", stopIn()), "");
});

test("b5-no-todo: todo が無ければ印とコマンドだけ（todo の見出しなし）", async () => {
  const w = world();
  const out = await w.run("UserPromptSubmit", ups("発言"));
  assert.ok(turnOf(out));
  assert.ok(out.includes("memory --json --session"));
  assert.ok(!out.includes("未完了タスク"));
});

test("b5-identity-unknown: 本人が分からなければ index も summary も出力なし", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "", mode);
    assert.equal(posts(w).length, 0);
  }
});

test("b6-index-405: index の POST が 405 → 出力なし、互換 GET を送らない", async () => {
  const w = world();
  w.on = (q) => (q.method === "POST" ? json({ detail: "Method Not Allowed" }, 405) : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
  assert.equal(w.stub.requests.filter((r) => r.method === "GET" && r.path.startsWith("/context/")).length, 0);
});

test("b6-summary-405: summary の POST が 405 → 互換 GET 1 回で注入", async () => {
  const w = world({ mode: "summary" });
  w.on = (q) => (q.method === "POST" ? json({ detail: "Method Not Allowed" }, 405) : undefined);
  const out = await w.run("UserPromptSubmit", ups("発言"));
  assert.ok(out.includes("BODY-m1"));
  assert.equal(w.stub.requests.filter((r) => r.method === "GET" && r.path.startsWith("/context/")).length, 1);
});

test("b7-index-401・b7-summary-403: /context の 401・403 → 出力なし、本人のキャッシュは revoked", async () => {
  for (const [mode, status] of [["index", 401], ["summary", 403]] as const) {
    const w = world({ mode });
    await w.run("UserPromptSubmit", ups("準備"));
    w.on = (q) => (q.method === "POST" ? json({ detail: "x" }, status) : undefined);
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "", mode);
    assert.equal(storeOf(w).read(w.t).state, "revoked");
  }
});

test("b8-index-review: 要確認の件数だけを知らせ、m1 の見出し・本文を出さず、seen・injected・matched に m1 が無い", async () => {
  const w = world({ layers: { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1", review_flag: "needs_review" }] } });
  const out = await w.run("UserPromptSubmit", ups("発言"));
  const t = turnOf(out);
  assert.ok(t);
  assert.ok(out.includes(REVIEW_1));
  assert.ok(!out.includes("H-m1") && !out.includes("BODY-m1"));
  const s = sessionOf(w)!;
  assert.ok(!s.seen.includes("m1") && !s.injected.includes("m1"));
  assert.ok(!("m1" in s.turns[t!].matched));
});

test("b8-summary-review: summary では m1 の行に ⚠️要確認", async () => {
  const w = world({ mode: "summary", layers: { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1", review_flag: "needs_review" }] } });
  const out = await w.run("UserPromptSubmit", ups("発言"));
  assert.ok(out.split("\n").some((l) => l.includes("BODY-m1") && l.includes("⚠️要確認")));
});

test("index-review-unknown: 接続した後に /context だけが時間切れ → 案内あり、要確認の文なし", async () => {
  const w = world({ layers: { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1", review_flag: "needs_review" }] } });
  w.on = (q) => (q.path.startsWith("/context/") ? { kind: "hang" } : undefined);
  const out = await w.run("UserPromptSubmit", ups("発言"));
  assert.ok(turnOf(out));
  assert.ok(!out.includes("要確認"));
});

test("b9-status-index: 入口ありの index は状態表示だけ（/context 0 回・印なし）。一致しない発言は起動 0 回", async () => {
  const w = world();
  const out = await w.run("UserPromptSubmit", ups("  ISAC\tSTATUS "), { statusFile: join(STATUS, "ok.sh") });
  assert.match(out.trim(), /^## ISAC Status .*\n.*\n```\nISAC status \(synthetic\)\n```$/);
  assert.equal(posts(w).length, 0);
  assert.equal(routeOf(w)!.stopTurn, null);
  assert.equal(statusSpawns(w), 1);
  for (const p of ["isac statuses", "isac status now", "isac status\nnext"]) {
    await w.run("UserPromptSubmit", ups(p), { statusFile: join(STATUS, "ok.sh") });
  }
  assert.equal(statusSpawns(w), 1, "一致しない発言では起動しない");
});

test("b9-status-summary: 入口ありの summary は状態表示が先、その後に注入。入口なしは起動 0 回で注入だけ", async () => {
  const w = world({ mode: "summary" });
  const out = await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "ok.sh") });
  const i = out.indexOf("ISAC status (synthetic)");
  const j = out.indexOf("BODY-m1");
  assert.ok(i >= 0 && j > i, out);
  assert.equal(statusSpawns(w), 1);
  const w2 = world({ mode: "summary" });
  const out2 = await w2.run("UserPromptSubmit", ups("isac status"));
  assert.ok(out2.includes("BODY-m1"));
  assert.equal(statusSpawns(w2), 0);
});

test("b9-status-source-missing: ソースだけ欠落 → 起動 1 回・表示なし。summary は続け、index は /context 0 回", async () => {
  const w = world({ mode: "summary" });
  const out = await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "source-missing.sh") });
  assert.ok(!out.includes("SHOULD-NOT-SHOW"));
  assert.ok(out.includes("BODY-m1"));
  assert.equal(statusSpawns(w), 1);
  const w2 = world();
  const out2 = await w2.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "source-missing.sh") });
  assert.equal(out2, "");
  assert.equal(posts(w2).length, 0);
  assert.equal(statusSpawns(w2), 1);
});

test("b9-status-timed-out・b9-status-unreaped: summary で状態表示が時間切れ・回収できない → /context 0 回・出力なし（全体の期限の前でも）", async () => {
  for (const outcome of ["timed-out", "unreaped"] as const) {
    const w = world({ mode: "summary" });
    const fake = async (): Promise<StatusResult> => ({ outcome, output: "", pgid: null });
    const t0 = Date.now();
    const out = await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "ok.sh"), runStatus: fake });
    assert.equal(out, "", outcome);
    assert.equal(posts(w).length, 0, outcome);
    assert.ok(Date.now() - t0 < 2000);
  }
});

test("b9-status-auth: 状態表示の 401 → /context 0 回・キャッシュは revoked。summary の /context が 401 なら状態表示の出力も出さない", async () => {
  const w = world({ mode: "summary" });
  assert.equal(await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "auth.sh") }), "");
  assert.equal(posts(w).length, 0);
  assert.equal(storeOf(w).read(w.t).state, "revoked");
  const w2 = world({ mode: "summary" });
  w2.on = (q) => (q.method === "POST" ? json({ detail: "x" }, 401) : undefined);
  assert.equal(await w2.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "ok.sh") }), "");
  assert.equal(statusSpawns(w2), 1);
});

test("b9-status-config-rewrite: 本人の取得の後、起動の直前に config.yaml を書き替えても、受け口の標準入力は照合済みの値。設定が変わったので表示は出さず、同じ値の書き直しなら出す", async () => {
  for (const changed of [true, false]) {
    const w = world({ viaConfig: true });
    let res: StatusResult | null = null;
    const { runStatusChild } = await import("../adapters/claude/src/status");
    const wrapped: typeof runStatusChild = async (file, r, o) => {
      writeFileSync(join(w.gd, "config.yaml"), changed
        ? "memory_service_url: http://other.test\nmemory_api_key: k-other\ndefault_project: other\n"
        : `# 書き直し\nmemory_service_url: ${URL_}\nmemory_api_key: ${KEY_A}\ndefault_project: demo\n`);
      writeFileSync(join(w.home, "expected"), JSON.stringify({
        v: 1, url: URL_, project_id: "demo", auth: "key", api_key: KEY_A, remaining_ms: Math.max(0, Math.floor(r.remainingMs)),
      }));
      res = await runStatusChild(file, r, o);
      return res;
    };
    const out = await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "contract.sh"), runStatus: wrapped });
    const got = res as StatusResult | null;
    assert.equal(got?.outcome, "ok");
    assert.ok(got!.output.includes("CONTRACT-OK"), "受け口が受けたのは照合済みの値");
    if (changed) assert.equal(out, ""); else assert.match(out, /```\nCONTRACT-OK\n```/);
    statusSpawns(w);
  }
});

test("b9-status-identity-changed: 状態表示の出力を保留している間に本人のキャッシュの世代が進む → 状態表示も案内も出さない", async () => {
  const w = world({ mode: "summary" });
  const gate = deferred();
  w.on = (q) => (q.method === "POST" ? { kind: "gate", wait: gate.promise } : undefined);
  const p = w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "ok.sh") });
  await until(() => w.stub.pending() === 1, 4000);
  await reacquire(w);
  gate.resolve();
  assert.equal(await p, "");
  statusSpawns(w);
});

test("b9-status-route-advanced: 状態表示の出力を保留している間に後の発言が経路を進めた → 状態表示を出さない（後の発言の印が Stop の対象）", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    let later = "";
    const fake = async (): Promise<StatusResult> => {
      later = await w.run("UserPromptSubmit", ups("後の発言", "acceptEdits"));
      return { outcome: "ok", output: "ISAC status (synthetic)\n", pgid: null };
    };
    assert.equal(await w.run("UserPromptSubmit", ups("isac status"), { statusFile: join(STATUS, "ok.sh"), runStatus: fake }), "", mode);
    if (mode === "index") assert.equal(routeOf(w)!.stopTurn, turnOf(later));
    else assert.ok(later.includes("BODY-m1"));
  }
});

test("notification-both-modes: 背景の通知は index・summary とも HTTP 0 回・出力なし・状態表示 0 回、経路と前の印は変わらない", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    await w.run("UserPromptSubmit", ups("準備"));
    const before = snap(w);
    const n = w.stub.requests.length;
    assert.equal(await w.run("UserPromptSubmit", ups("<task-notification>done"), { statusFile: join(STATUS, "ok.sh") }), "");
    assert.equal(w.stub.requests.length, n);
    assert.deepEqual(snap(w), before);
    assert.equal(statusSpawns(w), 0);
  }
});

test("new-message-failures-no-old-stop: 印の後の人の発言でマスク・接続が失敗しても、続く Stop は block しない", async () => {
  const w = world();
  await issueOne(w);
  assert.equal(await w.run("UserPromptSubmit", ups("発言"), { mask: async () => { throw new Error("mask failed"); } }), "");
  assert.equal(await w.run("Stop", stopIn()), "");
  await issueOne(w, "もう一度");
  w.on = (q) => (q.path.startsWith("/context/") ? { kind: "connect-fail" } : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
  assert.equal(await w.run("Stop", stopIn()), "");
});

test("no-turn-conditions: index が使えない条件・summary の明示 → 印なし（summary の注入）、Stop で止めない", async () => {
  const cases: [string, (w: World) => Partial<HookIo>][] = [
    ["参加なし", (w) => { delete w.env.ISAC_V1_TURN_CLI; return {}; }],
    ["入口なし", () => ({ entryPresent: () => false })],
    ["Stop 未登録", () => ({ stopRegistered: () => false })],
    ["Stop 不明", () => ({ stopRegistered: () => null })],
    ["確認記録なし", () => ({ trial: () => null })],
    ["記録に無い書き方", () => ({ trial: () => ({ ...TRIAL, styles: uniform("pipe") }) })],
    ["summary の明示", (w) => { w.env.ISAC_CONTEXT_MODE = "summary"; return {}; }],
  ];
  for (const [name, setup] of cases) {
    const w = world();
    const over = setup(w);
    const out = await w.run("UserPromptSubmit", ups("発言"), over);
    assert.equal(turnOf(out), null, name);
    assert.ok(out.includes("BODY-m1"), `${name}: summary の注入`);
    assert.equal(await w.run("Stop", stopIn(), over), "", name);
  }
});

test("mode-change-message: 確認済み → 未確認のモード・permission_mode の欠落は summary で印なし。別の確認済みのモードはその組で index", async () => {
  const w = world();
  assert.ok(turnOf(await w.run("UserPromptSubmit", ups("1", "acceptEdits"))));
  assert.equal(turnOf(await w.run("UserPromptSubmit", ups("2", "bypassPermissions"))), null);
  assert.equal(turnOf(await w.run("UserPromptSubmit", ups("3", null))), null);
  const t = turnOf(await w.run("UserPromptSubmit", ups("4", "auto")));
  assert.ok(t);
  assert.ok(sessionOf(w)!.turns[t!].combo);
  assert.notEqual(sessionOf(w)!.turns[t!].combo, null);
});

test("mode-change-stop: acceptEdits の未報告の印に、Stop の permission_mode が無い・未確認・別の確認済み → block なし・missing。戻しても block なし。報告済みなら reported", async () => {
  for (const pm of [null, "plan", "auto"]) {
    const w = world();
    const t = await issueOne(w);
    assert.equal(await w.run("Stop", stopIn(pm)), "", String(pm));
    assert.equal(sessionOf(w)!.turns[t].status, "missing", String(pm));
    assert.equal(await w.run("Stop", stopIn("acceptEdits")), "", String(pm));
  }
  const w = world();
  const t = await issueOne(w);
  markReported(w, t);
  assert.equal(await w.run("Stop", stopIn("auto")), "");
  assert.equal(sessionOf(w)!.turns[t].status, "reported");
});

test("stop-identity-cache: expired のキャッシュでも Stop は HTTP 0 回で block。revoked・invalid・absent は block も確定もない", async () => {
  {
    const w = world();
    const t = await issueOne(w);
    w.t += 300_000;
    assert.equal(storeOf(w).read(w.t).state, "expired");
    const n = w.stub.requests.length;
    const out = await w.run("Stop", stopIn());
    assert.equal(JSON.parse(out).decision, "block");
    assert.ok(JSON.parse(out).reason.includes(t));
    assert.equal(w.stub.requests.length, n);
  }
  for (const kind of ["revoked", "invalid", "absent"] as const) {
    const w = world();
    const t = await issueOne(w);
    if (kind === "revoked") await storeOf(w).revoke();
    if (kind === "invalid") writeFileSync(bodyFile(w), "{broken");
    if (kind === "absent") unlinkSync(bodyFile(w));
    const n = w.stub.requests.length;
    assert.equal(await w.run("Stop", stopIn()), "", kind);
    assert.equal(sessionOf(w)!.turns[t].status, "open", `${kind}: 確定しない`);
    assert.equal(w.stub.requests.length, n);
  }
});

test("comm-first-and-continued: 新しいセッションの最初の発言は /me + POST、続く発言は POST だけ", async () => {
  const w = world({ todos: TODO_T1 });
  await w.run("UserPromptSubmit", ups("1"));
  assert.deepEqual(w.stub.log(), ["GET /me", "POST /context/demo"]);
  await w.run("UserPromptSubmit", ups("2"));
  assert.deepEqual(w.stub.log().slice(2), ["POST /context/demo"]);
  assert.deepEqual(lastPostBody(w)!.exclude_ids, ["t1"], "前の発言で見せた todo を外す");
});

test("my-todos-personal-key: 個人の鍵・git のメールアドレスなしでも、案内に t1 の行がある", async () => {
  const w = world({ todos: TODO_T1 });
  let gitCalls = 0;
  const out = await w.run("UserPromptSubmit", ups("発言"), { gitEmail: async () => { gitCalls++; return null; } });
  assert.ok(out.includes("自分の todo の行"));
  assert.equal(lastPostBody(w)!.owner, "u1");
  assert.equal(gitCalls, 0);
});

test("old-service-summary: 鍵なし・旧版で summary → POST 405 → GET 200 の本文が出る。index は GET 0 回・案内なし。鍵ありで /me 404 → 出力なし・鍵なしの要求 0 回", async () => {
  const layers = { project_recent: [{ id: "m1", content: "OLD-BODY-m1" }] };
  {
    const w = world({ mode: "summary", key: null, version: "old", authRequired: false, layers });
    const out = await w.run("UserPromptSubmit", ups("発言"));
    assert.deepEqual(w.stub.log(), ["GET /health", "POST /context/demo", "GET /context/demo"]);
    assert.ok(out.includes("OLD-BODY-m1"));
  }
  {
    const w = world({ mode: "index", key: null, version: "old", authRequired: false, layers });
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
    assert.equal(w.stub.requests.filter((r) => r.method === "GET" && r.path.startsWith("/context/")).length, 0);
  }
  {
    const w = world({ mode: "summary", version: "old", layers });
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "");
    assert.ok(w.stub.requests.length > 0);
    assert.ok(w.stub.requests.every((r) => r.headers["x-api-key"] === KEY_A), "鍵なしの要求 0 回");
  }
});

test("skip-usage-send: ISAC_SKIP_USAGE_SEND=1 で発行した印は、外した後の確定でも send:skip・送信役 0 回。外して発行した印は 1 回", async () => {
  const w = world();
  w.env.ISAC_SKIP_USAGE_SEND = "1";
  const a1 = await issueOne(w);
  markReported(w, a1);
  delete w.env.ISAC_SKIP_USAGE_SEND;
  const a2 = await issueOne(w, "次");
  const s = sessionOf(w)!;
  assert.equal(s.turns[a1].status, "reported");
  assert.equal(s.turns[a1].send, "skip");
  assert.equal(w.spawned.length, 0);
  markReported(w, a2);
  await issueOne(w, "その次");
  assert.equal(sessionOf(w)!.turns[a2].send, "queued");
  assert.deepEqual(w.spawned, ["usage"]);
});

test("enqueue-usage: 報告済みの印が次の人の発言で確定 → spawnBackground(\"usage\") 1 回", async () => {
  const w = world();
  const a1 = await issueOne(w);
  assert.deepEqual(w.spawned, []);
  markReported(w, a1);
  await issueOne(w, "次");
  assert.deepEqual(w.spawned, ["usage"]);
});

test("no-real-utterance: 発言の秘密は要求の本文・URL、状態のファイル、診断、標準出力のどこにも出ない", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    const outs = [
      await w.run("UserPromptSubmit", ups(`作業 ${SECRET} を直す`)),
      await w.run("UserPromptSubmit", ups(`もう一度 ${SECRET}`)),
      await w.run("Stop", stopIn()),
    ];
    for (const o of outs) assert.ok(!o.includes(SECRET));
    for (const r of w.stub.requests) {
      assert.ok(!r.url.includes(SECRET) && !JSON.stringify(r.body).includes(SECRET));
    }
    assert.ok(posts(w).some((r) => String((r.body as Record<string, unknown>).query).includes("[MASKED:test]")));
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else assert.ok(!readFileSync(p).includes(SECRET), p);
      }
    };
    walk(w.gd);
    assert.ok(!JSON.stringify(w.diags).includes(SECRET));
  }
});

test("mask-required: io.mask が無い → handle を呼ばず、出力も通信も状態のファイルもない", async () => {
  const w = world();
  let calls = 0;
  const spy: typeof handleDetailed = (...a) => { calls++; return handleDetailed(...a); };
  for (const [name, input] of [["UserPromptSubmit", ups("発言")], ["Stop", stopIn()], ["SessionStart", ssIn("startup")]] as const) {
    assert.equal(await w.run(name, input, { mask: undefined, handle: spy }), "");
  }
  assert.equal(calls, 0);
  assert.equal(w.stub.requests.length, 0);
  assert.equal(existsSync(w.paths.routes), false);
});

test("deadline-overall: 期限の時計を 4,500 ms 進めた状態で /context が戻る → 案内・印なし（summary も注入なし）", async () => {
  assert.equal(HOOK_DEADLINE_MS, 4500);
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    w.on = (q) => {
      if (q.method === "POST") w.skew += 4500;
      return undefined;
    };
    assert.equal(await w.run("UserPromptSubmit", ups("発言")), "", mode);
    assert.equal(routeOf(w)!.stopTurn, null);
    assert.deepEqual(sessionOf(w)?.injected ?? [], []);
  }
});

test("salt-failure-exit0: 設定の解決で投げても（塩の準備の失敗）終了 0・出力なし", async () => {
  const w = world();
  const r = await runHook("UserPromptSubmit", { ...w.io({ salt: () => { throw new Error("EACCES"); } }), stdin: JSON.stringify(ups("発言")) });
  assert.deepEqual(r, { stdout: "", exitCode: 0 });
});

test("origin-yaml-broken-link: 起点の .isac.yaml がリンク切れで親に正しい .isac.yaml があっても、親のプロジェクトに結ばず何もしない", async () => {
  const w = world();
  unlinkSync(join(w.origin, ".isac.yaml"));
  symlinkSync(join(w.dir, "nowhere.yaml"), join(w.origin, ".isac.yaml"));
  writeFileSync(join(w.dir, ".isac.yaml"), "project_id: parent\n");
  for (const [name, input] of [["UserPromptSubmit", ups("発言")], ["SessionStart", ssIn("startup")], ["Stop", stopIn()]] as const) {
    const r = await runHook(name, { ...w.io(), stdin: JSON.stringify(input) });
    assert.deepEqual(r, { stdout: "", exitCode: 0 }, name);
  }
  assert.equal(w.stub.requests.length, 0, "HTTP 0 回");
  assert.equal(existsSync(w.paths.routes), false, "経路を書かない");
  assert.equal(existsSync(w.paths.sessions), false, "セッションを書かない");
});

// ---- 排他の確認の時期（決めること 3） ----

test("probe-timing: キャッシュが無い → 最初のイベントで 1 回、次から 0 回。realpath・st_dev が違えば 1 回。前回 ok:false → 発言・Stop は 0 回で何もしない、次の startup で 1 回", async () => {
  const w = world({ noLockCache: true });
  assert.equal(readLockSupport(w.paths), "absent");
  await w.run("Stop", stopIn());
  assert.equal(w.probeCalls, 1);
  assert.equal(readLockSupport(w.paths), "ok");
  assert.ok(turnOf(await w.run("UserPromptSubmit", ups("1"))));
  assert.equal(w.probeCalls, 1);
  writeLockCache(w.paths, { ok: true, realpath: join(w.dir, "elsewhere") });
  assert.equal(readLockSupport(w.paths), "mismatch");
  await w.run("UserPromptSubmit", ups("2"));
  assert.equal(w.probeCalls, 2);
  writeLockCache(w.paths, { ok: true, dev: statSync(w.paths.locks).dev + 1 });
  await w.run("Stop", stopIn());
  assert.equal(w.probeCalls, 3);
  // 前回 ok:false
  writeLockCache(w.paths, { ok: false });
  assert.equal(readLockSupport(w.paths), "failed");
  const n = w.stub.requests.length;
  const before = snap(w);
  assert.equal(await w.run("UserPromptSubmit", ups("3")), "");
  assert.equal(await w.run("Stop", stopIn()), "");
  assert.equal(await w.run("SessionStart", ssIn("clear")), "");
  assert.equal(w.probeCalls, 3);
  assert.equal(w.stub.requests.length, n, "通信 0 回");
  assert.deepEqual(snap(w), before, "状態も変えない");
  w.probeOk = true;
  await w.run("SessionStart", ssIn("startup"));
  assert.equal(w.probeCalls, 4);
  assert.equal(readLockSupport(w.paths), "ok");
});

test("probe-result-false: その場の判定が ok:false なら、そのイベントは出力も通信もしない", async () => {
  const w = world({ noLockCache: true });
  w.probeOk = false;
  assert.equal(await w.run("UserPromptSubmit", ups("1")), "");
  assert.equal(w.probeCalls, 1);
  assert.equal(w.stub.requests.length, 0);
  assert.equal(existsSync(join(w.paths.routes, `${RIDX}.json`)), false);
});

test("probe-overall-deadline（Adapter）: 判定に渡す期限は min(呼び出しの期限, 開始 + 1,500 ms)。本物の判定でも合計 1,500 ms を超えず、子は残らない", async () => {
  assert.equal(PROBE_TOTAL_MS, 1500);
  assert.equal(PROBE_STAGE_MS, 400);
  const w = world({ noLockCache: true });
  const seen: number[] = [];
  let clock = 1_000_000;
  const probe = async (_d: string, deadline: number): Promise<ProbeResult> => { seen.push(deadline - clock); return { ok: false }; };
  assert.equal(await lockSupportFor("UserPromptSubmit", null, w.paths, { probe, clock: () => clock }, clock + 4500), false);
  assert.equal(await lockSupportFor("Stop", null, w.paths, { probe, clock: () => clock }, clock + 200), false);
  assert.deepEqual(seen, [1500, 200]);
  // 本物の判定。保持者は取得の知らせを出さない（どの段階も応答しない）
  const silent = join(w.dir, "silent.mjs");
  writeFileSync(silent, "process.stdout.write(`pid ${process.pid}\\n`); setInterval(() => {}, 1 << 30);\n");
  const pidsFile = join(w.dir, "holder-pids");
  const real = nodeProbe(silent, Date.now, (pid) => writeFileSync(pidsFile, `${pid}\n`, { flag: "a" }));
  const t0 = Date.now();
  const ok = await lockSupportFor("UserPromptSubmit", null, w.paths, { probe: real, clock: Date.now }, Date.now() + 4500);
  const took = Date.now() - t0;
  assert.equal(ok, false);
  assert.ok(took <= PROBE_TOTAL_MS + 100, `合計 ${took} ms`);
  for (const pid of readFileSync(pidsFile, "utf8").trim().split("\n").map(Number)) {
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, "子が残っていない");
  }
  // 前回 ok:false が残るので、Stop では判定し直さない。startup で本物の保持者なら ok:true になり、判定のキャッシュが残る
  assert.equal(readLockSupport(w.paths), "failed");
  const real2 = nodeProbe(HOLDER, Date.now);
  assert.equal(await lockSupportFor("Stop", null, w.paths, { probe: real2, clock: Date.now }, Date.now() + 4500), false);
  assert.equal(await lockSupportFor("SessionStart", "startup", w.paths, { probe: real2, clock: Date.now }, Date.now() + 4500), true);
  assert.equal(readLockSupport(w.paths), "ok");
});


// ---- 案内を標準出力に書けた記録（Phase 3D Task 1） ----

/** runHook をそのまま呼ぶ（afterWrite を呼ばずに結果を見る）。 */
const rawRun = (w: World, name: ClaudeHookName, input: unknown, over: Partial<HookIo> = {}) =>
  runHook(name, { ...w.io(over), stdin: JSON.stringify(input) });
const shownOf = (w: World, turn: string) => sessionOf(w)?.turns[turn]?.shown;

test("shown-after-write: index の案内では runHook の戻りの時点で shown が無く、afterWrite の後に true。updatedAt・latest・経路は変わらない", async () => {
  const w = world();
  const r = await rawRun(w, "UserPromptSubmit", ups("作業"));
  const t = turnOf(r.stdout);
  assert.ok(t);
  assert.equal(typeof r.afterWrite, "function");
  assert.equal(shownOf(w, t!), undefined);
  const before = sessionOf(w)!;
  const route = routeOf(w);
  await r.afterWrite!();
  const after = sessionOf(w)!;
  assert.equal(after.turns[t!].shown, true);
  assert.equal(after.turns[t!].updatedAt, before.turns[t!].updatedAt);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.latest, t);
  assert.deepEqual(routeOf(w), route);
});

test("shown-not-called: afterWrite を呼ばなければ付かない。summary・todo だけ・Stop の block・出力なしには afterWrite が無い", async () => {
  const w = world();
  const r = await rawRun(w, "UserPromptSubmit", ups("作業"));
  const t = turnOf(r.stdout)!;
  assert.equal(shownOf(w, t), undefined);
  // 案内を出せたと記録していない印では、Stop は止めない
  const unseen = await rawRun(w, "Stop", stopIn());
  assert.deepEqual([unseen.stdout, unseen.afterWrite], ["", undefined], "shown の無い印の Stop");
  assert.equal(shownOf(w, t), undefined);
  const bw = world();
  await (await rawRun(bw, "UserPromptSubmit", ups("作業"))).afterWrite!();
  const stop = await rawRun(bw, "Stop", stopIn());
  assert.equal(JSON.parse(stop.stdout).decision, "block");
  assert.equal(stop.afterWrite, undefined, "Stop の block");
  const note = await rawRun(w, "UserPromptSubmit", ups("<task-notification>終わりました"));
  assert.deepEqual([note.stdout, note.afterWrite], ["", undefined], "出力なし");

  const sw = world({ mode: "summary" });
  const s = await rawRun(sw, "UserPromptSubmit", ups("作業"));
  assert.ok(s.stdout.includes("BODY-m1"), s.stdout);
  assert.equal(s.afterWrite, undefined, "summary");

  const tw = world({ todos: [{ id: "td1", content: "TODO-ONLY", createdBy: "u1", owner: null }] });
  const spy: typeof handleDetailed = (ctx, ports, ev, o) => handleDetailed({ ...ctx, issueWrite: { at: "session", failWrite: true } }, ports, ev, o);
  const todos = await rawRun(tw, "UserPromptSubmit", ups("作業"), { handle: spy });
  assert.ok(todos.stdout.includes("TODO-ONLY") && turnOf(todos.stdout) === null, todos.stdout);
  assert.equal(todos.afterWrite, undefined, "todo だけ");
});

test("shown-crash-stages: 予約の後・セッションの後の異常終了、経路の書き込みの失敗、出力の直前の設定の変更で残った印に shown が無い", async () => {
  const stages: [string, Partial<Parameters<typeof handleDetailed>[0]>, number][] = [
    ["予約の後", { issueWrite: { at: "principal", crashAfterRename: true } }, 0],
    ["セッションの後", { issueWrite: { at: "session", crashAfterRename: true } }, 1],
    ["経路の書き込みの失敗", { issueWrite: { at: "route", failWrite: true } }, 1],
  ];
  for (const [label, over, turns] of stages) {
    const w = world();
    const spy: typeof handleDetailed = (ctx, ports, ev, o) => handleDetailed({ ...ctx, ...over }, ports, ev, o);
    const r = await rawRun(w, "UserPromptSubmit", ups("作業"), { handle: spy });
    assert.equal(turnOf(r.stdout), null, `${label}: 印を案内しない`);
    assert.equal(r.afterWrite, undefined, label);
    const all = Object.values(sessionOf(w)?.turns ?? {});
    assert.equal(all.length, turns, `${label}: 残る印の数`);
    assert.ok(all.every((t) => t.shown === undefined), label);
  }
  const w = world();
  const spy: typeof handleDetailed = async (ctx, ports, ev, o) => {
    const res = await handleDetailed(ctx, ports, ev, o);
    w.env.ISAC_MEMORY_API_KEY = KEY_B;
    return res;
  };
  const r = await rawRun(w, "UserPromptSubmit", ups("作業"), { handle: spy });
  assert.equal(r.stdout, "", "設定が変わった");
  assert.equal(r.afterWrite, undefined);
  const all = Object.values(sessionOf(w)!.turns);
  assert.equal(all.length, 1);
  assert.equal(all[0].shown, undefined);
});

test("shown-locked: セッションの鍵を別のプロセスが持つと、200 ms で打ち切って時間切れの診断を 1 件残し、付けず、例外を出さない。期限を過ぎていれば待たない", async (t) => {
  for (const [label, skew, min, max] of [["200 ms の待ち", 0, 180, 1500], ["期限の後", 10_000, 0, 150]] as const) {
    const w = world();
    const r = await rawRun(w, "UserPromptSubmit", ups("作業"));
    const turn = turnOf(r.stdout)!;
    const child = spawn(process.execPath, [HOLDER, lockFile(w.paths, "session", refOf())], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => { child.kill("SIGKILL"); });
    await new Promise<void>((res) => { let buf = ""; child.stdout!.on("data", (b) => { buf += String(b); if (buf.includes("locked\n")) res(); }); });
    w.skew = skew;
    const n = w.diags.length;
    const t0 = performance.now();
    await r.afterWrite!();
    const spent = performance.now() - t0;
    const exited = new Promise((res) => child.once("exit", res));
    child.kill("SIGKILL");
    await exited;
    assert.ok(spent >= min && spent < max, `${label}: ${spent.toFixed(0)} ms`);
    assert.deepEqual(w.diags.slice(n).map((d) => d.reason), ["LOCK_TIMEOUT"], label);
    assert.equal(shownOf(w, turn), undefined, label);
  }
});

// ---- 裏の起動（Phase 3D Task 7） ----

/** バックアップの道具を置く（中身は実行しない。起動は差し替え口が記録するだけ）。 */
function putBackupScript(w: World): string {
  mkdirSync(join(w.gd, "hooks"), { recursive: true });
  const f = join(w.gd, "hooks", "memory-backup.py");
  writeFileSync(f, "# synthetic\n");
  return f;
}
const SOURCES = ["startup", "resume", "clear", "compact"] as const;
const turnState = (w: World, turn: string) => {
  const t = sessionOf(w)!.turns[turn];
  return [t.status, t.send];
};

test("start-spawns: startup・resume・clear・compact のそれぞれで usage 1 回（要約は 0 回）。本人のキャッシュが無い・起点が違う・鍵を取れない・送信禁止でも同じ", async () => {
  for (const source of SOURCES) {
    // 本人のキャッシュが無い
    const w = world();
    assert.equal(await w.run("SessionStart", ssIn(source)), "");
    assert.deepEqual(w.spawned, ["usage"], `${source} キャッシュなし`);
    assert.equal(w.stub.requests.length, 0, `${source}: HTTP 0 回`);

    // 本人のキャッシュがある・起点が違う
    const w2 = world();
    await issueOne(w2);
    const second = join(w2.dir, "second");
    mkdirSync(second);
    writeFileSync(join(second, ".isac.yaml"), "project_id: demo\n");
    w2.env.CLAUDE_PROJECT_DIR = second;
    await w2.run("SessionStart", ssIn(source));
    assert.deepEqual(w2.spawned, ["usage"], `${source} 起点違い`);

    // 鍵を取れない
    const w3 = world();
    await issueOne(w3);
    const locks = [hold(lockFile(w3.paths, "route", RIDX)), hold(lockFile(w3.paths, "session", refOf()))];
    try {
      await w3.run("SessionStart", ssIn(source));
    } finally {
      for (const l of locks) l.release();
    }
    assert.deepEqual(w3.spawned, ["usage"], `${source} 鍵なし`);

    // 送信を止める設定でも起こす（送信役が巡回する）
    const w4 = world();
    w4.env.ISAC_SKIP_USAGE_SEND = "1";
    await w4.run("SessionStart", ssIn(source));
    assert.deepEqual(w4.spawned, ["usage"], `${source} 送信禁止`);
  }
});

test("start-one-usage: startup・clear の後半が報告済みの印を確定しても起動は合計 1 回で、起動の時点でディスク上は確定している。起こす処理が投げても終了 0 で 2 回目は無い", async () => {
  for (const source of ["startup", "clear"] as const) {
    for (const throwing of [false, true]) {
      const label = `${source} ${throwing ? "throw" : "ok"}`;
      const w = world();
      const turn = await issueOne(w);
      markReported(w, turn);
      const seen: unknown[] = [];
      let enqueued: string[] = [];
      const spy: typeof handleDetailed = async (...a) => {
        const r = await handleDetailed(...a);
        enqueued = [...r.effect.enqueue];
        return r;
      };
      const spawnBackground = (kind: string): void => {
        seen.push([kind, ...turnState(w, turn)]);
        if (throwing) throw new Error("injected");
      };
      const r = await runHook("SessionStart", { ...w.io({ handle: spy, spawnBackground }), stdin: JSON.stringify(ssIn(source)) });
      assert.deepEqual(r, { stdout: "", exitCode: 0 }, label);
      assert.deepEqual(enqueued, ["usage"], `${label}: 試験の前提（後半も usage を返す）`);
      assert.deepEqual(seen, [["usage", "reported", "queued"]], label);
    }
  }
});

test("start-usage-after-failure: 後半の処理が投げても、SessionStart の usage は 1 回", async () => {
  const w = world();
  await issueOne(w);
  const boom: typeof handleDetailed = async () => { throw new Error("injected"); };
  assert.equal(await w.run("SessionStart", ssIn("resume"), { handle: boom }), "");
  assert.deepEqual(w.spawned, ["usage"]);
});

test("start-backup-conditions: 道具があるときだけ SessionStart ごとに backup を 1 回。無効の指定・道具なしは 0 回。起動の失敗は互いに影響せず、ほかのイベントでは起こさない", async () => {
  for (const source of SOURCES) {
    const w = world();
    putBackupScript(w);
    await w.run("SessionStart", ssIn(source));
    assert.deepEqual(w.spawned, ["backup", "usage"], source);
  }
  // 道具がリンクなら先を見る（bash の -f と同じ）
  for (const [name, target, want] of [["リンク", true, ["backup", "usage"]], ["リンク切れ", false, ["usage"]]] as const) {
    const w = world();
    mkdirSync(join(w.gd, "hooks"), { recursive: true });
    const real = join(w.dir, "real-backup.py");
    if (target) writeFileSync(real, "# synthetic\n");
    symlinkSync(real, join(w.gd, "hooks", "memory-backup.py"));
    await w.run("SessionStart", ssIn("startup"));
    assert.deepEqual(w.spawned, want, name);
  }
  const off: [string, (w: World) => void][] = [
    ["ISAC_SKIP_BACKUP=1", (w) => { putBackupScript(w); w.env.ISAC_SKIP_BACKUP = "1"; }],
    ["memory_backup_enabled: false", (w) => { putBackupScript(w); writeFileSync(join(w.gd, "config.yaml"), "memory_backup_enabled: false\n"); }],
    ["道具なし", () => {}],
    ["道具がディレクトリ", (w) => { mkdirSync(join(w.gd, "hooks", "memory-backup.py"), { recursive: true }); }],
  ];
  for (const [name, set] of off) {
    const w = world();
    set(w);
    await w.run("SessionStart", ssIn("startup"));
    assert.deepEqual(w.spawned, ["usage"], name);
  }
  // 起動の失敗は互いに影響しない
  for (const failing of ["usage", "backup"]) {
    const w = world();
    putBackupScript(w);
    const calls: string[] = [];
    const spawnBackground = (kind: string): void => {
      calls.push(kind);
      if (kind === failing) throw new Error("injected");
    };
    assert.equal(await w.run("SessionStart", ssIn("startup"), { spawnBackground }), "");
    assert.deepEqual(calls, ["backup", "usage"], `${failing} が失敗`);
  }
  // 本人のキャッシュや起点・鍵に関係しない
  const held = world();
  putBackupScript(held);
  const l = hold(lockFile(held.paths, "route", RIDX));
  try { await held.run("SessionStart", ssIn("startup")); } finally { l.release(); }
  assert.deepEqual(held.spawned, ["backup", "usage"]);
  const other = world();
  putBackupScript(other);
  const a = await issueOne(other);
  markReported(other, a);
  await other.run("UserPromptSubmit", ups("次"));
  await other.run("Stop", stopIn());
  assert.ok(!other.spawned.includes("backup"), other.spawned.join(","));
});

test("start-skip-none: ワーカー内・設定の誤り・マスクなしは、backup も usage も 0 回", async () => {
  const cases: [string, (w: World) => Partial<HookIo>][] = [
    ["ワーカー内", (w) => { w.env.ISAC_AUTO_SUMMARY_WORKER = "1"; return {}; }],
    ["設定の誤り", (w) => {
      unlinkSync(join(w.origin, ".isac.yaml"));
      symlinkSync(join(w.dir, "nowhere.yaml"), join(w.origin, ".isac.yaml"));
      return {};
    }],
    ["マスクなし", () => ({ mask: undefined })],
  ];
  for (const [name, set] of cases) {
    for (const source of SOURCES) {
      const w = world();
      putBackupScript(w);
      const over = set(w);
      await w.run("SessionStart", ssIn(source), over);
      assert.deepEqual(w.spawned, [], `${name} ${source}`);
    }
  }
});

test("start-lock-unsupported: 排他が使えない → backup 1 回、usage 0 回", async () => {
  const w = world({ noLockCache: true });
  putBackupScript(w);
  w.probeOk = false;
  assert.equal(await w.run("SessionStart", ssIn("startup")), "");
  assert.deepEqual(w.spawned, ["backup"]);
});

/** 前の発言で出した印に報告を書き、次の発言で確定する状態にする。 */
async function reportedTurn(w: World): Promise<string> {
  const mode = w.env.ISAC_CONTEXT_MODE;
  w.env.ISAC_CONTEXT_MODE = "index";
  // 案内を出せた印にする（shown が無いと送信役は送らないので、「送信役が送らない」を確かめられない）
  const r = await runHook("UserPromptSubmit", { ...w.io(), stdin: JSON.stringify(ups("作業 1")) });
  const turn = turnOf(r.stdout);
  assert.ok(turn !== null && r.afterWrite !== undefined, `前提: index の案内: ${r.stdout}`);
  await r.afterWrite();
  markReported(w, turn);
  assert.equal(sessionOf(w)!.turns[turn].shown, true, "前提: 案内を出せた印");
  w.env.ISAC_CONTEXT_MODE = mode;
  return turn;
}
const isContext = (q: StubRequest) => q.path.startsWith("/context/");

type AuthCase = {
  name: string; mode: "index" | "summary"; text: string; on: ((q: StubRequest) => StubAction | undefined) | null; over: Partial<HookIo>; log: string;
};
/** この発言の /context・互換 GET・状態表示が 401・403 になる組。 */
function authFailureCases(): AuthCase[] {
  const cases: AuthCase[] = [];
  for (const status of [401, 403]) {
    for (const mode of ["index", "summary"] as const) {
      cases.push({
        name: `/context ${status} ${mode}`, mode, text: "次", over: {}, log: "POST /context/demo",
        on: (q) => (isContext(q) ? json({ detail: "x" }, status) : undefined),
      });
    }
    cases.push({
      name: `互換 GET ${status}`, mode: "summary", text: "次", over: {}, log: "GET /context/demo",
      on: (q) => (isContext(q) ? json({ detail: "x" }, q.method === "POST" ? 405 : status) : undefined),
    });
  }
  for (const mode of ["index", "summary"] as const) {
    cases.push({ name: `状態表示 ${mode}`, mode, text: "isac status", on: null, over: { statusFile: join(STATUS, "auth.sh") }, log: "" });
  }
  return cases;
}
/** 401・403 の発言を流し、巡回だけの起動が 1 回記録されたことまで確かめる。 */
async function failAuth(w: World, c: AuthCase): Promise<void> {
  w.on = c.on;
  const n = w.stub.requests.length;
  assert.equal(await w.run("UserPromptSubmit", ups(c.text), c.over), "", c.name);
  if (c.log !== "") assert.ok(w.stub.log().slice(n).includes(c.log), `${c.name}: ${w.stub.log().slice(n).join(",")}`);
  else statusSpawns(w);
  assert.deepEqual(w.spawned, ["usage-sweep"], c.name);
}

test("context-auth-sweep-only: 前の報告を確定する発言で /context・互換 GET・状態表示が 401・403 → usage-sweep 1 回だけ、起きた送信役の HTTP は 0 回、印は queued", async () => {
  for (const c of authFailureCases()) {
    const w = world({ mode: c.mode });
    const turn = await reportedTurn(w);
    await failAuth(w, c);
    assert.deepEqual(turnState(w, turn), ["reported", "queued"], c.name);
    assert.equal(storeOf(w).read(w.t).state, "revoked", c.name);
    w.on = acceptUsage;
    const n = w.stub.requests.length;
    await runSpawnedDrain(w.spawned[0], w);
    assert.deepEqual(w.stub.log().slice(n), [], `${c.name}: 起きた送信役の HTTP は 0 回`);
    assert.deepEqual(turnState(w, turn), ["reported", "queued"], c.name);
  }
});

test("context-auth-then-success: 上の子が動き出す前に次の発言の /me と /context が成功して fresh に戻っても、先の子は HTTP 0 回。その後の通常の起動で届く", async () => {
  for (const c of authFailureCases()) {
    const w = world({ mode: c.mode });
    const turn = await reportedTurn(w);
    await failAuth(w, c);
    const [child] = w.spawned.splice(0);

    w.on = acceptUsage;
    let n = w.stub.requests.length;
    await w.run("UserPromptSubmit", ups("次の作業"));
    const log = w.stub.log().slice(n);
    assert.ok(log.includes("GET /me") && log.includes("POST /context/demo"), `${c.name}: ${log.join(",")}`);
    assert.equal(storeOf(w).read(w.t).state, "fresh", c.name);

    n = w.stub.requests.length;
    await runSpawnedDrain(child, w);
    assert.deepEqual(w.stub.log().slice(n), [], `${c.name}: 先の子は HTTP 0 回`);
    assert.deepEqual(turnState(w, turn), ["reported", "queued"], c.name);

    w.spawned.length = 0;
    await w.run("SessionStart", ssIn("resume"));
    assert.deepEqual(w.spawned, ["usage"], c.name);
    await runSpawnedDrain(w.spawned[0], w);
    const sent = w.stub.requests.slice(n).filter((q) => q.path === "/usage/report");
    assert.deepEqual(sent.map((q) => (q.body as { turns: { turn: string }[] }).turns.map((t) => t.turn)), [[turn]], c.name);
    assert.deepEqual(turnState(w, turn), ["reported", "sent"], c.name);
  }
});

test("context-auth-sweep-only-nothing-finalized: 確定して送信待ちに入った印が無ければ、/context の 401 でも起こさない", async () => {
  const w = world();
  w.on = (q) => (isContext(q) ? json({ detail: "x" }, 401) : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("最初の発言")), "");
  assert.deepEqual(w.spawned, []);
});

test("context-auth-sweep-only-me: /me の 401 では確定も起動も 0 回", async () => {
  const w = world();
  const turn = await reportedTurn(w);
  w.t += 300_000;   // /me で取り直す
  w.on = (q) => (q.path === "/me" ? json({ detail: "x" }, 401) : undefined);
  assert.equal(await w.run("UserPromptSubmit", ups("次")), "");
  assert.deepEqual(w.spawned, []);
  assert.equal(sessionOf(w)!.turns[turn].status, "open");
});

test("revoke-failed-no-spawn: /context と状態表示の 401 で世代の置換も削除もできなければ、usage も usage-sweep も 0 回", { skip: ROOT_SKIP }, async () => {
  const cases: [string, "index" | "summary", string, ((q: StubRequest) => StubAction | undefined) | null, Partial<HookIo>][] = [
    ["/context", "index", "次", (q) => (isContext(q) ? json({ detail: "x" }, 401) : undefined), {}],
    ["互換 GET", "summary", "次", (q) => (isContext(q) ? json({ detail: "x" }, q.method === "POST" ? 405 : 401) : undefined), {}],
    ["状態表示", "summary", "isac status", null, { statusFile: join(STATUS, "auth.sh") }],
    ["状態表示 index", "index", "isac status", null, { statusFile: join(STATUS, "auth.sh") }],
  ];
  for (const [name, mode, text, on, over] of cases) {
    const w = world({ mode });
    const turn = await reportedTurn(w);
    w.on = on;
    chmodSync(w.paths.root, 0o500);
    try {
      assert.equal(await w.run("UserPromptSubmit", ups(text), over), "", name);
    } finally {
      chmodSync(w.paths.root, 0o700);
    }
    if (name.startsWith("状態表示")) statusSpawns(w);
    assert.ok(w.diags.some((d) => d.reason === "REVOKE_FAILED"), `${name}: 試験の前提`);
    assert.deepEqual(turnState(w, turn), ["reported", "queued"], `${name}: 試験の前提（確定はしている）`);
    assert.deepEqual(w.spawned, [], name);
  }
});

test("非常停止の世代を status 子に渡し、交代後の認証エラーを捨てる", async () => {
  const w = world();
  await w.run("UserPromptSubmit", ups("発言"));
  const gen = storeOf(w).genNow();
  let active = true, received: string | undefined;
  const out = await w.run("UserPromptSubmit", ups("isac status"), {
    statusFile: "fake", allowed: Object.assign(() => active, { generation: "initial" }),
    runStatus: async (_, req) => {
      received = req.generation;
      active = false;
      return { outcome: "auth", output: "", pgid: null };
    },
  });
  assert.equal(received, "initial");
  assert.equal(out, "");
  assert.equal(storeOf(w).genNow(), gen);
});
