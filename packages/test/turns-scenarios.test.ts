// イベント列の再生（examples/turns.json）。一時ディレクトリの本物の状態と排他で、handle・executeTurn・commitShown を通して
// 各シナリオの expect に書かれた項目だけを比べる（verification.md「イベント列の読み方」）。あわせて、3B で再生しないシナリオの一覧、
// 印の発行と予約の掃除の競合（issue-prune-race）、Stop の同時実行（stop-concurrent）、find-locked 以降の状態の差
// （replay-find-locked-chain）を確かめる。
// 子プロセスとして起動されたとき（ISAC_SCENARIO_CHILD）は、渡された設定で発言を 1 つ処理して終わる（試験は登録しない）。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { handleDetailed, pruneReservations, type IssueFaults, recordGuidanceShown } from "../runtime/src/turn/handle";
import type { SessionState } from "../runtime/src/turn/model";
import { lockFile, readPrincipal, readRoute, readSession, statePaths, type StatePaths } from "../runtime/src/turn/store";
import {
  EXPECT_KEYS, T0, World, canTake, event, handleContext, humanBody, idsOf, reapChildren, simplePorts, startChild, stepKind, stopBody, withBoundary,
  type Child, type Scenario, type SessionIds, type Step,
} from "./fixtures/scenario-world";
import { turnOperationCases } from "./schema-check";

type ChildConfig = { dir: string; sessionId: string; random: string[]; pause?: "principal" | "session"; go?: string; issueWrite?: IssueFaults };

/** 子: 発言を 1 つ処理する。pause なら、予約（またはその後のセッション）の置換の直後に止まり、go のファイルができるまで待つ。 */
async function childMain(cfg: ChildConfig): Promise<void> {
  const paths = statePaths(cfg.dir);
  if (cfg.pause) {
    // 置換（renameSync）の直後に同期で止める（鍵は持ったまま）。製品のコードは変えず、組み込みの fs だけを包む
    const orig = fs.renameSync;
    let principalSaved = false;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      orig(from, to);
      const dest = String(to);
      const isPrincipal = dest.startsWith(paths.principals + sep);
      if (isPrincipal) principalSaved = true;
      if ((cfg.pause === "principal" && isPrincipal) || (cfg.pause === "session" && principalSaved && dest.startsWith(paths.sessions + sep))) {
        fs.writeSync(1, "paused\n");
        const cell = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(cfg.go!)) Atomics.wait(cell, 0, 0, 5);
      }
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
  }
  const ids = idsOf(cfg.sessionId);
  const ctx = withBoundary(handleContext(paths, ids, { issueWrite: cfg.issueWrite }), humanBody());
  const r = await handleDetailed(ctx, simplePorts(cfg.random), event(cfg.sessionId, humanBody()));
  if (r.issued) await recordGuidanceShown(ctx, r.issued);
  fs.writeSync(1, `done ${JSON.stringify(r.effect)}\n`);
  process.exit(0);
}

if (process.env.ISAC_SCENARIO_CHILD) await childMain(JSON.parse(process.env.ISAC_SCENARIO_CHILD) as ChildConfig);

