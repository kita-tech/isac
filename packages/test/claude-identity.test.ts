// 本人の変化・鍵と所属の変更を、本物の Hook（runHook）とターン付き CLI（runTurnCli）の通しで確かめる（Phase 3C Task 12）。
// 印・セッション・経路・本人のキャッシュは一時ディレクトリの本物のファイルと鍵で作り、Memory Service は偽の fetch（fixtures/memory-stub.ts）。
// 本物のサービスには接続せず、子プロセスも起動しない（状態表示は HookIo.runStatus の差し替え口で数える）。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { nodeConfigFs, runHook, type HookIo } from "../adapters/claude/src/hook";
import { handleDetailed } from "../runtime/src/turn/handle";
import {
  IDENTITY_TTL_MS, cacheFiles, identityStore, resolveIdentity, type IdentityStore, type IdentityStoreOptions, type ResolveOptions,
} from "../adapters/claude/src/identity";
import type { ClaudeHookName } from "../adapters/claude/src/input";
import { lockSupportFile } from "../adapters/claude/src/probe";
import type { StatusResult } from "../adapters/claude/src/status";
import type { TrialRecord } from "../adapters/claude/src/trial";
import { runTurnCli, type TurnCliResult } from "../cli/src/turn";
import { keyFingerprint, principalKey, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import type { RouteState, SessionState } from "../runtime/src/turn/model";
import { fingerprintSalt, lockFile, statePaths, type StatePaths } from "../runtime/src/turn/store";
import type { V1Response } from "../runtime/src/types";
import { json, memoryStub, type StubAction, type StubRequest, type StubUser } from "./fixtures/memory-stub";
import { eachCase, settles } from "./fixtures/cases";
import { rawServer, type BodyShape } from "./fixtures/raw-server";
import { withWriteFaults } from "./fixtures/write-faults";
import { checkResponse } from "./schema-check";

const T0 = Date.parse("2026-12-15T00:00:00Z");
const URL_ = "http://stub.test";
const KEY_A = "k-a-SYNTH";
const KEY_B = "k-b-SYNTH";
/** 鍵の交換の後の鍵（A と同じ本人・所属） */
const KEY_C = "k-c-SYNTH";
const SID = "sess-1";
const AGENT = "claude-code";
const RIDX = routeIndex(AGENT, SID);
const TRIAL: TrialRecord = { v: 1, combos: [{ permissionMode: "acceptEdits", style: "heredoc", entry: "path" }] };
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
const M1 = { id: "m1", headline: "接続先は端末の設定から決める", review_flag: null, scenes: ["design"] };
const FIND_PATH = "/context/demo/find";
const U1 = "user:u1";
const U2 = "user:u2";

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 同じプロセスの別の接続で鍵を持つ。 */
function hold(file: string): { release(): void } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}

type CliRun = TurnCliResult & { res: V1Response; http: string[] };
type World = {
  dir: string; origin: string; paths: StatePaths; env: NodeJS.ProcessEnv;
  keys: Record<string, StubUser>;
  stub: ReturnType<typeof memoryStub>;
  on: ((req: StubRequest) => StubAction | undefined) | null;
  t: number;
  /** Hook の random8 が順に返す印 */
  ids: string[];
  /** 鍵を替える（Hook と CLI の両方が使う環境変数） */
  key(k: string): void;
  hook(name: ClaudeHookName, input: unknown, over?: Partial<HookIo>): Promise<string>;
  /** 標準入力に req を渡して runTurnCli を呼ぶ（--json --session <ref> --agent claude-code）。key を渡せばその鍵の環境で呼ぶ */
  cli(req: unknown, o: { ref: string; key?: string }): Promise<CliRun>;
};

function world(mode: "index" | "summary" = "index"): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-identity-")));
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
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: mode, ISAC_V1_TURN_CLI: "1",
    MEMORY_SERVICE_URL: URL_, ISAC_MEMORY_API_KEY: KEY_A, PATH: process.env.PATH,
  };
  const keys: Record<string, StubUser> = {
    [KEY_A]: { userId: "u1", teamId: "t1", shared: false },
    [KEY_B]: { userId: "u2", teamId: "t1", shared: false },
    [KEY_C]: { userId: "u1", teamId: "t1", shared: false },
  };
  let n = 0;
  const w: World = {
    dir, origin, paths, env, keys, on: null, t: T0, ids: [],
    stub: memoryStub({
      keys, on: (req) => w.on?.(req),
      layers: { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1" }] },
    }),
    key(k) { w.env.ISAC_MEMORY_API_KEY = k; },
    async hook(name, input, over = {}) {
      const io: HookIo = {
        stdin: JSON.stringify(input), env: w.env, fs: nodeConfigFs, originFs: nodeOriginFs,
        now: () => w.t, clock: Date.now, fetch: w.stub.fetch, mask: async (s) => s,
        random8: () => w.ids.shift() ?? (0xa0000000 + ++n).toString(16),
        trial: () => TRIAL, stopRegistered: () => true, entryPresent: () => true,
        style: "heredoc", entry: { kind: "path" }, statusFile: null, gitEmail: async () => null,
        probe: async () => ({ ok: true }), spawnBackground: () => {}, diag: () => {},
        ...over,
      };
      const r = await runHook(name, io);
      assert.equal(r.exitCode, 0);
      // 本物の入口と同じく、標準出力に書けた後に afterWrite を呼ぶ
      if (r.stdout !== "") await r.afterWrite?.();
      return r.stdout;
    },
    async cli(req, o) {
      const before = w.stub.requests.length;
      const env = o.key === undefined ? w.env : { ...w.env, ISAC_MEMORY_API_KEY: o.key };
      const r = await runTurnCli(["--json", "--session", o.ref, "--agent", AGENT], {
        stdin: Readable.from([Buffer.from(JSON.stringify(req), "utf8")]), env, cwd: w.origin,
        mask: async (s) => s, fetch: w.stub.fetch, now: () => w.t,
      });
      const http = w.stub.requests.slice(before).map((q) => `${q.method} ${q.path}`);
      const res = JSON.parse(r.stdout) as V1Response;
      assert.deepEqual(checkResponse(res), [], "response.schema.json の形");
      return { ...r, res, http };
    },
  };
  return w;
}

const ups = (prompt: string) => ({ session_id: SID, prompt, permission_mode: "acceptEdits" });
const stopIn = () => ({ session_id: SID, stop_hook_active: false, permission_mode: "acceptEdits" });
const ssIn = (source: string) => ({ session_id: SID, source });
const FIND = (turn: string) => ({ v: 1, op: "find", input: { scenes: ["design"], query: "記憶の取得を共通化する", turn } });
const READ = (turn: string) => ({ v: 1, op: "read", input: { id: "m1", turn } });
const REPORT = (turn: string, use: string[] = ["m1"]) => ({ v: 1, op: "report", input: { turn, use, skip: [], unread: "rest" } });

const refOf = (principal: string) => sessionRef({ url: URL_, principal, projectId: "demo", agent: AGENT, sessionId: SID });
const REF_A = refOf(U1);
const REF_B = refOf(U2);
function readJsonFile<T>(f: string): T | null {
  try { return JSON.parse(readFileSync(f, "utf8")) as T; } catch { return null; }
}
const routeOf = (w: World) => readJsonFile<RouteState>(join(w.paths.routes, `${RIDX}.json`));
const sessionOf = (w: World, principal = U1) => readJsonFile<SessionState>(join(w.paths.sessions, `${refOf(principal)}.json`));
const turnOf = (out: string): string | null => TURN_RE.exec(out)?.[1] ?? null;
const fp = (w: World, key: string) => keyFingerprint(fingerprintSalt(w.paths), key);
function storeOf(w: World, key = KEY_A): IdentityStore {
  return identityStore(w.paths, { baseUrl: URL_, keyFingerprint: fp(w, key), projectId: "demo" });
}
const errOf = (r: CliRun) => {
  assert.equal(r.res.ok, false, JSON.stringify(r.res));
  return (r.res as Extract<V1Response, { ok: false }>).error;
};
const dataOf = (r: CliRun): any => {
  assert.equal(r.res.ok, true, JSON.stringify(r.res));
  return (r.res as any).data;
};
/** find の応答を m1 にする（ほかの要求は既定の応答）。 */
const findM1 = (q: StubRequest): StubAction | undefined => (q.path === FIND_PATH ? json({ scene: [M1], extra: [] }) : undefined);

/** 人の発言で印を 1 つ発行する（random8 が turn を返す）。 */
async function issue(w: World, turn: string, prompt = "作業"): Promise<string> {
  w.ids.push(turn);
  const out = await w.hook("UserPromptSubmit", ups(prompt));
  assert.equal(turnOf(out), turn, `印が出る: ${out}`);
  return out;
}
/** 今の鍵の CLI で turn の find（m1）を流して表示を確定する。 */
async function showM1(w: World, ref: string, turn: string): Promise<void> {
  const saved = w.on;
  w.on = findM1;
  const r = await w.cli(FIND(turn), { ref });
  assert.deepEqual(dataOf(r).scene, [M1]);
  await r.afterWrite!();
  w.on = saved;
}
/** A（鍵 A → u1）が m1 を見せて報告する。 */
async function aShowsAndReports(w: World, turn = "aaaa0001"): Promise<void> {
  await issue(w, turn, "A の発言");
  await showM1(w, REF_A, turn);
  assert.deepEqual(dataOf(await w.cli(REPORT(turn), { ref: REF_A })), { turn, recorded: true });
  assert.deepEqual(sessionOf(w)!.seen, ["m1"], "試験の前提（A の seen に m1）");
}
/** 鍵 A に戻して人の発言 → 印 → CLI の find が m1 を返し seen_count 0。 */
async function aFindsM1Again(w: World, turn: string, label: string): Promise<void> {
  w.key(KEY_A);
  await issue(w, turn, "A の次の発言");
  w.on = findM1;
  const r = await w.cli(FIND(turn), { ref: REF_A });
  w.on = null;
  assert.deepEqual(dataOf(r), { scene: [M1], extra: [], truncated: false, seen_count: 0, report_required: true }, label);
}

// ---- レビュー A・引き継ぎ 1 ----

test("clear-by-b-resets-a: A が m1 を見せて報告（A は clear しない）→ 鍵 B の clear → 鍵 A の人の発言 → find が m1 を返し seen_count 0", async () => {
  const w = world();
  await aShowsAndReports(w);
  w.key(KEY_B);
  const n = w.stub.requests.length;
  assert.equal(await w.hook("SessionStart", ssIn("clear")), "");
  assert.equal(w.stub.requests.length, n, "B の clear は HTTP 0 回");
  // Adapter に固有の点: B の本人はキャッシュに無いので B の参照のセッションは作らず、経路にだけ会話全体のリセットが残る
  assert.equal(sessionOf(w, U2), null);
  const route = routeOf(w)!;
  assert.equal(typeof route.resetAll, "string");
  assert.equal(route.sessionRef, REF_A, "経路は A の参照に結ばれたまま");
  await aFindsM1Again(w, "aaaa0002", "B の clear");
  const s = sessionOf(w)!;
  assert.equal(s.displayGen, 1, "A の表示の世代は 1 回進む");
  assert.equal(s.resetApplied, route.resetAll);
  assert.equal(s.turns.aaaa0001.status, "reported", "前の報告は reported のまま");
});

test("identity-switch-back-to-a: A の clear の 2 段目が時間切れの後、B のなし・人の発言・startup・clear → 鍵 A に戻した find が m1 を返し seen_count 0", async () => {
  for (const variant of ["none", "human", "startup", "clear"] as const) {
    const w = world();
    await aShowsAndReports(w);
    // A の clear の 2 段目を、A のセッションの鍵を別の接続で持って時間切れにする
    const h = hold(lockFile(w.paths, "session", REF_A));
    try {
      assert.equal(await w.hook("SessionStart", ssIn("clear")), "", variant);
    } finally { h.release(); }
    assert.equal(sessionOf(w)!.displayGen, 0, `${variant}: 試験の前提（A の 2 段目は当たっていない）`);
    assert.equal(typeof routeOf(w)!.resetAll, "string", `${variant}: 経路にリセットが残る`);
    w.key(KEY_B);
    if (variant === "human") {
      const out = await issue(w, "bbbb0001", "B の発言");
      // B の新しい状態（B の参照のセッション）で案内と印
      const sB = sessionOf(w, U2)!;
      assert.ok(sB.turns.bbbb0001, `${variant}: B のセッションに印`);
      assert.equal(sB.binding.principal, U2);
      assert.equal(routeOf(w)!.sessionRef, REF_B, `${variant}: 経路は B の参照に付け替わる`);
      assert.ok(out.includes("isac"), `${variant}: 案内がある`);
    } else if (variant !== "none") {
      assert.equal(await w.hook("SessionStart", ssIn(variant)), "", variant);
    }
    await aFindsM1Again(w, "aaaa0002", variant);
    const s = sessionOf(w)!;
    assert.equal(s.displayGen, 1, `${variant}: A の表示の世代は 1 回だけ進む`);
    assert.equal(s.turns.aaaa0001.status, "reported", `${variant}: 前の報告は reported のまま`);
  }
});

test("identity-switch-old-turn: A が未報告の印を出す → B が発行 → 鍵 A に戻して /context が 503 の発言 → Stop は出力なし", async () => {
  const w = world();
  await issue(w, "aaaa0001", "A の発言");
  w.key(KEY_B);
  await issue(w, "bbbb0001", "B の発言");
  w.key(KEY_A);
  w.on = (q) => (q.method === "POST" && q.path === "/context/demo" ? json({ detail: "unavailable" }, 503) : undefined);
  const n = w.stub.requests.length;
  assert.equal(await w.hook("UserPromptSubmit", ups("A の次の発言")), "", "503 は案内なし");
  assert.deepEqual(w.stub.log().slice(n), ["POST /context/demo"], "A のキャッシュは新しいので /me は呼ばない");
  w.on = null;
  assert.equal(await w.hook("Stop", stopIn()), "", "A の古い印でも B の印でも止めない");
  assert.equal(routeOf(w)!.stopTurn, null);
  assert.equal(sessionOf(w)!.turns.aaaa0001.status, "open");
});

test("identity-switch-cli-denied: A の参照に鍵 B のターン付き CLI → DENIED（終了 3）、HTTP 0 回", async () => {
  const w = world();
  await issue(w, "aaaa0001", "A の発言");
  w.key(KEY_B);
  await issue(w, "bbbb0001", "B の発言");
  for (const req of [FIND("aaaa0001"), READ("aaaa0001"), REPORT("aaaa0001", []), { v: 1, op: "none", input: { turn: "aaaa0001" } }]) {
    const r = await w.cli(req, { ref: REF_A, key: KEY_B });
    assert.equal(errOf(r).code, "DENIED", JSON.stringify(req));
    assert.equal(r.exitCode, 3);
    assert.deepEqual(r.http, [], `${(req as { op: string }).op}: HTTP 0 回`);
  }
  // 対照: 鍵 A なら同じ印を使える
  const ok = await w.cli({ v: 1, op: "none", input: { turn: "aaaa0001" } }, { ref: REF_A, key: KEY_A });
  assert.equal(ok.res.ok, true, JSON.stringify(ok.res));
});

test("identity-same-key-other-principal: 同じ鍵で /me が u1 → u2 に変わる → 次の発言は u2 の新しい参照で案内。A の参照の report・find は DENIED で HTTP 0 回", async () => {
  const w = world();
  await issue(w, "aaaa0001", "A の発言");
  await showM1(w, REF_A, "aaaa0001");
  w.keys[KEY_A] = { userId: "u2", teamId: "t1", shared: false };
  w.t += 300_000;   // キャッシュが期限切れになり /me で取り直す
  const n = w.stub.requests.length;
  await issue(w, "bbbb0001", "同じ鍵の次の発言");
  assert.equal(w.stub.log().slice(n)[0], "GET /me");
  const sB = sessionOf(w, U2)!;
  assert.ok(sB.turns.bbbb0001, "u2 の参照のセッションに印");
  assert.equal(sB.binding.keyFingerprint, fp(w, KEY_A), "同じ鍵");
  assert.equal(routeOf(w)!.sessionRef, REF_B);
  assert.equal(storeOf(w).read(w.t).identity?.principal, U2, "キャッシュの本人は u2");
  assert.equal(sessionOf(w)!.turns.aaaa0001.status, "open", "A のセッションは変わらない");
  const rep = await w.cli(REPORT("aaaa0001"), { ref: REF_A });
  assert.equal(errOf(rep).code, "DENIED");
  assert.deepEqual(rep.http, [], "report は HTTP 0 回");
  w.on = findM1;
  const f = await w.cli(FIND("aaaa0001"), { ref: REF_A });
  w.on = null;
  assert.equal(errOf(f).code, "DENIED");
  assert.ok(!f.http.includes(`POST ${FIND_PATH}`), `find の HTTP 0 回: ${f.http}`);
  assert.equal(sessionOf(w)!.turns.aaaa0001.report ?? null, null, "A の印に報告は残らない");
});

test("first-unreachable-then-guidance: 最初の発言の /context が 503 → 案内なし・route.sessionRef null、2 回目で案内と印。/me に接続できなければ 30,000 ms 後に案内と印", async () => {
  {
    const w = world();
    w.on = (q) => (q.method === "POST" && q.path === "/context/demo" ? json({ detail: "unavailable" }, 503) : undefined);
    assert.equal(await w.hook("UserPromptSubmit", ups("最初の発言")), "");
    assert.equal(routeOf(w)!.sessionRef, null, "経路はまだどの参照にも結ばない");
    assert.equal(routeOf(w)!.stopTurn, null);
    w.on = null;
    await issue(w, "aaaa0001", "2 回目の発言");
    assert.equal(routeOf(w)!.sessionRef, REF_A, "印の発行で経路を結ぶ");
    assert.equal(routeOf(w)!.stopTurn, "aaaa0001");
  }
  {
    const w = world();
    w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
    assert.equal(await w.hook("UserPromptSubmit", ups("最初の発言")), "");
    assert.equal(routeOf(w)!.sessionRef, null);
    w.on = null;
    // 通信失敗の記録の間（30,000 ms 未満）は /me を呼ばず案内しない
    w.t += 29_999;
    const n = w.stub.requests.length;
    assert.equal(await w.hook("UserPromptSubmit", ups("すぐの発言")), "");
    assert.equal(w.stub.requests.length, n, "記録の間は HTTP 0 回");
    w.t = T0 + 30_000;
    await issue(w, "aaaa0001", "30 秒後の発言");
    assert.deepEqual(w.stub.log().slice(n), ["GET /me", "POST /context/demo"]);
    assert.equal(routeOf(w)!.sessionRef, REF_A);
  }
});

// ---- 鍵の交換・所属の変更 ----

