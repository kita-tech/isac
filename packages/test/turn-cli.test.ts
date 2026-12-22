import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { routeIndex } from "../runtime/src/turn/ids";
import { addRouteRef } from "../runtime/src/turn/marker";
// ターン付き CLI の試験用の入口（packages/cli/src/turn.ts。Phase 3C Task 11）。
// 印とセッションは本物の Hook（runHook）で発行し、ターン付きの操作は runTurnCli に標準入力で渡す。
// 一時の HOME と ISAC_GLOBAL_DIR、偽の Memory Service（fixtures/memory-stub.ts）、試験用のマスクだけを使い、本物のサービスには接続しない。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { nodeConfigFs, runHook, type HookIo } from "../adapters/claude/src/hook";
import { cacheFiles, identityStore, resolveIdentity, type IdentityStore } from "../adapters/claude/src/identity";
import type { ClaudeHookName } from "../adapters/claude/src/input";
import { lockSupportFile } from "../adapters/claude/src/probe";
import { TEST_TRIAL_SELECTION as TRIAL } from "./fixtures/trial-fixture";
import { parseTurnArgs, runTurnCli, type TurnCliResult } from "../cli/src/turn";
import { keyFingerprint, sessionRef } from "../runtime/src/turn/ids";
import type { SessionState } from "../runtime/src/turn/model";
import { fingerprintSalt, lockFile, statePaths, type StatePaths } from "../runtime/src/turn/store";
import type { V1Response } from "../runtime/src/types";
import { json, memoryStub, type StubAction, type StubRequest, type StubUser } from "./fixtures/memory-stub";
import { eachCase } from "./fixtures/cases";
import { rawServer, type BodyShape } from "./fixtures/raw-server";
import { checkResponse, operationCases, turnOperationCases } from "./schema-check";

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const ROOT_SKIP = IS_ROOT ? "root はファイルの権限を無視するので、書けなくする試験は意味を持たない（CI は root でない）" : false;

const T0 = Date.parse("2026-12-15T00:00:00Z");
const URL_ = "http://stub.test";
const KEY_A = "k-a-SYNTH";
const SID = "sess-1";
const AGENT = "claude-code";
const TURN = "abcd1234";
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
const M1 = { id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] };
const M2 = { id: "m2", headline: "鍵は端末の設定から読む", review_flag: null, scenes: ["design"] };
const row = (o: Record<string, unknown> = {}) => ({
  id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "接続先には利用者の設定を使う。",
  headline: "接続先は端末の設定から決める", revision: 2, review_flag: "needs_review", deprecated: false,
  provisional: false, session_id: null, access_count: 3, ...o,
});
const FIND_PATH = "/context/demo/find";

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) {
    const fix = (p: string) => {
      try { chmodSync(p, 0o700); } catch { return; }
      try { for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) fix(join(p, e.name)); } catch { /* 読めない */ }
    };
    fix(d);
    rmSync(d, { recursive: true, force: true });
  }
});

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("待ちきれない");
    await sleep(2);
  }
}
function hold(file: string): { release(): void } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}

type CliRun = TurnCliResult & { res: V1Response; http: string[] };
type World = {
  dir: string; gd: string; origin: string; paths: StatePaths; env: NodeJS.ProcessEnv;
  keys: Record<string, StubUser>;
  stub: ReturnType<typeof memoryStub>;
  on: ((req: StubRequest) => StubAction | undefined) | null;
  t: number;
  /** Hook の random8 が順に返す印 */
  ids: string[];
  ref: string;
  hook(name: ClaudeHookName, input: unknown): Promise<string>;
  /** 標準入力に req を渡して runTurnCli を呼ぶ。args を省けば --json --session <ref> --agent claude-code */
  cli(req: unknown, o?: { args?: string[]; cwd?: string; stdin?: string; fetch?: typeof fetch; mask?: (s: string) => Promise<string> }): Promise<CliRun>;
};

function world(): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-turn-cli-")));
  dirs.push(dir);
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  const st = statSync(paths.locks);
  writeFileSync(lockSupportFile(paths), JSON.stringify({ realpath: realpathSync(paths.locks), dev: st.dev, ok: true, at: new Date(T0).toISOString() }));
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: "index", ISAC_V1_TURN_CLI: "1",
    MEMORY_SERVICE_URL: URL_, ISAC_MEMORY_API_KEY: KEY_A, PATH: process.env.PATH,
  };
  const keys: Record<string, StubUser> = { [KEY_A]: { userId: "u1", teamId: "t1", shared: false } };
  let n = 0;
  const w: World = {
    dir, gd, origin, paths, env, keys, on: null, t: T0, ids: [],
    stub: memoryStub({ keys, on: (req) => w.on?.(req) }),
    ref: sessionRef({ url: URL_, principal: "user:u1", projectId: "demo", agent: AGENT, sessionId: SID }),
    async hook(name, input) {
      const io: HookIo = {
        stdin: JSON.stringify(input), env: w.env, fs: nodeConfigFs, originFs: nodeOriginFs,
        now: () => w.t, clock: Date.now, fetch: w.stub.fetch, mask: async (s) => s,
        random8: () => w.ids.shift() ?? (0xa0000000 + ++n).toString(16),
        trial: () => TRIAL, stopRegistered: () => true, entryPresent: () => true,
        entry: { kind: "path" }, statusFile: null, gitEmail: async () => null,
        probe: async () => ({ ok: true }), spawnBackground: () => {}, diag: () => {},
      };
      const r = await runHook(name, io);
      assert.equal(r.exitCode, 0);
      // 本物の入口と同じく、標準出力に書けた後に afterWrite を呼ぶ
      if (r.stdout !== "") await r.afterWrite?.();
      return r.stdout;
    },
    async cli(req, o = {}) {
      const before = w.stub.requests.length;
      const text = o.stdin ?? JSON.stringify(req);
      const r = await runTurnCli(o.args ?? ["--json", "--session", w.ref, "--agent", AGENT], {
        stdin: Readable.from([Buffer.from(text, "utf8")]), env: w.env, cwd: o.cwd ?? w.origin,
        mask: o.mask ?? (async (s) => s), fetch: o.fetch ?? w.stub.fetch, now: () => w.t,
      });
      const http = w.stub.requests.slice(before).map((q) => `${q.method} ${q.path}`);
      assert.ok(r.stdout.endsWith("\n") && r.stdout.indexOf("\n") === r.stdout.length - 1, `標準出力は 1 行: ${JSON.stringify(r.stdout)}`);
      const res = JSON.parse(r.stdout) as V1Response;
      assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
      return { ...r, res, http };
    },
  };
  return w;
}

const ups = (prompt: string) => ({ session_id: SID, prompt, permission_mode: "acceptEdits" });
const stopIn = () => ({ session_id: SID, stop_hook_active: false, permission_mode: "acceptEdits" });
const FIND = (o: Record<string, unknown> = {}) => ({ v: 1, op: "find", input: { scenes: ["design"], query: "記憶の取得を共通化する", turn: TURN, ...o } });
const READ = (turn = TURN) => ({ v: 1, op: "read", input: { id: "m1", turn } });
const REPORT = (use: string[] = ["m1"]) => ({ v: 1, op: "report", input: { turn: TURN, use, skip: [], unread: "rest" } });

/** 人の発言で印を 1 つ発行する（random8 が turn を返す）。 */
async function issue(w: World, turn = TURN, prompt = "作業"): Promise<void> {
  w.ids.push(turn);
  const out = await w.hook("UserPromptSubmit", ups(prompt));
  assert.equal(TURN_RE.exec(out)?.[1], turn, `印が出る: ${out}`);
}
/** find の応答（scene・extra）を決める。 */
function findReturns(w: World, scene: unknown[], extra: unknown[] = []): void {
  const prev = w.on;
  w.on = (q) => (q.path === FIND_PATH ? json({ scene, extra }) : prev?.(q));
}
const errOf = (r: CliRun) => {
  assert.equal(r.res.ok, false, JSON.stringify(r.res));
  return (r.res as Extract<V1Response, { ok: false }>).error;
};
const dataOf = (r: CliRun): any => {
  assert.equal(r.res.ok, true, JSON.stringify(r.res));
  return (r.res as any).data;
};
const sessionFile = (w: World) => join(w.paths.sessions, `${w.ref}.json`);
const sessionOf = (w: World) => JSON.parse(readFileSync(sessionFile(w), "utf8")) as SessionState;
function storeOf(w: World): IdentityStore {
  return identityStore(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), KEY_A), projectId: "demo" });
}
const files = (w: World) => cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), KEY_A), projectId: "demo" });
const readOr = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return null; } };
/** 別の処理の 401 の後に、同じ本人・同じ所属を /me で取り直して保存する（世代が進む）。 */
async function reacquire(w: World): Promise<void> {
  const s = storeOf(w);
  assert.equal(await s.revoke(), "revoked");
  const r = await resolveIdentity(s, { baseUrl: URL_, apiKey: KEY_A }, {
    now: () => w.t, clock: Date.now, deadline: Date.now() + 2000, fetch: w.stub.fetch, force: true,
  });
  assert.equal(r.kind, "ok");
}