if (!process.env.ISAC_SCENARIO_CHILD) {

const SPEC = "../../docs/superpowers/specs/2026-12-14-agent-runtime/";
const scenarios = JSON.parse(readFileSync(new URL(SPEC + "examples/turns.json", import.meta.url), "utf8")) as Scenario[];
const SELF = fileURLToPath(import.meta.url);

const dirs: string[] = [];
const mkdir = () => { const d = mkdtempSync(join(tmpdir(), "isac-scn-")); dirs.push(d); return d; };
test.after(async () => {
  assert.ok(await reapChildren(), "子が残っていない");
  for (const d of dirs) {
    for (const sub of ["sessions", "routes", "principals"]) { try { chmodSync(join(d, "state", "runtime", "v1", sub), 0o700); } catch { /* 無い */ } }
    rmSync(d, { recursive: true, force: true });
  }
});

/** 3B で再生しないシナリオ。rollback・drain は 3F の配布と切り戻しで確かめる。 */
const NOT_REPLAYED = new Set([
  "rollback-open-turn-only", "rollback-open-turn-reported", "rollback-open-turn-fresh", "rollback-exact-24h", "rollback-exact-8d", "skip-at-creation",
]);

// ---- 期待値の比較 ----

const opCase = (name: string) => {
  const c = turnOperationCases.find((x) => x.name === name);
  if (!c) throw new Error(`操作例に無い名前: ${name}`);
  return c;
};

/** shown_at の秒の小数（.000）だけをそろえる（buildUsageRequests は toISOString、例は "…00Z"）。 */
function normalizeBody(got: { turns: Record<string, unknown>[] }, want: { turns: Record<string, unknown>[] }) {
  const key = (t: Record<string, unknown>) => `${t.session_id}\u0000${t.turn}`;
  const wantBy = new Map(want.turns.map((t) => [key(t), t]));
  const turns = got.turns.map((t) => {
    const w = wantBy.get(key(t));
    return w && t.shown_at === new Date(String(w.shown_at)).toISOString() ? { ...t, shown_at: w.shown_at } : t;
  });
  const sort = (a: Record<string, unknown>[]) => [...a].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  return { got: { turns: sort(turns) }, want: { turns: sort(want.turns) } };
}

/** expect に書かれた項目だけを、観測した値にして返す。 */
function observed(sc: Scenario, w: World): Record<string, unknown> {
  const e = sc.expect;
  for (const k of Object.keys(e)) if (!EXPECT_KEYS.has(k)) throw new Error(`${sc.name}: 解釈できない期待値 ${k}`);
  const s = w.state();
  const first = sc.steps.find((st) => st.event === "user_message" && typeof st.turn === "string")?.turn as string | undefined;
  const target = (e.turn as string | undefined) ?? first;
  const rec = target !== undefined ? s?.turns[target] : undefined;
  const g = w.obs.lastGuidance;
  const got: Record<string, unknown> = {};
  for (const k of Object.keys(e)) {
    switch (k) {
      case "blocks": got[k] = w.obs.blocks; break;
      case "status": got[k] = rec && rec.status !== "exempt" ? rec.status : null; break;
      case "turn": got[k] = rec ? target : null; break;
      case "items": got[k] = rec ? w.usageOf(rec)?.items ?? null : null; break;
      case "matched": got[k] = rec ? w.usageOf(rec)?.matched ?? null : null; break;
      case "reportRequired": got[k] = w.obs.reportRequired; break;
      case "send": got[k] = w.receiver.posts.length > 0 || Object.values(s?.turns ?? {}).some((t) => t.send === "queued"); break;
      case "received": got[k] = w.receiver.received; break;
      case "lastFind": got[k] = w.obs.lastFind; break;
      case "lastError": {
        const le = w.obs.lastError;
        const c = opCase(String(e.lastError));
        got[k] = le && le.exit === c.exit && JSON.stringify(le.response) === JSON.stringify(c.response) ? c.name : le;
        break;
      }
      case "findCalls": got[k] = w.obs.findCalls; break;
      case "contextCalls": got[k] = w.obs.contextCalls; break;
      case "statusCalls": got[k] = w.obs.statusCalls; break;
      case "latest": got[k] = s?.latest ?? null; break;
      case "mode": got[k] = w.obs.lastMode; break;
      case "todoIds": got[k] = g && "todos" in g ? g.todos.map((t) => t.id) : []; break;
      case "reviewCount": got[k] = g?.mode === "index" ? g.reviewCount : null; break;
      case "reviewIds": got[k] = g?.mode === "summary" ? [...new Set(g.memories.filter((m) => m.review_flag === "needs_review").map((m) => m.id))] : []; break;
      case "seen": got[k] = s?.seen ?? []; break;
      case "injected": got[k] = s?.injected ?? []; break;
      case "identityCached": got[k] = w.obs.identityCached; break;
      case "lockTimeouts": got[k] = w.obs.lockTimeouts; break;
      case "queue": got[k] = w.queue(); break;
      case "usageBody": {
        assert.equal(w.receiver.posts.length, 1, `${sc.name}: usageBody は 1 回の POST`);
        const n = normalizeBody(w.receiver.posts[0] as never, e.usageBody as never);
        got[k] = n.got;
        e.usageBody = n.want;
        break;
      }
      case "states": got[k] = statesOf(sc, w); break;
    }
  }
  return got;
}

/** 手順ごとの状態の射影。unchanged を書いた手順は、状態のファイルの中身が前の手順と同じであること。 */
function statesOf(sc: Scenario, w: World): unknown[] {
  const want = sc.expect.states as Record<string, unknown>[];
  assert.equal(want.length, sc.steps.length, `${sc.name}: states は手順と同じ数`);
  return w.obs.trace.slice(0, sc.steps.length).map((t, i) => {
    const out: Record<string, unknown> = { ...t.projection };
    if ("unchanged" in want[i]) out.unchanged = JSON.stringify(t.raw) === JSON.stringify(i === 0 ? {} : w.obs.trace[i - 1].raw);
    return out;
  });
}

/** 手順の対象でない印の記録が、手順の前後で 1 項目も変わらないこと（状態の全体の比較）。 */
function assertOthersUntouched(sc: Scenario, w: World): void {
  let last: string | null = null;
  sc.steps.forEach((step, i) => {
    const target = (step.turn as string | undefined) ?? (step.event === "turn_ended" ? w.obs.trace[i - 1]?.state?.latest ?? null : last);
    if (step.event === "user_message" && typeof step.turn === "string") last = step.turn;
    const before = i === 0 ? null : w.obs.trace[i - 1].state;
    const after = w.obs.trace[i].state;
    for (const [turn, rec] of Object.entries(before?.turns ?? {})) {
      if (turn === target) continue;
      assert.deepEqual(after?.turns[turn], rec, `${sc.name}: 手順 ${i} で対象でない印 ${turn} が変わった`);
    }
  });
}

async function replay(sc: Scenario): Promise<World> {
  const w = new World(mkdir(), sc.capabilities ?? {});
  await w.run(sc.steps);
  return w;
}

function checkScenario(sc: Scenario, w: World): void {
  const want = structuredClone(sc.expect);
  const got = observed({ ...sc, expect: want }, w);
  assert.deepEqual(got, want, sc.name);
  // 二重の確定・二重の送信待ちが無い（どのシナリオでも）
  assert.equal(new Set(w.obs.finalized).size, w.obs.finalized.length, `${sc.name}: 同じ印を 2 回確定した ${JSON.stringify(w.obs.finalized)}`);
  if (sc.expect.states) assertOthersUntouched(sc, w);
}

// ---- シナリオの範囲 ----

test("scenario-scope: 3B で再生しないのは rollback・drain を含む 6 件だけで、ほかの 57 件をすべて再生する", () => {
  const names = scenarios.map((s) => s.name);
  assert.equal(names.length, 63);
  assert.equal(new Set(names).size, names.length);
  for (const n of NOT_REPLAYED) assert.ok(names.includes(n), `一覧の ${n} が turns.json に無い`);
  // 除外するのは rollback・drain の手順を含むものだけ。drain を含まない lock-owner-crash-drain は再生する
  for (const s of scenarios) {
    const needs3F = s.steps.some((st) => "rollback" in st || "drain" in st);
    assert.equal(NOT_REPLAYED.has(s.name), needs3F, `${s.name}: 3F の手順の有無と除外の一覧が合わない`);
  }
  assert.ok(!NOT_REPLAYED.has("lock-owner-crash-drain"));
  assert.equal(scenarios.filter((s) => !NOT_REPLAYED.has(s.name)).length, 57);
  // 再生するシナリオの手順・期待値のキーは、すべて解釈できる
  for (const s of scenarios.filter((x) => !NOT_REPLAYED.has(x.name))) {
    for (const st of s.steps) stepKind(st);
    for (const k of Object.keys(s.expect)) assert.ok(EXPECT_KEYS.has(k), `${s.name}: ${k}`);
  }
});

test("scenario-world: 解釈できない手順・値は黙って読み飛ばさずに落とす", async () => {
  for (const bad of [{ event: "user_message", foo: 1 }, { op: "find", reason: "startup" }, { event: "bogus" }, { rollback: "legacy" }, { drain: "legacy" }, {}]) {
    assert.throws(() => stepKind(bad as Step), /解釈できない/, JSON.stringify(bad));
  }
  for (const bad of [[{ event: "user_message", context: "weird" }], [{ advanceHours: -1 }], [{ send: "lost" }], [{ lockOwner: "steal" }]] as Step[][]) {
    await assert.rejects(new World(mkdir()).run(bad), /解釈できない/, JSON.stringify(bad));
  }
  const sc: Scenario = { name: "x", steps: [{ event: "turn_ended" }], expect: { blocks: [], bogus: 1 } };
  assert.throws(() => observed(sc, new World(mkdir())), /解釈できない期待値/);
});

// ---- turns.json の各シナリオ ----

for (const sc of scenarios) {
  if (NOT_REPLAYED.has(sc.name)) continue;
  test(`scenario:${sc.name}`, async () => {
    const w = await replay(sc);
    checkScenario(sc, w);
  });
}

test("lock-owner-crash: 生きている保持者からは奪わず、SIGKILL の後は同じファイルで取り直し、受理は 1 回だけ", async () => {
  const sc = scenarios.find((s) => s.name === "lock-owner-crash")!;
  const w = await replay(sc);
  checkScenario(sc, w);
  assert.deepEqual(w.obs.finalized.length, 1);
  assert.equal(w.receiver.posts.length, 1);
  // 鍵のファイルは残り、今は誰も持っていない
  assert.ok(fs.existsSync(lockFile(w.paths, "session", w.ids.ref)));
  assert.ok(await canTake(lockFile(w.paths, "session", w.ids.ref)));
});

test("response-lost: 受理の後に応答を失った分を送り直しても、受理は session_id と turn の組で 1 回だけ数える", async () => {
  const sc = scenarios.find((s) => s.name === "response-lost")!;
  const w = await replay(sc);
  checkScenario(sc, w);
  assert.equal(w.receiver.posts.length, 2, "同じ本文を 2 回送った");
  assert.deepEqual(w.receiver.posts[0], w.receiver.posts[1], "修正せず同じ確定内容で送り直す");
  assert.equal(w.receiver.received, 1);
  // 受理の後の時間切れでは queued のままで、次の send で sent になる
  const first = new World(mkdir(), sc.capabilities ?? {});
  await first.run(sc.steps.slice(0, -1));
  assert.equal(first.state()!.turns.abcd1234.send, "queued");
  await first.run(sc.steps.slice(-1));
  assert.equal(first.state()!.turns.abcd1234.send, "sent");
});

test("scenario-drain-real: flush と send はどちらも本物の drainUsage を通り、世界の側に送付済みの模型や自前の送信が無い", async () => {
  const sc = scenarios.find((s) => s.name === "response-lost")!;
  const w = new World(mkdir(), sc.capabilities ?? {});
  await w.run([...sc.steps, { flush: true }]);
  assert.equal(w.drains, 3, "send が 2 回と flush が 1 回");
  const source = readFileSync(fileURLToPath(new URL("../test/fixtures/scenario-world.ts", import.meta.url)), "utf8");
  assert.equal(/\backed\b|runtime\/src\/turn\/transition/.test(source), false, "送付済みの模型と自前の巡回が無い");
  assert.equal(source.match(/receiver\.receive\(/g)!.length, 1, "受け手に渡すのは DrainPorts.send だけ");
  assert.match(source, /await drainUsage\(/);
});

// ---- replay-find-locked-chain の続き ----

test("replay-find-locked-chain: 書けない間（unwritable-prompt・unwritable-stop）と復旧の後も、find-locked の印は開いたまま残り、24 時間を超えると interrupted で確定する", async () => {
  const sc = scenarios.find((s) => s.name === "replay-find-locked-chain")!;
  const w = new World(mkdir(), sc.capabilities ?? {});
  await w.run(sc.steps);
  checkScenario(sc, w);
  const before = w.state()!;
  const old = before.turns.abcd1234;
  // unwritable-prompt・unwritable-stop: 経路とセッションに書けない
  chmodSync(w.paths.routes, 0o500);
  chmodSync(w.paths.sessions, 0o500);
  try {
    const calls = w.obs.contextCalls;
    await w.run([{ event: "user_message" }, { event: "turn_ended" }]);
    assert.equal(w.obs.contextCalls, calls, "書けない発言では /context も送らない");
  } finally {
    chmodSync(w.paths.routes, 0o700);
    chmodSync(w.paths.sessions, 0o700);
  }
  assert.equal(w.obs.lastMode, null, "書けない発言では印も todo も出さない");
  assert.deepEqual(w.obs.blocks, []);
  // restore-writable の後の Stop も止めず、古い印は変わらない
  await w.run([{ event: "turn_ended" }]);
  assert.deepEqual(w.obs.blocks, []);
  assert.deepEqual(w.state()!.turns.abcd1234, old);
  assert.deepEqual(w.state(), before, "書けない間と復旧の後で状態は前と同じ");
  // 経路は書けて、セッションと予約だけに書けない（legacy の unwritable-prompt に近い）ときは、印の保存の失敗として todo だけを出す
  chmodSync(w.paths.sessions, 0o500);
  chmodSync(w.paths.principals, 0o500);
  try {
    await w.run([{ event: "user_message", context: "review" }, { event: "turn_ended" }]);
  } finally {
    chmodSync(w.paths.sessions, 0o700);
    chmodSync(w.paths.principals, 0o700);
  }
  assert.equal(w.obs.lastMode, "todos");
  assert.deepEqual(w.obs.blocks, []);
  assert.deepEqual(w.state()!.turns, before.turns, "古い印も新しい印も変わらない");
  // 24 時間を超えた巡回で interrupted にする。送信禁止の印なので送らない
  await w.run([{ advanceHours: 25 }, { flush: true, expectReceived: 0 }]);
  assert.equal(w.state()!.turns.abcd1234.status, "interrupted");
  assert.equal(w.state()!.turns.abcd1234.send, "skip");
  assert.equal(w.queue(), 0);
});

test("replay-find-locked-chain（送信を止めない設定）: 24 時間を超えると find-locked の印は interrupted・matched と items が空の 1 発言として送る", async () => {
  const sc = scenarios.find((s) => s.name === "replay-find-locked-chain")!;
  const w = new World(mkdir(), sc.capabilities ?? {});
  await w.run(sc.steps.filter((st) => !("skipUsage" in st)));
  await w.run([{ advanceHours: 25 }, { flush: true, expectReceived: 2 }]);
  const sent = w.receiver.posts.flatMap((p) => p.turns);
  assert.deepEqual(sent.map((t) => [t.turn, t.status]).sort(), [["abcd1234", "interrupted"], ["efef1234", "reported"]]);
  const old = sent.find((t) => t.turn === "abcd1234")!;
  assert.deepEqual([old.scenes, old.matched, old.items], [[], [], []]);
});

// ---- Stop の同時実行 ----

test("stop-concurrent: 同じセッションに Stop を 2 つ同時に流すと、block は合わせて 1 回以下、確定と送信待ちの登録は 1 回", async () => {
  for (const withReport of [false, true]) {
    const w = new World(mkdir());
    const steps: Step[] = [{ event: "user_message", turn: "abcd1234" }, { op: "find", scene: ["m1"], extra: [] }];
    if (withReport) steps.push({ op: "report", use: ["m1"], skip: [], unread: "rest" });
    await w.run(steps);
    // 同じ世界の 2 つの Stop を別々の非同期処理として流す（本物の排他で順に入る）
    const ctx = handleContext(w.paths, w.ids, {});
    const ports = simplePorts(["ffffffff"]);
    const [a, b] = await Promise.all([
      handleDetailed(ctx, ports, event("s1", stopBody())),
      handleDetailed(ctx, ports, event("s1", stopBody())),
    ]);
    const blocks = [a, b].filter((r) => r.effect.block).length;
    const queued = [...a.queued, ...b.queued];
    assert.ok(blocks <= 1, `block は ${blocks} 回`);
    assert.deepEqual(blocks, withReport ? 0 : 1);
    assert.equal(queued.length, 1, JSON.stringify(queued));
    const t = w.state()!.turns.abcd1234;
    assert.equal(t.status, withReport ? "reported" : "missing");
    assert.equal(t.send, "queued");
    // 3 つ目の Stop は何もしない
    const c = await handleDetailed(ctx, ports, event("s1", stopBody()));
    assert.deepEqual([c.effect, c.queued], [{ enqueue: [] }, []]);
  }
});

// ---- 印の発行と予約の掃除の競合 ----

const pruneCtx = (paths: StatePaths, maxWaitMs = 2000) => ({
  paths, lock: { now: Date.now, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), pollMs: 2 },
  maxWaitMs, diag: () => {}, deadline: Date.now() + 60_000, now: () => T0,
});
function sessionOf(paths: StatePaths, ids: SessionIds): SessionState | null {
  const r = readSession(paths, ids.ref);
  return r.kind === "ok" ? r.value : null;
}
function reserved(paths: StatePaths, ids: SessionIds): Record<string, string> {
  const r = readPrincipal(paths, ids.pk);
  return r.kind === "ok" ? Object.fromEntries(Object.entries(r.value.reserved).map(([t, e]) => [t, e.sessionRef])) : {};
}
/** 発言を 1 つ処理する子を起動する。 */
function childIssue(cfg: ChildConfig): Child {
  const env: NodeJS.ProcessEnv = { ...process.env, ISAC_SCENARIO_CHILD: JSON.stringify(cfg) };
  delete env.NODE_TEST_CONTEXT;
  return startChild([SELF], env);
}
/** 別のプロセスとして Stop を 1 回流す（この試験のプロセスは子とは別）。 */
async function stopIn(paths: StatePaths, ids: SessionIds) {
  return handleDetailed(handleContext(paths, ids, {}), simplePorts(["ffffffff"]), event(ids.sessionId, stopBody()));
}
const X = "11111111";
const Y = "22222222";
const W = "33333333";
/** 前の発言の印 W を正常に発行しておく（経路に sessionRef が入り、次の発言で発言の値だけが替わる状態にする）。 */
async function priorTurn(paths: StatePaths, ids: SessionIds): Promise<void> {
  const r = await handleDetailed(handleContext(paths, ids, {}), simplePorts([W]), event(ids.sessionId, humanBody()));
  assert.equal((r.effect.guidance as { turn: string }).turn, W);
}

test("issue-prune-race: A が予約を保存した直後に止まっている間に、予約の掃除とセッション B の発行（乱数は同じ 8 桁）を流しても、同じ印は 2 つのセッションに残らない", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  const b = idsOf("s2");
  const go = join(dir, "go");
  const child = childIssue({ dir, sessionId: "s1", random: [X], pause: "principal", go });
  await child.waitLine(/^paused$/);
  assert.equal(await canTake(lockFile(paths, "principal", a.pk)), false, "A は本人の鍵を持ったまま");
  assert.deepEqual(reserved(paths, a), { [X]: a.ref }, "予約だけが保存されている");
  assert.equal(sessionOf(paths, a), null);
  // A が止まっている間に、掃除と B の発行を始める（どちらも本人の鍵を待つ）
  let settled = 0;
  const prune = pruneReservations(pruneCtx(paths), a.pk).finally(() => settled++);
  const bRes = handleDetailed(handleContext(paths, b, {}), simplePorts([X, Y]), event("s2", humanBody())).finally(() => settled++);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(settled, 0, "掃除も B も A の鍵を待っている");
  writeFileSync(go, "");
  await child.waitLine(/^done /);
  assert.equal(await child.exited(), 0);
  const [p, rb] = await Promise.all([prune, bRes]);
  assert.deepEqual(p, { removed: 0 }, "A の印はセッションにあるので外さない");
  assert.equal(rb.effect.guidance?.mode, "index");
  assert.equal((rb.effect.guidance as { turn: string }).turn, Y, "B は A の予約と重ならない値を取り直す");
  const sa = sessionOf(paths, a)!;
  const sb = sessionOf(paths, b)!;
  assert.equal(sa.latest, X);
  assert.deepEqual(Object.keys(sa.turns), [X]);
  assert.deepEqual(Object.keys(sb.turns), [Y]);
  assert.deepEqual(reserved(paths, a), { [X]: a.ref, [Y]: b.ref });
});

test("issue-prune-race: A が止まっている間に待ちきれない B は印を案内せず予約もしない。A の後の発言は重ならない値を取る", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  const b = idsOf("s2");
  const go = join(dir, "go");
  const child = childIssue({ dir, sessionId: "s1", random: [X], pause: "principal", go });
  await child.waitLine(/^paused$/);
  const rb = await handleDetailed(handleContext(paths, b, { maxWaitMs: 60 }), simplePorts([X, Y]), event("s2", humanBody()));
  assert.deepEqual(rb.effect, { enqueue: [] }, "B は時間切れで案内しない");
  const pr = await pruneReservations(pruneCtx(paths, 60), a.pk);
  assert.deepEqual(pr, { removed: 0 }, "掃除も時間切れで何も外さない");
  writeFileSync(go, "");
  await child.waitLine(/^done /);
  assert.equal(await child.exited(), 0);
  assert.deepEqual(reserved(paths, a), { [X]: a.ref });
  assert.equal(sessionOf(paths, b)?.latest ?? null, null);
  const rb2 = await handleDetailed(handleContext(paths, b, {}), simplePorts([X, Y]), event("s2", humanBody()));
  assert.equal((rb2.effect.guidance as { turn: string }).turn, Y);
});