test("key-rotation-rebind: 同じ本人・所属で鍵を替える → 次の発言で印。古い開いた印への遅延報告は新しい鍵で recorded:true、古い鍵は DENIED", async () => {
  const w = world();
  await issue(w, "aaaa0001", "鍵 A の発言");
  await showM1(w, REF_A, "aaaa0001");
  w.key(KEY_C);
  const n = w.stub.requests.length;
  await issue(w, "aaaa0002", "鍵 C の発言");
  assert.equal(w.stub.log().slice(n)[0], "GET /me", "鍵 C の本人は /me で取る");
  // Adapter に固有の点: 参照は本人から作るので同じ。照合値の鍵の指紋だけが付け替わる
  const s = sessionOf(w)!;
  assert.equal(s.binding.keyFingerprint, fp(w, KEY_C));
  assert.ok(s.turns.aaaa0001 && s.turns.aaaa0002, "同じセッションに両方の印");
  assert.equal(s.turns.aaaa0001.status, "open", "前の印は報告が無いので開いたまま");
  const old = await w.cli(REPORT("aaaa0001"), { ref: REF_A, key: KEY_A });
  assert.equal(errOf(old).code, "DENIED", "古い鍵の CLI");
  assert.equal(old.exitCode, 3);
  assert.deepEqual(old.http, []);
  const late = await w.cli(REPORT("aaaa0001"), { ref: REF_A, key: KEY_C });
  assert.deepEqual(dataOf(late), { turn: "aaaa0001", recorded: true });
  assert.deepEqual(late.http, []);
});

/** summary の /context の応答。exclude_ids に m1 があれば外す（偽のサービスの層は除外を見ないので、ここで当てる）。 */
const contextHonoringExclude = (q: StubRequest): StubAction | undefined => {
  if (!(q.method === "POST" && q.path === "/context/demo")) return undefined;
  const ex = ((q.body as { exclude_ids?: string[] } | null)?.exclude_ids) ?? [];
  const rows = ex.includes("m1") ? [] : [{ id: "m1", content: "BODY-m1", headline: "H-m1", review_flag: null }];
  return json({ global_knowledge: [], team_knowledge: [], project_decisions: [], project_recent: rows, my_todos: [], total_tokens: 0 });
};

test("key-rotation-summary: 鍵を替えた後の summary の発言は照合値を付け替え、m1 を繰り返し見せない。古い印は新しい鍵で報告できる", async () => {
  const w = world("summary");
  w.on = contextHonoringExclude;
  const out1 = await w.hook("UserPromptSubmit", ups("要約の発言"));
  assert.ok(out1.includes("BODY-m1"), out1);
  assert.deepEqual(sessionOf(w)!.injected, ["m1"]);
  // index の印を 1 つ作り、検索しておく（後で報告できるように）
  w.env.ISAC_CONTEXT_MODE = "index";
  await issue(w, "aaaa0001", "index の発言");
  await showM1(w, REF_A, "aaaa0001");
  w.on = contextHonoringExclude;
  w.env.ISAC_CONTEXT_MODE = "summary";
  w.key(KEY_C);
  const out2 = await w.hook("UserPromptSubmit", ups("鍵 C の要約の発言"));
  const body = w.stub.requests.filter((q) => q.method === "POST" && q.path === "/context/demo").at(-1)!.body as Record<string, unknown>;
  assert.deepEqual(body.exclude_ids, ["m1"], "同じ本人・所属なので注入済みを外す");
  assert.ok(!out2.includes("BODY-m1"), `m1 を繰り返し見せない: ${out2}`);
  assert.equal(turnOf(out2), null, "summary は印を出さない");
  const s = sessionOf(w)!;
  assert.equal(s.binding.keyFingerprint, fp(w, KEY_C), "照合値を付け替える");
  assert.deepEqual(s.injected, ["m1"]);
  const late = await w.cli(REPORT("aaaa0001"), { ref: REF_A, key: KEY_C });
  assert.deepEqual(dataOf(late), { turn: "aaaa0001", recorded: true });
  const old = await w.cli(REPORT("aaaa0001"), { ref: REF_A, key: KEY_A });
  assert.equal(errOf(old).code, "DENIED");
});

/** GET /memory/m1 の応答（team の記憶）。 */
const teamRow = (scopeId: string) => (q: StubRequest): StubAction | undefined => {
  if (q.path === FIND_PATH) return json({ scene: [M1], extra: [] });
  if (q.method === "GET" && q.path === "/memory/m1") {
    return json({
      id: "m1", scope: "team", scope_id: scopeId, type: "knowledge", content: "所属の記憶", headline: "所属の見出し", revision: 1,
      review_flag: null, deprecated: false, provisional: false, session_id: null, access_count: 0,
    });
  }
  return undefined;
};

test("team-change-old-turn: 同じ本人で所属だけ変わる → 新しい表示の世代で案内。旧い印の find・read（と report）は DENIED、新しい印の team の read は今の所属で照らす", async () => {
  const w = world();
  await issue(w, "aaaa0001", "t1 の発言");
  await showM1(w, REF_A, "aaaa0001");
  const gen0 = sessionOf(w)!.displayGen;
  w.keys[KEY_A] = { userId: "u1", teamId: "t2", shared: false };
  w.t += 300_000;   // キャッシュが期限切れになり /me で取り直す
  await issue(w, "aaaa0002", "t2 の発言");
  const s = sessionOf(w)!;
  assert.equal(s.binding.teamId, "t2");
  assert.equal(s.turns.aaaa0002.team, "t2");
  assert.equal(s.turns.aaaa0001.team, "t1");
  assert.ok(s.displayGen > gen0, "新しい表示の世代");
  assert.deepEqual(s.seen, [], "旧い所属で見せた m1 は新しい世代の seen に無い");
  w.on = teamRow("t1");
  // 報告（HTTP 0 回の操作で本人の所属を見ない）も、印の所属の照合で断る（決めること 2）
  for (const req of [FIND("aaaa0001"), READ("aaaa0001"), REPORT("aaaa0001")]) {
    const r = await w.cli(req, { ref: REF_A });
    assert.equal(errOf(r).code, "DENIED", `旧い印の ${(req as { op: string }).op}`);
    assert.ok(!r.http.some((h) => h === `POST ${FIND_PATH}` || h === "GET /memory/m1"), `本体の HTTP 0 回: ${r.http}`);
  }
  // 新しい印の team の read: 今の所属（t2）の記憶は返し、旧い所属（t1）の記憶は断る
  w.on = teamRow("t2");
  const ok = await w.cli(READ("aaaa0002"), { ref: REF_A });
  assert.equal(dataOf(ok).id, "m1");
  assert.ok(ok.http.includes("GET /me"), `team の read は /me で今の所属を確かめ直す: ${ok.http}`);
  w.on = teamRow("t1");
  const ng = await w.cli(READ("aaaa0002"), { ref: REF_A });
  assert.equal(errOf(ng).code, "DENIED", "旧い所属の team の記憶");
  w.on = null;
});

// ---- turns.json の 401・403 を Adapter で流す ----

type ScnStep = { event: string; turn?: string; context?: number; text?: string; statusCli?: number };
type Scn = { name: string; steps: ScnStep[]; expect: Record<string, unknown>; capabilities?: { turnCommands?: boolean } };
const SPEC = "../../docs/superpowers/specs/2026-12-14-agent-runtime/";
const scenarios = JSON.parse(readFileSync(new URL(SPEC + "examples/turns.json", import.meta.url), "utf8")) as Scn[];

/**
 * turns.json の手順を runHook の入力と偽のサービスの応答に変える。turn → random8、context の数値 → その発言の POST /context の状態、
 * statusCli の数値 → 状態表示の差し替え口の outcome（401・403 は auth）、capabilities.turnCommands:false → summary。
 */
async function replay(sc: Scn): Promise<Record<string, unknown>> {
  const w = world(sc.capabilities?.turnCommands === false ? "summary" : "index");
  const blocks: unknown[] = [];
  let lastUps: string | null = null;
  let statusCalls = 0;
  for (const st of sc.steps) {
    if (st.event === "user_message") {
      if (st.turn) w.ids.push(st.turn);
      const code = st.context;
      w.on = code === undefined ? null : (q) => (q.path === "/context/demo" ? json({ detail: "x" }, code) : undefined);
      const over: Partial<HookIo> = {};
      if (st.statusCli !== undefined) {
        const sc2 = st.statusCli;
        over.statusFile = join(w.dir, "status-entry");
        over.runStatus = async (): Promise<StatusResult> => {
          statusCalls++;
          return { outcome: sc2 === 401 || sc2 === 403 ? "auth" : "ok", output: "状態", pgid: null };
        };
      }
      lastUps = await w.hook("UserPromptSubmit", ups(st.text ?? "作業"), over);
      w.on = null;
    } else if (st.event === "turn_ended") {
      const out = await w.hook("Stop", stopIn());
      if (out !== "") blocks.push(JSON.parse(out));
    } else {
      throw new Error(`${sc.name}: 変換できない手順 ${st.event}`);
    }
  }
  const s = sessionOf(w);
  const first = sc.steps.find((x) => x.turn)?.turn;
  const rec = first ? s?.turns[first] : undefined;
  const state = storeOf(w).read(w.t).state;
  const got: Record<string, unknown> = {};
  for (const k of Object.keys(sc.expect)) {
    switch (k) {
      case "blocks": got[k] = blocks; break;
      case "mode": got[k] = lastUps === "" ? null : lastUps; break;
      case "latest": got[k] = s?.latest ?? null; break;
      case "contextCalls": got[k] = w.stub.requests.filter((q) => q.path === "/context/demo").length; break;
      case "statusCalls": got[k] = statusCalls; break;
      case "status": got[k] = rec && rec.status !== "exempt" ? rec.status : null; break;
      case "identityCached": got[k] = state === "fresh" || state === "expired"; break;
      default: throw new Error(`${sc.name}: 比べられない期待値 ${k}`);
    }
  }
  assert.equal(state, "revoked", `${sc.name}: 本人のキャッシュは revoked`);
  return got;
}

test("identity-cached-replay: index-401・summary-403・status-unauthorized を runHook で流す → キャッシュは revoked、出力・要求の数・状態は turns.json の期待のまま", async () => {
  for (const name of ["index-401", "summary-403", "status-unauthorized"]) {
    const sc = scenarios.find((s) => s.name === name);
    assert.ok(sc, `turns.json に ${name}`);
    assert.equal(sc!.expect.identityCached, false, `${name}: 試験の前提`);
    assert.deepEqual(await replay(sc!), sc!.expect, name);
  }
});

// ---- PR #210 レビュー A: 401 / 403 はヘッダーで決める ----

test("hook-auth-by-header: /me・/context（index・summary）・互換 GET の 401 / 403 は、本文が完了・途中で切れる・届かないのどれでも、キャッシュは revoked、出力・印・injected・次の Stop の block・後の通信なし", async () => {
  const cases = [
    { match: "GET /me", mode: "index", log: ["GET /me"] },
    { match: "GET /me", mode: "summary", log: ["GET /me"] },
    { match: "POST /context/demo", mode: "index", log: ["GET /me", "POST /context/demo"] },
    { match: "POST /context/demo", mode: "summary", log: ["GET /me", "POST /context/demo"] },
    { match: "GET /context/demo", mode: "summary", log: ["GET /me", "POST /context/demo", "GET /context/demo"] },
  ] as const;
  for (const c of cases) {
    for (const status of [401, 403]) {
      for (const shape of ["complete", "truncated", "no-body"] as BodyShape[]) {
        const label = `${c.match} ${c.mode} ${status} ${shape}`;
        const w = world(c.mode);
        const srv = await rawServer(status, shape);
        try {
          // 前の発言（成功）で本人のキャッシュとセッションを作り、期限を過ぎさせる
          assert.notEqual(await w.hook("UserPromptSubmit", ups("前の発言")), "", `${label}: 試験の前提`);
          w.t += 300_000;
          assert.equal(storeOf(w).read(w.t).state, "expired", `${label}: 試験の前提`);
          const prev = sessionOf(w)!;
          if (c.match === "GET /context/demo") w.on = (q) => (q.method === "POST" ? json({}, 405) : undefined);
          const log: string[] = [];
          const t0 = Date.now();
          const out = await w.hook("UserPromptSubmit", ups("次の発言"), { fetch: srv.route(c.match, w.stub.fetch, log) });
          const spent = Date.now() - t0;
          assert.equal(out, "", `${label}: 出力なし`);
          assert.equal(storeOf(w).read(w.t).state, "revoked", `${label}: キャッシュ`);
          assert.deepEqual(log, c.log, `${label}: 互換 GET・/health に切り替えない`);
          assert.ok(spent < 1000, `${label}: 本文を待たない（${spent} ms）`);
          assert.equal(routeOf(w)!.stopTurn, null, `${label}: stopTurn`);
          const s = sessionOf(w)!;
          assert.deepEqual(Object.keys(s.turns), Object.keys(prev.turns), `${label}: 新しい印なし`);
          assert.deepEqual(s.injected, prev.injected, `${label}: injected`);
          // /me で断られた発言はセッションに触れない。/context まで進んだ発言は区切りで前の印を外すだけ
          assert.equal(s.latest, c.match === "GET /me" ? prev.latest : null, `${label}: latest`);
          const n = w.stub.requests.length;
          assert.equal(await w.hook("Stop", stopIn()), "", `${label}: 次の Stop は止めない`);
          assert.equal(w.stub.requests.length, n);
        } finally {
          await srv.close();
        }
      }
    }
  }
});

test("hook-auth-fresh-cache: 本人のキャッシュが新しく /me を呼ばない index の /context が途中で切れた 401 / 403 でも、到達の確認（/health）に切り替えず無効にする", async () => {
  for (const status of [401, 403]) {
    const w = world();
    await issue(w, "aaaa0001");
    const srv = await rawServer(status, "truncated");
    try {
      const log: string[] = [];
      assert.equal(storeOf(w).read(w.t).state, "fresh", "試験の前提");
      assert.equal(await w.hook("UserPromptSubmit", ups("次の発言"), { fetch: srv.route("POST /context/demo", w.stub.fetch, log) }), "");
      assert.deepEqual(log, ["POST /context/demo"], `${status}: /me も /health も呼ばない`);
      assert.equal(storeOf(w).read(w.t).state, "revoked", `${status}`);
      assert.deepEqual([sessionOf(w)!.latest, routeOf(w)!.stopTurn], [null, null], `${status}`);
    } finally {
      await srv.close();
    }
  }
});

test("hook-error-by-header: /context の 400・404・405・429・500・503 は、本文が完了・途中で切れる・届かないで同じ結果。index は出力・印・次の Stop の block なし、summary の 405 だけ互換 GET をちょうど 1 回送って見せる。キャッシュは無効にしない", async () => {
  const cases: Parameters<typeof eachCase>[0] = [];
  const runCase = (mode: "index" | "summary", match: string, status: number, shape: BodyShape, cache: "fresh" | "expired") => async () => {
    const w = world(mode);
    const srv = await rawServer(status, shape);
    try {
      assert.notEqual(await w.hook("UserPromptSubmit", ups("前の発言")), "", "試験の前提");
      if (cache === "expired") w.t += 300_000;
      const prev = sessionOf(w)!;
      const gen = storeOf(w).genNow();
      if (match === "GET /context/demo") w.on = (q) => (q.method === "POST" ? json({}, 405) : undefined);
      const log: string[] = [];
      const t0 = Date.now();
      const out = await w.hook("UserPromptSubmit", ups("次の発言"), { fetch: srv.route(match, w.stub.fetch, log) });
      const spent = Date.now() - t0;
      const compat = match === "GET /context/demo" || (mode === "summary" && status === 405);
      const shown = match === "POST /context/demo" && compat;
      assert.deepEqual({
        http: log, shown: out.includes("BODY-m1"), empty: out === "", stopTurn: routeOf(w)!.stopTurn, latest: sessionOf(w)!.latest,
        turns: Object.keys(sessionOf(w)!.turns), injected: sessionOf(w)!.injected, cache: storeOf(w).read(w.t).state, gen: storeOf(w).genNow(),
        block: await w.hook("Stop", stopIn()),
      }, {
        http: [...(cache === "expired" ? ["GET /me"] : []), "POST /context/demo", ...(compat ? ["GET /context/demo"] : [])],
        shown, empty: !shown, stopTurn: null, latest: null, turns: Object.keys(prev.turns), injected: prev.injected, cache: "fresh", gen, block: "",
      });
      assert.ok(spent < 1000, `本文を待たない（${spent} ms）`);
    } finally {
      await srv.close();
    }
  };
  const shapes = ["complete", "truncated", "no-body"] as BodyShape[];
  for (const mode of ["index", "summary"] as const) {
    for (const status of [400, 404, 405, 429, 500, 503]) {
      for (const shape of shapes) {
        for (const cache of ["fresh", "expired"] as const) {
          cases.push([`${mode} ${status} ${shape} ${cache}`, runCase(mode, "POST /context/demo", status, shape, cache)]);
        }
      }
    }
  }
  for (const status of [404, 500]) {
    for (const shape of shapes) cases.push([`互換 GET ${status} ${shape}`, runCase("summary", "GET /context/demo", status, shape, "fresh")]);
  }
  await eachCase(cases);
});

test("hook-status-above-599: /me・/context・互換 GET が 999 を返しても、index・summary とも終了 0 で終わり、出力・印・次の Stop の block なし。キャッシュは無効にしない", async (t) => {
  for (const [mode, match, http] of [
    ["index", "GET /me", ["GET /me"]], ["summary", "GET /me", ["GET /me"]],
    ["index", "POST /context/demo", ["GET /me", "POST /context/demo"]], ["summary", "POST /context/demo", ["GET /me", "POST /context/demo"]],
    ["summary", "GET /context/demo", ["GET /me", "POST /context/demo", "GET /context/demo"]],
  ] as const) {
    for (const shape of ["complete", "truncated", "no-body"] as BodyShape[]) await t.test(`${mode} ${match} ${shape}`, async () => {
      const w = world(mode);
      const srv = await rawServer(999, shape);
      try {
        assert.notEqual(await w.hook("UserPromptSubmit", ups("前の発言")), "", "試験の前提");
        w.t += 300_000;
        const prev = sessionOf(w)!;
        const gen = storeOf(w).genNow();
        if (match === "GET /context/demo") w.on = (q) => (q.method === "POST" ? json({}, 405) : undefined);
        const log: string[] = [];
        // w.hook は終了 0 も確かめる
        const out = await settles(w.hook("UserPromptSubmit", ups("次の発言"), { fetch: srv.route(match, w.stub.fetch, log) }));
        assert.equal(out, "", "出力なし");
        assert.deepEqual(log, http);
        assert.equal(routeOf(w)!.stopTurn, null);
        assert.deepEqual([Object.keys(sessionOf(w)!.turns), sessionOf(w)!.injected], [Object.keys(prev.turns), prev.injected], "印・injected");
        assert.deepEqual([storeOf(w).genNow(), storeOf(w).read(w.t).state], [gen, match === "GET /me" ? "expired" : "fresh"], "無効にしない");
        assert.equal(await w.hook("Stop", stopIn()), "", "次の Stop は止めない");
      } finally {
        await srv.close();
      }
    });
  }
});

// ---- PR #210 レビュー C・D2: 通信・鍵の待ちの間の設定・本人の変化 ----