// ---- 状態の前提（本物の Hook と CLI で作る） ----
type Kind = "open" | "seenM1M2" | "shownM1" | "reportedM1" | "closed";
async function reach(w: World, kind: Kind): Promise<void> {
  if (kind === "seenM1M2") {
    await issue(w, "aaaa0001", "前の作業");
    const saved = w.on;
    findReturns(w, [M1, M2]);
    const r = await w.cli(FIND({ turn: "aaaa0001" }));
    assert.equal(dataOf(r).scene.length, 2);
    await r.afterWrite!();
    w.on = saved;
    await issue(w, TURN);
    assert.deepEqual(sessionOf(w).seen, ["m1", "m2"]);
    return;
  }
  await issue(w);
  if (kind === "open") return;
  const saved = w.on;
  findReturns(w, [M1]);
  const r = await w.cli(FIND());
  assert.deepEqual(dataOf(r).scene, [M1]);
  await r.afterWrite!();
  w.on = saved;
  if (kind === "shownM1") return;
  assert.deepEqual(dataOf(await w.cli(REPORT())), { turn: TURN, recorded: true });
  if (kind === "reportedM1") return;
  assert.equal(await w.hook("Stop", stopIn()), "", "報告済みなので止めない");
  assert.equal(sessionOf(w).turns[TURN].status, "reported");
}

// ---- turn-cli-contract（Ruling S11: 20 件を runTurnCli、none-no-session は単発の runCli = cli.test） ----
const timeout = (): never => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
type Case = { state: Kind; on?: (q: StubRequest) => StubAction | undefined; holdLock?: boolean; http: string[] };
const findOne = (q: StubRequest) => (q.path === FIND_PATH ? json({ scene: [M1], extra: [] }) : undefined);
const findEmpty = (q: StubRequest) => (q.path === FIND_PATH ? json({ scene: [], extra: [] }) : undefined);
const findTimeout = (q: StubRequest) => (q.path === FIND_PATH ? timeout() : undefined);
const readRow = (o: Record<string, unknown>) => (q: StubRequest) => (q.path === "/memory/m1" ? json(row(o)) : undefined);
const POST_FIND = [`POST ${FIND_PATH}`];
const CASES: Record<string, Case> = {
  "none-before-find": { state: "open", http: [] },
  "none-after-find": { state: "shownM1", http: [] },
  "none-after-report": { state: "reportedM1", http: [] },
  "none-closed": { state: "closed", http: [] },
  "none-bad-turn": { state: "open", http: [] },
  "none-no-input": { state: "open", http: [] },
  "none-extra-key": { state: "open", http: [] },
  "turn-find-hit": { state: "open", on: findOne, http: POST_FIND },
  "turn-find-seen": { state: "seenM1M2", on: (q) => (q.path === FIND_PATH ? json({ scene: [M1, M2], extra: [M1] }) : undefined), http: POST_FIND },
  "turn-find-empty": { state: "open", on: findEmpty, http: POST_FIND },
  "turn-find-empty-after-hit": { state: "reportedM1", on: findEmpty, http: POST_FIND },
  "turn-read-own-provisional": { state: "open", on: readRow({ provisional: true, session_id: SID }), http: ["GET /memory/m1"] },
  "turn-read-other-provisional": { state: "open", on: readRow({ provisional: true, session_id: "sess-2" }), http: ["GET /memory/m1"] },
  "turn-find-no-turn": { state: "open", http: [] },
  "turn-find-closed": { state: "closed", on: findOne, http: [] },
  "turn-find-locked": { state: "open", on: findOne, holdLock: true, http: [] },
  "turn-save": { state: "open", http: [] },
  "turn-find-timeout-first": { state: "open", on: findTimeout, http: POST_FIND },
  "turn-find-timeout-pending": { state: "shownM1", on: findTimeout, http: POST_FIND },
  "turn-find-timeout-reported": { state: "reportedM1", on: findTimeout, http: POST_FIND },
  "report-local": { state: "shownM1", http: [] },
  "report-overlap": { state: "shownM1", http: [] },
  "report-closed": { state: "closed", http: [] },
};
const REPORT_CASES = ["report-local", "report-overlap", "report-closed"];
const contractCases = [
  ...turnOperationCases.filter((c) => c.name !== "none-no-session"),
  ...operationCases.filter((c) => REPORT_CASES.includes(c.name)),
];

test("turn-cli-contract: runTurnCli で流すのは 20 + 3 件で、どれにも前提がある", () => {
  assert.equal(turnOperationCases.length, 21);
  assert.equal(contractCases.length, 23);
  for (const c of contractCases) assert.ok(CASES[c.name], c.name);
});

for (const c of contractCases) {
  test(`turn-cli-contract: ${c.name}`, async () => {
    const k = CASES[c.name];
    const w = world();
    await reach(w, k.state);
    w.on = k.on ?? null;
    const before = readFileSync(sessionFile(w), "utf8");
    const h = k.holdLock ? hold(lockFile(w.paths, "session", w.ref)) : null;
    let r: CliRun;
    try {
      r = await w.cli(c.request);
    } finally { h?.release(); }
    const got = r.res;
    assert.equal(got.ok, c.response.ok, `${c.name}: ${JSON.stringify(got)}`);
    if (got.ok) {
      assert.equal(got.op, c.response.op);
      assert.deepStrictEqual(got.data, c.response.data, c.name);
    } else {
      const e = got.error as Record<string, unknown>;
      for (const key of ["code", "reason", "retryable", "report_required", "message"]) assert.equal(e[key], c.response.error[key], `${c.name}: ${key}`);
    }
    assert.equal(r.exitCode, c.exit, c.name);
    assert.deepEqual(r.http, k.http, `${c.name}: HTTP`);
    if (!got.ok && (c.response.error.code === "CONFLICT" || c.exit === 2 || c.exit === 3)) {
      assert.equal(readFileSync(sessionFile(w), "utf8"), before, "失敗で状態を変えない");
    }
  });
}

// ---- 引数 ----
test("turn-cli-args: --json なし・--session の重複・形式違い・値の欠落は INVALID_INPUT（終了 2）、HTTP 0 回", async () => {
  const w = world();
  await issue(w);
  const ref = w.ref;
  const bad: string[][] = [
    ["--session", ref],
    ["--json", "--session", ref, "--session", ref],
    ["--json", "--session", ref, `--session=${ref}`],
    ["--json", `--session=${ref}`, `--session=${ref}`],
    ["--json", "--session", ref.slice(1)],
    ["--json", "--session", ref.toUpperCase()],
    ["--json", "--session", ref + "a"],
    ["--json", "--session"],
    ["--json", "--session="],
    ["--json"],
    ["--json", "--session", ref, "--agent"],
    ["--json", "--session", ref, "--agent", "gemini"],
    ["--json", "--session", ref, "--agent", "codex", "--agent", "codex"],
    ["--json", "--json", "--session", ref],
    ["--json", "--session", ref, "--verbose"],
  ];
  for (const args of bad) {
    const r = await w.cli(FIND(), { args });
    assert.equal(errOf(r).code, "INVALID_INPUT", JSON.stringify(args));
    assert.equal(r.exitCode, 2, JSON.stringify(args));
    assert.deepEqual(r.http, [], JSON.stringify(args));
    assert.throws(() => parseTurnArgs(args), (e: any) => e.code === "INVALID_INPUT", JSON.stringify(args));
  }
  assert.deepEqual(parseTurnArgs(["--json", "--session", ref]), { session: ref, agent: null });
  assert.deepEqual(parseTurnArgs([`--session=${ref}`, "--json", "--agent=codex"]), { session: ref, agent: "codex" });
  assert.deepEqual(parseTurnArgs(["--agent", "cli", "--json", "--session", ref]), { session: ref, agent: "cli" });
});

// ---- 解決の誤り（食い違い 5） ----
test("turn-cli-resolve-errors: 無い参照・起点の無いセッション・判定のキャッシュが無い → CONFIG（終了 2）、HTTP 0 回", async () => {
  const w = world();
  await issue(w);
  findReturns(w, [M1]);
  const missing = await w.cli(FIND(), { args: ["--json", "--session", "f".repeat(64)] });
  assert.deepEqual(errOf(missing), { code: "CONFIG", message: "参照のセッションが見つかりません", retryable: false });
  assert.equal(missing.exitCode, 2);
  assert.deepEqual(missing.http, []);

  // 判定のキャッシュが無い・合わない
  const lsf = lockSupportFile(w.paths);
  const cache = readFileSync(lsf, "utf8");
  unlinkSync(lsf);
  const noLock = await w.cli(FIND());
  assert.deepEqual(errOf(noLock), { code: "CONFIG", message: "排他を確かめられていません", retryable: false });
  assert.equal(noLock.exitCode, 2);
  assert.deepEqual(noLock.http, []);
  writeFileSync(lsf, JSON.stringify({ ...JSON.parse(cache), ok: false }));
  assert.equal(errOf(await w.cli(FIND())).code, "CONFIG", "前回 ok:false");
  writeFileSync(lsf, JSON.stringify({ ...JSON.parse(cache), dev: -1 }));
  assert.equal(errOf(await w.cli(FIND())).code, "CONFIG", "st_dev が違う");
  writeFileSync(lsf, cache);
  assert.equal(existsSync(lsf), true);
  assert.equal(readFileSync(lsf, "utf8"), cache, "判定しない（キャッシュを書き換えない）");

  // 起点の無いセッション（3B の形）
  const s = sessionOf(w);
  delete s.origin;
  writeFileSync(sessionFile(w), JSON.stringify(s));
  const noOrigin = await w.cli(FIND());
  assert.equal(errOf(noOrigin).code, "CONFIG");
  assert.equal(noOrigin.exitCode, 2);
  assert.deepEqual(noOrigin.http, []);
});