test("issue-prune-race: A が予約だけを保存した時点で異常終了（SIGKILL）すると、次の掃除で予約が外れ、Stop は何もしない", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  const child = childIssue({ dir, sessionId: "s1", random: [X], pause: "principal", go: join(dir, "go") });
  await child.waitLine(/^paused$/);
  await child.kill();
  assert.deepEqual(reserved(paths, a), { [X]: a.ref });
  assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 1 });
  assert.deepEqual(reserved(paths, a), {});
  const r = await stopIn(paths, a);
  assert.deepEqual([r.effect, r.queued], [{ enqueue: [] }, []]);
  assert.equal(sessionOf(paths, a), null);
});

test("issue-prune-race: A がセッションまで保存した直後に異常終了すると、予約は残り、新しいプロセスの Stop は block 0 回・確定 0 件・送信待ち 0 件", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  // 前の印があると、経路の sessionRef と発言の値は新しい印と合う。Stop を止めるのは stopTurn だけになる
  await priorTurn(paths, a);
  const child = childIssue({ dir, sessionId: "s1", random: [X], pause: "session", go: join(dir, "go") });
  await child.waitLine(/^paused$/);
  // 予約の保存からセッションの保存まで鍵を放さない（間で放すと、掃除がセッションに印の無い予約を外せてしまう）
  const principalFree = await canTake(lockFile(paths, "principal", a.pk));
  await child.kill();
  assert.equal(principalFree, false, "セッションの保存の時点でも A は本人の鍵を持ったまま");
  assert.equal(sessionOf(paths, a)!.latest, X, "セッションには印がある");
  const route = readRoute(paths, a.route);
  assert.ok(route.kind === "ok" && route.value.stopTurn === null, "経路の最後の保存は終わっていない");
  assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 0 });
  assert.deepEqual(reserved(paths, a), { [W]: a.ref, [X]: a.ref }, "印がセッションにあるので予約は残る");
  const route2 = readRoute(paths, a.route);
  assert.ok(route2.kind === "ok" && route2.value.sessionRef === a.ref && route2.value.utterance === sessionOf(paths, a)!.turns[X].utterance,
    "経路の発言と sessionRef は新しい印と合っている");
  for (let i = 0; i < 2; i++) {
    const r = await stopIn(paths, a);
    assert.deepEqual([r.effect, r.queued], [{ enqueue: [] }, []], `Stop ${i + 1} 回目`);
  }
  const t = sessionOf(paths, a)!.turns[X];
  assert.deepEqual([t.status, t.blocked, t.send], ["open", false, "none"]);
});