/** 接続先・鍵を config.yaml、プロジェクトを .isac.yaml で決める世界（実際に途中で変わりうるのはファイルの値）。 */
function fileWorld(mode: "index" | "summary"): World {
  const w = world(mode);
  delete w.env.MEMORY_SERVICE_URL;
  delete w.env.ISAC_MEMORY_API_KEY;
  // 起点はリンクで渡す（途中で別の場所を指すように付け替えられる）
  w.env.CLAUDE_PROJECT_DIR = join(w.dir, "link");
  const other = join(w.dir, "proj2");
  mkdirSync(other);
  writeFileSync(join(other, ".isac.yaml"), "project_id: demo\n");
  writeSettings(w);
  return w;
}
function writeSettings(w: World, o: { url?: string; key?: string; yaml?: string; extra?: string } = {}): void {
  writeFileSync(join(w.env.ISAC_GLOBAL_DIR!, "config.yaml"), `memory_service_url: ${o.url ?? URL_}\nmemory_api_key: ${o.key ?? KEY_A}\n${o.extra ?? ""}`);
  writeFileSync(join(w.origin, ".isac.yaml"), o.yaml ?? "project_id: demo\n");
  relink(w, w.origin);
}
function relink(w: World, to: string): void {
  const link = join(w.dir, "link");
  // ディレクトリを指すリンクは、Node 24.0 の rmSync が断る（ERR_FS_EISDIR）
  if (existsSync(link)) unlinkSync(link);
  symlinkSync(to, link);
}
const CHANGES: Record<string, (w: World) => void> = {
  project: (w) => writeSettings(w, { yaml: "project_id: other\n" }),
  broken: (w) => writeSettings(w, { yaml: "project_id: 'broken id'\n" }),
  key: (w) => writeSettings(w, { key: KEY_C }),
  url: (w) => writeSettings(w, { url: "http://other.test" }),
  origin: (w) => relink(w, join(w.dir, "proj2")),
};
/** 出力も保存もしていないことと、設定を戻した次の Stop が止めず通信もしないことを確かめる。 */
async function assertNothingIssued(w: World, out: string, log: string[], label: string): Promise<void> {
  assert.equal(out, "", `${label}: 出力`);
  assert.deepEqual(w.stub.requests.map((q) => `${q.method} ${q.url.split("?")[0]}`), log, `${label}: 要求（再送・別の接続先なし）`);
  const s = sessionOf(w);
  assert.deepEqual([routeOf(w)!.stopTurn, routeOf(w)!.stopGen, s?.latest ?? null, s?.injected ?? [], Object.keys(s?.turns ?? {})],
    [null, undefined, null, [], []], `${label}: 保存`);
  writeSettings(w);
  assert.equal(await w.hook("Stop", stopIn()), "", `${label}: 次の Stop`);
  assert.equal(w.stub.requests.length, log.length, `${label}: Stop は HTTP 0 回`);
}
/** キャッシュの本人・所属だけを替える（別の処理が同じ世代で取り直した後の状態）。 */
async function saveIdentity(w: World, over: { teamId?: string; principal?: string; userId?: string }): Promise<void> {
  const s = storeOf(w);
  const r = s.read(w.t);
  assert.equal(await s.save({ ...r.identity!, ...over }, w.t, r.stamp), "saved", "試験の前提");
}
/** 設定の変化と、同じ世代での所属の変化。 */
const CHANGES_TEAM: Record<string, (w: World) => void | Promise<void>> = { ...CHANGES, team: (w) => saveIdentity(w, { teamId: "t2" }) };
/**
 * 別の接続で鍵を持ち、handle がその鍵を待って sleep した時に change を流してから放す。時間に頼らないので、変わるのは必ず
 * 通信と照らし直しが済んで鍵を待っている間になる。waited() が真でなければ、鍵の待ちを通っていない。
 */
function changeWhileWaiting(w: World, lock: [kind: "route" | "session", key: string], change: (w: World) => void | Promise<void>) {
  let h: ReturnType<typeof hold> | null = null;
  let waited = false;
  return {
    arm(): void { h = hold(lockFile(w.paths, lock[0], lock[1])); },
    waited: () => waited,
    handle: ((ctx, ...rest) => handleDetailed({
      ...ctx,
      lock: {
        ...ctx.lock,
        sleep: async (ms) => {
          if (h !== null) {
            const held = h;
            h = null;
            waited = true;
            try { await change(w); } finally { held.release(); }
          }
          await ctx.lock.sleep(ms);
        },
      },
    }, ...rest)) as typeof handleDetailed,
  };
}
const ME = `GET ${URL_}/me`;
const POST = `POST ${URL_}/context/demo`;
const GET = `GET ${URL_}/context/demo`;

test("settings-changed-during-context: /context の間に project・鍵・接続先が変わる・.isac.yaml が壊れると、index も summary も出力・印・injected なし、再送なし、次の Stop も止めない", async () => {
  for (const mode of ["index", "summary"] as const) {
    for (const [name, change] of Object.entries(CHANGES)) {
      const w = fileWorld(mode);
      w.on = (q) => { if (q.path === "/context/demo") change(w); return undefined; };
      await assertNothingIssued(w, await w.hook("UserPromptSubmit", ups("発言")), [ME, POST], `${mode} ${name}`);
    }
  }
});

test("settings-changed-around-compat-get: summary の POST が 405 を返す間に設定・所属が変われば互換 GET を送らず、互換 GET の間に変わればその本文を出さない", async () => {
  for (const [name, change] of Object.entries(CHANGES_TEAM)) {
    for (const when of ["POST", "GET"] as const) {
      const w = fileWorld("summary");
      w.on = (q) => (q.path === "/context/demo" && q.method === "POST" ? json({}, 405) : undefined);
      const out = await w.hook("UserPromptSubmit", ups("発言"), {
        fetch: async (u, i) => {
          const r = await w.stub.fetch(u, i);
          if (String(u).includes("/context/demo") && (i?.method ?? "GET") === when) await change(w);
          return r;
        },
      });
      await assertNothingIssued(w, out, when === "POST" ? [ME, POST] : [ME, POST, GET], `${name} ${when}`);
    }
  }
});

test("settings-rewritten-same: /context の間に .isac.yaml・config.yaml を同じ値で書き直しても、照合に使わない項目（context_mode）だけが変わっても、通常どおり案内する", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = fileWorld(mode);
    delete w.env.ISAC_CONTEXT_MODE;
    writeSettings(w, { extra: `context_mode: ${mode}\n` });
    w.on = (q) => {
      if (q.path === "/context/demo") writeSettings(w, { yaml: "# 書き直し\nproject_id: demo\n", extra: `context_mode: ${mode === "index" ? "summary" : "index"}\n` });
      return undefined;
    };
    const out = await w.hook("UserPromptSubmit", ups("発言"));
    if (mode === "index") {
      assert.equal(routeOf(w)!.stopTurn, turnOf(out));
      assert.notEqual(turnOf(out), null);
    } else {
      assert.ok(out.includes("BODY-m1"), out);
      assert.deepEqual(sessionOf(w)!.injected, ["m1"]);
    }
  }
});

test("changed-during-relock: /context の後に経路の鍵を待つ間に、所属・本人・設定が変わると、index も summary も何も保存せず出力もしない。変わらなければ案内する", async () => {
  const during: Record<string, (w: World) => void | Promise<void>> = {
    none: () => {},
    principal: (w) => saveIdentity(w, { principal: U2, userId: "u2" }),
    ...CHANGES_TEAM,
  };
  for (const mode of ["index", "summary"] as const) {
    for (const [name, change] of Object.entries(during)) {
      const label = `${mode} ${name}`;
      const w = fileWorld(mode);
      const wait = changeWhileWaiting(w, ["route", RIDX], change);
      w.on = (q) => { if (q.path === "/context/demo") wait.arm(); return undefined; };
      const out = await w.hook("UserPromptSubmit", ups("発言"), { handle: wait.handle });
      assert.ok(wait.waited(), `${label}: 試験の前提（鍵を待った）`);
      if (name === "none") {
        assert.notEqual(out, "", `${label}: 対照`);
        continue;
      }
      await assertNothingIssued(w, out, [ME, POST], label);
    }
  }
});

test("settings-changed-before-output: 状態を保存した後・出力の前に設定が変わっても、発言の案内・状態表示・Stop の block を出さない", async () => {
  // 発言と Stop: 本物の handle が戻った直後に変える
  for (const [name, change] of Object.entries(CHANGES)) {
    for (const mode of ["index", "summary"] as const) {
      const w = fileWorld(mode);
      let guided = false;
      const out = await w.hook("UserPromptSubmit", ups("発言"), {
        handle: async (...a) => { const r = await handleDetailed(...a); guided = r.effect.guidance !== undefined; change(w); return r; },
      });
      assert.deepEqual([guided, out], [true, ""], `${mode} ${name}`);
    }
    {
      const w = fileWorld("index");
      await issue(w, "aaaa0001");
      let blocked = false;
      const out = await w.hook("Stop", stopIn(), {
        handle: async (...a) => { const r = await handleDetailed(...a); blocked = r.effect.block !== undefined; change(w); return r; },
      });
      assert.deepEqual([blocked, out], [true, ""], `Stop ${name}`);
    }
    {
      const w = fileWorld("index");
      const out = await w.hook("UserPromptSubmit", ups("isac status"), {
        statusFile: join(w.dir, "status-entry"),
        runStatus: async (): Promise<StatusResult> => { change(w); return { outcome: "ok", output: "状態", pgid: null }; },
      });
      assert.equal(out, "", `状態表示 ${name}`);
    }
  }
});

test("settings-changed-during-stop: Stop が経路の鍵を待つ間に設定・所属が変わると、止めも確定もしない。設定を戻した Stop は 1 回止める", async () => {
  for (const [name, change] of Object.entries(CHANGES_TEAM)) {
    const w = fileWorld("index");
    await issue(w, "aaaa0001");
    const before = rawSession(w);
    const wait = changeWhileWaiting(w, ["route", RIDX], change);
    wait.arm();
    assert.equal(await w.hook("Stop", stopIn(), { handle: wait.handle }), "", name);
    assert.ok(wait.waited(), `${name}: 試験の前提`);
    assert.equal(rawSession(w), before, `${name}: 状態を変えない`);
    writeSettings(w);
    if (name === "team") await saveIdentity(w, { teamId: "t1" });
    assert.notEqual(await w.hook("Stop", stopIn()), "", `${name}: 戻した後`);
  }
});

const rawRoute = (w: World) => readFileSync(join(w.paths.routes, `${RIDX}.json`), "utf8");
const restore = async (w: World, name: string) => {
  writeSettings(w);
  if (name === "team") await saveIdentity(w, { teamId: "t1" });
};

test("settings-changed-during-stop-reset: clear のリセットが経路に残っているとき、Stop の鍵の待ちの間に設定・所属が変わると、リセットを当てず、前の報告を確定せず、送信役も起動しない。戻した Stop（と、変わらない Stop）は当てて確定し起動する", async () => {
  for (const [name, change] of Object.entries({ none: () => {}, ...CHANGES_TEAM } as typeof CHANGES_TEAM)) {
    const w = fileWorld("index");
    await aShowsAndReports(w);
    const hs = hold(lockFile(w.paths, "session", REF_A));
    try { assert.equal(await w.hook("SessionStart", ssIn("clear")), ""); } finally { hs.release(); }
    const before = [rawSession(w), rawRoute(w)];
    assert.equal(sessionOf(w)!.turns.aaaa0001.status, "open", `${name}: 試験の前提（リセットは当たっていない）`);
    assert.equal(typeof routeOf(w)!.resetAll, "string", `${name}: 試験の前提`);
    const spawned: string[] = [];
    const spawnBackground = (k: "usage") => { spawned.push(k); };
    const wait = changeWhileWaiting(w, ["route", RIDX], change);
    wait.arm();
    assert.equal(await w.hook("Stop", stopIn(), { handle: wait.handle, spawnBackground }), "", name);
    assert.ok(wait.waited(), `${name}: 試験の前提`);
    if (name !== "none") {
      assert.deepEqual([rawSession(w), rawRoute(w)], before, `${name}: セッションも経路も変えない`);
      assert.deepEqual(spawned, [], `${name}: 送信役`);
      await restore(w, name);
      assert.equal(await w.hook("Stop", stopIn(), { spawnBackground }), "", name);
    }
    assert.deepEqual([sessionOf(w)!.turns.aaaa0001.status, sessionOf(w)!.displayGen, spawned], ["reported", 1, ["usage"]], `${name}: 変わらなければ当てる`);
  }
});

test("changed-before-second-half: /me の間・後半の鍵の待ちの間に設定・所属が変わった発言は、前のセッションを書き換えず、確定・送信役の起動・状態表示・/context をしない。変わらなければ今までどおり", async () => {
  for (const mode of ["index", "summary"] as const) {
    for (const when of ["me", "lock"] as const) {
      const cases: typeof CHANGES_TEAM = { none: () => {}, ...(when === "me" ? CHANGES : CHANGES_TEAM) };
      for (const [name, change] of Object.entries(cases)) {
        for (const text of ["次の発言", "isac status"]) {
          const label = `${mode} ${when} ${name} ${text}`;
          const w = fileWorld("index");
          await aShowsAndReports(w);
          w.env.ISAC_CONTEXT_MODE = mode;
          w.t += 300_000;   // /me で取り直す
          const before = rawSession(w);
          const n = w.stub.requests.length;
          const spawned: string[] = [];
          let status = 0;
          const wait = changeWhileWaiting(w, ["session", REF_A], change);
          w.on = (q) => {
            if (q.path === "/me") { if (when === "me") void change(w); else wait.arm(); }
            return undefined;
          };
          const out = await w.hook("UserPromptSubmit", ups(text), {
            handle: wait.handle, spawnBackground: (k) => { spawned.push(k); }, statusFile: join(w.dir, "status-entry"),
            runStatus: async (): Promise<StatusResult> => { status++; return { outcome: "ok", output: "状態", pgid: null }; },
          });
          w.on = null;
          assert.equal(wait.waited(), when === "lock", `${label}: 試験の前提`);
          const log = w.stub.requests.slice(n).map((q) => `${q.method} ${q.url}`);
          if (name === "none") {
            assert.notEqual(out, "", `${label}: 対照`);
            assert.deepEqual([sessionOf(w)!.turns.aaaa0001.status, spawned, status], ["reported", ["usage"], text === "isac status" ? 1 : 0], label);
            continue;
          }
          assert.deepEqual([out, log, spawned, status], ["", [ME], [], 0], label);
          assert.equal(rawSession(w), before, `${label}: 前のセッションを変えない`);
          assert.equal(routeOf(w)!.stopTurn, null, `${label}: 経路の区切りは残る`);
        }
      }
    }
  }
});

test("changed-during-session-start: startup・clear・compact・resume がセッションの鍵を待つ間に設定・所属が変わると、セッションを変えない（送信役は 1 回起こす）。startup・clear のリセットは経路に残り、戻した後に当たる", async () => {
  for (const source of ["startup", "clear", "compact", "resume"]) {
    for (const [name, change] of Object.entries({ none: () => {}, ...CHANGES_TEAM } as typeof CHANGES_TEAM)) {
      const label = `${source} ${name}`;
      const w = fileWorld("index");
      await aShowsAndReports(w);
      const before = rawSession(w);
      const spawned: string[] = [];
      const spawnBackground = (k: "usage") => { spawned.push(k); };
      const wait = changeWhileWaiting(w, ["session", REF_A], change);
      wait.arm();
      assert.equal(await w.hook("SessionStart", ssIn(source), { handle: wait.handle, spawnBackground }), "", label);
      assert.ok(wait.waited(), `${label}: 試験の前提`);
      const resets = source === "startup" || source === "clear";
      if (resets) assert.equal(typeof routeOf(w)!.resetAll, "string", `${label}: リセットは経路に残る`);
      if (name !== "none") {
        assert.equal(rawSession(w), before, `${label}: セッションを変えない`);
        // SessionStart の usage は後半の成否に関わらず 1 回（Phase 3D）
        assert.deepEqual(spawned, ["usage"], label);
        if (!resets) continue;
        await restore(w, name);
        spawned.length = 0;
        assert.equal(await w.hook("Stop", stopIn(), { spawnBackground }), "", label);
      }
      const s = sessionOf(w)!;
      assert.deepEqual([s.displayGen, s.turns.aaaa0001.status, spawned],
        [source === "resume" ? 0 : 1, resets ? "reported" : "open", ["usage"]], `${label}: 変わらなければ今までどおり`);
    }
  }
});

test("changed-before-first-context: 状態表示の子・マスクの間に設定・所属が変わると、最初の POST /context も送らない。変わらなければ送る", async () => {
  for (const via of ["status", "mask"] as const) {
    for (const mode of via === "status" ? ["summary"] as const : ["index", "summary"] as const) {
      for (const [name, change] of Object.entries({ none: () => {}, ...CHANGES_TEAM } as typeof CHANGES_TEAM)) {
        const label = `${via} ${mode} ${name}`;
        const w = fileWorld(mode);
        const out = await w.hook("UserPromptSubmit", ups(via === "status" ? "isac status" : "発言"), {
          ...(via === "mask" ? { mask: async (x: string) => { await change(w); return x; } } : {
            statusFile: join(w.dir, "status-entry"),
            runStatus: async (): Promise<StatusResult> => { await change(w); return { outcome: "ok", output: "状態", pgid: null }; },
          }),
        });
        if (name === "none") {
          assert.notEqual(out, "", label);
          assert.deepEqual(w.stub.log(), ["GET /me", "POST /context/demo"], label);
        } else await assertNothingIssued(w, out, [ME], label);
      }
    }
  }
});

test("settings-recheck-no-salt-write: 設定の照らし直しは塩を作り直さない（鍵の中では読むだけ）", async () => {
  const w = fileWorld("index");
  let calls = 0;
  const out = await w.hook("UserPromptSubmit", ups("発言"), { salt: (p) => { calls++; return fingerprintSalt(p); } });
  assert.notEqual(turnOf(out), null);
  assert.equal(calls, 1);
});

// ---- PR #210 レビュー D1: 同じ本人の所属が変わった後の、旧い印の report・none ----

/** 本物のキャッシュの所属を team に替える（別の処理が /me で取り直した後の状態）。expired なら期限を過ぎさせる。 */
async function cacheTeam(w: World, team: string | null, age: "fresh" | "expired"): Promise<void> {
  const s = storeOf(w);
  const r = s.read(w.t);
  assert.equal(await s.save({ ...r.identity!, teamId: team }, w.t, r.stamp), "saved", "試験の前提");
  w.keys[KEY_A] = { userId: "u1", teamId: team, shared: false };
  if (age === "expired") w.t += 300_000;
  assert.deepEqual([s.read(w.t).state, s.read(w.t).identity!.teamId], [age, team], "試験の前提");
}
const NONE = (turn: string) => ({ v: 1, op: "none", input: { turn } });
const rawSession = (w: World) => readFileSync(join(w.paths.sessions, `${REF_A}.json`), "utf8");