test("turn-cli-resolve-errors: 読めない新しい形式のセッションは CONFIG で、鍵の判定の有無を問わず動かさない（HTTP 0 回）", async () => {
  const w = world();
  await issue(w);
  const body = JSON.stringify({ v: 2 });
  writeFileSync(sessionFile(w), body);
  const check = async (label: string) => {
    const r = await w.cli(FIND());
    assert.equal(errOf(r).code, "CONFIG", label);
    assert.match(errOf(r).message, /新しい版の形式/, label);
    assert.equal(r.exitCode, 2, label);
    assert.deepEqual(r.http, [], label);
    assert.equal(readFileSync(sessionFile(w), "utf8"), body, label);
    assert.equal(existsSync(w.paths.quarantine), false, label);
  };
  await check("鍵の判定のキャッシュあり");
  unlinkSync(lockSupportFile(w.paths));
  await check("鍵の判定のキャッシュなし");
});

test("turn-cli-resolve-errors: 読めるセッションでも経路か予約が新しい形式なら、セッションの鍵が混んでいても CONFIG（CONFLICT にしない）で何も動かさない（HTTP 0 回）", async () => {
  for (const kind of ["route", "principal"] as const) {
    const w = world();
    await issue(w);
    const dir = kind === "route" ? w.paths.routes : w.paths.principals;
    const [name, ...rest] = readdirSync(dir).filter((f) => f.endsWith(".json"));
    assert.ok(name !== undefined && rest.length === 0, `${kind}: 試験の前提（状態が 1 つ）`);
    const file = join(dir, name);
    const body = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), v: 2 });
    writeFileSync(file, body);
    const session = readFileSync(sessionFile(w), "utf8");
    const held = hold(lockFile(w.paths, "session", w.ref));
    try {
      for (const req of [FIND(), READ(), REPORT(), NONE]) {
        const label = `${kind}/${req.op}`;
        const r = await w.cli(req);
        assert.equal(errOf(r).code, "CONFIG", label);
        assert.match(errOf(r).message, /新しい版の形式/, label);
        assert.equal(r.exitCode, 2, label);
        assert.deepEqual(r.http, [], label);
      }
    } finally {
      held.release();
    }
    assert.equal(readFileSync(file, "utf8"), body, kind);
    assert.equal(readFileSync(sessionFile(w), "utf8"), session, kind);
    assert.equal(existsSync(w.paths.quarantine), false, kind);
  }
});

test("turn-cli-resolve-errors: 壊れたセッション → INTERNAL（排他の中の readSession が隔離）。peekSession の段階ではファイルを動かさない", async () => {
  const body = "{";
  const w = world();
  await issue(w);
  writeFileSync(sessionFile(w), body);
  // 判定のキャッシュが無いと排他に入らないので、壊れたファイルはそのまま
  const lsf = lockSupportFile(w.paths);
  const cache = readFileSync(lsf, "utf8");
  unlinkSync(lsf);
  assert.equal(errOf(await w.cli(FIND())).code, "CONFIG");
  assert.equal(readFileSync(sessionFile(w), "utf8"), body, "peek の段階では動かさない");
  writeFileSync(lsf, cache);
  const r = await w.cli(FIND());
  assert.deepEqual(errOf(r), { code: "INTERNAL", message: "印の状態を読めませんでした", retryable: false });
  assert.equal(r.exitCode, 5);
  assert.deepEqual(r.http, []);
  assert.equal(existsSync(sessionFile(w)), false, "排他の中で隔離した");
  assert.equal(readdirSync(w.paths.quarantine).length, 1);
});

// ---- 起点 ----
test("turn-cli-origin: 起点の下のサブディレクトリは通り、そこの .isac.yaml ではなく起点の設定を使う。起点の外は DENIED（HTTP 0 回）", async () => {
  const w = world();
  await issue(w);
  const sub = join(w.origin, "sub", "deeper");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(w.origin, "sub", ".isac.yaml"), "project_id: other\n");
  findReturns(w, [M1]);
  const r = await w.cli(FIND(), { cwd: sub });
  assert.deepEqual(dataOf(r).scene, [M1]);
  assert.deepEqual(r.http, [`POST ${FIND_PATH}`], "起点の project で送る");

  const outside = join(w.dir, "elsewhere");
  mkdirSync(outside);
  writeFileSync(join(outside, ".isac.yaml"), "project_id: demo\n");
  const before = readFileSync(sessionFile(w), "utf8");
  for (const cwd of [outside, w.dir, `${w.origin}-twin`]) {
    mkdirSync(cwd, { recursive: true });
    const d = await w.cli(FIND(), { cwd });
    assert.equal(errOf(d).code, "DENIED", cwd);
    assert.equal(d.exitCode, 3);
    assert.deepEqual(d.http, []);
  }
  assert.equal(readFileSync(sessionFile(w), "utf8"), before);
});

// ---- agent ----
test("turn-cli-agent: --agent codex・cli は DENIED（HTTP 0 回）、省略は claude-code として通る", async () => {
  const w = world();
  await issue(w);
  findReturns(w, [M1]);
  for (const a of ["codex", "cli"]) {
    const r = await w.cli(FIND(), { args: ["--json", "--session", w.ref, "--agent", a] });
    assert.equal(errOf(r).code, "DENIED", a);
    assert.equal(r.exitCode, 3);
    assert.deepEqual(r.http, []);
  }
  const ok = await w.cli(FIND(), { args: ["--json", `--session=${w.ref}`] });
  assert.deepEqual(dataOf(ok).scene, [M1]);
});

// ---- 本人 ----
test("turn-cli-identity: 期限切れのキャッシュの本人が保存と違えば report は DENIED・HTTP 0 回。find は /me を呼び、違えば DENIED", async () => {
  const w = world();
  await reach(w, "shownM1");
  const s = storeOf(w);
  const before = s.read(w.t);
  assert.equal(await s.save({ principal: "user:u9", userId: "u9", teamId: "t1", sharedAdmin: false }, w.t, before.stamp), "saved");
  w.t += 300_000;
  assert.equal(s.read(w.t).state, "expired");
  const rep = await w.cli(REPORT());
  assert.equal(errOf(rep).code, "DENIED");
  assert.equal(rep.exitCode, 3);
  assert.deepEqual(rep.http, []);
  // /me も別人を返す
  w.keys[KEY_A] = { userId: "u9", teamId: "t1", shared: false };
  findReturns(w, [M1]);
  const f = await w.cli(FIND());
  assert.equal(errOf(f).code, "DENIED");
  assert.deepEqual(f.http, ["GET /me"], "本文は取らない");
});

test("turn-cli-identity: キャッシュが revoked なら report は受け、find は /me を呼んでから検索する", async () => {
  const w = world();
  await reach(w, "shownM1");
  assert.equal(await storeOf(w).revoke(), "revoked");
  assert.equal(storeOf(w).read(w.t).state, "revoked");
  const rep = await w.cli(REPORT());
  assert.deepEqual(dataOf(rep), { turn: TURN, recorded: true });
  assert.deepEqual(rep.http, []);
  findReturns(w, [M2]);
  const f = await w.cli(FIND());
  assert.deepEqual(dataOf(f).scene, [M2]);
  assert.deepEqual(f.http, ["GET /me", `POST ${FIND_PATH}`]);
});

test("find-identity-unavailable-exempts: キャッシュが期限切れでサービスが落ちている（/me がつながらない）find は、検索失敗と同じく UNAVAILABLE に report_required を付けて免除し、Stop は止めない", async () => {
  for (const kind of ["open", "shownM1"] as const) {
    const w = world();
    await reach(w, kind);
    w.t += 300_000;
    assert.equal(storeOf(w).read(w.t).state, "expired");
    // サービスが落ちている: どの要求も接続できない
    w.on = () => ({ kind: "connect-fail" });
    const f = await w.cli(FIND());
    const e = errOf(f);
    // 候補の無い印は免除（false）、見せた候補が残る印は報告が要る（true）。IF-01「検索失敗時」
    assert.deepEqual([e.code, e.retryable, e.report_required, f.exitCode], ["UNAVAILABLE", true, kind === "shownM1", 4], `${kind}: ${JSON.stringify(e)}`);
    assert.deepEqual(f.http, ["GET /me"], `${kind}: 検索の本体は送らない`);
    const t = sessionOf(w).turns[TURN];
    if (kind === "open") {
      assert.equal(t.status, "exempt", "検索失敗の免除を記録する");
      // 免除した印では、Stop は find を求めて止めない（HTTP 0 回・期限切れのキャッシュで照らす）
      assert.equal(await w.hook("Stop", stopIn()), "", "免除した印で止めない");
    } else {
      assert.notEqual(t.status, "exempt", "候補が残るので免除しない");
    }
  }
});

test("find-identity-unavailable-other-principal: 本人が分からない find の失敗でも、キャッシュ（期限切れ）の本人が保存と違えば DENIED で免除しない", async () => {
  const w = world();
  await reach(w, "open");
  const s = storeOf(w);
  assert.equal(await s.save({ principal: "user:u9", userId: "u9", teamId: "t1", sharedAdmin: false }, w.t, s.read(w.t).stamp), "saved");
  w.t += 300_000;
  w.on = () => ({ kind: "connect-fail" });
  const before = readFileSync(sessionFile(w), "utf8");
  const f = await w.cli(FIND());
  assert.equal(errOf(f).code, "DENIED");
  assert.equal(readFileSync(sessionFile(w), "utf8"), before, "状態を変えない");
});