test("issue-prune-race: 経路の最後の保存だけが失敗すると、予約は残り、新しいプロセスの Stop は block 0 回・確定 0 件・送信待ち 0 件", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  await priorTurn(paths, a);
  const child = childIssue({ dir, sessionId: "s1", random: [X], issueWrite: { failWrite: true, at: "route" } });
  const line = await child.waitLine(/^done /);
  assert.equal(await child.exited(), 0);
  assert.equal(JSON.parse(line.slice(5)).guidance, undefined, "todo が無いので mode:todos の案内も無い");
  assert.equal(sessionOf(paths, a)!.latest, X);
  assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 0 });
  assert.deepEqual(reserved(paths, a), { [W]: a.ref, [X]: a.ref });
  const route = readRoute(paths, a.route);
  assert.ok(route.kind === "ok" && route.value.stopTurn === null && route.value.sessionRef === a.ref);
  for (let i = 0; i < 2; i++) {
    const r = await stopIn(paths, a);
    assert.deepEqual([r.effect, r.queued], [{ enqueue: [] }, []], `Stop ${i + 1} 回目`);
  }
  const t = sessionOf(paths, a)!.turns[X];
  assert.deepEqual([t.status, t.blocked, t.send], ["open", false, "none"]);
});

test("issue-prune-race: 正常に発行した印では、新しいプロセスの Stop が従来どおり 1 回止め、次は missing で確定する", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  const child = childIssue({ dir, sessionId: "s1", random: [X] });
  const line = await child.waitLine(/^done /);
  assert.equal(await child.exited(), 0);
  assert.equal(JSON.parse(line.slice(5)).guidance.turn, X);
  const r1 = await stopIn(paths, a);
  assert.deepEqual([r1.effect, r1.queued], [{ block: { turn: X, reason: "find" }, enqueue: [] }, []]);
  const r2 = await stopIn(paths, a);
  assert.deepEqual(r2.queued, [{ sessionRef: a.ref, turn: X }]);
  assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 0 });
});