test("cached-team-change: キャッシュ（fresh・expired）だけが新しい所属を知っているとき、旧い印の report・none は HTTP 0 回で DENIED、状態・世代は変わらない。同じ所属・不明なら受ける", async () => {
  const changes: [string | null, string | null][] = [["t1", "t2"], ["t1", null], [null, "t1"], ["t1", "t1"], [null, null]];
  for (const op of ["report", "none"]) {
    const prepare = async (team: string | null) => {
      const w = world();
      w.keys[KEY_A] = { userId: "u1", teamId: team, shared: false };
      await issue(w, "aaaa0001");
      if (op === "report") await showM1(w, REF_A, "aaaa0001");
      assert.equal(sessionOf(w)!.binding.teamId, team, "試験の前提");
      return w;
    };
    const req = op === "report" ? REPORT("aaaa0001") : NONE("aaaa0001");
    for (const [from, to] of changes) {
      for (const age of ["fresh", "expired"] as const) {
        const label = `${op} ${from}→${to} ${age}`;
        const w = await prepare(from);
        await cacheTeam(w, to, age);
        const before = rawSession(w);
        const gen = storeOf(w).genNow();
        const r = await w.cli(req, { ref: REF_A });
        if (from === to) assert.equal(dataOf(r).recorded, true, label);
        else {
          assert.deepEqual([errOf(r).code, r.exitCode], ["DENIED", 3], label);
          assert.equal(rawSession(w), before, `${label}: 状態を変えない`);
          // 未発行の印は、所属の不一致より先に CONFLICT
          const none = await w.cli({ ...req, input: { ...req.input, turn: "ffff0000" } }, { ref: REF_A });
          assert.deepEqual([errOf(none).code, errOf(none).message], ["CONFLICT", "この印は発行されていません"], label);
        }
        assert.deepEqual(r.http, [], `${label}: HTTP 0 回`);
        assert.deepEqual([storeOf(w).genNow(), storeOf(w).read(w.t).state], [gen, age], `${label}: 無効にしない`);
      }
    }
    // 不明（無効化の後）は受ける
    const w = await prepare("t1");
    await cacheTeam(w, "t2", "fresh");
    await storeOf(w).revoke();
    const r = await w.cli(req, { ref: REF_A });
    assert.equal(dataOf(r).recorded, true, `${op} 不明`);
    assert.deepEqual(r.http, []);
  }
});

test("cached-team-change-closed: 確定済みの旧い所属の印への report・none は、キャッシュが新しい所属なら DENIED、同じ所属なら CONFLICT", async () => {
  for (const req of [REPORT("aaaa0001"), NONE("aaaa0001")]) {
    const w = world();
    await aShowsAndReports(w);
    assert.equal(await w.hook("Stop", stopIn()), "");
    assert.equal(sessionOf(w)!.turns.aaaa0001.status, "reported", "試験の前提");
    const before = rawSession(w);
    assert.deepEqual([errOf(await w.cli(req, { ref: REF_A })).code, rawSession(w)], ["CONFLICT", before], req.op);
    await cacheTeam(w, "t2", "fresh");
    const r = await w.cli(req, { ref: REF_A });
    assert.deepEqual([errOf(r).code, r.http, rawSession(w)], ["DENIED", [], before], req.op);
  }
});

test("cached-team-change-find: 期限切れのキャッシュが別の所属でも find はまず /me で確かめる。/me が 503 なら DENIED で免除せず、今の所属が印と同じなら通す", async () => {
  {
    const w = world();
    await issue(w, "aaaa0001");
    await cacheTeam(w, "t2", "expired");
    const before = rawSession(w);
    w.on = (q) => (q.path === "/me" ? json({}, 503) : undefined);
    const r = await w.cli(FIND("aaaa0001"), { ref: REF_A });
    assert.deepEqual([errOf(r).code, r.exitCode, r.http], ["DENIED", 3, ["GET /me"]]);
    assert.equal(sessionOf(w)!.turns.aaaa0001.status, "open", "免除しない");
    assert.equal(rawSession(w), before);
  }
  {
    const w = world();
    await issue(w, "aaaa0001");
    await cacheTeam(w, "t2", "expired");
    w.keys[KEY_A] = { userId: "u1", teamId: "t1", shared: false };
    w.on = findM1;
    const r = await w.cli(FIND("aaaa0001"), { ref: REF_A });
    assert.deepEqual([dataOf(r).scene, r.http], [[M1], ["GET /me", `POST ${FIND_PATH}`]], "取り直した所属で判定する");
  }
});

// ---- PR #210 レビュー B: 経路が消えた・壊れたときに、別の起点が元のセッションに触れない（仮の経路） ----

const ROOT_SKIP = typeof process.getuid === "function" && process.getuid() === 0
  ? "root はファイルの権限を無視するので、書けなくする試験は意味を持たない（CI は root でない）" : false;
const T_OLD = "aaaa0001";
const T_NEW = "bbbb0002";
type Loss = "missing" | "corrupt";
const LOSSES: readonly Loss[] = ["missing", "corrupt"];
type HandleOver = NonNullable<HookIo["handle"]>;
const routeFile = (w: World) => join(w.paths.routes, `${RIDX}.json`);
const contextLog = (w: World, from: number) => w.stub.requests.slice(from).filter((q) => q.path.startsWith("/context/"));

/** 会話の起点の記録（fix210-6 R1）。 */
const recordFile = (w: World) => join(w.paths.root, "origins", `${RIDX}.json`);
const rawRecord = (w: World) => (existsSync(recordFile(w)) ? readFileSync(recordFile(w), "utf8") : null);
/** 起点の記録を O1（保存したセッションの起点）のものにする。 */
function seedRecord(w: World, originHash = sessionOf(w)!.binding.originHash): void {
  mkdirSync(join(w.paths.root, "origins"), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile(w), JSON.stringify({ v: 1, originHash, confirmedAt: new Date(T0).toISOString() }), { mode: 0o600 });
}
/**
 * 起点 O1 で m1 を見せて報告し、経路だけを失った世界と、起点だけが違う環境変数（O2）。
 * 起点の記録は既定では消す（記録の無い以前の状態。残ったセッションの照合と探索だけで守れることを確かめる）。record:true なら残す。
 */
async function lostRoute(loss: Loss, o: { record?: boolean } = {}): Promise<{ w: World; env2: NodeJS.ProcessEnv; session: string }> {
  const w = world();
  const second = join(w.dir, "second");
  mkdirSync(second);
  writeFileSync(join(second, ".isac.yaml"), "project_id: demo\n");
  await aShowsAndReports(w, T_OLD);
  loseRoute(w, loss);
  if (o.record) seedRecord(w);
  else rmSync(recordFile(w), { force: true });
  return { w, env2: { ...w.env, CLAUDE_PROJECT_DIR: second }, session: rawSession(w) };
}
function loseRoute(w: World, loss: Loss): void {
  if (loss === "missing") unlinkSync(routeFile(w));
  else writeFileSync(routeFile(w), "{");
}
/** 外に出る動き（出力・/context・送信役・状態表示・起点違いの診断）を数えて Hook を流す。 */
async function observed(w: World, name: ClaudeHookName, input: unknown, over: Partial<HookIo> = {}) {
  const n = w.stub.requests.length;
  const spawned: string[] = [];
  const diags: string[] = [];
  let status = 0;
  const out = await w.hook(name, input, {
    spawnBackground: (k) => { spawned.push(k); }, diag: (d) => { diags.push(d.reason); }, statusFile: join(w.dir, "status-entry"),
    runStatus: async (): Promise<StatusResult> => { status++; return { outcome: "ok", output: "状態", pgid: null }; },
    ...over,
  });
  return { name, out, posts: contextLog(w, n).length, spawned, status, mismatch: diags.filter((d) => d === "ORIGIN_MISMATCH").length };
}
const NOTHING = { out: "", posts: 0, spawned: [] as string[], status: 0 };
/**
 * 外に出る動き。SessionStart は起点・本人・鍵に関係なく送信役をちょうど 1 回起こす（Phase 3D。送るかは送信役が決める）ので、
 * その 1 回だけを除いて比べる。0 回や 2 回以上なら NOTHING と一致しない。
 */
const quiet = (r: Awaited<ReturnType<typeof observed>>) => ({
  out: r.out, posts: r.posts, status: r.status,
  spawned: r.name !== "SessionStart" ? r.spawned
    : r.spawned.length === 1 && r.spawned[0] === "usage" ? [] : ["SessionStart の起動が usage 1 回でない", ...r.spawned],
});
/** O1 の次の発言が通常どおり: 案内が出て、m1 を除き、前の印を 1 回だけ確定し、経路は O1 に確定している。 */
async function o1Prompts(w: World, turn = T_NEW, excluded: string[] | null = ["m1"]): Promise<void> {
  w.ids.push(turn);
  const n = w.stub.requests.length;
  const r = await observed(w, "UserPromptSubmit", ups("O1 の次の発言"));
  assert.equal(turnOf(r.out), turn, "O1 の案内が出る");
  assert.deepEqual((contextLog(w, n)[0].body as { exclude_ids?: string[] }).exclude_ids ?? null, excluded, "O1 の除外する ID");
  assert.deepEqual([sessionOf(w)!.turns[T_OLD].status, r.spawned], ["reported", ["usage"]], "前の印を 1 回だけ確定する");
  const route = routeOf(w)!;
  assert.deepEqual([route.provisional, route.stopTurn, route.sessionRef], [undefined, turn, REF_A], "経路は確定している");
}
/** 後半の鍵の待ちの上限を短くする（時間切れの試験を速くする）。 */
const shortWait: HandleOver = (ctx, ports, event, o) =>
  handleDetailed(ctx, ports, event, o?.boundary && { boundary: { ...o.boundary, budget: { ...o.boundary.budget, limitMs: 40 } } });
/** 前半だけで止まる（後半が走る前に別の発言が割り込む）模擬。 */
const firstHalfOnly: HandleOver = async () => ({ effect: { enqueue: [] }, queued: [] });

const O2_EVENTS: Record<string, { name: ClaudeHookName; input: unknown; mode: "index" | "summary" }> = {
  index: { name: "UserPromptSubmit", input: ups("O2 の発言"), mode: "index" },
  summary: { name: "UserPromptSubmit", input: ups("O2 の発言"), mode: "summary" },
  status: { name: "UserPromptSubmit", input: ups("isac status"), mode: "summary" },
  startup: { name: "SessionStart", input: ssIn("startup"), mode: "index" },
  clear: { name: "SessionStart", input: ssIn("clear"), mode: "index" },
};
for (const loss of LOSSES) {
  for (const [event, e] of Object.entries(O2_EVENTS)) {
    for (const identity of ["cached", "unknown"] as const) {
      test(`cross-origin-${loss}-${event}-${identity}: 経路を失った会話に別の起点 O2 のイベントが来ても、O1 のセッションを変えず、確定・起動・/context・状態表示なし。O1 は通常どおり続けられる`, async () => {
        const { w, env2, session } = await lostRoute(loss);
        env2.ISAC_CONTEXT_MODE = e.mode;
        if (identity === "unknown") {
          assert.equal(await storeOf(w).revoke(), "revoked");
          w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
        }
        for (const nth of [1, 2]) {
          const r = await observed(w, e.name, e.input, { env: env2 });
          assert.deepEqual(quiet(r), NOTHING, `${nth} 回目`);
          assert.equal(rawSession(w), session, `${nth} 回目: O1 のセッションは同じ`);
          if (identity === "cached") {
            assert.equal(r.mismatch, 1, `${nth} 回目: 診断`);
            assert.equal(existsSync(routeFile(w)), false, `${nth} 回目: 仮の経路を戻す`);
          } else {
            assert.deepEqual([routeOf(w)!.provisional, routeOf(w)!.stopTurn], [true, null], `${nth} 回目: 仮のまま`);
          }
        }
        w.on = null;
        w.t += 30_001;   // 通信失敗の記録が切れる
        await o1Prompts(w);
        assert.equal(sessionOf(w)!.displayGen, 0, "O2 のリセットは当たらない");
        // 確定した経路には、O2 はもう触れられない
        const after = [rawSession(w), rawRoute(w)];
        assert.deepEqual(quiet(await observed(w, e.name, e.input, { env: env2 })), NOTHING);
        assert.deepEqual([rawSession(w), rawRoute(w)], after);
      });
    }
  }
}

for (const loss of LOSSES) {
  for (const event of ["message", "startup", "clear"] as const) {
    test(`same-origin-${loss}-${event}: 同じ起点なら経路を失っても復旧する（前の報告は 1 回だけ確定、リセットは 1 回だけ、経路は確定する）`, async () => {
      const { w } = await lostRoute(loss);
      w.ids.push(T_NEW);
      const r = event === "message" ? await observed(w, "UserPromptSubmit", ups("次の発言")) : await observed(w, "SessionStart", ssIn(event));
      assert.equal(sessionOf(w)!.turns[T_OLD].status, "reported");
      assert.deepEqual(r.spawned, ["usage"]);
      assert.equal(routeOf(w)!.provisional, undefined, "確定している");
      // 壊れていた経路の発言は、今までどおり切り離しだけ（案内は次の発言から）
      assert.equal(turnOf(r.out), event === "message" && loss === "missing" ? T_NEW : null);
      const gen = event === "message" ? 0 : 1;
      assert.deepEqual([sessionOf(w)!.displayGen, sessionOf(w)!.seen], [gen, gen ? [] : ["m1"]]);
      w.ids = ["cccc0003"];
      const r2 = await observed(w, "UserPromptSubmit", ups("その次の発言"));
      assert.equal(turnOf(r2.out), "cccc0003");
      assert.deepEqual([r2.spawned, sessionOf(w)!.displayGen], [[], gen], "もう一度は確定・リセットしない");
    });
  }
}

for (const mode of ["index", "summary"] as const) {
  test(`provisional-first-conversation-${mode}: 初めての会話は、本人を確かめるまで仮の経路で、/context の時には確定している`, async () => {
    const w = world(mode);
    const seen: (true | undefined)[] = [];
    w.on = (q) => { if (q.path === "/me" || q.path === "/context/demo") seen.push(routeOf(w)!.provisional); return undefined; };
    assert.notEqual(await w.hook("UserPromptSubmit", ups("最初の発言")), "", mode);
    assert.deepEqual(seen, [true, undefined], `${mode}: /me の時は仮、/context の時は確定`);
    assert.equal(routeOf(w)!.provisional, undefined, mode);
  });
}

test("provisional-reset-kept: 同じ起点の仮の経路は resetAll を引き継ぎ、本人が分かった発言で 1 回だけ当てる", async () => {
  const { w } = await lostRoute("missing");
  assert.equal(await storeOf(w).revoke(), "revoked");
  await w.hook("SessionStart", ssIn("clear"));
  assert.deepEqual([routeOf(w)!.provisional, typeof routeOf(w)!.resetAll], [true, "string"]);
  assert.equal(sessionOf(w)!.displayGen, 0);
  await issue(w, T_NEW);
  assert.deepEqual([sessionOf(w)!.displayGen, sessionOf(w)!.seen, routeOf(w)!.provisional], [1, [], undefined]);
  await issue(w, "cccc0003");
  assert.equal(sessionOf(w)!.displayGen, 1, "1 回だけ");
});

// 前半と後半の間に、別の発言が経路を進める
const OVERTAKERS: Record<string, { by: "O1" | "O2"; name: ClaudeHookName; input: unknown; half?: true }> = {
  "o1-prompt": { by: "O1", name: "UserPromptSubmit", input: ups("後の O1 の発言") },
  "o2-first-half": { by: "O2", name: "UserPromptSubmit", input: ups("後の O2 の発言"), half: true },
  "o2-clear-half": { by: "O2", name: "SessionStart", input: ssIn("clear"), half: true },
};
for (const [outer, oe] of Object.entries({
  "o2-prompt": { by: "O2", name: "UserPromptSubmit", input: ups("先の発言") },
  "o2-startup": { by: "O2", name: "SessionStart", input: ssIn("startup") },
  "o1-startup": { by: "O1", name: "SessionStart", input: ssIn("startup") },
} as Record<string, { by: "O1" | "O2"; name: ClaudeHookName; input: unknown }>)) {
  for (const [later, le] of Object.entries(OVERTAKERS)) {
    if (oe.by === "O1" && le.by === "O1") continue;   // 同じ起点どうしの割り込みは boundary-interleave・display-reset-once が確かめる
    test(`provisional-race-${outer}-then-${later}: 前半と後半の間に後の発言が経路を進めたら、先の後半は経路を消さず、セッションにも触れない`, async () => {
      const { w, env2 } = await lostRoute("missing");
      w.ids.push(T_NEW);
      let after: string[] = [];
      let laterPosts = 0;
      const handle: HandleOver = async (...a) => {
        const n = w.stub.requests.length;
        await w.hook(le.name, le.input, { env: le.by === "O2" ? env2 : w.env, ...(le.half ? { handle: firstHalfOnly } : {}) });
        laterPosts = contextLog(w, n).length;
        after = [rawSession(w), rawRoute(w)];
        return handleDetailed(...a);
      };
      const r = await observed(w, oe.name, oe.input, { env: oe.by === "O2" ? env2 : w.env, handle });
      assert.equal(laterPosts, le.by === "O1" ? 1 : 0, "試験の前提（/context は後の O1 の発言の分だけ）");
      assert.deepEqual(quiet(r), { ...NOTHING, posts: laterPosts });
      assert.equal(existsSync(routeFile(w)), true, "後の発言の経路を消さない");
      assert.deepEqual([rawSession(w), rawRoute(w)], after);
      if (le.by === "O1") assert.match(await w.hook("Stop", stopIn()), new RegExp(T_NEW), "O1 の印は Stop の対象のまま");
      // O1 の startup は、後の O2 に経路を取られても O1 の発言の世代の記録に残り、次の O1 の発言で当たる（m1 を除かない）
      else await o1Prompts(w, T_NEW, outer === "o1-startup" ? null : ["m1"]);
    });
  }
}

const UNVERIFIED: Record<string, { by: "O1" | "O2"; mode: "index" | "summary"; text: string }> = {
  "o1-index": { by: "O1", mode: "index", text: "発言" },
  "o1-summary": { by: "O1", mode: "summary", text: "発言" },
  "o1-status-index": { by: "O1", mode: "index", text: "isac status" },
  "o1-status-summary": { by: "O1", mode: "summary", text: "isac status" },
  "o2-summary": { by: "O2", mode: "summary", text: "発言" },
  "o2-status-index": { by: "O2", mode: "index", text: "isac status" },
};
for (const [name, c] of Object.entries(UNVERIFIED)) {
  test(`provisional-session-locked-${name}: 仮の経路のままセッションの鍵を取れなければ、確かめられないので何も送らず出さない。経路は仮のまま`, async () => {
    const { w, env2, session } = await lostRoute("missing");
    const env = { ...(c.by === "O2" ? env2 : w.env), ISAC_CONTEXT_MODE: c.mode };
    const h = hold(lockFile(w.paths, "session", REF_A));
    try { assert.deepEqual(quiet(await observed(w, "UserPromptSubmit", ups(c.text), { env, handle: shortWait })), NOTHING); } finally { h.release(); }
    assert.equal(rawSession(w), session);
    assert.deepEqual([routeOf(w)!.provisional, routeOf(w)!.stopTurn], [true, null]);
    await o1Prompts(w);
  });
}