test("legacy-route-dormant-without-cache: 結ばれた 3B の形の経路（originHash なし）で本人のキャッシュも無い会話は休止のまま（決めること 1・§9.3。自動の復旧を前提にしない）", async () => {
  const w = world();
  await reach(w, "open");
  // 3B の形の経路にする（sessionRef は結ばれたまま、originHash を外す）。本人のキャッシュも無い
  const [routeName] = readdirSync(w.paths.routes);
  const routeFile = join(w.paths.routes, routeName);
  const r = JSON.parse(readFileSync(routeFile, "utf8"));
  assert.equal(r.sessionRef, w.ref);
  delete r.originHash;
  writeFileSync(routeFile, JSON.stringify(r));
  for (const f of Object.values(files(w)).filter((f) => f.endsWith(".json"))) rmSync(f, { force: true });
  const routeBefore = readFileSync(routeFile, "utf8");
  const sessionBefore = readFileSync(sessionFile(w), "utf8");
  const before = w.stub.requests.length;
  for (let i = 0; i < 2; i++) {
    // 人の発言: 前半が起点を確かめられず終える（HTTP・表示 0 件。本人を取らないのでキャッシュも作られない）
    assert.equal(await w.hook("UserPromptSubmit", ups(`作業 ${i}`)), "");
    // Stop: 本人のキャッシュが無いので handle を呼ばない（補いもしない）
    assert.equal(await w.hook("Stop", stopIn()), "");
  }
  assert.equal(w.stub.requests.length, before, "HTTP 0 回");
  assert.equal(readFileSync(routeFile, "utf8"), routeBefore, "経路は変えない");
  assert.equal(readFileSync(sessionFile(w), "utf8"), sessionBefore, "セッションも変えない（古い印を止めも確定もしない）");
  assert.equal(storeOf(w).read(w.t).state, "absent", "キャッシュは作られない");
});

test("key-rotated-stop: 発言の途中で同じ本人・所属の鍵に替えた Stop は付け替えず、止めも確定もしない。次の人の発言で前の印を切り離し（Stop が来なかった発言と同じ）、発行で付け替えた後は新しい鍵での遅延の報告を受ける", async () => {
  const KEY_C = "k-c-SYNTH";
  const w = world();
  await reach(w, "shownM1");
  // 新しい鍵（同じ本人 u1・同じ所属 t1）のキャッシュがある（期限切れでも Stop は使える）
  w.keys[KEY_C] = { userId: "u1", teamId: "t1", shared: false };
  const storeC = identityStore(w.paths, { baseUrl: URL_, keyFingerprint: keyFingerprint(fingerprintSalt(w.paths), KEY_C), projectId: "demo" });
  const got = await resolveIdentity(storeC, { baseUrl: URL_, apiKey: KEY_C }, { now: () => w.t, clock: Date.now, deadline: Date.now() + 2000, fetch: w.stub.fetch });
  assert.equal(got.kind, "ok");
  w.env.ISAC_MEMORY_API_KEY = KEY_C;
  const before = readFileSync(sessionFile(w), "utf8");
  const http = w.stub.requests.length;
  // Stop: 照合値の鍵の指紋が保存と違うので、付け替えず、止めず、確定もしない（HTTP 0 回）
  assert.equal(await w.hook("Stop", stopIn()), "");
  assert.equal(w.stub.requests.length, http, "Stop は HTTP 0 回");
  assert.equal(readFileSync(sessionFile(w), "utf8"), before, "状態を変えない");
  // 新しい鍵では、付け替えの前の印に報告できない（指紋の不一致。止めても報告させられない）
  assert.equal(errOf(await w.cli(REPORT())).code, "DENIED");
  // 次の人の発言: 区切りで前の印を切り離し（未報告なので開いたまま。Stop が来なかった発言と同じく、遅延の報告か 24 時間の巡回で確定する）、
  // 発行で鍵の指紋を付け替える
  w.ids.push("bbbb0002");
  assert.equal(TURN_RE.exec(await w.hook("UserPromptSubmit", ups("次の作業")))?.[1], "bbbb0002");
  const s = sessionOf(w);
  assert.deepEqual([s.latest, s.turns[TURN].status], ["bbbb0002", "open"], "前の印は切り離されて最新でなくなる");
  assert.equal(s.binding.keyFingerprint, keyFingerprint(fingerprintSalt(w.paths), KEY_C), "発行で付け替える");
  assert.deepEqual(s.seen, ["m1"], "鍵だけの交換では表示の履歴を保つ");
  // 付け替えた後は、新しい鍵での前の印への遅延の報告を受ける（決めること 2）
  assert.deepEqual(dataOf(await w.cli(REPORT())), { turn: TURN, recorded: true });
});

test("route-unreadable-boundary: 経路のファイルを読めない（EACCES）間の人の発言は、起点を確かめられないので経路もセッションも変えない（HTTP 0 回）。前の印は開いたまま残り、読めるように戻った直後の Stop も前の印で止めずに確定する（発言の世代が進むため）", { skip: ROOT_SKIP }, async () => {
  const w = world();
  await reach(w, "shownM1");
  const [routeName] = readdirSync(w.paths.routes);
  const routeFile = join(w.paths.routes, routeName);
  const sessionBefore = readFileSync(sessionFile(w), "utf8");
  const http = w.stub.requests.length;
  chmodSync(routeFile, 0o000);
  let stopWhileUnreadable: string;
  try {
    assert.equal(await w.hook("UserPromptSubmit", ups("次の作業")), "", "印も案内も出さない");
    stopWhileUnreadable = await w.hook("Stop", stopIn());
  } finally { chmodSync(routeFile, 0o600); }
  assert.equal(stopWhileUnreadable, "", "読めない間の Stop は何もしない");
  assert.equal(w.stub.requests.length, http, "HTTP 0 回");
  assert.equal(readFileSync(sessionFile(w), "utf8"), sessionBefore, "セッションを変えない（前の印は latest・open のまま）");
  assert.equal(sessionOf(w).latest, TURN);
  // 経路で区切れなかった発言でも、発言の世代は経路の外に記録する（Phase 3F）。戻った後の Stop は前の印で止めず、missing で確定する
  assert.equal(await w.hook("Stop", stopIn()), "");
  assert.deepEqual([sessionOf(w).turns[TURN].blocked, sessionOf(w).turns[TURN].status, sessionOf(w).latest], [false, "missing", null]);
  // 読めるように戻った後の人の発言は、通常どおり新しい印を出す
  w.ids.push("bbbb0002");
  assert.equal(TURN_RE.exec(await w.hook("UserPromptSubmit", ups("その次の作業")))?.[1], "bbbb0002");
  const s = sessionOf(w);
  assert.deepEqual([s.latest, s.turns[TURN].status], ["bbbb0002", "missing"]);
});

// ---- 401 / 403 ----
/** fn の間の無効化（世代のファイルの置換）の回数を数える。 */
async function countRevokes<T>(w: World, fn: () => Promise<T>): Promise<{ revokes: number; value: T }> {
  const genFile = files(w).gen;
  let revokes = 0;
  const origRename = fs.renameSync;
  (fs as { renameSync: unknown }).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === genFile) revokes++;
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const value = await fn();
    return { revokes, value };
  } finally {
    (fs as { renameSync: unknown }).renameSync = origRename;
    syncBuiltinESMExports();
  }
}

test("turn-cli-auth-codes: /me・find・read の 401 は AUTH、403 は DENIED（終了 3）。どれもキャッシュは revoked", async () => {
  type Where = "me" | "find" | "read";
  for (const where of ["me", "find", "read"] as Where[]) {
    for (const status of [401, 403]) {
      const w = world();
      await reach(w, "open");
      if (where === "me") w.t += 300_000;   // 期限切れ → /me
      const path = where === "me" ? "/me" : where === "find" ? FIND_PATH : "/memory/m1";
      w.on = (q) => (q.path === path ? json({ detail: "x" }, status) : q.path === FIND_PATH ? json({ scene: [M1], extra: [] }) : undefined);
      const before = readFileSync(sessionFile(w), "utf8");
      // 無効化は turnops の 1 回だけで、/me の側（Client）では無効化しない
      const { revokes, value: r } = await countRevokes(w, () => w.cli(where === "read" ? READ() : FIND()));
      assert.equal(revokes, 1, `${where} ${status}: 無効化はちょうど 1 回`);
      const e = errOf(r);
      assert.deepEqual(e, status === 401
        ? { code: "AUTH", message: "authentication failed (401)", retryable: false }
        : { code: "DENIED", message: "access denied (403)", retryable: false }, `${where} ${status}`);
      assert.equal(r.exitCode, 3);
      assert.equal(storeOf(w).read(w.t).state, "revoked", `${where} ${status}: 無効にする`);
      assert.equal(readFileSync(sessionFile(w), "utf8"), before);
    }
  }
});

test("turn-cli-auth-by-header: 本物の送り口で、/me・find・read の 401 は AUTH、403 は DENIED。本文が完了・途中で切れる・届かないで同じ結果、無効化はちょうど 1 回、印は変わらない", async () => {
  for (const op of ["find", "read"] as const) {
    const body = op === "find" ? `POST ${FIND_PATH}` : "GET /memory/m1";
    for (const match of ["GET /me", body]) {
      for (const status of [401, 403]) {
        for (const shape of ["complete", "truncated", "no-body"] as BodyShape[]) {
          const label = `${op} ${match} ${status} ${shape}`;
          const w = world();
          await reach(w, "open");
          if (match === "GET /me") w.t += 300_000;   // 期限切れ → /me
          const before = readFileSync(sessionFile(w), "utf8");
          const srv = await rawServer(status, shape);
          try {
            const log: string[] = [];
            const t0 = Date.now();
            const { revokes, value: r } = await countRevokes(w, () =>
              w.cli(op === "read" ? READ() : FIND(), { fetch: srv.route(match, w.stub.fetch, log) }));
            const spent = Date.now() - t0;
            assert.deepEqual(errOf(r), status === 401
              ? { code: "AUTH", message: "authentication failed (401)", retryable: false }
              : { code: "DENIED", message: "access denied (403)", retryable: false }, label);
            assert.deepEqual([r.exitCode, revokes], [3, 1], `${label}: 終了値・無効化の回数`);
            assert.deepEqual(log, [match], `${label}: 後の通信なし`);
            assert.ok(spent < 1000, `${label}: 本文を待たない（${spent} ms）`);
            assert.equal(storeOf(w).read(w.t).state, "revoked", label);
            assert.equal(readFileSync(sessionFile(w), "utf8"), before, `${label}: 免除も残さない`);
          } finally {
            await srv.close();
          }
        }
      }
    }
  }
});