test("issue-prune-race: 持ち主のセッションが読めない（壊れている）と予約は保留し、隔離した後の掃除でも外さない", async () => {
  const dir = mkdir();
  const paths = statePaths(dir);
  const a = idsOf("s1");
  const w = new World(dir);
  await w.run([{ event: "user_message", turn: X }]);
  writeFileSync(join(paths.sessions, `${a.ref}.json`), '{"v":1,"sessionRef":', { mode: 0o600 });
  assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 0 }, "読めない持ち主の予約は外さない");
  assert.deepEqual(reserved(paths, a), { [X]: a.ref });
  // 掃除の読み取りはファイルを隔離しない（Phase 3D）。発言の処理の読み込みでセッションは quarantine/ に移る。
  // 隔離したセッションに印があったかもしれないので、その後の掃除でも外さない（予約は時間では外さないので、この持ち主の予約は残り続ける）
  assert.equal(fs.existsSync(paths.quarantine), false, "掃除は隔離しない");
  assert.equal(readSession(paths, a.ref).kind, "quarantined");
  assert.ok(fs.readdirSync(paths.quarantine).some((f) => f.startsWith(`session-${a.ref}.`)));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await pruneReservations(pruneCtx(paths), a.pk), { removed: 0 }, `隔離の後の掃除 ${i + 1} 回目`);
  }
  assert.deepEqual(reserved(paths, a), { [X]: a.ref });
  // 別のセッションは同じ値の印を取らない
  const b = idsOf("s2");
  const rb = await handleDetailed(handleContext(paths, b, {}), simplePorts([X, Y]), event("s2", humanBody()));
  assert.equal((rb.effect.guidance as { turn: string }).turn, Y);
});

}