for (const mode of ["index", "summary"] as const) {
  for (const text of ["発言", "isac status"]) {
    const label = `${mode}-${text === "発言" ? "prompt" : "status"}`;
    test(`provisional-session-corrupt-${label}: 仮の経路でセッションが壊れていれば、起点を確かめられないので何も送らず出さない。経路は仮のまま、次の発言は新しい状態で始める`, async () => {
      const { w } = await lostRoute("missing");
      writeFileSync(join(w.paths.sessions, `${REF_A}.json`), "{");
      const env = { ...w.env, ISAC_CONTEXT_MODE: mode };
      assert.deepEqual(quiet(await observed(w, "UserPromptSubmit", ups(text), { env })), NOTHING);
      assert.equal(routeOf(w)!.provisional, true);
      await issue(w, T_NEW);
      assert.equal(routeOf(w)!.provisional, undefined);
    });
    test(`provisional-confirm-fails-${label}: 仮の経路の確定を書けなければ、何も送らず出さず、セッションも書かない。経路は仮のまま`, async () => {
      const { w, session } = await lostRoute("missing");
      const env = { ...w.env, ISAC_CONTEXT_MODE: mode };
      let writes = 0;
      const handle: HandleOver = async (...a) => {
        // 後半の状態の書き込みは、起点の記録 → 経路の確定の順
        const f = await withWriteFaults(["pass", "efbig"], () => handleDetailed(...a));
        writes = f.log.targeted;
        return f.value!;
      };
      assert.deepEqual(quiet(await observed(w, "UserPromptSubmit", ups(text), { env, handle })), NOTHING);
      assert.equal(writes, 2, "確定に失敗したら後は何も書かない");
      assert.equal(rawSession(w), session);
      assert.equal(routeOf(w)!.provisional, true);
      await o1Prompts(w);
    });
  }
}

test("provisional-confirm-fails-startup: startup も、経路を確定できなければセッションに当てず、リセットは経路に残り次の発言で当たる", async () => {
  const { w, session } = await lostRoute("missing");
  const handle: HandleOver = async (...a) => (await withWriteFaults(["pass", "efbig"], () => handleDetailed(...a))).value!;   // 記録 → 経路の確定
  assert.deepEqual(quiet(await observed(w, "SessionStart", ssIn("startup"), { handle })), NOTHING);
  assert.equal(rawSession(w), session);
  assert.deepEqual([routeOf(w)!.provisional, typeof routeOf(w)!.resetAll], [true, "string"]);
  await issue(w, T_NEW);
  assert.deepEqual([sessionOf(w)!.displayGen, sessionOf(w)!.turns[T_OLD].status], [1, "reported"]);
});

test("provisional-remove-fails: 仮の経路を消せなくても仮のまま残るだけで、O1 は続けられる", { skip: ROOT_SKIP }, async () => {
  const { w, env2, session } = await lostRoute("missing");
  const handle: HandleOver = async (...a) => {
    chmodSync(w.paths.routes, 0o500);
    try { return await handleDetailed(...a); } finally { chmodSync(w.paths.routes, 0o700); }
  };
  assert.deepEqual(quiet(await observed(w, "UserPromptSubmit", ups("O2 の発言"), { env: env2, handle })), NOTHING);
  assert.equal(rawSession(w), session);
  assert.equal(routeOf(w)!.provisional, true);
  await o1Prompts(w);
});

for (const [event, e] of Object.entries(O2_EVENTS)) {
  test(`cross-origin-first-half-unwritable-${event}: 前半が経路に書けなくても（発言の値なし）、起点の違うセッションには触れない`, async () => {
    const { w, env2, session } = await lostRoute("missing");
    env2.ISAC_CONTEXT_MODE = e.mode;
    const f = await withWriteFaults(["efbig"], () => observed(w, e.name, e.input, { env: env2 }));
    assert.equal(f.error, undefined);
    assert.equal(f.log.steps[0], "efbig", "試験の前提");
    assert.deepEqual(quiet(f.value!), NOTHING);
    assert.equal(rawSession(w), session);
    assert.equal(existsSync(routeFile(w)), false);
    await o1Prompts(w);
  });
}

for (const [name, input] of [["UserPromptSubmit", ups("発言")], ["SessionStart", ssIn("clear")]] as const) {
  test(`provisional-still-valid-first-${name}: 後半の前に設定が変わった O2 は、起点の照合より先に終える（経路は仮のまま残し、診断も出さない）`, async () => {
    const { w, env2, session } = await lostRoute("missing");
    const handle: HandleOver = (...a) => {
      writeFileSync(join(env2.CLAUDE_PROJECT_DIR!, ".isac.yaml"), "project_id: other\n");
      return handleDetailed(...a);
    };
    const r = await observed(w, name, input, { env: env2, handle });
    assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 0], name);
    assert.equal(rawSession(w), session, name);
    assert.equal(routeOf(w)?.provisional, true, name);
  });
}

for (const mode of ["index", "summary"] as const) {
  for (const [name, change] of Object.entries({ none: () => {}, ...CHANGES_TEAM } as typeof CHANGES_TEAM)) {
    test(`status-recheck-before-start-${mode}-${name}: 後半がセッションの鍵の時間切れでも、設定・所属が変わっていれば状態表示の子を起動しない。変わらなければ起動する`, async () => {
      const w = fileWorld("index");
      await issue(w, T_OLD);
      w.env.ISAC_CONTEXT_MODE = mode;
      const h = hold(lockFile(w.paths, "session", REF_A));
      const handle: HandleOver = async (...a) => { await change(w); return shortWait(...a); };
      try {
        const r = await observed(w, "UserPromptSubmit", ups("isac status"), { handle });
        assert.deepEqual([r.status, r.out === ""], name === "none" ? [1, false] : [0, true]);
      } finally { h.release(); }
    });
  }
}

// 別の起点は、ふつうプロジェクトも違う（参照が違うので、同じ会話の残ったセッションを sessions/ から探して照らす）
const OTHER_O2: Record<string, { env: NodeJS.ProcessEnv; url?: string; key?: string; project?: string }> = {
  project: { env: {}, project: "other" },
  url: { env: { MEMORY_SERVICE_URL: "http://other.test" }, url: "http://other.test" },
  principal: { env: { ISAC_MEMORY_API_KEY: KEY_B }, key: KEY_B },
};
/** O2 のキャッシュに本人を入れる（/me を呼ばず、SessionStart の後半も走る）。 */
async function cacheO2(w: World, o: { url?: string; key?: string; project?: string }): Promise<void> {
  const st = identityStore(w.paths, { baseUrl: o.url ?? URL_, keyFingerprint: fp(w, o.key ?? KEY_A), projectId: o.project ?? "demo" });
  const r = await resolveIdentity(st, { baseUrl: o.url ?? URL_, apiKey: o.key ?? KEY_A }, {
    now: () => w.t, clock: Date.now, deadline: Date.now() + 2000, fetch: w.stub.fetch,
  });
  assert.equal(r.kind, "ok", "試験の前提");
}
for (const loss of LOSSES) {
  for (const [what, o] of Object.entries(OTHER_O2)) {
    for (const [event, e] of Object.entries(O2_EVENTS)) {
      for (const identity of what === "project" ? ["cached", "unknown"] as const : ["cached"] as const) {
        test(`other-${what}-${loss}-${event}-${identity}: 起点と一緒に ${what} も違う O2 でも、残った O1 のセッションに気づき、経路を占有しない`, async () => {
          const { w, env2, session } = await lostRoute(loss);
          Object.assign(env2, o.env, { ISAC_CONTEXT_MODE: e.mode });
          if (o.project) writeFileSync(join(env2.CLAUDE_PROJECT_DIR!, ".isac.yaml"), `project_id: ${o.project}\n`);
          if (identity === "cached") await cacheO2(w, o);
          else w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
          for (const nth of [1, 2]) {
            const r = await observed(w, e.name, e.input, { env: env2 });
            assert.deepEqual([quiet(r), r.mismatch], [NOTHING, identity === "cached" ? 1 : 0], `${nth} 回目`);
            assert.equal(rawSession(w), session, `${nth} 回目`);
            assert.equal(routeOf(w)?.provisional, identity === "cached" ? undefined : true, `${nth} 回目`);
            assert.equal(existsSync(routeFile(w)), identity !== "cached", `${nth} 回目: 仮の経路を戻す`);
          }
          w.on = null;
          w.t += 30_001;   // 通信失敗の記録が切れる
          await o1Prompts(w);
        });
      }
    }
  }
}

for (const loss of LOSSES) {
  for (const what of ["principal", "project"] as const) {
    test(`same-origin-other-${what}-${loss}: 同じ起点で ${what} だけが違うセッションが残っていても、経路を失った後の発言は通常どおり続く`, async () => {
      const { w, session } = await lostRoute(loss);
      if (what === "principal") w.key(KEY_B);
      else writeFileSync(join(w.origin, ".isac.yaml"), "project_id: other\n");
      if (loss === "corrupt") assert.equal(await w.hook("UserPromptSubmit", ups("壊れた経路の発言")), "");   // 今までどおり区切りだけ
      await issue(w, T_NEW);
      assert.deepEqual([routeOf(w)!.provisional, routeOf(w)!.stopTurn], [undefined, T_NEW]);
      assert.equal(rawSession(w), session, "前のセッションはそのまま");
    });
  }
}

for (const [what, o] of Object.entries(OTHER_O2)) {
  for (const [event, e] of Object.entries(O2_EVENTS)) {
    test(`other-${what}-first-half-unwritable-${event}: 前半が経路に書けなくても、起点と一緒に ${what} が違う O2 は残った O1 のセッションに気づき、何も送らず起動しない`, async () => {
      const { w, env2, session } = await lostRoute("missing");
      Object.assign(env2, o.env, { ISAC_CONTEXT_MODE: e.mode });
      if (o.project) writeFileSync(join(env2.CLAUDE_PROJECT_DIR!, ".isac.yaml"), `project_id: ${o.project}\n`);
      await cacheO2(w, o);
      const f = await withWriteFaults(["efbig"], () => observed(w, e.name, e.input, { env: env2 }));
      assert.equal(f.error, undefined);
      assert.deepEqual(f.log.steps, ["efbig"], "試験の前提（前半の経路だけを書こうとする）");
      assert.deepEqual([quiet(f.value!), f.value!.mismatch], [NOTHING, 1]);
      assert.equal(rawSession(w), session);
      assert.equal(existsSync(routeFile(w)), false);
      await o1Prompts(w);
    });
  }
}

// 対照: 別の起点のセッションが無ければ、経路に書けない発言は今までどおり（summary は送るが、発言を確かめられないので出さない）
for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const who of ["same-origin", "first-conversation"] as const) {
    test(`first-half-unwritable-${who}-${event}（対照）: 前半が経路に書けないときの動きは変わらない`, async () => {
      const w = who === "same-origin" ? (await lostRoute("missing")).w : world();
      if (who === "first-conversation") await cacheO2(w, {});
      const env = { ...w.env, ISAC_CONTEXT_MODE: e.mode };
      const f = await withWriteFaults(["efbig"], () => observed(w, e.name, e.input, { env }));
      assert.equal(f.log.steps[0], "efbig", "試験の前提");
      assert.deepEqual([quiet(f.value!), f.value!.mismatch], [{
        // SessionStart の 1 回は quiet が除いている（ちょうど 1 回でなければ一致しない）
        out: "", posts: e.mode === "summary" ? 1 : 0, spawned: who === "same-origin" && e.name !== "SessionStart" ? ["usage"] : [],
        status: event === "status" ? 1 : 0,
      }, 0]);
      assert.equal(existsSync(routeFile(w)), false, "後半は経路を書かない");
      if (who === "same-origin") assert.equal(sessionOf(w)!.turns[T_OLD].status, "reported");
      else assert.equal(sessionOf(w), null);
    });
  }
}

// ---- PR #210 再レビュー R1: 会話の起点の記録（origins/）。元のセッションが読めなくても、別の起点に渡さない ----

const O1_HASH = (w: World) => sessionOf(w)!.binding.originHash;
const REC = (originHash: string, over: object = {}) => JSON.stringify({ v: 1, originHash, confirmedAt: "2026-12-15T00:00:00.000Z", ...over });
/** 次の発言で経路が確定し、前の報告と（あれば）リセットが 1 回だけ当たって続く。 */
async function continues(w: World, reset: boolean): Promise<void> {
  w.ids = [T_NEW];
  const r = await observed(w, "UserPromptSubmit", ups("続き"));
  const s = sessionOf(w)!;
  assert.deepEqual([turnOf(r.out), r.spawned, routeOf(w)!.provisional, s.turns[T_OLD].status, s.displayGen], [T_NEW, ["usage"], undefined, "reported", reset ? 1 : 0]);
}
const resets = (event: string) => event === "startup" || event === "clear";
const DAMAGES: Record<string, (file: string, text: string) => void> = {
  eacces: (f) => chmodSync(f, 0),
  corrupt: (f) => writeFileSync(f, "{"),
  unknown: (f, text) => writeFileSync(f, JSON.stringify({ ...JSON.parse(text), v: 2 })),
};
/** O2 の起点・接続先・鍵・プロジェクトを env2 に入れる（same は起点だけが違う）。 */
function applyO2(env2: NodeJS.ProcessEnv, o: (typeof OTHER_O2)[string] | undefined, mode: string): void {
  Object.assign(env2, o?.env ?? {}, { ISAC_CONTEXT_MODE: mode });
  if (o?.project) writeFileSync(join(env2.CLAUDE_PROJECT_DIR!, ".isac.yaml"), `project_id: ${o.project}\n`);
}
for (const [damage, breakIt] of Object.entries(DAMAGES)) {
  for (const [what, o] of Object.entries({ same: undefined, ...OTHER_O2 } as Record<string, (typeof OTHER_O2)[string] | undefined>)) {
    for (const [event, e] of Object.entries(O2_EVENTS)) {
      test(`owner-record-${damage}-${what}-${event}: 経路が無く O1 のセッションが読めなくても、起点の記録で O2 を断り、何も書かない。戻せば O1 は続けられる`, { skip: damage === "eacces" ? ROOT_SKIP : false }, async () => {
        const { w, env2, session } = await lostRoute("missing", { record: true });
        applyO2(env2, o, e.mode);
        await cacheO2(w, o ?? {});
        const sessionFile = join(w.paths.sessions, `${REF_A}.json`);
        breakIt(sessionFile, session);
        const record = rawRecord(w);
        // 同じ参照のセッションが版 2 なら、起点の照合より先に「読めない新しい形式」で終える（Phase 3F D4。起点違いの診断は出ない）
        const newerFirst = damage === "unknown" && what === "same";
        for (const nth of [1, 2]) {
          const r = await observed(w, e.name, e.input, { env: env2 });
          assert.deepEqual([quiet(r), r.mismatch], [NOTHING, newerFirst ? 0 : 1], `${nth} 回目`);
          assert.equal(existsSync(routeFile(w)), false, `${nth} 回目: 経路を書かない`);
        }
        assert.equal(rawRecord(w), record);
        chmodSync(sessionFile, 0o600);   // 同じファイルのまま（隔離していない）
        writeFileSync(sessionFile, session);
        await o1Prompts(w);
      });
    }
  }
}

for (const loss of ["missing", "corrupt", "wiped"] as const) {
  test(`owner-record-route-${loss}: 経路が無い・壊れた・routes/ ごと消えたのどれでも、記録が残って O2（別のプロジェクト）を断る`, async () => {
    const { w, env2, session } = await lostRoute(loss === "corrupt" ? "corrupt" : "missing", { record: true });
    if (loss === "wiped") rmSync(w.paths.routes, { recursive: true });
    applyO2(env2, OTHER_O2.project, "index");
    await cacheO2(w, OTHER_O2.project);
    unlinkSync(join(w.paths.sessions, `${REF_A}.json`));   // セッションも無い: 頼れるのは記録だけ
    const r = await observed(w, "UserPromptSubmit", ups("O2"), { env: env2 });
    assert.deepEqual([quiet(r), r.mismatch, routeOf(w)], [NOTHING, 1, null]);
    writeFileSync(join(w.paths.sessions, `${REF_A}.json`), session);
    await o1Prompts(w);
  });
}

test("owner-record-shape: 記録は起点の照合値と日時だけ（0600・ディレクトリ 0700）。本人を確かめる前・起点が違うときは書かない", async () => {
  const w = world();
  w.on = (q) => (q.path === "/me" ? { kind: "connect-fail" } : undefined);
  await w.hook("UserPromptSubmit", ups("本人が分からない発言"));
  assert.deepEqual([routeOf(w)!.provisional, rawRecord(w)], [true, null], "仮の間は書かない");
  w.on = null;
  w.t += 30_001;
  await issue(w, T_OLD);
  assert.deepEqual(JSON.parse(rawRecord(w)!), { v: 1, originHash: O1_HASH(w), confirmedAt: new Date(w.t).toISOString() });
  assert.deepEqual([statSync(recordFile(w)).mode & 0o777, statSync(join(w.paths.root, "origins")).mode & 0o777], [0o600, 0o700]);
  const record = rawRecord(w);
  await issue(w, T_NEW);
  assert.equal(rawRecord(w), record, "1 回だけ書く");
  const lost = await lostRoute("missing");
  await observed(lost.w, "UserPromptSubmit", ups("O2"), { env: lost.env2 });
  assert.equal(rawRecord(lost.w), null, "探索で見つけた O2 は書かない");
});

test("owner-record-keeps-provisional: O1 の仮の経路（予定つき）も、記録があれば O2 の前半は書き換えない。O1 の予定は 1 回だけ当たる", async () => {
  const { w, env2 } = await lostRoute("missing", { record: true });
  assert.equal(await storeOf(w).revoke(), "revoked");
  await w.hook("SessionStart", ssIn("clear"));
  const route = rawRoute(w);
  assert.equal(typeof routeOf(w)!.resetAll, "string", "試験の前提");
  for (const e of Object.values(O2_EVENTS)) {
    const r = await observed(w, e.name, e.input, { env: env2 });
    assert.deepEqual([quiet(r), r.mismatch, rawRoute(w)], [NOTHING, 1, route]);
  }
  await issue(w, T_NEW);
  assert.deepEqual([sessionOf(w)!.displayGen, sessionOf(w)!.seen], [1, []]);
  await issue(w, "cccc0003");
  assert.equal(sessionOf(w)!.displayGen, 1);
});