test("turn-cli-error-by-header: 本物の送り口で、/me・find・read の 400・404・405・429・500・503 は、本文が途中で切れる・届かないときも、完了したときと同じコード・文・状態になる。無効化なし", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  const codes: Record<number, [find: string, read: string]> = {
    400: ["INVALID_INPUT", "INVALID_INPUT"], 404: ["UNSUPPORTED", "NOT_FOUND"], 405: ["INVALID_INPUT", "INVALID_INPUT"],
    429: ["RATE_LIMITED", "RATE_LIMITED"], 500: ["UNAVAILABLE", "UNAVAILABLE"], 503: ["UNAVAILABLE", "UNAVAILABLE"],
  };
  for (const op of ["find", "read"] as const) {
    const body = op === "find" ? `POST ${FIND_PATH}` : "GET /memory/m1";
    for (const match of ["GET /me", body]) {
      for (const status of Object.keys(codes).map(Number)) {
        const one = async (shape: BodyShape) => {
          const w = world();
          await reach(w, "open");
          if (match === "GET /me") w.t += 300_000;
          const srv = await rawServer(status, shape);
          try {
            const log: string[] = [];
            const t0 = Date.now();
            const { revokes, value: r } = await countRevokes(w, () =>
              w.cli(op === "read" ? READ() : FIND(), { fetch: srv.route(match, w.stub.fetch, log) }));
            const spent = Date.now() - t0;
            assert.ok(spent < 1000, `本文を待たない（${spent} ms）`);
            return { error: errOf(r), exit: r.exitCode, revokes, log, status: sessionOf(w).turns[TURN].status };
          } finally {
            await srv.close();
          }
        };
        const code = match === "GET /me" ? "UNAVAILABLE" : codes[status][op === "find" ? 0 : 1];
        const exempt = op === "find" && ["UNAVAILABLE", "RATE_LIMITED"].includes(code);
        for (const shape of ["complete", "truncated", "no-body"] as BodyShape[]) cases.push([`${op} ${match} ${status} ${shape}`, async () => {
          const got = await one(shape);
          assert.deepEqual([got.error.code, got.error.report_required, got.revokes, got.log, got.status],
            [code, exempt ? false : undefined, 0, [match], exempt ? "exempt" : "open"]);
          assert.deepEqual(got, await one("complete"), "本文が完了したときと同じ");
        }]);
      }
    }
  }
  await eachCase(cases);
});

test("turn-cli-auth-codes: ローカルの照合の DENIED（agent・起点の外・別人の report）ではキャッシュは変わらない", async () => {
  const w = world();
  await reach(w, "shownM1");
  const f = files(w);
  const gen0 = readFileSync(f.gen, "utf8");
  const body0 = readFileSync(f.body, "utf8");
  assert.equal(errOf(await w.cli(FIND(), { args: ["--json", "--session", w.ref, "--agent", "codex"] })).code, "DENIED");
  const out = join(w.dir, "out");
  mkdirSync(out);
  assert.equal(errOf(await w.cli(FIND(), { cwd: out })).code, "DENIED");
  // 照合値の不一致（鍵が別）は loadVerified の DENIED。本人の確認の前なので HTTP 0 回
  w.env.ISAC_MEMORY_API_KEY = "k-other-SYNTH";
  const other = await w.cli(FIND());
  assert.equal(errOf(other).code, "DENIED");
  assert.deepEqual(other.http, []);
  w.env.ISAC_MEMORY_API_KEY = KEY_A;
  assert.equal(readFileSync(f.gen, "utf8"), gen0);
  assert.equal(readFileSync(f.body, "utf8"), body0);
  assert.equal(storeOf(w).read(w.t).state, "fresh");
});

test("revoke-failed-cli: 世代の置換も削除もできないとき、find の本体・/me の 401 は AUTH、403 は DENIED の JSON で本文なし", { skip: ROOT_SKIP }, async () => {
  for (const where of ["find", "me"] as const) {
    for (const status of [401, 403]) {
      const w = world();
      await reach(w, "open");
      if (where === "me") w.t += 300_000;
      const f = files(w);
      const gen0 = readFileSync(f.gen, "utf8");
      const path = where === "me" ? "/me" : FIND_PATH;
      w.on = (q) => (q.path === path ? json({ detail: "x" }, status) : undefined);
      chmodSync(w.paths.root, 0o500);
      let r: CliRun;
      try {
        r = await w.cli(FIND());
      } finally { chmodSync(w.paths.root, 0o700); }
      assert.equal(readFileSync(f.gen, "utf8"), gen0, "世代は切り替わっていない（記録の失敗）");
      assert.deepEqual(r.res, {
        v: 1, ok: false,
        error: status === 401
          ? { code: "AUTH", message: "authentication failed (401)", retryable: false }
          : { code: "DENIED", message: "access denied (403)", retryable: false },
      }, `${where} ${status}`);
      assert.equal(r.exitCode, 3);
    }
  }
});

// ---- 通信中の無効化・設定の変化 ----
test("stale-after-reacquire-read: read の本文の取得中に 401 で無効化され、同じ本人を取り直して保存 → 本文を返さず DENIED、seen に足さない、古い値の再保存なし", async () => {
  const w = world();
  await reach(w, "shownM1");
  const gate = deferred();
  w.on = (q) => (q.path === "/memory/m1" ? { kind: "gate", wait: gate.promise, then: () => json(row()) } : undefined);
  const p = w.cli(READ());
  await until(() => w.stub.pending() === 1);
  await reacquire(w);
  const f = files(w);
  const bodyAfter = readFileSync(f.body, "utf8");
  const genAfter = readFileSync(f.gen, "utf8");
  const sessBefore = readFileSync(sessionFile(w), "utf8");
  gate.resolve();
  const r = await p;
  assert.deepEqual(errOf(r), { code: "DENIED", message: "このセッションの照合値が合いません", retryable: false });
  assert.ok(!r.stdout.includes("接続先には利用者の設定を使う。"), "本文を返さない");
  assert.equal(readFileSync(sessionFile(w), "utf8"), sessBefore, "seen・状態を変えない");
  assert.equal(readFileSync(f.body, "utf8"), bodyAfter, "古い値を再保存しない");
  assert.equal(readFileSync(f.gen, "utf8"), genAfter);
});

test("turn-cli-still-valid: team の read は本文の後に /me を強制し、同じ本人・所属を書き戻しても本文を返す", async () => {
  const w = world();
  await reach(w, "open");
  w.on = (q) => (q.path === "/memory/m1" ? json(row({ scope: "team", scope_id: "t1" })) : undefined);
  const f = files(w);
  const ver0 = JSON.parse(readFileSync(f.body, "utf8")).ver;
  const r = await w.cli(READ());
  assert.equal(dataOf(r).content, "接続先には利用者の設定を使う。");
  assert.deepEqual(r.http, ["GET /memory/m1", "GET /me"]);
  assert.notEqual(JSON.parse(readFileSync(f.body, "utf8")).ver, ver0, "強制の /me で書き直した（版が進む）");
  // 所属が変われば返さない（対照）
  w.keys[KEY_A] = { userId: "u1", teamId: "t2", shared: false };
  const d = await w.cli(READ());
  assert.equal(errOf(d).code, "DENIED");
});

test("turn-cli-still-valid: 通信中に設定の接続先が変われば、設定を起点で解決し直して本文・見出しを返さず DENIED", async () => {
  for (const op of ["find", "read"] as const) {
    const w = world();
    await reach(w, "open");
    const gate = deferred();
    const path = op === "find" ? FIND_PATH : "/memory/m1";
    w.on = (q) => (q.path === path
      ? { kind: "gate", wait: gate.promise, then: () => (op === "find" ? json({ scene: [M1], extra: [] }) : json(row())) }
      : undefined);
    const before = readFileSync(sessionFile(w), "utf8");
    const p = w.cli(op === "find" ? FIND() : READ());
    await until(() => w.stub.pending() === 1);
    // 接続先の設定を替える（stillValid が起点で設定を解決し直して気づく。差し替えの印ではなく本物の解決）
    w.env.MEMORY_SERVICE_URL = "http://stub2.test";
    gate.resolve();
    const r = await p;
    assert.deepEqual(errOf(r), { code: "DENIED", message: "このセッションの照合値が合いません", retryable: false }, op);
    assert.equal(r.afterWrite, undefined);
    assert.equal(readFileSync(sessionFile(w), "utf8"), before, op);
  }
});

// ---- 設定は使うたびに起点で解決し直す（PR #210 の最後のレビューの修正） ----

/** 接続先・鍵を config.yaml、プロジェクトを .isac.yaml で決める世界（動いている処理の途中で変わりうるのはファイルの値）。 */
function fileWorld(): World {
  const w = world();
  delete w.env.MEMORY_SERVICE_URL;
  delete w.env.ISAC_MEMORY_API_KEY;
  writeSettings(w);
  return w;
}
function writeSettings(w: World, o: { url?: string; key?: string | null; yaml?: string; extra?: string } = {}): void {
  const key = o.key === null ? "" : `memory_api_key: ${o.key ?? KEY_A}\n`;
  writeFileSync(join(w.gd, "config.yaml"), `memory_service_url: ${o.url ?? URL_}\n${key}${o.extra ?? ""}`);
  writeFileSync(join(w.origin, ".isac.yaml"), o.yaml ?? "project_id: demo\n");
}
/** 設定の変化と、鍵の中の照合（binding）が返すコード。解決できなければ CONFIG、違えば DENIED。 */
const CHANGES: [name: string, change: (w: World) => void, code: "DENIED" | "CONFIG"][] = [
  ["project", (w) => writeSettings(w, { yaml: "project_id: other\n" }), "DENIED"],
  ["key", (w) => writeSettings(w, { key: "k-other-SYNTH" }), "DENIED"],
  ["key-removed", (w) => writeSettings(w, { key: null }), "DENIED"],
  ["url", (w) => writeSettings(w, { url: "http://other.test" }), "DENIED"],
  ["broken-yaml", (w) => writeSettings(w, { yaml: "project_id: 'broken id'\n" }), "CONFIG"],
  ["broken-url", (w) => writeSettings(w, { url: "ftp://broken" }), "CONFIG"],
];
const rewriteSame = (w: World) => writeSettings(w, { extra: "context_mode: index\n", yaml: "# 書き直し\nproject_id: demo\n" });
const NONE = { v: 1, op: "none", input: { turn: TURN } };
const OPS: [name: string, req: unknown, kind: Kind, body: string][] = [
  ["report", REPORT(), "shownM1", ""], ["none", NONE, "open", ""],
  ["find", FIND(), "open", `POST ${FIND_PATH}`], ["read", READ(), "open", "GET /memory/m1"],
];
const answer = (q: StubRequest): StubAction | undefined =>
  (q.path === FIND_PATH ? json({ scene: [M1], extra: [] }) : q.path === "/memory/m1" ? json(row()) : undefined);
/** 塩の置き場の中身（名前と値）。解決し直しで作らない・変えないことを確かめる。 */
const saltOf = (w: World): string[] =>
  existsSync(w.paths.secret) ? readdirSync(w.paths.secret).map((f) => `${f} ${readFileSync(join(w.paths.secret, f), "hex")}`) : [];

/**
 * セッションの鍵を別の接続で持ち、fn がその鍵を待っている間に change を流してから放す。fn が設定を読み終えて（config.yaml の読み取り）
 * 待ちに入ったことを見てから変えるので、変わるのは必ず開始時の解決の後になる。
 */
async function changeWhileLocked<T>(w: World, change: () => void, fn: () => Promise<T>): Promise<T> {
  const held = hold(lockFile(w.paths, "session", w.ref));
  let released = false;
  let reads = 0;
  const orig = fs.readFileSync;
  (fs as { readFileSync: unknown }).readFileSync = (...a: unknown[]) => {
    if (String(a[0]).endsWith("config.yaml")) reads++;
    return (orig as (...x: unknown[]) => unknown)(...a);
  };
  syncBuiltinESMExports();
  try {
    let settled = false;
    const p = fn().finally(() => { settled = true; });
    p.catch(() => { /* 下で待つ */ });
    await until(() => reads > 0);
    await sleep(30);
    assert.equal(settled, false, "試験の前提: 鍵を待っている");
    change();
    held.release();
    released = true;
    return await p;
  } finally {
    (fs as { readFileSync: unknown }).readFileSync = orig;
    syncBuiltinESMExports();
    if (!released) held.release();
  }
}
/** 断られ、セッション・本人の無効化の世代・塩が変わっていないこと。 */
async function assertRefused(w: World, code: string, http: string[], run: () => Promise<CliRun>): Promise<void> {
  const before = [readFileSync(sessionFile(w), "utf8"), readFileSync(files(w).gen, "utf8"), ...saltOf(w)];
  const r = await run();
  assert.deepEqual([errOf(r).code, errOf(r).report_required, r.exitCode, r.http, r.afterWrite],
    [code, undefined, code === "CONFIG" ? 2 : 3, http, undefined]);
  assert.deepEqual([readFileSync(sessionFile(w), "utf8"), readFileSync(files(w).gen, "utf8"), ...saltOf(w)], before, "何も書かない");
}

test("settings-changed-lock-wait: 通信の前のセッションの鍵を待つ間に設定が変われば、report・none・find・read は HTTP 0 回で断り（違えば DENIED、壊れていれば CONFIG）、何も書かない", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  for (const [op, req, kind] of OPS) {
    for (const [name, change, code] of CHANGES) cases.push([`${op} ${name}`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      w.on = answer;
      await assertRefused(w, code, [], () => changeWhileLocked(w, () => change(w), () => w.cli(req)));
    }]);
  }
  await eachCase(cases);
});

test("settings-reverted-lock-wait: 開始時に解決した設定が保存と違えば、鍵を待つ間に保存と同じ値に戻っても DENIED（開始時の接続先に送らない）", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  for (const [op, req, kind] of OPS) {
    for (const [name, change, code] of CHANGES.filter((c) => c[2] === "DENIED")) cases.push([`${op} ${name}`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      w.on = answer;
      change(w);
      await assertRefused(w, code, [], () => changeWhileLocked(w, () => writeSettings(w), () => w.cli(req)));
    }]);
  }
  await eachCase(cases);
});

test("settings-changed-during-me: /me の間に設定が変われば、find・read は本体を送らず DENIED。find は印を免除しない", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  for (const [op, req, kind] of OPS.slice(2)) {
    for (const [name, change] of CHANGES) cases.push([`${op} ${name}`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      w.t += 300_000;
      w.on = (q) => { if (q.path === "/me") change(w); return answer(q); };
      await assertRefused(w, "DENIED", ["GET /me"], () => w.cli(req));
    }]);
  }
  await eachCase(cases);
});

test("settings-changed-during-mask: マスクの間に設定が変われば、find は検索を送らず DENIED", async () => {
  await eachCase(CHANGES.map(([name, change]) => [name, async () => {
    const w = fileWorld();
    await reach(w, "open");
    w.on = answer;
    await assertRefused(w, "DENIED", [], () => w.cli(FIND(), { mask: async (s) => { change(w); return s; } }));
  }]));
});

test("identity-changed-during-mask: マスクの間に本人のキャッシュが無効化・取り直しされれば、find は検索を送らず DENIED", async () => {
  const w = fileWorld();
  await reach(w, "open");
  w.on = answer;
  const before = readFileSync(sessionFile(w), "utf8");
  const r = await w.cli(FIND(), { mask: async (s) => { await storeOf(w).revoke(); return s; } });
  assert.deepEqual([errOf(r).code, r.http], ["DENIED", []]);
  assert.equal(readFileSync(sessionFile(w), "utf8"), before);
});

test("settings-changed-unknown-me: /me が 503 を返す間に設定が変われば、find は免除せず断る（違えば DENIED、壊れていれば CONFIG）。設定が同じ・同じ値の書き直しなら今までどおり免除する", async () => {
  const cases: Parameters<typeof eachCase>[0] = CHANGES.map(([name, change, code]) => [name, async () => {
    const w = fileWorld();
    await reach(w, "open");
    w.t += 300_000;
    w.on = (q) => { if (q.path !== "/me") return undefined; change(w); return json({}, 503); };
    await assertRefused(w, code, ["GET /me"], () => w.cli(FIND()));
    assert.equal(sessionOf(w).turns[TURN].status, "open");
  }]);
  for (const [name, change] of [["変わらない", () => {}], ["同じ値の書き直し", rewriteSame]] as [string, (w: World) => void][]) {
    cases.push([name, async () => {
      const w = fileWorld();
      await reach(w, "open");
      w.t += 300_000;
      w.on = (q) => { if (q.path !== "/me") return undefined; change(w); return json({}, 503); };
      const r = await w.cli(FIND());
      assert.deepEqual([errOf(r).code, errOf(r).report_required, r.http, sessionOf(w).turns[TURN].status], ["UNAVAILABLE", false, ["GET /me"], "exempt"]);
    }]);
  }
  await eachCase(cases);
});

test("settings-changed-reacquire: find・read の本体の応答の後、鍵を取り直す待ちの間に設定が変われば、見出し・本文を返さず断る", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  for (const [op, req, kind, body] of OPS.slice(2)) {
    for (const [name, change, code] of CHANGES) cases.push([`${op} ${name}`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      let timer: Promise<void> | null = null;
      w.on = (q) => {
        const a = answer(q);
        if (a !== undefined) {
          const held = hold(lockFile(w.paths, "session", w.ref));
          // 応答の直後の照合（鍵の外）が済み、取り直しの待ちに入ってから変える
          timer = sleep(60).then(() => { try { change(w); } finally { held.release(); } });
        }
        return a;
      };
      await assertRefused(w, code, [body], () => w.cli(req));
      await timer;
      assert.notEqual(timer, null, "試験の前提: 鍵を待った");
    }]);
  }
  await eachCase(cases);
});