const UNUSABLE: Record<string, (w: World) => void> = {
  eacces: (w) => chmodSync(recordFile(w), 0),
  corrupt: (w) => writeFileSync(recordFile(w), "{"),
  unknown: (w) => writeFileSync(recordFile(w), REC(O1_HASH(w), { v: 2 })),
  symlink: (w) => { writeFileSync(join(w.dir, "elsewhere"), rawRecord(w)!); unlinkSync(recordFile(w)); symlinkSync(join(w.dir, "elsewhere"), recordFile(w)); },
  dangling: (w) => { unlinkSync(recordFile(w)); symlinkSync(join(w.dir, "nowhere"), recordFile(w)); },
  directory: (w) => { unlinkSync(recordFile(w)); mkdirSync(recordFile(w)); },
  oversize: (w) => writeFileSync(recordFile(w), REC(O1_HASH(w)) + " ".repeat(5000)),
};
for (const [name, breakIt] of Object.entries(UNUSABLE)) {
  for (const half of ["written", "unwritable"] as const) {
    for (const [event, e] of Object.entries(O2_EVENTS)) {
      test(`record-unusable-${name}-${half}-${event}: 記録があるのに使えなければ、仮の経路を確定せず何も送らない・書かない。記録は動かさない。使えるようになれば続く`, { skip: name === "eacces" ? ROOT_SKIP : false }, async () => {
        const { w, session } = await lostRoute("missing", { record: true });
        const record = rawRecord(w)!;
        const raw = (): string => { try { return readFileSync(recordFile(w), "utf8"); } catch (x) { return String((x as NodeJS.ErrnoException).code); } };
        breakIt(w);
        const broken = raw();
        const run = () => observed(w, e.name, e.input, { env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
        const r = half === "written" ? await run() : (await withWriteFaults(["efbig"], run)).value!;
        assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 0]);
        assert.equal(rawSession(w), session);
        assert.equal(routeOf(w)?.provisional, half === "written" ? true : undefined);
        assert.equal(raw(), broken, "記録を動かさない・上書きしない");
        if (name === "directory") rmSync(recordFile(w), { recursive: true });
        else unlinkSync(recordFile(w));   // Node 24.0 の rmSync は、先の無いリンクを消さずに戻る
        writeFileSync(recordFile(w), record);
        // startup / clear のリセットは、経路に書けなくても発言の世代の記録に残り、続きの発言で 1 回当たる
        await continues(w, resets(event));
      });
    }
  }
  test(`record-unusable-${name}-confirmed: 確定した経路があれば、記録が使えなくても今までどおり続き、記録には触れない`, { skip: name === "eacces" ? ROOT_SKIP : false }, async () => {
    const w = world();
    await issue(w, T_OLD);
    seedRecord(w);
    breakIt(w);
    await issue(w, T_NEW);
    assert.match(await w.hook("Stop", stopIn()), new RegExp(T_NEW));
    if (name === "corrupt") assert.equal(rawRecord(w), "{");
    if (name === "eacces") assert.equal(statSync(recordFile(w)).mode & 0o777, 0);
  });
}

for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const half of ["written", "unwritable"] as const) {
    test(`record-unwritable-${event}-${half}: 記録を書けなければ経路を確定せず、セッションも書かず、何も送らない。次は続く`, async () => {
      const { w, session } = await lostRoute("missing");
      const env = { ...w.env, ISAC_CONTEXT_MODE: e.mode };
      // written: 前半の経路は書け、記録が書けない。unwritable: どちらも書けない
      const f = await withWriteFaults(half === "written" ? ["pass", "efbig"] : ["efbig", "efbig"], () => observed(w, e.name, e.input, { env }));
      assert.deepEqual([f.log.steps.length, quiet(f.value!)], [2, NOTHING], "記録に失敗したら後は何も書かない");
      assert.deepEqual([rawSession(w), rawRecord(w), routeOf(w)?.provisional], [session, null, half === "written" ? true : undefined]);
      await continues(w, resets(event));
      assert.notEqual(rawRecord(w), null);
    });
  }
  test(`record-then-route-fails-${event}: 記録の後の経路の確定に失敗したら仮のまま何もせず、次のイベントで続く`, async () => {
    const { w, session } = await lostRoute("missing");
    const env = { ...w.env, ISAC_CONTEXT_MODE: e.mode };
    const f = await withWriteFaults(["pass", "pass", "efbig"], () => observed(w, e.name, e.input, { env }));
    assert.deepEqual([f.log.steps.length, quiet(f.value!)], [3, NOTHING]);
    assert.deepEqual([rawSession(w), routeOf(w)!.provisional, JSON.parse(rawRecord(w) ?? "{}").originHash], [session, true, O1_HASH(w)]);
    await continues(w, resets(event));
  });
}

for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const how of ["ok", "fail", "changed"] as const) {
    test(`record-migration-${event}-${how}: 記録の無い確定した経路（以前の状態）は、後半で記録を足す。足せなくても今までどおり進み、設定が変わっていれば足さない`, async () => {
      const w = world();
      await aShowsAndReports(w, T_OLD);
      rmSync(recordFile(w), { force: true });
      const handle: HandleOver = async (...a) => {
        if (how === "changed") writeFileSync(join(w.origin, ".isac.yaml"), "project_id: other\n");
        if (how !== "fail") return handleDetailed(...a);
        return (await withWriteFaults(["efbig"], () => handleDetailed(...a))).value!;   // 後半の最初の書き込み = 記録
      };
      const r = await observed(w, e.name, e.input, { handle, env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
      assert.equal(rawRecord(w) === null ? null : JSON.parse(rawRecord(w)!).originHash, how === "ok" ? O1_HASH(w) : null);
      assert.equal(sessionOf(w)!.turns[T_OLD].status, how === "changed" ? "open" : "reported");
      // SessionStart は後半の結果に関わらず usage を 1 回（Phase 3D）
      assert.deepEqual(r.spawned, how === "changed" && e.name !== "SessionStart" ? [] : ["usage"]);
    });
  }
}
for (const [event, e] of Object.entries({ ...O2_EVENTS, stop: { name: "Stop", input: stopIn(), mode: "index" } } as typeof O2_EVENTS)) {
  test(`record-contradicts-route-${event}: 確定した経路と違う起点の記録があれば、何も変えない`, async () => {
    const w = world();
    await aShowsAndReports(w, T_OLD);
    seedRecord(w, "f".repeat(64));
    const before = [rawSession(w), rawRoute(w), rawRecord(w)];
    const r = await observed(w, e.name, e.input, { env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
    assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 1]);
    assert.deepEqual([rawSession(w), rawRoute(w), rawRecord(w)], before);
  });
}

test("record-other-conversation-broken: ほかの会話の壊れたセッション・記録は、初めての会話も経路を失った会話も止めない", async () => {
  for (const lost of [false, true]) {
    const w = lost ? (await lostRoute("missing", { record: true })).w : world();
    mkdirSync(join(w.paths.root, "origins"), { recursive: true, mode: 0o700 });
    mkdirSync(w.paths.sessions, { recursive: true, mode: 0o700 });
    writeFileSync(join(w.paths.root, "origins", `${"9".repeat(64)}.json`), "{");
    writeFileSync(join(w.paths.sessions, `${"9".repeat(64)}.json`), "{");
    await issue(w, T_NEW);
    assert.deepEqual([routeOf(w)!.provisional, JSON.parse(rawRecord(w) ?? "{}").originHash], [undefined, O1_HASH(w)]);
  }
});

test("record-missing-session-unreadable（既知の限界）: 記録が無く、別の参照のセッションが読めなければ、その会話のものか分からないので新規として扱う", async () => {
  const { w, env2 } = await lostRoute("missing");
  applyO2(env2, OTHER_O2.project, "index");
  writeFileSync(join(w.paths.sessions, `${REF_A}.json`), "{");
  assert.notEqual(turnOf((await observed(w, "UserPromptSubmit", ups("O2"), { env: env2 })).out), null);
});

for (const record of ["o1", "none"] as const) {
  test(`record-two-origins-${record}: 両方の起点の有効なセッションが残っていれば、どちらも選ばない`, async () => {
    const { w, env2, session } = await lostRoute("missing", { record: record === "o1" });
    const s = JSON.parse(session) as SessionState;
    applyO2(env2, OTHER_O2.project, "index");
    const ref = sessionRef({ url: URL_, principal: U1, projectId: "other", agent: AGENT, sessionId: SID });
    writeFileSync(join(w.paths.sessions, `${ref}.json`), JSON.stringify({ ...s, sessionRef: ref, binding: { ...s.binding, projectId: "other", originHash: "e".repeat(64) } }));
    for (const env of [w.env, env2, w.env]) {
      const r = await observed(w, "UserPromptSubmit", ups("発言"), { env });
      assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 1]);
    }
    assert.equal(rawSession(w), session);
  });
}

// ---- PR #210 再レビュー R2: 探し終えた後、何かを変える前に、設定・本人と期限を確かめ直す ----

/**
 * 残ったセッションの探索の途中で act を 1 回流す。"list" は一覧を読んだ直後、数はその番号（0 から）のファイルの先頭を読んだ直後。
 * 探索は fs を同期で読むので、一覧と先頭の読み取りだけに処理を挟む（終わったら戻す）。戻り値の acted は act を流したか。
 */
async function duringScan<T>(w: World, at: "list" | number, act: () => void, fn: () => Promise<T>): Promise<{ value: T; acted: boolean }> {
  const { readdirSync: list, readSync: read } = fs;
  let scanning = false;
  let n = 0;
  let acted = false;
  const hit = () => { if (!acted) { acted = true; act(); } };
  (fs as { readdirSync: unknown }).readdirSync = (path: string, ...rest: unknown[]) => {
    if (path !== w.paths.sessions) return (list as (...a: unknown[]) => unknown)(path, ...rest);
    try { return (list as (...a: unknown[]) => unknown)(path, ...rest); } finally { scanning = true; if (at === "list") hit(); }
  };
  (fs as { readSync: unknown }).readSync = (fd: number, buf: Buffer, off: number, len: number, pos: number) => {
    const r = read(fd, buf, off, len, pos);
    if (scanning && len === 4096 && pos === 0 && n++ === at) hit();
    return r;
  };
  syncBuiltinESMExports();
  try {
    return { value: await fn(), acted };
  } finally {
    Object.assign(fs, { readdirSync: list, readSync: read });
    syncBuiltinESMExports();
  }
}
type Shift = { ms: number };
/** 探索の途中で変わるもの。期限は、上限か全体の期限のちょうどの時刻まで進める。 */
const SCAN_CHANGES: Record<string, (w: World, env: NodeJS.ProcessEnv, shift: Shift, projectId: string) => void> = {
  settings: (_w, env) => writeFileSync(join(env.CLAUDE_PROJECT_DIR!, ".isac.yaml"), "project_id: third\n"),
  revoked: (w, _e, _s, projectId) => unlinkSync(cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: fp(w, KEY_A), projectId }).gen),
  team: (w, _e, _s, projectId) => {
    const f = cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: fp(w, KEY_A), projectId }).body;
    const text = readFileSync(f, "utf8");
    assert.ok(text.includes('"t1"'), "試験の前提");
    writeFileSync(f, text.replaceAll('"t1"', '"t2"'));
  },
  limit: (_w, _e, shift) => { shift.ms += 500; },
  deadline: (_w, _e, shift) => { shift.ms += 100; },
};
/** 偽の時計（探索の間だけ進む）。deadline では全体の期限を 100 ms 後にする（探索の上限の 500 ms より先に来る）。 */
function scanClock(change: string): { shift: Shift; over: Partial<HookIo> } {
  const shift: Shift = { ms: 0 };
  const now = () => 1_000_000 + shift.ms;
  return {
    shift, over: {
      clock: now,
      handle: (ctx, ...rest) => handleDetailed({ ...ctx, ...(change === "deadline" ? { deadline: now() + 100 } : {}) }, ...rest),
    },
  };
}
type Scene = { sessions: "lost" | "fresh" | "no-dir"; extra: number; at: "list" | number; unwritable?: true; by?: "O2" };
const SCENES: Record<string, Scene> = {
  only: { sessions: "lost", extra: 0, at: 0 },
  first: { sessions: "lost", extra: 2, at: 0 },
  last: { sessions: "lost", extra: 2, at: 2 },
  "empty-list": { sessions: "fresh", extra: 0, at: "list" },
  "no-directory": { sessions: "no-dir", extra: 0, at: "list" },
  "unwritable-last": { sessions: "lost", extra: 2, at: 2, unwritable: true },
  "unwritable-empty": { sessions: "fresh", extra: 0, at: "list", unwritable: true },
  // 探索が別の起点（参照も違う O2）のセッションを見つけた場合: 自分の仮の経路を消すのも、確かめ直した後だけ
  found: { sessions: "lost", extra: 0, at: 0, by: "O2" },
};
for (const [scene, c] of Object.entries(SCENES)) {
  for (const [change, act] of Object.entries(SCAN_CHANGES)) {
    for (const event of ["summary", "index", "clear", "startup"]) {
      test(`after-scan-${scene}-${change}-${event}: 探索の間に変わった・期限に達したら、経路もセッションも記録もそのままで、何も送らない・出さない`, async () => {
        const e = O2_EVENTS[event];
        let w: World;
        let env: NodeJS.ProcessEnv;
        if (c.sessions === "lost") {
          const lost = await lostRoute("missing");
          w = lost.w;
          env = c.by === "O2" ? lost.env2 : { ...w.env };
          if (c.by === "O2") {
            applyO2(env, OTHER_O2.project, e.mode);
            await cacheO2(w, OTHER_O2.project);
          }
        } else {
          w = world();
          env = { ...w.env };
          await cacheO2(w, {});
          if (c.sessions === "fresh") mkdirSync(w.paths.sessions, { recursive: true });
        }
        env.ISAC_CONTEXT_MODE = e.mode;
        for (let i = 0; i < c.extra; i++) {
          const s = JSON.parse(rawSession(w)) as SessionState;
          writeFileSync(join(w.paths.sessions, `${String(i).repeat(64)}.json`), JSON.stringify({ ...s, httpSessionId: `unrelated-${i}` }));
        }
        const before = c.sessions === "lost" ? rawSession(w) : null;
        const { shift, over } = scanClock(change);
        const run = () => observed(w, e.name, e.input, { env, ...over });
        const { value: r, acted } = await duringScan(w, c.at, () => act(w, env, shift, c.by === "O2" ? "other" : "demo"),
          async () => (c.unwritable ? (await withWriteFaults(["efbig"], run)).value! : run()));
        assert.equal(acted, true, "試験の前提（探索の間に変えた）");
        assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 0]);
        assert.equal(sessionOf(w) === null ? null : rawSession(w), before, "セッション");
        assert.equal(routeOf(w)?.provisional, c.unwritable ? undefined : true, "経路は前半のまま");
        assert.equal(existsSync(routeFile(w)), c.unwritable !== true);
        assert.equal(rawRecord(w), null, "記録");
      });
    }
  }
}

test("after-scan-just-in-time（対照）: 上限・全体の期限の 1 ms 前なら、探索の後も今までどおり確定する", async () => {
  for (const [change, ms] of [["limit", 499], ["deadline", 99]] as const) {
    const { w } = await lostRoute("missing");
    const { shift, over } = scanClock(change);
    const { value: r, acted } = await duringScan(w, 0, () => { shift.ms += ms; }, () => observed(w, "SessionStart", ssIn("clear"), over));
    assert.deepEqual([acted, r.spawned, routeOf(w)!.provisional, sessionOf(w)!.displayGen], [true, ["usage"], undefined, 1], change);
  }
});

test("after-scan-own-mismatch: 自分のセッションが別の起点だと分かったときも、その間に設定が変わっていれば仮の経路を消さない", async () => {
  const { w, env2, session } = await lostRoute("missing");
  // 記録を読んだ後（＝照合の途中）に変わったことを、stillValid の 2 回目から false にして模す
  let n = 0;
  const handle: HandleOver = (ctx, ...rest) => handleDetailed({ ...ctx, stillValid: () => ++n === 1 }, ...rest);
  const r = await observed(w, "UserPromptSubmit", ups("O2"), { env: env2, handle });
  assert.deepEqual([quiet(r), r.mismatch, routeOf(w)?.provisional, rawSession(w)], [NOTHING, 0, true, session]);
});

// ---- PR #210 再レビュー R3: 仮の経路の予定（resetAll）は、起点を確かめた処理だけが当てる ----