test("settings-unchanged-rewrite: 同じ値の書き直しなら、鍵を待つ間・/me の間・マスクの間でも、report・none・find・read は通る。塩は作り直さない", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  for (const [op, req, kind, body] of OPS) {
    cases.push([`${op} 鍵の待ち`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      w.on = answer;
      const salt = saltOf(w);
      const r = await changeWhileLocked(w, () => rewriteSame(w), () => w.cli(req));
      dataOf(r);
      assert.deepEqual([r.http, saltOf(w)], [body === "" ? [] : [body], salt]);
    }]);
    if (body === "") continue;
    cases.push([`${op} /me・マスク`, async () => {
      const w = fileWorld();
      await reach(w, kind);
      w.t += 300_000;
      w.on = (q) => { if (q.path === "/me") rewriteSame(w); return answer(q); };
      const r = await w.cli(req, { mask: async (s) => { rewriteSame(w); return s; } });
      dataOf(r);
      assert.deepEqual(r.http, ["GET /me", body]);
    }]);
  }
  await eachCase(cases);
});

test("settings-salt-untouched: 鍵を待つ間に塩が消えても、解決し直しでは塩を作らない。鍵なしで始めた操作の途中で鍵が増えたときも作らずに DENIED", async () => {
  {
    const w = fileWorld();
    await reach(w, "open");
    const r = await changeWhileLocked(w, () => rmSync(w.paths.secret, { recursive: true }), () => w.cli(NONE));
    assert.equal(dataOf(r).recorded, true, "設定は同じ");
    assert.deepEqual(saltOf(w), [], "作り直さない");
  }
  const w = fileWorld();
  writeSettings(w, { key: null });
  await issue(w);
  w.ref = sessionRef({ url: URL_, principal: "anonymous", projectId: "demo", agent: AGENT, sessionId: SID });
  assert.deepEqual(saltOf(w), [], "試験の前提: 鍵なしなら塩を作らない");
  const before = readFileSync(sessionFile(w), "utf8");
  const r = await changeWhileLocked(w, () => writeSettings(w), () => w.cli(NONE));
  assert.deepEqual([errOf(r).code, r.http, saltOf(w)], ["DENIED", [], []]);
  assert.equal(readFileSync(sessionFile(w), "utf8"), before);
});

test("settings-changed-after-write: 見出しを返した後、seen に足す前に設定が変わっていれば足さない（例外も投げない）", async () => {
  await eachCase(CHANGES.map(([name, change]) => [name, async () => {
    const w = fileWorld();
    await reach(w, "open");
    w.on = answer;
    const r = await w.cli(FIND());
    assert.deepEqual(dataOf(r).scene, [M1]);
    change(w);
    const before = readFileSync(sessionFile(w), "utf8");
    await r.afterWrite!();
    assert.equal(readFileSync(sessionFile(w), "utf8"), before);
  }]));
});

// ---- 前の版のまま（G5） ----
test("turn-cli-reissued-message: find・read の通信中に同じ 8 桁で作り直す → CONFLICT「操作開始時と異なる印です」、data なし", async () => {
  for (const op of ["find", "read"] as const) {
    const w = world();
    await reach(w, "open");
    const gate = deferred();
    const path = op === "find" ? FIND_PATH : "/memory/m1";
    w.on = (q) => (q.path === path
      ? { kind: "gate", wait: gate.promise, then: () => (op === "find" ? json({ scene: [M1], extra: [] }) : json(row())) }
      : undefined);
    const p = w.cli(op === "find" ? FIND() : READ());
    await until(() => w.stub.pending() === 1);
    const s = sessionOf(w);
    s.turns[TURN] = { ...s.turns[TURN], createdAt: new Date(T0 + 5).toISOString(), utterance: "re-issued" };
    writeFileSync(sessionFile(w), JSON.stringify(s));
    gate.resolve();
    const r = await p;
    assert.deepEqual(r.res, { v: 1, ok: false, error: { code: "CONFLICT", message: "操作開始時と異なる印です", retryable: false } }, op);
    assert.equal(r.exitCode, 5);
    assert.equal(r.afterWrite, undefined);
  }
});

test("turn-cli-commit-after-write: afterWrite を呼ばない（書き込みの失敗）→ 次の find で同じ見出しが出る。呼ぶ → 出ない", async () => {
  const w = world();
  await reach(w, "open");
  findReturns(w, [M1]);
  const r1 = await w.cli(FIND());
  assert.deepEqual(dataOf(r1).scene, [M1]);
  assert.equal(typeof r1.afterWrite, "function");
  assert.deepEqual(sessionOf(w).seen, [], "出力の前は seen に足さない");
  const r2 = await w.cli(FIND());
  assert.deepEqual(dataOf(r2).scene, [M1], "afterWrite を呼ばなければまた出る");
  await r2.afterWrite!();
  assert.deepEqual(sessionOf(w).seen, ["m1"]);
  const r3 = await w.cli(FIND());
  assert.deepEqual(dataOf(r3), { scene: [], extra: [], truncated: false, seen_count: 1, report_required: true });
  assert.equal(r3.afterWrite, undefined, "見せていなければ afterWrite は無い");
});

test("turn-cli-save-unsupported: save → UNSUPPORTED「save は単発で実行してください」、HTTP 0 回", async () => {
  const w = world();
  await reach(w, "open");
  const save = turnOperationCases.find((c) => c.name === "turn-save")!.request;
  const r = await w.cli(save);
  assert.deepEqual(r.res, { v: 1, ok: false, error: { code: "UNSUPPORTED", message: "save は単発で実行してください", retryable: false } });
  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.http, []);
});

// ---- 通信失敗の記録 ----
test("explicit-ops-ignore-offline: 通信失敗の記録がある間も、ターン付きの find は通信し、成功で記録を消す", async () => {
  for (const expired of [true, false]) {
    const w = world();
    await reach(w, "open");
    if (expired) w.t += 300_000;
    const s = storeOf(w);
    s.markOffline(w.t);
    assert.equal(s.offline(w.t), true);
    findReturns(w, [M1]);
    const r = await w.cli(FIND());
    assert.deepEqual(dataOf(r).scene, [M1]);
    assert.deepEqual(r.http, expired ? ["GET /me", `POST ${FIND_PATH}`] : [`POST ${FIND_PATH}`]);
    assert.equal(existsSync(files(w).offline), false, "成功で記録を消す");
  }
});

// ---- 出力の形 ----
test("turn-cli-stderr: 標準エラーは操作名と結果と時間の 1 行だけ（印・参照・本文を出さない）", async () => {
  const w = world();
  await reach(w, "open");
  findReturns(w, [M1]);
  const r = await w.cli(FIND());
  assert.match(r.stderr, /^isac memory find ok \d+ms\n$/);
  const bad = await w.cli(FIND(), { args: ["--json"] });
  assert.match(bad.stderr, /^isac memory - INVALID_INPUT \d+ms\n$/);
  assert.ok(!r.stderr.includes(w.ref) && !r.stderr.includes(TURN));
});

function deploy(w: World) {
  const root = join(w.gd, "state/runtime");
  const index = routeIndex(AGENT, SID);
  const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const version = hash(readFileSync("dist/runtime/manifest.json"));
  const dir = join(w.gd, "runtime", version);
  fs.cpSync("dist/runtime", dir, { recursive: true });
  fs.cpSync("../bin/isac-dispatch", join(w.gd, "bin/isac"));
  fs.cpSync("../.claude/hooks/_runtime_route.sh", join(w.gd, "hooks/_runtime_route.sh"));
  mkdirSync(join(root, "routes"), { recursive: true });
  writeFileSync(join(root, "v1-control"), "on initial\n");
  writeFileSync(join(root, "routes", index),
    `format=1\nroute=v1\norigin=${hash(w.origin)}\nversion=${version}\ngeneration=initial\n`);
  assert.ok(addRouteRef(w.gd, index, w.ref));
  assert.ok(addRouteRef(w.gd, index, "a".repeat(64)));
  return { root, index, version, dir };
}

test("配布入口は旧参照の起点・本人・接続先を照合し、拒否と none は通信せず終了後に jobs を消す", async () => {
  const w = world();
  w.t = Date.now();
  await issue(w);
  const { root, version } = deploy(w);
  const offline = join(w.dir, "offline.cjs");
  writeFileSync(offline, `
    require("node:net").Socket.prototype.connect = global.fetch = () => process.exit(99);
    if (process.argv[1]?.endsWith("/turn.mjs")) {
      const write = process.stdout.write;
      process.stdout.write = function (...args) {
        const file = require("node:path").join(process.env.ISAC_GLOBAL_DIR, "state/runtime/jobs", String(process.pid));
        if (require("node:fs").readFileSync(file, "utf8") !== "${version}\\n") process.exit(98);
        return write.apply(this, args);
      };
    }
  `);
  const run = (body: unknown, code: string, cwd = w.origin) => {
    const r = spawnSync(join(w.gd, "bin/isac"), ["memory", "--session", w.ref, "--json"], {
      cwd, env: { ...w.env, NODE_OPTIONS: `--require="${offline}"` }, input: JSON.stringify(body), encoding: "utf8", timeout: 10000,
    });
    assert.equal(r.status, code === "ok" ? 0 : code === "DENIED" ? 3 : 2, r.stderr + r.stdout);
    const res = JSON.parse(r.stdout);
    assert.equal(res.ok ? "ok" : res.error.code, code);
    assert.deepEqual(readdirSync(join(root, "jobs")), []);
  };
  run(FIND(), "DENIED", w.dir);
  run(turnOperationCases.find(c => c.name === "turn-save")!.request, "UNSUPPORTED");
  w.env.MEMORY_SERVICE_URL = "http://127.0.0.1:1";
  run(FIND(), "DENIED");
  w.env.MEMORY_SERVICE_URL = URL_;
  run(NONE, "ok");
  const store = storeOf(w);
  assert.equal(await store.save({ principal: "user:u9", userId: "u9", teamId: "t1", sharedAdmin: false },
    w.t, store.read(w.t).stamp), "saved");
  run(REPORT(), "DENIED");
});