/** 経路を失った後、キャッシュの無い鍵の clear で仮の経路に予定だけが残った世界（m1 は報告済み）。 */
async function pendingClear(record: boolean): Promise<{ w: World; session: string }> {
  const { w, session } = await lostRoute("missing", { record });
  const r = await observed(w, "SessionStart", ssIn("clear"), { env: { ...w.env, ISAC_MEMORY_API_KEY: KEY_C } });
  assert.deepEqual([quiet(r), rawSession(w), routeOf(w)!.provisional, typeof routeOf(w)!.resetAll], [NOTHING, session, true, "string"], "試験の前提");
  return { w, session };
}
for (const record of [true, false]) {
  for (const [next, e] of Object.entries(O2_EVENTS)) {
    test(`provisional-stop-${record ? "record" : "none"}-${next}: 仮の経路の Stop は予定を当てず何も変えない。次に起点を確かめた ${next} が 1 回だけ当てる`, async () => {
      const { w, session } = await pendingClear(record);
      const route = rawRoute(w);
      const recorded = rawRecord(w);
      for (const nth of [1, 2]) {
        assert.deepEqual(quiet(await observed(w, "Stop", stopIn())), NOTHING, `${nth} 回目`);
        assert.deepEqual([rawSession(w), rawRoute(w), rawRecord(w)], [session, route, recorded], `${nth} 回目`);
      }
      const r = await observed(w, e.name, e.input, { env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
      const s = sessionOf(w)!;
      assert.deepEqual([r.spawned, s.displayGen, s.seen, s.turns[T_OLD].status, routeOf(w)!.provisional], [["usage"], 1, [], "reported", undefined]);
      await w.hook("Stop", stopIn());
      await issue(w, "cccc0003");
      assert.equal(sessionOf(w)!.displayGen, 1, "もう一度は当てない");
    });
  }
}

/** 遅れた後半の前に経路を変えるもの。current は前半の後の経路の中身。 */
const LATER: Record<string, (w: World) => Promise<void>> = {
  // 同じ起点の後の clear の前半だけ: 経路は、ほかの発言の値の仮の経路（予定つき）
  provisional: async (w) => {
    rmSync(routeFile(w), { force: true });
    await w.hook("SessionStart", ssIn("clear"), { handle: firstHalfOnly });
    assert.deepEqual([routeOf(w)!.provisional, typeof routeOf(w)!.resetAll], [true, "string"], "試験の前提");
  },
  absent: async (w) => { rmSync(routeFile(w), { force: true }); },
  corrupt: async (w) => { writeFileSync(routeFile(w), "{"); },
  unreadable: async (w) => { rmSync(routeFile(w), { force: true }); mkdirSync(routeFile(w)); },
};
for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const [later, change] of Object.entries(LATER)) {
    test(`late-half-${event}-${later}: 仮で前半を書いた発言の後半が遅れ、経路が${later === "provisional" ? "後の発言の仮" : "使えない状態"}に変わっていれば、セッションも経路も記録もそのまま`, async () => {
      const { w, session } = await lostRoute("missing");
      let route: string | null = null;
      const look = () => { try { return rawRoute(w); } catch (x) { return String((x as NodeJS.ErrnoException).code); } };
      const handle: HandleOver = async (...a) => {
        assert.equal(routeOf(w)!.provisional, true, "試験の前提（前半は仮）");
        await change(w);
        if (later !== "corrupt") route = existsSync(routeFile(w)) ? look() : null;
        return handleDetailed(...a);
      };
      const r = await observed(w, e.name, e.input, { handle, env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
      assert.deepEqual(quiet(r), NOTHING);
      assert.deepEqual([rawSession(w), rawRecord(w), existsSync(routeFile(w)) ? look() : null], [session, null, route]);
    });
  }
  for (const half of ["confirmed", "unwritable"] as const) {
    test(`late-half-${event}-${half}-provisional: 前半が${half === "confirmed" ? "確定した経路に書いた" : "経路に書けなかった"}後でも、経路がほかの発言の仮に変わっていれば何も当てない。予定は次が 1 回だけ当てる`, async () => {
      const w = half === "confirmed" ? world() : (await lostRoute("missing")).w;
      if (half === "confirmed") await aShowsAndReports(w, T_OLD);
      const session = rawSession(w);
      const record = rawRecord(w);
      let route: string | null = null;
      const handle: HandleOver = async (...a) => {
        await LATER.provisional(w);
        route = rawRoute(w);
        return handleDetailed(...a);
      };
      const run = () => observed(w, e.name, e.input, { handle, env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
      const r = half === "confirmed" ? await run() : (await withWriteFaults(["efbig"], run)).value!;
      assert.deepEqual(quiet(r), NOTHING);
      assert.deepEqual([rawSession(w), rawRecord(w), rawRoute(w)], [session, record, route]);
      await continues(w, true);
    });
  }
}
test("late-half-confirmed-later（対照）: 後の発言が同じ起点の経路を確定していれば、遅れた clear の後半は今までどおり（当て済みの予定をもう一度当てない）", async () => {
  const { w } = await lostRoute("missing");
  const handle: HandleOver = async (...a) => {
    await issue(w, T_NEW);
    return handleDetailed(...a);
  };
  await observed(w, "SessionStart", ssIn("clear"), { handle });
  assert.deepEqual([routeOf(w)!.provisional, sessionOf(w)!.displayGen, sessionOf(w)!.latest], [undefined, 1, T_NEW]);
});

for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const prior of ["confirmed", "provisional"] as const) {
    test(`record-between-halves-${event}-${prior}: 前半の後に別の起点が記録を書いていれば、後半はセッションも記録も変えず、自分の仮の経路だけを消す`, async () => {
      const w = prior === "confirmed" ? world() : (await lostRoute("missing")).w;
      if (prior === "confirmed") await aShowsAndReports(w, T_OLD);
      const session = rawSession(w);
      let route = "";
      const handle: HandleOver = (...a) => {
        seedRecord(w, "f".repeat(64));
        route = rawRoute(w)!;
        return handleDetailed(...a);
      };
      const r = await observed(w, e.name, e.input, { handle, env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
      assert.deepEqual([quiet(r), r.mismatch, rawSession(w)], [NOTHING, 1, session]);
      assert.equal(JSON.parse(rawRecord(w)!).originHash, "f".repeat(64));
      if (prior === "confirmed") assert.equal(rawRoute(w), route);
      else assert.equal(existsSync(routeFile(w)), false);
    });
  }
}

// ---- fix210-6 ラウンド 1（M1）: ファイルの読み書きの間に設定・本人が変わったら、その後のセッションの書き込みをしない ----

type FileOp = "read" | "written";
/** fs を同期で読み書きする間に act を 1 回流す。read は path を開いた（無い場合も）・読んだ直後、written は path に置き換えた直後。 */
async function duringFile<T>(hit: (op: FileOp, path: string) => boolean, act: () => void, fn: () => Promise<T>): Promise<{ value: T; acted: boolean }> {
  const { openSync: open, readFileSync: read, renameSync: rename } = fs;
  let acted = false;
  const wrap = (real: unknown, op: FileOp, arg: number) => (...a: unknown[]) => {
    try { return (real as (...x: unknown[]) => unknown)(...a); } finally {
      if (!acted && typeof a[arg] === "string" && hit(op, a[arg] as string)) { acted = true; act(); }
    }
  };
  Object.assign(fs, { openSync: wrap(open, "read", 0), readFileSync: wrap(read, "read", 0), renameSync: wrap(rename, "written", 1) });
  syncBuiltinESMExports();
  try {
    return { value: await fn(), acted };
  } finally {
    Object.assign(fs, { openSync: open, readFileSync: read, renameSync: rename });
    syncBuiltinESMExports();
  }
}
for (const [event, e] of Object.entries(O2_EVENTS)) {
  for (const [bound, ms] of [["limit", 500], ["deadline", 100]] as const) {
    test(`record-deadline-${bound}-${event}: 起点の記録を書く間に期限に達したら仮のまま止め、次の発言で続ける`, async () => {
      const { w, session } = await lostRoute("missing");
      const { shift, over } = scanClock(bound);
      const { value: r, acted } = await duringFile(
        (op, path) => op === "written" && path === recordFile(w),
        () => { shift.ms += ms; },
        () => observed(w, e.name, e.input, { env: { ...w.env, ISAC_CONTEXT_MODE: e.mode }, ...over }),
      );
      assert.equal(acted, true);
      assert.equal(JSON.parse(rawRecord(w) ?? "{}").originHash, O1_HASH(w));
      assert.equal(routeOf(w)?.provisional, true);
      assert.equal(rawSession(w), session);
      assert.deepEqual(quiet(r), NOTHING);
      await continues(w, resets(event));
    });
  }
}

const IO_EVENTS = { ...O2_EVENTS, stop: { name: "Stop", input: stopIn(), mode: "index" } } as typeof O2_EVENTS;
const IO_CHANGES: Record<string, (w: World) => void> = {
  settings: (w) => SCAN_CHANGES.settings(w, w.env, { ms: 0 }, "demo"),
  revoked: (w) => SCAN_CHANGES.revoked(w, w.env, { ms: 0 }, "demo"),
  team: (w) => SCAN_CHANGES.team(w, w.env, { ms: 0 }, "demo"),
  none: () => {},   // 対照
};
type IoScene = { at: FileOp; file: (w: World) => string; prior: "confirmed" | "lost"; record: boolean; events: string[]; unwritable?: true };
const HALVES = Object.keys(O2_EVENTS);
const IO_SCENES: Record<string, IoScene> = {
  "record-read": { at: "read", file: recordFile, prior: "confirmed", record: true, events: Object.keys(IO_EVENTS) },
  "record-absent": { at: "read", file: recordFile, prior: "confirmed", record: false, events: Object.keys(IO_EVENTS) },
  "record-migration": { at: "written", file: recordFile, prior: "confirmed", record: false, events: HALVES },
  "stop-route-read": { at: "read", file: routeFile, prior: "confirmed", record: true, events: ["stop"] },
  // 仮の経路を確かめる後半の書き込み（記録 → 経路の確定）の間
  "confirm-record": { at: "written", file: recordFile, prior: "lost", record: false, events: HALVES },
  "confirm-route": { at: "written", file: routeFile, prior: "lost", record: false, events: HALVES },
  "unwritable-record": { at: "written", file: recordFile, prior: "lost", record: false, events: HALVES, unwritable: true },
};
for (const [scene, c] of Object.entries(IO_SCENES)) {
  for (const event of c.events) {
    for (const [change, act] of Object.entries(IO_CHANGES)) {
      const what = change === "none" ? "変わらなければ今までどおり（対照）" : "変わっていれば、セッションも経路もその時のままで、何も送らない・出さない・起動しない";
      test(`io-${scene}-${event}-${change}: 後半・Stop のファイルの読み書きの間に${what}`, async () => {
        const e = IO_EVENTS[event];
        const w = c.prior === "confirmed" ? world() : (await lostRoute("missing")).w;
        if (c.prior === "confirmed") {
          await aShowsAndReports(w, T_OLD);
          if (!c.record) rmSync(recordFile(w));
        }
        let at: unknown[] = [];
        let acted = false;
        const look = () => [rawSession(w), existsSync(routeFile(w)) ? rawRoute(w) : null];
        const handle: HandleOver = async (...a) => {
          const r = await duringFile((op, path) => op === c.at && path === c.file(w), () => { act(w); at = look(); }, () => handleDetailed(...a));
          acted = r.acted;
          return r.value;
        };
        const run = () => observed(w, e.name, e.input, { handle, env: { ...w.env, ISAC_CONTEXT_MODE: e.mode } });
        const r = c.unwritable ? (await withWriteFaults(["efbig"], run)).value! : await run();
        assert.equal(acted, true, "試験の前提");
        if (change === "none") {
          assert.deepEqual([r.spawned, sessionOf(w)!.turns[T_OLD].status], [["usage"], "reported"]);
          return;
        }
        assert.deepEqual([quiet(r), r.mismatch], [NOTHING, 0]);
        assert.deepEqual(look(), at);
        assert.equal(sessionOf(w)!.turns[T_OLD].status, "open");
        if (scene === "record-absent") assert.equal(rawRecord(w), null, "変わった後は記録も足さない");
        if (scene === "confirm-record") assert.equal(routeOf(w)!.provisional, true, "仮のまま");
      });
    }
  }
}

const AFTER_POST: Record<string, { mode: "index" | "summary"; at: FileOp; hit: (w: World, path: string) => boolean }> = {
  "issue-principal-read": { mode: "index", at: "read", hit: (w, p) => p.startsWith(w.paths.principals) && p.endsWith(".json") },
  "issue-principal-written": { mode: "index", at: "written", hit: (w, p) => p.startsWith(w.paths.principals) },
  "summary-session-read": { mode: "summary", at: "read", hit: (w, p) => p === join(w.paths.sessions, `${REF_A}.json`) },
};
for (const [scene, c] of Object.entries(AFTER_POST)) {
  for (const [change, act] of Object.entries(IO_CHANGES)) {
    test(`io-${scene}-${change}: /context の後の${c.mode === "index" ? "発行" : "記録"}でも、セッションを書く前の読み書きの間に変わっていれば、セッションも経路も書かず案内しない`, async () => {
      const w = world(c.mode);
      w.ids = [T_OLD];
      assert.notEqual(await w.hook("UserPromptSubmit", ups("前の発言")), "", "試験の前提");
      writeFileSync(join(w.paths.sessions, `${REF_A}.json`), JSON.stringify({ ...sessionOf(w)!, injected: [] }));   // 足すものを残す
      w.ids = [T_NEW];
      const n = w.stub.requests.length;
      let at: unknown[] = [];
      const { value: r, acted } = await duringFile(
        (op, path) => op === c.at && contextLog(w, n).length > 0 && c.hit(w, path),
        () => { act(w); at = [rawSession(w), rawRoute(w)]; },
        () => observed(w, "UserPromptSubmit", ups("発言")),
      );
      assert.equal(acted, true, "試験の前提");
      if (change === "none") { assert.notEqual(r.out, ""); return; }
      assert.equal(r.out, "");
      assert.deepEqual([rawSession(w), rawRoute(w)], at);
    });
  }
}

// ---- Phase 3D Task 4: 送信役の本人確認の世代（expectGen）と、通信中の保留印（drain-hold/） ----

const holdDir = (w: World) => join(w.paths.root, "drain-hold");
const markers = (w: World) => (existsSync(holdDir(w)) ? readdirSync(holdDir(w)).sort() : []);
/** 保留印の名前の先頭（本体と同じ sha）。 */
const holdId = (w: World, projectId = "demo") =>
  createHash("sha256").update(JSON.stringify([URL_, fp(w, KEY_A), projectId]), "utf8").digest("hex");
const filesOf = (w: World, projectId = "demo") => cacheFiles(w.paths, { baseUrl: URL_, keyFingerprint: fp(w, KEY_A), projectId });
/** 状態の時計を世界の時刻にした store。 */
function holdStore(w: World, o: IdentityStoreOptions & { projectId?: string } = {}): IdentityStore {
  const { projectId = "demo", ...opts } = o;
  return identityStore(w.paths, { baseUrl: URL_, keyFingerprint: fp(w, KEY_A), projectId }, { now: () => w.t, ...opts });
}
function resolveA(w: World, store: IdentityStore, over: Partial<ResolveOptions> = {}, apiKey: string | null = KEY_A) {
  return resolveIdentity(store, { baseUrl: URL_, apiKey }, { now: () => w.t, clock: Date.now, deadline: Date.now() + 2000, fetch: w.stub.fetch, ...over });
}
/** 本人のキャッシュのある世界。 */
async function seeded(): Promise<{ w: World; store: IdentityStore }> {
  const w = world();
  const store = holdStore(w);
  assert.equal((await resolveA(w, store)).kind, "ok", "試験の前提");
  return { w, store };
}
let markerNo = 0;
/** 手で印を置く（content が文字列ならそのまま）。 */
function putMarker(w: World, content: unknown, projectId = "demo"): string {
  mkdirSync(holdDir(w), { recursive: true, mode: 0o700 });
  const name = `${holdId(w, projectId)}.${(++markerNo).toString(16).padStart(32, "0")}.json`;
  writeFileSync(join(holdDir(w), name), typeof content === "string" ? content : JSON.stringify(content));
  return name;
}
const FAILED = { v: 1, kind: "failed" };
const sending = (until: number) => ({ v: 1, kind: "sending", until });
const CONFLICT = { kind: "unknown", reason: "conflict" };

test("identity-expect-gen: 世代が expectGen と違う・無い・読めないときは HTTP 0 回の conflict で、世代のファイルを作らない・変えない（新しいキャッシュがあっても）", async () => {
  for (const apiKey of [KEY_A, null]) {
    const w = world();
    const store = holdStore(w);
    const f = filesOf(w);
    for (const expectGen of ["a".repeat(32), ""]) {
      for (const force of [true, false]) {
        assert.deepEqual(await resolveA(w, store, { expectGen, force }, apiKey), CONFLICT, `無い ${apiKey} ${force}`);
      }
    }
    assert.equal(existsSync(f.gen), false, "世代を作らない");
    assert.deepEqual(w.stub.log(), []);
    assert.equal((await resolveA(w, store, {}, apiKey)).kind, "ok", "試験の前提");
    const n = w.stub.requests.length;
    const before = [readFileSync(f.gen, "utf8"), readFileSync(f.body, "utf8")];
    for (const force of [true, false]) {
      assert.deepEqual(await resolveA(w, store, { expectGen: "a".repeat(32), force }, apiKey), CONFLICT, `違う ${apiKey} ${force}`);
    }
    assert.deepEqual([readFileSync(f.gen, "utf8"), readFileSync(f.body, "utf8")], before);
    writeFileSync(f.gen, "{");
    assert.deepEqual(await resolveA(w, store, { expectGen: "a".repeat(32), force: true }, apiKey), CONFLICT, "壊れた世代");
    assert.equal(readFileSync(f.gen, "utf8"), "{", "置き換えない");
    assert.equal(w.stub.requests.length, n, "HTTP 0 回");
  }
});

test("identity-expect-gen-match: 世代が同じなら 1 回確かめて保存する。/me の間に世代が変わる・消えると保存しない", async () => {
  {
    const { w, store } = await seeded();
    const gen = store.genNow()!;
    const n = w.stub.requests.length;
    const fresh = await resolveA(w, store, { expectGen: gen });
    assert.deepEqual([fresh.kind === "ok" && fresh.fetched, w.stub.requests.length], [false, n], "新しいキャッシュは HTTP 0 回");
    w.t += 1;
    const r = await resolveA(w, store, { expectGen: gen, force: true });
    assert.deepEqual([r.kind === "ok" && r.gen, r.kind === "ok" && r.fetched], [gen, true]);
    assert.deepEqual(w.stub.log().slice(n), ["GET /me"]);
    assert.equal(JSON.parse(readFileSync(filesOf(w).body, "utf8")).fetchedAt, w.t, "保存する");
  }
  for (const how of ["replaced", "removed"] as const) {
    const { w, store } = await seeded();
    const f = filesOf(w);
    const gen = store.genNow()!;
    const body = readFileSync(f.body, "utf8");
    const next = JSON.stringify({ v: 1, gen: "b".repeat(32) });
    w.on = (q) => {
      if (q.path !== "/me") return undefined;
      if (how === "replaced") writeFileSync(f.gen, next);
      else unlinkSync(f.gen);
      return undefined;
    };
    w.t += 1;
    assert.deepEqual(await resolveA(w, store, { expectGen: gen, force: true }), CONFLICT, how);
    assert.equal(readFileSync(f.body, "utf8"), body, `${how}: 本体を書かない`);
    assert.equal(existsSync(f.gen) ? readFileSync(f.gen, "utf8") : null, how === "replaced" ? next : null, `${how}: 世代を戻さない`);
  }
});

test("identity-expect-gen-recheck: 最初の照合の後・本体を読む前に世代が変わる・消える（別世代の新しい本体の作り直しも）と、force の有無によらず HTTP 0 回の conflict", async () => {
  const NEXT = "b".repeat(32);
  const changes: [string, (w: World) => void][] = [
    ["recreated", (w) => {
      const f = filesOf(w);
      writeFileSync(f.gen, JSON.stringify({ v: 1, gen: NEXT }));
      writeFileSync(f.body, JSON.stringify({ ...JSON.parse(readFileSync(f.body, "utf8")), gen: NEXT, ver: "c".repeat(32) }));
    }],
    ["replaced", (w) => { writeFileSync(filesOf(w).gen, JSON.stringify({ v: 1, gen: NEXT })); }],
    ["removed", (w) => { unlinkSync(filesOf(w).gen); }],
  ];
  const files = (w: World) => [filesOf(w).gen, filesOf(w).body].map((p) => (existsSync(p) ? readFileSync(p, "utf8") : null));
  for (const apiKey of [KEY_A, null]) {
    for (const force of [true, false]) {
      // genNow: 最初の照合の直後。offline: 新しいキャッシュでないときの、1 回目と 2 回目の読みの間
      for (const at of force ? (["genNow"] as const) : (["genNow", "offline"] as const)) {
        await eachCase(changes.map(([how, change]) => [`${apiKey} ${force} ${at} ${how}`, async () => {
          const w = world();
          const store = holdStore(w);
          assert.equal((await resolveA(w, store, {}, apiKey)).kind, "ok", "試験の前提");
          const expectGen = store.genNow()!;
          if (at === "offline") w.t += IDENTITY_TTL_MS;
          const n = w.stub.requests.length;
          let after: (string | null)[] = [];
          const mutate = () => { change(w); after = files(w); };
          const racing: IdentityStore = {
            ...store,
            genNow: () => { const g = store.genNow(); if (at === "genNow") mutate(); return g; },
            offline: (now) => { if (at === "offline") mutate(); return store.offline(now); },
          };
          assert.deepEqual(await resolveA(w, racing, { expectGen, force }, apiKey), CONFLICT);
          assert.equal(w.stub.requests.length, n, "HTTP 0 回");
          assert.equal(after.length, 2, "試験の前提（割り込んだ）");
          assert.deepEqual(files(w), after, "世代も本体も書かない");
        }]));
      }
    }
  }
});

test("identity-hold-take:本体が fresh・expired で印が無ければ sending の印を 1 つ書く。自分の印のほかは held にならず、通信中は鍵を持たない。別のプロジェクトは止めない", async () => {
  for (const age of [0, IDENTITY_TTL_MS]) {
    const { w, store } = await seeded();
    const other = holdStore(w, { projectId: "other" });
    assert.equal((await resolveA(w, other)).kind, "ok", "試験の前提");
    w.t += age;
    assert.equal(store.read(w.t).state, age === 0 ? "fresh" : "expired", "試験の前提");
    assert.equal(store.held(), false);
    const mark = await store.hold(w.t + 65_000);
    assert.ok(mark, `age ${age}`);
    assert.match(mark.name, new RegExp(`^${holdId(w)}\\.[0-9a-f]{32}\\.json$`));
    assert.deepEqual(markers(w), [mark.name]);
    const file = join(holdDir(w), mark.name);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), sending(w.t + 65_000));
    assert.deepEqual([statSync(file).mode & 0o777, statSync(holdDir(w)).mode & 0o777], [0o600, 0o700]);
    assert.deepEqual([store.held(), store.held(new Set([mark.name])), store.held(new Set(["x"]))], [true, false, true]);
    hold(lockFile(w.paths, "cache", filesOf(w).lockKey)).release();   // 持たれていれば投げる
    assert.equal(await store.hold(w.t + 65_000), null, "印があれば取れない");
    assert.equal(await holdStore(w).hold(w.t + 65_000), null, "別の送信役も取れない");
    assert.deepEqual(markers(w), [mark.name]);
    assert.equal(other.held(), false);
    assert.ok(await other.hold(w.t + 65_000), "別のプロジェクトは取れる");
    assert.equal(markers(w).length, 2);
  }
});

test("identity-hold-refused: 本体が無い・無効・壊れた・取得時刻が未来、世代が無い、鍵が取れない、書けないときは null で印を残さない", async () => {
  await eachCase(([
    ["absent", async (w) => { unlinkSync(filesOf(w).body); }],
    ["revoked", async (w) => { assert.equal(await holdStore(w).revoke(), "revoked"); }],
    ["broken", async (w) => { writeFileSync(filesOf(w).body, "{"); }],
    ["future", async (w) => { w.t -= 1; }],
    ["no-gen", async (w) => { unlinkSync(filesOf(w).gen); }],
  ] as [string, (w: World) => Promise<void>][]).map(([name, breakIt]) => [name, async () => {
    const { w, store } = await seeded();
    await breakIt(w);
    assert.equal(await store.hold(w.t + 1000), null);
    assert.deepEqual(markers(w), []);
  }]));
  {
    const { w } = await seeded();
    const diags: string[] = [];
    const store = holdStore(w, { diag: (d) => { diags.push(d.reason); } });
    const k = hold(lockFile(w.paths, "cache", filesOf(w).lockKey));
    try {
      assert.equal(await store.hold(w.t + 1000), null, "本人のキャッシュの鍵の下で取る");
    } finally { k.release(); }
    assert.deepEqual([markers(w), diags], [[], ["LOCK_TIMEOUT"]]);
  }
  {
    const { w, store } = await seeded();
    const r = await withWriteFaults(["efbig"], () => store.hold(w.t + 1000));
    assert.deepEqual([r.error, r.value, r.log.steps, markers(w)], [undefined, null, ["efbig"], []]);
  }
});

test("identity-hold-race: 同時に取りに行っても取れるのは 1 つだけ", async () => {
  const { w } = await seeded();
  const got = await Promise.all([holdStore(w).hold(w.t + 1000), holdStore(w).hold(w.t + 1000)]);
  assert.equal(got.filter((x) => x !== null).length, 1);
  assert.equal(markers(w).length, 1);
});

test("identity-hold-release-fail: release は自分の印だけを消す。fail は failed を新しい名前で書いてから sending を消し、書けなければ sending を残して false", async () => {
  const { w, store } = await seeded();
  const first = (await store.hold(w.t + 1000))!;
  const theirs = putMarker(w, FAILED);
  first.release();
  assert.deepEqual(markers(w), [theirs], "他者の印は残る");
  first.release();
  assert.deepEqual(markers(w), [theirs]);
  unlinkSync(join(holdDir(w), theirs));

  const second = (await store.hold(w.t + 1000))!;
  assert.equal(second.fail(), true);
  const [failed, ...rest] = markers(w);
  assert.deepEqual(rest, []);
  assert.notEqual(failed, second.name, "別の名前");
  assert.ok(failed.startsWith(`${holdId(w)}.`));
  assert.deepEqual(JSON.parse(readFileSync(join(holdDir(w), failed), "utf8")), FAILED);
  second.release();
  assert.deepEqual(markers(w), [failed], "failed は release で消えない");
  assert.equal(store.held(new Set([second.name])), true);
  unlinkSync(join(holdDir(w), failed));

  const third = (await store.hold(w.t + 1000))!;
  const bytes = readFileSync(join(holdDir(w), third.name), "utf8");
  const r = await withWriteFaults(["efbig"], () => third.fail());
  assert.deepEqual([r.error, r.value, r.log.steps], [undefined, false, ["efbig"]]);
  assert.deepEqual(markers(w), [third.name]);
  assert.equal(readFileSync(join(holdDir(w), third.name), "utf8"), bytes);
});

test("identity-held-unreadable: 壊れた印・読めない drain-hold/ は保留で、解いてよい印に入れない。書きかけの一時ファイル・別のプロジェクトの印は数えない", async () => {
  const entry = (w: World) => join(holdDir(w), `${holdId(w)}.${"f".repeat(32)}.json`);
  const dir = (w: World) => mkdirSync(holdDir(w), { recursive: true, mode: 0o700 });
  const cases: [string, boolean, (w: World) => void][] = [
    ["ディレクトリなし", false, () => {}],
    ["一時ファイルだけ", false, (w) => { dir(w); writeFileSync(join(holdDir(w), `.${holdId(w)}.${"f".repeat(32)}.json.1.ab.tmp`), "{"); }],
    ["別のプロジェクト", false, (w) => { putMarker(w, FAILED, "other"); }],
    ["切れた JSON", true, (w) => { putMarker(w, "{"); }],
    ["配列", true, (w) => { putMarker(w, [FAILED]); }],
    ["v:2", true, (w) => { putMarker(w, { v: 2, kind: "failed" }); }],
    ["知らない kind", true, (w) => { putMarker(w, { v: 1, kind: "done", until: 0 }); }],
    ["until なし", true, (w) => { putMarker(w, { v: 1, kind: "sending" }); }],
    ["until が文字列", true, (w) => { putMarker(w, { v: 1, kind: "sending", until: "0" }); }],
    ["知らない名前", true, (w) => { dir(w); writeFileSync(join(holdDir(w), `${holdId(w)}.x`), JSON.stringify(FAILED)); }],
    ["読むと消えている", true, (w) => { dir(w); symlinkSync(join(w.dir, "nowhere"), entry(w)); }],
    ["印がディレクトリ", true, (w) => { mkdirSync(entry(w), { recursive: true }); }],
    ["drain-hold がファイル", true, (w) => { writeFileSync(holdDir(w), "x"); }],
    ["drain-hold が先の無いリンク", true, (w) => { symlinkSync(join(w.dir, "nowhere"), holdDir(w)); }],
    ...(ROOT_SKIP ? [] : [["drain-hold が読めない", true, (w: World) => { dir(w); chmodSync(holdDir(w), 0); }] as [string, boolean, (w: World) => void]]),
  ];
  await eachCase(cases.map(([name, held, make]) => [name, async () => {
    const { w, store } = await seeded();
    make(w);
    try {
      assert.equal(store.held(), held);
      assert.deepEqual(store.releasableHolds(w.t + 1_000_000), []);
      const mark = await store.hold(w.t + 1000);
      assert.equal(mark === null, held);
    } finally {
      if (name === "drain-hold が読めない") chmodSync(holdDir(w), 0o700);
    }
  }]));
});

test("identity-releasable: 解いてよいのは failed と until を過ぎた sending（ちょうどは残す）。dropHolds はこのプロジェクトの挙げた印だけを消し、消せなければ残す", async () => {
  const { w, store } = await seeded();
  const failed = putMarker(w, FAILED);
  const past = putMarker(w, sending(w.t - 1));
  const exact = putMarker(w, sending(w.t));
  const active = putMarker(w, sending(w.t + 1));
  const theirs = putMarker(w, FAILED, "other");
  assert.deepEqual(store.releasableHolds(w.t).sort(), [failed, past].sort());
  store.dropHolds([failed, theirs, `../identity-gen-${holdId(w)}.json`]);
  assert.deepEqual(markers(w), [past, exact, active, theirs].sort(), "挙げた自分の印だけ");
  assert.equal(existsSync(filesOf(w).gen), true, "drain-hold の外は消さない");
  store.dropHolds([failed, past]);   // 消えた印があっても残りを消す
  assert.deepEqual(markers(w), [exact, active, theirs].sort());
});

test("identity-releasable-undeletable: 消せない印は残り、投げない", { skip: ROOT_SKIP }, async () => {
  const { w, store } = await seeded();
  const failed = putMarker(w, FAILED);
  chmodSync(holdDir(w), 0o500);
  try {
    store.dropHolds([failed]);
  } finally { chmodSync(holdDir(w), 0o700); }
  assert.deepEqual([markers(w), store.held()], [[failed], true]);
});

/** failed・期限切れの sending・通信中の sending・別のプロジェクトの failed を置く。 */
function fourMarkers(w: World) {
  const released = [putMarker(w, FAILED), putMarker(w, sending(w.t - 1))];
  const kept = [putMarker(w, sending(w.t + 1_000_000)), putMarker(w, FAILED, "other")];
  return { all: [...released, ...kept].sort(), kept: kept.sort() };
}

test("identity-hold-human-release: 人の側の照合は /me（匿名なら /health）が通って saved・same になった後に解く。新しいキャッシュと expectGen ありでは解かない", async () => {
  for (const apiKey of [KEY_A, null]) {
    const w = world();
    const store = holdStore(w);
    assert.equal((await resolveA(w, store, {}, apiKey)).kind, "ok", "試験の前提");
    const m = fourMarkers(w);
    assert.equal((await resolveA(w, store, {}, apiKey)).kind, "ok");
    assert.deepEqual(markers(w), m.all, `${apiKey}: 新しいキャッシュ`);
    const n = w.stub.requests.length;
    assert.equal((await resolveA(w, store, { expectGen: store.genNow()!, force: true }, apiKey)).kind, "ok");
    assert.equal(w.stub.requests.length, n + 1, "試験の前提（通信した）");
    assert.deepEqual(markers(w), m.all, `${apiKey}: 送信役の照合`);
    w.t += IDENTITY_TTL_MS;
    const added: string[] = [];
    w.on = () => { added.push(putMarker(w, FAILED)); return undefined; };
    assert.equal((await resolveA(w, store, {}, apiKey)).kind, "ok");
    assert.deepEqual(markers(w), [...m.kept, ...added].sort(), `${apiKey}: 照合の途中に増えた印は残る`);
  }
});

test("identity-hold-human-same: 保存が same（同じ世代で先に同じ本人が保存された）でも解く", async () => {
  const { w, store } = await seeded();
  const m = fourMarkers(w);
  const f = filesOf(w);
  w.on = () => {
    writeFileSync(f.body, JSON.stringify({ ...JSON.parse(readFileSync(f.body, "utf8")), ver: "c".repeat(32) }));
    return undefined;
  };
  assert.equal((await resolveA(w, store, { force: true })).kind, "ok");
  assert.equal(JSON.parse(readFileSync(f.body, "utf8")).ver, "c".repeat(32), "試験の前提（same）");
  assert.deepEqual(markers(w), m.kept);
});

test("identity-hold-human-failure: 401・403・無効化の失敗・404・500・接続の失敗・時間切れ・保存の競合・認証の要る /health では解かない", async () => {
  type Case = [string, (w: World, q: StubRequest) => StubAction | undefined, { apiKey?: null; faults?: IdentityStoreOptions["faults"] }?];
  const otherGen = (w: World) => { writeFileSync(filesOf(w).gen, JSON.stringify({ v: 1, gen: "b".repeat(32) })); return undefined; };
  const otherBody = (w: World) => {
    const b = JSON.parse(readFileSync(filesOf(w).body, "utf8"));
    writeFileSync(filesOf(w).body, JSON.stringify({ ...b, identity: { ...b.identity, teamId: "t9" }, ver: "c".repeat(32) }));
    return undefined;
  };
  const cases: Case[] = [
    ["401", () => json({}, 401)],
    ["403", () => json({}, 403)],
    ["401 と無効化の失敗", () => json({}, 401), { faults: { failGenReplace: true, failGenUnlink: true } }],
    ["404", () => json({}, 404)],
    ["500", () => json({}, 500)],
    ["接続の失敗", () => ({ kind: "connect-fail" })],
    ["時間切れ", () => ({ kind: "hang" })],
    ["世代の競合", otherGen],
    ["別の本人の保存との競合", otherBody],
    ["health 認証あり", () => json({ status: "healthy", auth_required: true }), { apiKey: null }],
    ["health 500", () => json({}, 500), { apiKey: null }],
  ];
  await eachCase(cases.map(([name, on, o]) => [name, async () => {
    const { w } = await seeded();
    const m = fourMarkers(w);
    w.on = (q) => on(w, q);
    const r = await resolveA(w, holdStore(w, { faults: o?.faults }), { force: true, deadline: Date.now() + 200 }, o?.apiKey === null ? null : KEY_A);
    assert.notEqual(r.kind, "ok", "試験の前提");
    assert.deepEqual(markers(w), m.all);
  }]));
});

test("identity-hold-human-before-send: 送る前に控える。until は控えた時刻で見るので、ちょうど・照合の途中に過ぎた sending と、途中で failed に変わった分は残る", async () => {
  {
    const { w, store } = await seeded();
    const exact = putMarker(w, sending(w.t));
    const during = putMarker(w, sending(w.t + 10));
    w.on = () => { w.t += 100; return undefined; };
    assert.equal((await resolveA(w, store, { force: true })).kind, "ok");
    assert.deepEqual(markers(w), [exact, during].sort());
    w.on = null;
    assert.equal((await resolveA(w, store, { force: true })).kind, "ok");
    assert.deepEqual(markers(w), [], "後に始めた照合で解ける");
  }
  {
    const { w, store } = await seeded();
    const mark = (await store.hold(w.t + 60_000))!;
    w.on = () => { assert.equal(mark.fail(), true); return undefined; };
    assert.equal((await resolveA(w, store, { force: true })).kind, "ok");
    assert.equal(markers(w).length, 1, "失敗の確定の前に始めた照合では解けない");
    w.on = null;
    assert.equal((await resolveA(w, store, { force: true })).kind, "ok");
    assert.deepEqual(markers(w), []);
  }
});

test("identity-hold-human-paths: 呼び出し側を変えずに、Hook の発言とターン付き CLI の /me の成功で解ける。新しいキャッシュの発言では残る", async () => {
  const w = world();
  await issue(w, "aaaa0001");
  const first = putMarker(w, FAILED);
  await issue(w, "aaaa0002");
  assert.deepEqual(markers(w), [first], "/me を呼ばない発言");
  w.t += IDENTITY_TTL_MS;
  await issue(w, "aaaa0003");
  assert.deepEqual(markers(w), [], "Hook の /me");
  putMarker(w, FAILED);
  w.t += IDENTITY_TTL_MS;
  w.on = findM1;
  const r = await w.cli(FIND("aaaa0003"), { ref: REF_A });
  assert.ok(r.http.includes("GET /me"), `試験の前提: ${r.http}`);
  assert.deepEqual(markers(w), [], "ターン付き CLI の /me");
});

// ---- 読めない新しい形式の状態（Phase 3F Task 2・D4） ----

test("newer-format-before-me: 版 2 の経路・セッション・予約のある会話は、本人のキャッシュが期限切れ・無効でも /me・/health を含めて通信せず、何も書かない", async () => {
  // pinned は経路が指すセッションから辿れる場合。false は経路が無く、キャッシュの本人から参照を求める場合（無効なキャッシュからは求められない）
  for (const [kind, cache, pinned] of [
    ["route", "expired", true], ["route", "revoked", true],
    ["session", "expired", true], ["session", "revoked", true], ["session", "expired", false],
    ["principal", "expired", true], ["principal", "revoked", true], ["principal", "expired", false],
  ] as const) {
    const label = `${kind}/${cache}/${pinned}`;
    const w = world();
    await issue(w, "aaaa0001");
    const routeFile = join(w.paths.routes, `${RIDX}.json`);
    const file = kind === "route" ? routeFile
      : kind === "session" ? join(w.paths.sessions, `${REF_A}.json`)
        : join(w.paths.principals, `${principalKey({ url: URL_, principal: U1 })}.json`);
    const original = readFileSync(file, "utf8");
    const newer = JSON.stringify({ ...JSON.parse(original), v: 2 });
    writeFileSync(file, newer);
    if (!pinned) unlinkSync(routeFile);
    w.t += IDENTITY_TTL_MS;
    if (cache === "revoked") assert.equal(await storeOf(w).revoke(), "revoked");
    else assert.equal(storeOf(w).read(w.t).state, "expired", `${label}: 試験の前提`);
    const boundaryDir = join(w.paths.root, "boundaries");
    const boundaries = () => readdirSync(boundaryDir).sort().map(f => [f, readFileSync(join(boundaryDir, f), "utf8")]);
    const before = boundaries();
    const route = pinned ? readFileSync(routeFile, "utf8") : null;
    const n = w.stub.requests.length;
    const diags: string[] = [];
    for (const [name, input] of [
      ["UserPromptSubmit", ups("次の発言")], ["Stop", stopIn()], ["SessionStart", ssIn("clear")], ["UserPromptSubmit", ups("isac status")],
    ] as const) {
      assert.equal(await w.hook(name, input, { diag: (d) => { diags.push(d.reason); } }), "", `${label} ${name}`);
    }
    assert.deepEqual(w.stub.requests.slice(n), [], `${label}: 通信しない`);
    assert.equal(readFileSync(file, "utf8"), newer, `${label}: 中身`);
    if (route === null) assert.equal(existsSync(routeFile), false, `${label}: 経路を作らない`);
    else assert.equal(readFileSync(routeFile, "utf8"), route, `${label}: 経路`);
    assert.equal(existsSync(w.paths.quarantine), false, `${label}: 隔離しない`);
    assert.deepEqual(boundaries(), before, label);
    assert.ok(diags.includes("UNKNOWN_FORMAT"), label);
    // 対照: 読める形に戻せば通信する
    writeFileSync(file, original);
    await w.hook("UserPromptSubmit", ups("戻した後の発言"));
    assert.ok(w.stub.requests.length > n, `${label}: 戻した後`);
  }
});