test("固定版の直接起動はリンク・制御異常で jobs を作らない", async () => {
  const w = world();
  await issue(w);
  const { root, dir } = deploy(w);
  const jobs = join(root, "jobs");
  const run = (args = ["--json", "--session", w.ref]) => {
    const r = spawnSync(process.execPath, [join(dir, "turn.mjs"), ...args], {
      cwd: w.origin, env: w.env, input: JSON.stringify(NONE), encoding: "utf8", timeout: 5000,
    });
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "CONFIG");
    assert.equal(r.stderr, "isac memory - CONFIG 0ms\n");
    if (fs.lstatSync(jobs, { throwIfNoEntry: false })?.isSymbolicLink()) assert.deepEqual(readdirSync(jobs), []);
    else assert.equal(existsSync(jobs), false);
  };
  for (const value of ["off\n", "on initial"]) {
    writeFileSync(join(root, "v1-control"), value);
    run();
  }
  writeFileSync(join(root, "v1-control"), "on initial\n");
  for (const path of [w.gd, join(w.gd, "state"), root, jobs]) {
    const target = join(w.dir, "outside");
    if (path !== jobs) fs.renameSync(path, target);
    else mkdirSync(target);
    fs.symlinkSync(target, path);
    w.env.ISAC_GLOBAL_DIR = w.gd + "///";
    run();
    // 引数を解決できなくても jobs に触れる前にリンクを拒否する。
    run([]);
    unlinkSync(path);
    if (path !== jobs) fs.renameSync(target, path);
    else assert.deepEqual(readdirSync(target), []);
  }
});

test("固定版は別版・片側・停止・内部参照違いなら隔離も塩の作成もしない", async () => {
  const w = world();
  await issue(w);
  const { root, index, version, dir } = deploy(w);
  const record = join(root, "routes", index);
  const original = readFileSync(record, "utf8");
  const salt = join(w.paths.secret, "fingerprint-salt");
  unlinkSync(salt);
  const other = "a".repeat(64);
  const swapped = JSON.stringify({ ...sessionOf(w), sessionRef: other });
  const reverse = join(root, "refs", w.ref);
  for (const fault of ["version", "ref", "reverse", "generation", "off", "broken", "internal"]) {
    const body = fault === "internal" ? swapped : "{";
    writeFileSync(sessionFile(w), body);
    writeFileSync(record, fault === "version" ? original.replace(version, other)
      : fault === "ref" ? original.replace("ref=" + w.ref + "\n", "")
      : fault === "generation" ? original.replace("initial", other.slice(0, 32)) : original);
    if (fault === "reverse") unlinkSync(reverse);
    else writeFileSync(reverse, "index=" + index + "\n");
    writeFileSync(join(root, "v1-control"), fault === "off" ? "off\n" : fault === "broken" ? "?" : "on initial\n");
    const r = spawnSync(process.execPath, [join(dir, "turn.mjs"), "--json", "--session", w.ref], {
      cwd: w.origin, env: w.env, input: JSON.stringify(NONE), encoding: "utf8", timeout: 5000,
    });
    const before = w.stub.requests.length;
    const direct = await runTurnCli(["--json", "--session", w.ref], {
      versionHash: version, cwd: w.origin, env: w.env, now: () => w.t,
      stdin: Readable.from([Buffer.from(JSON.stringify(FIND()))]), mask: async s => s, fetch: w.stub.fetch,
    });
    assert.equal(direct.exitCode, 2, fault);
    assert.equal(JSON.parse(direct.stdout).error.code, "CONFIG", fault);
    assert.equal(w.stub.requests.length, before);
    assert.equal(r.status, 2, fault);
    assert.equal(JSON.parse(r.stdout).error.code, "CONFIG");
    assert.match(r.stderr, /^isac memory (-|none) CONFIG \d+ms\n$/);
    assert.equal(readFileSync(sessionFile(w), "utf8"), body);
    assert.equal(existsSync(w.paths.quarantine), false);
    assert.equal(existsSync(salt), false);
    assert.equal(existsSync(join(root, "jobs")), false);
  }
});

test("固定版は鍵待ち後の停止・版変更を隔離と操作の前に再確認する", async () => {
  for (const corrupt of [false, true]) {
    const w = world();
    await issue(w);
    const { root, index, version } = deploy(w);
    let ticks = 0;
    const call = () => runTurnCli(["--json", "--session", w.ref], {
      clock: () => { ticks++; return Date.now(); },
      versionHash: version, cwd: w.origin, env: w.env, now: () => w.t,
      stdin: Readable.from([Buffer.from(JSON.stringify(FIND()))]), mask: async s => s, fetch: w.stub.fetch,
    });
    if (corrupt) writeFileSync(sessionFile(w), "{");
    const before = readFileSync(sessionFile(w));
    const count = w.stub.requests.length;
    const lock = hold(lockFile(w.paths, "session", w.ref));
    const result = call();
    // 最初の期限計算と、競合後の残り予算・待ち開始の時計を待つ。
    await until(() => ticks >= 3);
    const record = join(root, "routes", index);
    if (corrupt) writeFileSync(join(root, "v1-control"), "off\n");
    else writeFileSync(record, readFileSync(record, "utf8").replace(version, "a".repeat(64)));
    lock.release();
    const r = await result;
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "CONFIG");
    assert.deepEqual(readFileSync(sessionFile(w)), before);
    assert.equal(existsSync(w.paths.quarantine), false);
    assert.equal(w.stub.requests.length, count);
    if (corrupt) {
      writeFileSync(join(root, "v1-control"), "on initial\n");
      assert.equal((await call()).exitCode, 5);
      assert.equal(readdirSync(w.paths.quarantine).length, 1);
    }
  }
});

test("配布版の find・read はマスクしてループバックへ送り、出力後に seen と pending を更新する", async t => {
  const w = world();
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(req.method + " " + req.url);
    res.setHeader("content-type", "application/json");
    if (req.url === FIND_PATH && JSON.parse(text).query === "確認 [MASKED:password]") {
      res.end(JSON.stringify({ scene: [M1], extra: [] }));
    } else if (req.url === "/memory/m1?turn=" + TURN) res.end(JSON.stringify(row()));
    else { res.statusCode = 400; res.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = w.env.MEMORY_SERVICE_URL = "http://127.0.0.1:" + addr.port;
  w.ref = sessionRef({ url, principal: "user:u1", projectId: "demo", agent: AGENT, sessionId: SID });
  w.t = Date.now();
  await issue(w);
  const { root, version } = deploy(w);
  const guard = join(w.dir, "guard.cjs");
  // マスクを外す変異でも、未処理の値をソケットに渡さない。
  writeFileSync(guard, `
    const proto = require("node:http").ClientRequest.prototype;
    const end = proto.end;
    proto.end = function(body, ...args) {
      if (body && String(body).includes("SYNTHETIC")) process.exit(97);
      return end.call(this, body, ...args);
    };
  `);
  const run = async (body: { op: string }) => {
    const child = spawn(join(w.gd, "bin/isac"), ["memory", "--json", "--session", w.ref], {
      cwd: w.origin, env: { ...w.env, NODE_OPTIONS: `--require="${guard}"` }, timeout: 10000,
    });
    let out = "", err = "";
    child.stdout.on("data", b => { out += b; });
    child.stderr.on("data", b => { err += b; });
    child.stdin.end(JSON.stringify(body));
    const status = await new Promise<number | null>((resolve, reject) => child.on("error", reject).on("close", resolve));
    assert.equal(status, 0, err);
    assert.match(err, new RegExp("^isac memory " + body.op + " ok [0-9]+ms\\n$"));
    assert.deepEqual(readdirSync(join(root, "jobs")), []);
    return JSON.parse(out).data;
  };
  const pending = join(root, "pending/v1", w.ref);
  assert.equal(existsSync(pending), false);
  assert.deepEqual((await run(FIND({ query: "確認 password=SYNTHETIC" }))).scene, [M1]);
  assert.deepEqual(sessionOf(w).seen, ["m1"]);
  assert.match(readFileSync(pending, "utf8"), new RegExp(`^version=${version}\\nupdated=[0-9]+\\nunsent=0\\nopen=1\\n$`));
  assert.equal((await run(READ())).content, row().content);
  assert.deepEqual(requests, ["POST " + FIND_PATH, "GET /memory/m1?turn=" + TURN]);
});

test("非常停止・世代交代後の find の認証エラーで本人を無効にしない", async () => {
  for (const value of ["off", "on " + "a".repeat(32)]) {
    const w = world();
    await reach(w, "open");
    const { root, version: versionHash } = deploy(w);
    const control = join(root, "v1-control");
    const before = sessionOf(w);
    w.on = q => {
      if (q.path !== FIND_PATH) return;
      writeFileSync(control, value + "\n");
      return json({}, value === "off" ? 401 : 403);
    };
    const { revokes, value: result } = await countRevokes(w, () => runTurnCli(["--json", "--session", w.ref], {
      stdin: Readable.from([Buffer.from(JSON.stringify(FIND()))]), env: w.env, cwd: w.origin,
      mask: async s => s, fetch: w.stub.fetch, now: () => w.t, versionHash,
    }));
    assert.equal(readFileSync(control, "utf8"), value + "\n");
    assert.equal(revokes, 0);
    assert.equal(JSON.parse(result.stdout).error.code, "CONFIG");
    assert.deepEqual(sessionOf(w), before);
  }
});
