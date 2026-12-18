// 手元の巡回と予約の掃除（packages/runtime/src/turn/drain.ts と、送信役用の読み取り）。一時ディレクトリの本物の状態・排他で確かめる。
// 子プロセスとして起動されたとき（ISAC_DRAIN_CHILD）は、FIFO の読み取りか巡回を 1 回して結果を出して終わる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();
const { DatabaseSync } = await import("node:sqlite");

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  cpSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  drainUsage, pruneAllReservations, sweepSessions, SWEEP_LOCK_WAIT_MS, type DrainContext, type DrainPorts, type HoldSet,
} from "../runtime/src/turn/drain";
import { principalKey, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import {
  listPrincipalKeys, listSessionRefs, lockFile, peekPrincipal, readForDrain, readSession, statePaths, writePrincipal, writeSession,
  type StatePaths,
} from "../runtime/src/turn/store";
import { DELAY_MS, EXPIRE_MS, type SessionBinding, type SessionState, type TurnRecord } from "../runtime/src/turn/model";
import { applyReport, isUnsentLoss } from "../runtime/src/turn/transition";
import { applyUsageResult } from "../runtime/src/turn/usage";

const NOW = Date.parse("2026-12-10T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function context(paths: StatePaths, now = NOW, extra: Partial<DrainContext> = {}): DrainContext {
  return {
    paths, now: () => now, lock: { now: Date.now, sleep, pollMs: 2 }, deadline: Date.now() + 60_000, diag: () => {}, skipUsage: false,
    ...extra,
  };
}

// 子プロセス（親の試験が起動する）
if (process.env.ISAC_DRAIN_CHILD) {
  const c = JSON.parse(process.env.ISAC_DRAIN_CHILD) as { dir: string; op: "read" | "sweep"; ref?: string; go?: string };
  const paths = statePaths(c.dir);
  if (c.op === "read") process.stdout.write(readForDrain(paths, c.ref!, NOW).kind);
  else {
    process.stdout.write("ready\n");
    while (!existsSync(c.go!)) await sleep(1);
    const r = await sweepSessions(context(paths));
    process.stdout.write(JSON.stringify({ finalized: r.finalized, lost: r.lost, expired: r.expired }));
  }
  process.exit(0);
}

const dirs: string[] = [];
const children = new Set<ChildProcess>();
test.after(() => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function mkdir(): string {
  const d = mkdtempSync(join(tmpdir(), "isac-drain-"));
  dirs.push(d);
  return d;
}

const BIND: SessionBinding = {
  url: "http://stub.test", keyFingerprint: "fp1", originHash: "o1", agent: "claude-code", projectId: "demo",
  principal: "user:u1", teamId: null,
};
const refOf = (b: SessionBinding, sessionId: string): string =>
  sessionRef({ url: b.url, principal: b.principal, projectId: b.projectId, agent: b.agent, sessionId });

function turn(id: string, o: Partial<TurnRecord> = {}): TurnRecord {
  return {
    turn: id, createdAt: iso(NOW), updatedAt: iso(NOW), utterance: `u-${id}`, displayGen: 0, scenes: [], candidates: [], matched: {},
    overflow: [], searched: true, report: null, emptyReport: false, blocked: false, status: "open", finalizedAt: null, send: "none",
    skipUsage: false, ...o,
  };
}
/** 最後の更新が NOW より age ms 前の印。 */
const aged = (id: string, age: number, o: Partial<TurnRecord> = {}): TurnRecord =>
  turn(id, { createdAt: iso(NOW - age), updatedAt: iso(NOW - age), ...o });
/** 最後の更新が NOW より age ms 前の、確定して送信待ちの印。 */
const queued = (id: string, age = 0, o: Partial<TurnRecord> = {}): TurnRecord =>
  aged(id, age, { status: "missing", finalizedAt: iso(NOW - age), send: "queued", shown: true, ...o });

function session(sessionId: string, turns: TurnRecord[], binding: SessionBinding = BIND): SessionState {
  return {
    v: 1, sessionRef: refOf(binding, sessionId), binding, httpSessionId: sessionId, latest: null, displayGen: 0, seen: [], injected: [],
    turns: Object.fromEntries(turns.map((t) => [t.turn, t])), updatedAt: iso(NOW - EXPIRE_MS),
  };
}
const sessionFile = (p: StatePaths, ref: string): string => join(p.sessions, `${ref}.json`);
function put(p: StatePaths, s: SessionState): string {
  writeSession(p, s.sessionRef, s);
  return s.sessionRef;
}
function putRaw(file: string, v: unknown): void {
  writeFileSync(file, typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 });
}
function stateOf(p: StatePaths, ref: string): SessionState {
  const r = readSession(p, ref);
  assert.equal(r.kind, "ok");
  return (r as { value: SessionState }).value;
}
function env(): StatePaths {
  const p = statePaths(mkdir());
  mkdirSync(p.sessions, { recursive: true, mode: 0o700 });
  mkdirSync(p.principals, { recursive: true, mode: 0o700 });
  mkdirSync(p.locks, { recursive: true, mode: 0o700 });
  return p;
}
function hold(file: string): { release(): void } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  let open = true;
  return { release() { if (open) { open = false; db.exec("ROLLBACK"); db.close(); } } };
}
const HOLDER = fileURLToPath(new URL("../test/fixtures/lock-holder.mjs", import.meta.url));
/** 別のプロセスに鍵を持たせる。 */
async function holdElsewhere(file: string): Promise<() => Promise<void>> {
  const child = spawn(process.execPath, [HOLDER, file], { stdio: ["ignore", "pipe", "ignore"] });
  children.add(child);
  await new Promise<void>((res, rej) => {
    let out = "";
    child.stdout!.on("data", (d) => { out += String(d); if (out.includes("locked")) res(); });
    child.once("exit", () => rej(new Error("保持者が終了した")));
  });
  return async () => {
    const done = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await done;
  };
}
const sourceTurns = (r: { sources: { turn: TurnRecord }[] }): string[] => r.sources.map((s) => s.turn.turn).sort();

// ---- 一覧 ----

test("drain-list: <64 桁の 16 進>.json だけを返し、ディレクトリが無ければ空", () => {
  const p = statePaths(mkdir());
  assert.deepEqual(listSessionRefs(p), []);
  assert.deepEqual(listPrincipalKeys(p), []);
  for (const dir of [p.sessions, p.principals]) {
    mkdirSync(dir, { recursive: true });
    for (const name of ["a".repeat(64) + ".json", "b".repeat(63) + ".json", "C".repeat(64) + ".json", "d".repeat(64) + ".json.tmp",
      `.${"e".repeat(64)}.json.1.ab.tmp`, "x" + "f".repeat(64) + ".json", "note.json"]) writeFileSync(join(dir, name), "{}");
  }
  assert.deepEqual(listSessionRefs(p), ["a".repeat(64)]);
  assert.deepEqual(listPrincipalKeys(p), ["a".repeat(64)]);
});

// ---- 送信役用の読み取り ----

test("drain-read-owner: ファイル名・中の参照・binding から計算した参照が同じときだけ ok。鍵の指紋と所属の違いは問わない", () => {
  const p = env();
  const good = session("s1", [queued("aaaa0001")]);
  const ref = put(p, good);
  assert.deepEqual(readForDrain(p, ref, NOW), { kind: "ok", value: good });

  const other = "f".repeat(64);
  putRaw(sessionFile(p, other), good);
  assert.deepEqual(readForDrain(p, other, NOW), { kind: "unusable" }, "別の参照の名前");
  putRaw(sessionFile(p, other), { ...good, sessionRef: other });
  assert.deepEqual(readForDrain(p, other, NOW), { kind: "unusable" }, "名前と中の参照は同じでも、binding から計算した参照と違う");

  const bad: [string, unknown][] = [
    ["sessionRef", { ...good, sessionRef: other }],
    ["url", { ...good, binding: { ...good.binding, url: "http://other.test" } }],
    ["principal", { ...good, binding: { ...good.binding, principal: "user:u2" } }],
    ["projectId", { ...good, binding: { ...good.binding, projectId: "other" } }],
    ["agent", { ...good, binding: { ...good.binding, agent: "codex" } }],
    ["httpSessionId", { ...good, httpSessionId: "s2" }],
  ];
  for (const [label, v] of bad) {
    putRaw(sessionFile(p, ref), v);
    assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, label);
  }
  putRaw(sessionFile(p, ref), { ...good, binding: { ...good.binding, keyFingerprint: "fp2", teamId: "t2" } });
  assert.equal(readForDrain(p, ref, NOW).kind, "ok", "鍵の指紋と所属だけの違い");
  unlinkSync(sessionFile(p, ref));
  assert.deepEqual(readForDrain(p, ref, NOW), { kind: "absent" });
  assert.deepEqual(readForDrain(p, "../x", NOW), { kind: "unusable" }, "不正な参照でも投げない");
});

test("drain-read-times: 時刻が toISOString の形でない・順が逆・未来・確定済みで finalizedAt が無いものは使わない", () => {
  const p = env();
  const at = iso(NOW);
  const done = turn("aaaa0001", { status: "missing", finalizedAt: at, send: "queued" });
  const base = { ...session("s1", [done]), updatedAt: at };
  const ref = base.sessionRef;
  putRaw(sessionFile(p, ref), base);
  assert.equal(readForDrain(p, ref, NOW).kind, "ok", "すべて今と同じ時刻");
  const before = iso(NOW - 1);
  const after = iso(NOW + 1);
  const bad: [string, Partial<TurnRecord>][] = [
    ["updatedAt が bad", { updatedAt: "bad" }],
    ["createdAt が bad", { createdAt: "bad" }],
    ["finalizedAt が bad", { finalizedAt: "bad" }],
    ["日付だけ", { createdAt: "2026-12-10", updatedAt: "2026-12-10" }],
    ["ミリ秒の無い形", { createdAt: "2026-12-09T00:00:00Z" }],
    ["createdAt が updatedAt より後", { createdAt: at, updatedAt: before }],
    ["updatedAt が finalizedAt より後", { createdAt: before, updatedAt: at, finalizedAt: before }],
    ["3 つとも 1 ms 未来", { createdAt: after, updatedAt: after, finalizedAt: after }],
    ["finalizedAt だけ 1 ms 未来", { finalizedAt: after }],
    ["finalizedAt が無い", { finalizedAt: null }],
  ];
  for (const [label, o] of bad) {
    putRaw(sessionFile(p, ref), { ...base, turns: { aaaa0001: { ...done, ...o } } });
    assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, label);
  }
  for (const updatedAt of ["bad", after]) {
    putRaw(sessionFile(p, ref), { ...base, updatedAt });
    assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, `セッションの updatedAt ${updatedAt}`);
  }
});

test("drain-read-turn: 印のキーと値・印の形・状態と send と skipUsage の整合が崩れたものは使わない", () => {
  const p = env();
  const at = iso(NOW);
  const base = session("s1", []);
  const ref = base.sessionRef;
  const read = (turns: Record<string, TurnRecord>) => {
    putRaw(sessionFile(p, ref), { ...base, turns });
    return readForDrain(p, ref, NOW).kind;
  };
  const closed = { finalizedAt: at };
  const good: [string, Partial<TurnRecord>][] = [
    ["open", {}],
    ["open（送信禁止）", { skipUsage: true }],
    ["exempt", { status: "exempt" }],
    ...(["reported", "forced", "missing", "interrupted"] as const).flatMap((status): [string, Partial<TurnRecord>][] => [
      [`${status} queued`, { ...closed, status, send: "queued" }],
      [`${status} sent`, { ...closed, status, send: "sent" }],
      [`${status} rejected`, { ...closed, status, send: "rejected" }],
      [`${status} skip`, { ...closed, status, send: "skip", skipUsage: true }],
    ]),
  ];
  for (const [label, o] of good) assert.equal(read({ aaaa0001: turn("aaaa0001", o) }), "ok", label);
  const bad: [string, Record<string, TurnRecord>][] = [
    ["キーと turn が違う", { aaaa0001: turn("aaaa0002") }],
    ["7 桁", { aaaa001: turn("aaaa001") }],
    ["9 桁", { aaaa00001: turn("aaaa00001") }],
    ["大文字", { AAAA0001: turn("AAAA0001") }],
    ["16 進でない", { gggg0001: turn("gggg0001") }],
    ["open で queued", { aaaa0001: turn("aaaa0001", { send: "queued" }) }],
    ["open で finalizedAt あり", { aaaa0001: turn("aaaa0001", { finalizedAt: at }) }],
    ["exempt で skip", { aaaa0001: turn("aaaa0001", { status: "exempt", send: "skip", skipUsage: true }) }],
    ["exempt で finalizedAt あり", { aaaa0001: turn("aaaa0001", { status: "exempt", finalizedAt: at }) }],
    ["送信禁止で queued", { aaaa0001: turn("aaaa0001", { ...closed, status: "missing", send: "queued", skipUsage: true }) }],
    ["送信禁止で sent", { aaaa0001: turn("aaaa0001", { ...closed, status: "missing", send: "sent", skipUsage: true }) }],
    ["確定済みで none", { aaaa0001: turn("aaaa0001", { ...closed, status: "reported" }) }],
    ["送信禁止でないのに skip", { aaaa0001: turn("aaaa0001", { ...closed, status: "reported", send: "skip" }) }],
    ["1 件だけ崩れている", { aaaa0001: turn("aaaa0001"), aaaa0002: turn("aaaa0002", { send: "queued" }) }],
  ];
  for (const [label, turns] of bad) assert.equal(read(turns), "unusable", label);
});

test("drain-read-nonregular: リンク・FIFO・ディレクトリ・読めないファイル・壊れた形は、待たず・動かさず unusable", () => {
  const p = env();
  const good = session("s1", [queued("aaaa0001")]);
  const ref = good.sessionRef;
  const file = sessionFile(p, ref);
  const target = join(p.sessions, "target.json");
  putRaw(target, good);
  symlinkSync(target, file);
  assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, "正しい内容を指すリンク");
  unlinkSync(file);

  assert.equal(spawnSync("mkfifo", [file]).status, 0);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, ISAC_DRAIN_CHILD: JSON.stringify({ dir: join(p.root, "..", "..", ".."), op: "read", ref }) },
    timeout: 10_000, encoding: "utf8",
  });
  assert.deepEqual([child.status, child.stdout], [0, "unusable"], "FIFO を待たない");
  unlinkSync(file);

  mkdirSync(file);
  assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, "ディレクトリ");
  rmSync(file, { recursive: true });

  putRaw(file, good);
  chmodSync(file, 0o000);
  assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, "読めない権限");
  chmodSync(file, 0o600);

  for (const [label, v] of [["壊れた JSON", "{\"v\":1,"], ["v:2", { ...good, v: 2 }]] as const) {
    putRaw(file, v);
    assert.deepEqual(readForDrain(p, ref, NOW), { kind: "unusable" }, label);
  }
  assert.equal(existsSync(p.quarantine), false, "隔離しない");

  const key = "a".repeat(64);
  assert.deepEqual(peekPrincipal(p, key), { kind: "absent" });
  putRaw(join(p.principals, `${key}.json`), "{");
  assert.deepEqual(peekPrincipal(p, key), { kind: "unusable" });
  assert.equal(existsSync(p.quarantine), false, "予約の索引も隔離しない");
  unlinkSync(join(p.principals, `${key}.json`));
  writePrincipal(p, key, { v: 1, reserved: {} });
  assert.deepEqual(peekPrincipal(p, key), { kind: "ok", value: { v: 1, reserved: {} } });
});

// ---- 巡回 ----

test("sweep-boundaries: 24 時間を超えたら確定し、8 日で消す。8 日を過ぎた未確定は確定せずに消える。送信の候補は queued かつ shown だけ", async () => {
  const p = env();
  const ref = put(p, session("s1", [
    aged("aaaa0001", DELAY_MS, { shown: true }),
    aged("aaaa0002", DELAY_MS + 1, { shown: true }),
    aged("aaaa0003", EXPIRE_MS - 1),
    aged("aaaa0004", EXPIRE_MS),
    aged("aaaa0005", EXPIRE_MS + 1),
    queued("aaaa0006", EXPIRE_MS - 1),
    queued("aaaa0007", EXPIRE_MS),
    queued("aaaa0008", 0, { shown: undefined }),
    queued("aaaa0009", 0, { send: "sent" }),
  ]));
  const r = await sweepSessions(context(p));
  const s = stateOf(p, ref);
  assert.deepEqual(Object.keys(s.turns).sort(), ["aaaa0001", "aaaa0002", "aaaa0003", "aaaa0006", "aaaa0008", "aaaa0009"]);
  assert.deepEqual([s.turns.aaaa0001.status, s.turns.aaaa0001.send], ["open", "none"], "ちょうど 24 時間は開いたまま");
  assert.deepEqual([s.turns.aaaa0002.status, s.turns.aaaa0002.send, s.turns.aaaa0002.finalizedAt], ["interrupted", "queued", iso(NOW)]);
  assert.equal(s.turns.aaaa0003.status, "interrupted");
  assert.deepEqual([r.finalized, r.expired, r.lost, r.skipped], [2, 3, 1, 0], "lost は送信待ちだった aaaa0007 の 1 件");
  assert.deepEqual(sourceTurns(r), ["aaaa0002", "aaaa0006"], "shown の無い印・送信済みは候補にしない");
  assert.deepEqual(r.sources.map((x) => [x.target, x.state.sessionRef]), r.sources.map(() => [principalKey(BIND), ref]));
});

test("sweep-no-extend: 巡回・確定・結果の反映で印の updatedAt もセッションの updatedAt も変わらない", async () => {
  const p = env();
  const before = session("s1", [aged("aaaa0001", DELAY_MS + 1, { shown: true })]);
  const ref = put(p, before);
  const r = await sweepSessions(context(p));
  assert.equal(r.finalized, 1);
  const swept = stateOf(p, ref);
  assert.equal(swept.turns.aaaa0001.updatedAt, before.turns.aaaa0001.updatedAt);
  assert.equal(swept.updatedAt, before.updatedAt);
  const t = swept.turns.aaaa0001;
  const applied = applyUsageResult(swept, {
    ref: { sessionRef: ref, turn: t.turn, createdAt: t.createdAt, utterance: t.utterance }, result: "accepted",
  });
  assert.equal(applied.turns.aaaa0001.send, "sent");
  assert.equal(applied.turns.aaaa0001.updatedAt, before.turns.aaaa0001.updatedAt);
  assert.equal(applied.updatedAt, before.updatedAt);
});

test("sweep-skips-unreadable: 壊れた・未知の版・読めない・持ち主や時刻の合わないファイルは、内容も場所も変えず、ほかは処理する", async () => {
  const p = env();
  const old = (id: string) => session(id, [aged("aaaa0001", EXPIRE_MS + 1), queued("aaaa0002")]);
  const bad: [string, unknown][] = [
    [old("broken").sessionRef, "{\"v\":1,"],
    [old("v2").sessionRef, { ...old("v2"), v: 2 }],
    [old("denied").sessionRef, old("denied")],
    ["f".repeat(64), old("copied")],
    [old("owner").sessionRef, { ...old("owner"), httpSessionId: "other" }],
    [old("time").sessionRef, { ...old("time"), turns: { ...old("time").turns, aaaa0003: turn("aaaa0003", { updatedAt: "bad" }) } }],
  ];
  for (const [ref, v] of bad) putRaw(sessionFile(p, ref), v);
  const denied = sessionFile(p, bad[2][0]);
  const bytes = () => bad.map(([ref]) => {
    const f = sessionFile(p, ref);
    chmodSync(f, 0o600);
    const b = readFileSync(f, "utf8");
    if (f === denied) chmodSync(f, 0o000);
    return b;
  });
  const beforeBytes = bytes();
  const names = readdirSync(p.sessions).sort();
  const good = put(p, session("good", [aged("bbbb0001", EXPIRE_MS + 1), queued("bbbb0002")]));
  const r = await sweepSessions(context(p));
  assert.deepEqual(bytes(), beforeBytes);
  chmodSync(denied, 0o600);
  assert.deepEqual(readdirSync(p.sessions).sort(), [...names, `${good}.json`].sort());
  assert.equal(existsSync(p.quarantine), false);
  assert.deepEqual([r.skipped, r.expired, r.finalized], [6, 1, 0]);
  assert.deepEqual(r.sources.map((x) => [x.state.sessionRef, x.turn.turn]), [[good, "bbbb0002"]]);
});

test("sweep-locked-other: 別プロセスが 1 つの鍵を持っても、ほかは処理して 1 秒以内に終わり、持たれた分は候補にしない", async () => {
  const p = env();
  const locked = put(p, session("locked", [queued("aaaa0001"), aged("aaaa0002", EXPIRE_MS + 1)]));
  const free = put(p, session("free", [queued("bbbb0001"), aged("bbbb0002", EXPIRE_MS + 1)]));
  const bytes = readFileSync(sessionFile(p, locked), "utf8");
  const release = await holdElsewhere(lockFile(p, "session", locked));
  const started = Date.now();
  const r = await sweepSessions(context(p));
  const elapsed = Date.now() - started;
  await release();
  assert.ok(elapsed < 1000, `${elapsed} ms`);
  assert.equal(SWEEP_LOCK_WAIT_MS, 50);
  assert.deepEqual([r.skipped, r.expired], [1, 1]);
  assert.deepEqual(r.sources.map((x) => x.state.sessionRef), [free]);
  assert.equal(readFileSync(sessionFile(p, locked), "utf8"), bytes);
});

test("sweep-write-failure: 書き戻しに失敗したセッションは件数にも候補にも入れず、ほかの分は残る", async () => {
  const p = env();
  const mk = (id: string) => session(id, [aged("aaaa0001", EXPIRE_MS + 1, { shown: true }), aged("aaaa0002", DELAY_MS + 1, { shown: true })]);
  const refs = [put(p, mk("s1")), put(p, mk("s2"))];
  const bytes = new Map(refs.map((ref) => [ref, readFileSync(sessionFile(p, ref), "utf8")]));
  let writes = 0;
  const ctx: DrainContext = { ...context(p), get faults() { return writes++ === 0 ? { failWrite: true } : undefined; } };
  const r = await sweepSessions(ctx);
  assert.deepEqual([r.finalized, r.expired, r.lost, r.skipped], [1, 1, 1, 1]);
  const failed = refs.filter((ref) => readFileSync(sessionFile(p, ref), "utf8") === bytes.get(ref));
  assert.equal(failed.length, 1);
  assert.deepEqual(r.sources.map((x) => x.state.sessionRef), refs.filter((ref) => ref !== failed[0]));
});

test("sweep-lost-count: 失った件数は、shown があり送信禁止でない open・空報告の exempt・queued だけ", async () => {
  const p = env();
  const old = EXPIRE_MS + 1;
  const closed = { status: "reported" as const, finalizedAt: iso(NOW - old) };
  const lost = [
    aged("aaaa0001", old, { shown: true }),
    aged("aaaa0002", old, { shown: true, status: "exempt", emptyReport: true }),
    queued("aaaa0003", old),
  ];
  const kept = [
    aged("bbbb0001", old, { shown: true, status: "exempt" }),
    aged("bbbb0002", old),
    queued("bbbb0003", old, { shown: undefined }),
    aged("bbbb0004", old, { ...closed, shown: true, send: "skip", skipUsage: true }),
    aged("bbbb0005", old, { shown: true, skipUsage: true }),
    aged("bbbb0006", old, { ...closed, shown: true, send: "sent" }),
    aged("bbbb0007", old, { ...closed, shown: true, send: "rejected" }),
    aged("bbbb0008", old, { shown: true, status: "exempt", emptyReport: true, skipUsage: true }),
  ];
  assert.deepEqual(lost.map(isUnsentLoss), [true, true, true]);
  assert.deepEqual(kept.map(isUnsentLoss), kept.map(() => false));
  put(p, session("s1", [...lost, ...kept]));
  const r = await sweepSessions(context(p));
  assert.deepEqual([r.lost, r.expired], [3, 11]);
});

test("sweep-twice: 続けて 2 回でも 2 プロセスで同時でも、失った件数と確定の件数は 1 回分", async () => {
  const fill = (p: StatePaths) => {
    for (let i = 0; i < 20; i++) put(p, session(`s${i}`, [aged("aaaa0001", EXPIRE_MS + 1, { shown: true }), aged("aaaa0002", DELAY_MS + 1)]));
  };
  const p = env();
  fill(p);
  const first = await sweepSessions(context(p));
  const second = await sweepSessions(context(p));
  assert.deepEqual([first.lost, first.finalized, second.lost, second.finalized], [20, 20, 0, 0]);

  const dir = mkdir();
  const q = statePaths(dir);
  fill(q);
  const go = join(dir, "go");
  const run = () => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, ISAC_DRAIN_CHILD: JSON.stringify({ dir, op: "sweep", go }) }, stdio: ["ignore", "pipe", "inherit"],
    });
    children.add(child);
    let out = "";
    let ready!: () => void;
    const started = new Promise<void>((r) => { ready = r; });
    child.stdout!.on("data", (d) => { out += String(d); if (out.includes("ready\n")) ready(); });
    const done = new Promise<{ finalized: number; lost: number }>((r) => child.once("close", () => r(JSON.parse(out.slice("ready\n".length)))));
    return { started, done };
  };
  const a = run();
  const b = run();
  await Promise.all([a.started, b.started]);
  writeFileSync(go, "");
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.deepEqual([ra.lost + rb.lost, ra.finalized + rb.finalized], [20, 20]);
});

test("sweep-vs-report: 鍵を待つ間に報告が届いた印は reported になり、interrupted で上書きしない", async () => {
  const p = env();
  const before = session("s1", [aged("aaaa0001", DELAY_MS + 100, { candidates: ["m1"], shown: true })]);
  const ref = put(p, before);
  const h = hold(lockFile(p, "session", ref));
  const reportedAt = NOW - DELAY_MS - 1;
  const ctx = context(p);
  ctx.lock = {
    ...ctx.lock,
    sleep: async (ms) => {
      const r = applyReport(before, "aaaa0001", { use: ["m1"], skip: [], unread: "rest" }, reportedAt);
      assert.ok("state" in r);
      writeSession(p, ref, r.state);
      h.release();
      await sleep(ms);
    },
  };
  const r = await sweepSessions(ctx);
  h.release();
  assert.equal(stateOf(p, ref).turns.aaaa0001.status, "reported");
  assert.deepEqual(sourceTurns(r), ["aaaa0001"]);
});

test("sweep-deadline: 期限に達したら次のセッションへ進まない", async () => {
  const p = env();
  for (const id of ["s1", "s2", "s3"]) put(p, session(id, [aged("aaaa0001", EXPIRE_MS + 1)]));
  let clock = 1000;
  const ctx = context(p, NOW, { deadline: 2000 });
  ctx.lock = { ...ctx.lock, now: () => clock, trace: (e) => { if (e.kind === "release") clock = 2000; } };
  const r = await sweepSessions(ctx);
  assert.equal(r.expired, 1);
  assert.equal((await sweepSessions(context(p, NOW, { deadline: Date.now() }))).expired, 0, "始めから期限なら何もしない");
});

// ---- 予約の掃除 ----

const AT = iso(NOW);
function reserve(p: StatePaths, key: string, entries: [string, string][]): void {
  writePrincipal(p, key, { v: 1, reserved: Object.fromEntries(entries.map(([t, ref]) => [t, { sessionRef: ref, at: AT }])) });
}
function reservedTurns(p: StatePaths, key: string): string[] {
  const r = peekPrincipal(p, key);
  assert.equal(r.kind, "ok");
  return Object.keys((r as { value: { reserved: object } }).value.reserved).sort();
}

test("prune-owner-absent: 持ち主が無い予約と期限で印が消えた予約を外し、印が残る予約は外さない（本人の全部）", async () => {
  const p = env();
  const b2: SessionBinding = { ...BIND, principal: "user:u2" };
  const [k1, k2] = [principalKey(BIND), principalKey(b2)];
  const ref = put(p, session("s1", [aged("aaaa0001", EXPIRE_MS + 1), queued("aaaa0002")]));
  const never = refOf(BIND, "never");
  reserve(p, k1, [["aaaa0001", ref], ["aaaa0002", ref], ["aaaa0003", never]]);
  reserve(p, k2, [["cccc0001", refOf(b2, "never")]]);
  await sweepSessions(context(p));
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 3 });
  assert.deepEqual(reservedTurns(p, k1), ["aaaa0002"]);
  assert.deepEqual(reservedTurns(p, k2), []);
});

test("prune-no-quarantine: 持ち主が読めない形・予約の索引が壊れているなら外さず、どのファイルも動かさない", async () => {
  const p = env();
  const k = principalKey(BIND);
  const v2 = session("v2", []);
  const owner = session("owner", []);
  const link = session("link", []);
  putRaw(sessionFile(p, v2.sessionRef), { ...v2, v: 2 });
  putRaw(sessionFile(p, owner.sessionRef), { ...owner, httpSessionId: "other" });
  putRaw(join(p.sessions, "target.json"), link);
  symlinkSync(join(p.sessions, "target.json"), sessionFile(p, link.sessionRef));
  reserve(p, k, [["aaaa0001", v2.sessionRef], ["aaaa0002", owner.sessionRef], ["aaaa0003", link.sessionRef]]);
  const broken = "b".repeat(64);
  putRaw(join(p.principals, `${broken}.json`), "{\"v\":1,");
  const files = () => [p.sessions, p.principals].flatMap((d) => readdirSync(d).sort().map((f) => [f, readFileSync(join(d, f), "utf8")]));
  const before = files();
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 0 });
  assert.deepEqual(files(), before);
  assert.equal(existsSync(p.quarantine), false);
});

test("sweep-newer-format: 版が 2 のセッションと予約の索引は飛ばして版を残し、skipped に数える", async () => {
  const p = env();
  const k = principalKey(BIND);
  const s = session("s1", [queued("aaaa0001")]);
  putRaw(sessionFile(p, s.sessionRef), { ...s, v: 2 });
  putRaw(join(p.principals, `${k}.json`), { v: 2, reserved: { aaaa0001: { sessionRef: s.sessionRef, at: s.updatedAt } } });
  const files = () => [sessionFile(p, s.sessionRef), join(p.principals, `${k}.json`)].map((f) => readFileSync(f, "utf8"));
  const before = files();
  const r = await sweepSessions(context(p));
  assert.deepEqual([r.skipped, r.sources.length, r.finalized, r.expired], [1, 0, 0, 0]);
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 0 });
  assert.deepEqual(files(), before);
  assert.equal(existsSync(p.quarantine), false);
});

test("prune-quarantined-owner: 持ち主の隔離ファイルが残る間は、作り直した後も外さない", async () => {
  const p = env();
  const k = principalKey(BIND);
  const s = session("s1", []);
  const ref = s.sessionRef;
  putRaw(sessionFile(p, ref), "{");
  assert.equal(readSession(p, ref).kind, "quarantined");
  reserve(p, k, [["aaaa0001", ref]]);
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 0 }, "隔離した直後");
  put(p, s);
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 0 }, "作り直した後");
  rmSync(p.quarantine, { recursive: true });
  assert.deepEqual(await pruneAllReservations(context(p)), { removed: 1 }, "対照: 隔離が無ければ外す");
});

test("prune-deadline: 期限に達したら次の持ち主・次の本人へ進まず、外した分だけを数える", async () => {
  const p = env();
  const k1 = "1".repeat(64);
  const k2 = "2".repeat(64);
  reserve(p, k1, [["aaaa0001", refOf(BIND, "n1")], ["aaaa0002", refOf(BIND, "n2")]]);
  reserve(p, k2, [["aaaa0003", refOf(BIND, "n3")]]);
  let clock = 1000;
  const ctx = context(p, NOW, { deadline: 2000 });
  let principalLocks = 0;
  ctx.lock = {
    ...ctx.lock, now: () => clock,
    trace: (e) => {
      if (e.kind === "release" && e.name === "session") clock = 2000;
      if (e.kind === "acquire" && e.name === "principal") principalLocks++;
    },
  };
  assert.deepEqual(await pruneAllReservations(ctx), { removed: 1 });
  assert.equal(principalLocks, 2, "最初の本人の一覧と持ち主の 2 回だけで、次の本人の鍵を取らない");
  assert.deepEqual([reservedTurns(p, k1), reservedTurns(p, k2)], [["aaaa0002"], ["aaaa0003"]]);
});

test("prune-locked-owner: 持ち主の鍵は 50 ms だけ待って飛ばし、ほかの予約は外す", async () => {
  const p = env();
  const k = principalKey(BIND);
  const held = refOf(BIND, "held");
  reserve(p, k, [["aaaa0001", held], ["aaaa0002", refOf(BIND, "free")]]);
  const release = await holdElsewhere(lockFile(p, "session", held));
  const started = Date.now();
  const r = await pruneAllReservations(context(p));
  const elapsed = Date.now() - started;
  await release();
  assert.ok(elapsed < 1000, `${elapsed} ms`);
  assert.deepEqual(r, { removed: 1 });
  assert.deepEqual(reservedTurns(p, k), ["aaaa0001"]);
});

// ---- 送信の順序（DrainPorts を記録するだけの模型にする） ----

/** 呼び出しを順に残す送り口。change で一部を差し替える。 */
function ports(log: string[], change: Partial<DrainPorts> = {}): DrainPorts {
  const holds: HoldSet = { names: new Set(), keep: (p) => { log.push(`keep ${p.join(",")}`); }, release: () => { log.push("release"); } };
  return {
    url: BIND.url,
    originGen: () => "g", targetGen: () => "g",
    identity: async () => { log.push("identity"); return { principal: BIND.principal, userId: "u1", teamId: null, sharedAdmin: false }; },
    offline: () => false, configUnchanged: () => true, originMatches: () => true, targetMatches: () => true,
    hold: async (p) => { log.push(`hold ${p.join(",")}`); return holds; },
    send: async (body) => {
      log.push(`send ${body.turns.map((t) => t.turn).join(",")}`);
      return { kind: "ok", results: body.turns.map((t) => ({ turn: t.turn, session_id: t.session_id, result: "accepted" as const })) };
    },
    ...change,
  };
}
const shownQueued = (id: string): TurnRecord => queued(id, 1000, { shown: true });

test("drain-order: 本人の確認の後に保留印を取り、照らし直してから await を挟まずに send を呼ぶ", async () => {
  const p = env();
  const ref = put(p, session("s1", [shownQueued("00000001")]));
  const log: string[] = [];
  let ticked = false;
  let armed = false;
  const base = ports(log);
  const r = await drainUsage(context(p), ports(log, {
    originGen: (own) => {
      // 印を取った後の照合で microtask を積む。send までに await があれば先に流れる
      if (own) { armed = true; queueMicrotask(() => { ticked = true; }); }
      return "g";
    },
    send: (body, holds) => {
      assert.deepEqual([armed, ticked], [true, false]);
      return base.send(body, holds);
    },
  }));
  assert.deepEqual(log, ["identity", "hold demo", "keep demo", "send 00000001"]);
  assert.deepEqual([r.sent, r.rejected, r.held, r.requests], [1, 0, 0, 1]);
  assert.equal(stateOf(p, ref).turns["00000001"].send, "sent");
});

test("drain-newer-conversation: 経路か本人の予約が版 2 の会話は、v1 の queued を確定も送信もせず、どのファイルも変えない", async () => {
  for (const kind of ["route", "principal"] as const) {
    const p = env();
    const s = session("s1", [shownQueued("00000001"), aged("00000002", DELAY_MS + 1)]);
    const ref = put(p, s);
    const file = kind === "route"
      ? join(p.routes, `${routeIndex(BIND.agent, "s1")}.json`) : join(p.principals, `${principalKey(BIND)}.json`);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    putRaw(file, { v: 2 });
    const before = [readFileSync(sessionFile(p, ref), "utf8"), readFileSync(file, "utf8")];
    const log: string[] = [];
    const r = await drainUsage(context(p), ports(log));
    assert.deepEqual(log, [], `${kind}: 本人の確認も送信もしない`);
    assert.deepEqual([r.sent, r.requests, r.finalized, r.expired, r.pruned], [0, 0, 0, 0, 0], kind);
    assert.deepEqual([readFileSync(sessionFile(p, ref), "utf8"), readFileSync(file, "utf8")], before, kind);
    assert.equal(existsSync(p.quarantine), false, kind);
    // 対照: 版 2 のファイルが無ければ送る
    rmSync(file);
    assert.equal((await drainUsage(context(p), ports(log))).sent, 1, `${kind}: 戻した後`);
  }
});

test("drain-newer-conversation-race: 巡回の後・送る直前に経路が版 2 になった会話は送らない", async () => {
  const p = env();
  const ref = put(p, session("s1", [shownQueued("00000001")]));
  const log: string[] = [];
  const base = ports(log);
  const r = await drainUsage(context(p), ports(log, {
    hold: async (projects) => {
      mkdirSync(p.routes, { recursive: true, mode: 0o700 });
      putRaw(join(p.routes, `${routeIndex(BIND.agent, "s1")}.json`), { v: 2 });
      return base.hold(projects);
    },
  }));
  assert.deepEqual(log, ["identity", "hold demo", "release"]);
  assert.deepEqual([r.sent, r.requests], [0, 0]);
  assert.equal(stateOf(p, ref).turns["00000001"].send, "queued");
});

test("drain-order-null: ports が null・送信禁止・起動元の世代が無いときは本人も確かめず、候補は保留に数える", async () => {
  for (const mode of ["null", "skip", "origin"] as const) {
    const p = env();
    put(p, session("s1", [shownQueued("00000001")]));
    const log: string[] = [];
    const r = await drainUsage(context(p, NOW, { skipUsage: mode === "skip" }),
      mode === "null" ? null : ports(log, mode === "origin" ? { originGen: () => null } : {}));
    assert.deepEqual(log, [], mode);
    assert.deepEqual([r.sent, r.held, r.requests], [0, 1, 0]);
  }
});

test("drain-newer-apply: 送信中に経路・予約が版 2 になれば結果を書き戻さない", async () => {
  for (const kind of ["route", "principal"]) {
    const p = env();
    const ref = put(p, session("s1", [shownQueued("00000001")]));
    const before = readFileSync(sessionFile(p, ref), "utf8");
    const file = kind === "route" ? join(p.routes, `${routeIndex(BIND.agent, "s1")}.json`)
      : join(p.principals, `${principalKey(BIND)}.json`);
    const base = ports([]);
    const r = await drainUsage(context(p), ports([], {
      send: (body, holds) => {
        mkdirSync(dirname(file), { recursive: true });
        putRaw(file, { v: 2 });
        return base.send(body, holds);
      },
    }));
    assert.deepEqual([r.requests, r.sent, r.rejected], [1, 0, 0]);
    assert.equal(readFileSync(sessionFile(p, ref), "utf8"), before);
  }
});

test("非常停止が結果反映の鍵取得と重なると送信待ちを維持する", async () => {
  const p = env();
  const ref = put(p, session("s1", [shownQueued("00000001")]));
  let active = true;
  const log: string[] = [];
  const ctx = context(p, NOW, { allowed: () => active });
  ctx.lock.trace = e => {
    if (e.kind === "acquire" && log.some(line => line.startsWith("send "))) active = false;
  };
  const r = await drainUsage(ctx, ports(log));
  assert.equal(active, false);
  assert.equal(r.sent, 0);
  assert.equal(stateOf(p, ref).turns["00000001"].send, "queued");
});

test("rollback-dist: A・B 同時でも版ごとに一度だけ送る。巡回だけなら他版は不変", async () => {
  const p = env();
  const a = put(p, session("a", [shownQueued("aaaaaaaa"), aged("cccccccc", DELAY_MS + 1), queued("dddddddd", EXPIRE_MS)]));
  const b = put(p, session("b", [shownQueued("bbbbbbbb")]));
  const raw = () => readFileSync(sessionFile(p,b));
  const initial = raw();
  const own = (id: string) => context(p, NOW, { owns: ref => ref === id ? "own" : "skip" });
  const sweep = await drainUsage(own(a), null);
  assert.deepEqual([sweep.finalized,sweep.expired,sweep.requests],[1,1,0]);
  assert.deepEqual(raw(), initial);
  const left: string[] = [], right: string[] = [];
  await Promise.all([drainUsage(own(a), ports(left)), drainUsage(own(b), ports(right))]);
  assert.deepEqual(left.filter(x => x.startsWith("send")), ["send aaaaaaaa"]);
  assert.deepEqual(right.filter(x => x.startsWith("send")), ["send bbbbbbbb"]);
});

test("rollback-dist: 目印矛盾は不変、壊れた版では期限切れだけを破棄", async () => {
  const p = env();
  const ref = put(p,session("a",[queued("aaaaaaaa",EXPIRE_MS),aged("bbbbbbbb",DELAY_MS+1),shownQueued("cccccccc")]));
  const before = readFileSync(sessionFile(p,ref));
  const key = principalKey(BIND);
  reserve(p,key,[["aaaaaaaa",ref],["bbbbbbbb",ref],["dddddddd",ref]]);
  const log: string[] = [];
  for (const mode of ["skip","expire-only"] as const) {
    const r = await drainUsage(context(p,NOW,{owns: () => mode}), ports(log));
    assert.equal(r.expired, mode === "skip" ? 0 : 1);
    assert.equal(r.finalized,0);
    if (mode === "skip") assert.deepEqual(readFileSync(sessionFile(p,ref)),before);
    assert.deepEqual(reservedTurns(p,key),mode === "skip" ? ["aaaaaaaa","bbbbbbbb","dddddddd"] : ["bbbbbbbb"]);
  }
  assert.deepEqual(log,[]);
  assert.deepEqual(Object.keys(stateOf(p,ref).turns).sort(),["bbbbbbbb","cccccccc"]);
});

for (const change of ["principal","url"]) test("rollback-dist: 同じ会話 A→B→A "+change, async () => {
  for (const expire of [true,false]) {
    const p = env(), log: string[] = [];
    const ref = put(p, session("same",[shownQueued("aaaaaaaa")]));
    const binding = {...BIND,[change]: change === "url" ? "http://other.test" : "user:u2"};
    put(p,session("same",[turn("bbbbbbbb")],binding));
    const before = readFileSync(sessionFile(p,ref));
    const b = ports(log,{url:binding.url, identity:async()=>({principal:binding.principal,userId:"u2",teamId:null,sharedAdmin:false})});
    await drainUsage(context(p),b);
    assert.deepEqual(readFileSync(sessionFile(p,ref)),before);
    if (expire) assert.equal((await drainUsage(context(p,NOW+EXPIRE_MS),b)).lost,1);
    assert.equal(log.length,0);
    for (let i=0;i<2;i++) await drainUsage(context(p,NOW+(expire?EXPIRE_MS:0)),ports(log));
    assert.deepEqual(log.filter(x=>x.startsWith("send")),expire?[]:["send aaaaaaaa"]);
  }
});

import { sha, world } from "./fixtures/distribution";
import { buildManifest } from "../cli/src/manifest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute = promisify(execFile);
type RollbackWorld = Awaited<ReturnType<typeof world>>;

async function pending(w: RollbackWorld, sid = "first") {
  assert.match(await w.prompt(sid), /この発言の印/);
  const s = w.session(sid);
  const turn = s.turns[s.latest!];
  turn.status = "missing";
  turn.send = "queued";
  turn.finalizedAt = turn.updatedAt;
  s.latest = null;
  const save = () => writeSession(w.paths,s.sessionRef,s);
  save();
  const file = join(w.paths.sessions,s.sessionRef+".json");
  const raw = () => readFileSync(file);
  return { s, turn, save, raw, marker:join(w.root,"pending/v1",s.sessionRef) };
}

function secondVersion(w: RollbackWorld) {
  const manifest = buildManifest(w.dir,sha("second"));
  const version = sha(manifest);
  const dir = join(w.home,"runtime",version);
  cpSync(w.dir,dir,{recursive:true});
  writeFileSync(join(dir,"manifest.json"),manifest);
  writeFileSync(join(w.home,"runtime/current"),w.profile.runtimeHash+"\n");
  return {dir,version,run: (...args:string[]) => execute(process.execPath,[join(dir,"hook.mjs"),"drain",...args],
    {cwd:w.home,env:w.env,timeout:5000})};
}

function pinOther(w: RollbackWorld, b: ReturnType<typeof secondVersion>, other: Awaited<ReturnType<typeof pending>>) {
  const file = w.record("other");
  writeFileSync(file,readFileSync(file,"utf8").replace(w.profile.runtimeHash,b.version));
  writeSession({...w.paths,versionHash:b.version},other.s.sessionRef,other.s);
}

test("rollback-dist: 実配布の版・目印を鍵内で照合し、破損版の期限だけ current が扱う", async t => {
  const w = await world(t);
  const a = await pending(w);
  const other = await pending(w,"other");
  const b = secondVersion(w);
  const past = new Date(Date.now()-9*86400000).toISOString();
  const old = new Date(Date.now()-2*86400000).toISOString();
  for (const item of [a,other]) {
    item.s.turns.aaaaaaaa = {...item.turn,turn:"aaaaaaaa",createdAt:past,updatedAt:past};
    item.s.turns.bbbbbbbb = {...item.turn,turn:"bbbbbbbb",createdAt:old,updatedAt:old,status:"open",send:"none",finalizedAt:null};
    item.save();
  }
  pinOther(w,b,other);
  const key = principalKey(other.s.binding);
  const ref = other.s.sessionRef;
  reserve(w.paths, key, [["aaaaaaaa", ref], ["bbbbbbbb", ref], ["dddddddd", ref]]);
  const before = other.raw();
  const marker = readFileSync(a.marker,"utf8");
  writeFileSync(a.marker,marker.replace(w.profile.runtimeHash,b.version));
  const original = a.raw();
  w.calls.length = 0;
  await w.run(["drain"]);
  assert.deepEqual(a.raw(),original);
  assert.deepEqual(other.raw(),before);
  writeFileSync(a.marker,marker);
  await w.run(["drain","--sweep-only"]);
  assert.deepEqual(w.calls,[]);
  assert.deepEqual(other.raw(),before);
  assert.equal(w.session().turns.bbbbbbbb.status,"interrupted");
  assert.equal(w.session().turns.aaaaaaaa,undefined);
  // 他版が破損しても current を確認できない間は期限切れを含めて残す。
  const current = join(w.home, "runtime/current");
  unlinkSync(current);
  writeFileSync(join(b.dir,"turn.mjs"),"broken");
  await w.run(["drain"]);
  assert.deepEqual(other.raw(),before);
  assert.deepEqual(w.posts.flat().sort(),[a.turn.turn,"bbbbbbbb"].sort());
  assert.deepEqual(w.jobs,[[w.profile.runtimeHash+"\n"]]);
  assert.deepEqual(readdirSync(join(w.root,"jobs")),[]);
  // current を確認できない間は他版の予約も、持ち主に印が無くても触らない。
  assert.deepEqual(reservedTurns(w.paths, key), ["aaaaaaaa", "bbbbbbbb", "dddddddd"]);
  writeFileSync(current, w.profile.runtimeHash + "\n");
  await w.run(["drain"]);
  const left = w.session("other").turns;
  // 破損版の期限処理後は元の版で持ち主を再読し、残った印の予約だけを保つ。
  assert.deepEqual(reservedTurns(w.paths, key), ["bbbbbbbb"]);
  assert.equal(left.aaaaaaaa,undefined);
  assert.equal(left.bbbbbbbb.status,"open");
  assert.equal(left[other.turn.turn].send,"queued");
  assert.ok(readFileSync(other.marker,"utf8").startsWith("version="+b.version+"\n"));
  assert.equal(w.posts.length,1);
});

test("rollback-dist: 同じ URL・本人で同時に動く 2 版が自版の印だけを各 1 回送る", async t => {
  const w = await world(t);
  const a = await pending(w);
  // 保留印の競合で両方が見送る場合を避けるため、同じ u1 に対応する別の鍵を使う。
  w.env.ISAC_MEMORY_API_KEY = "c";
  const other = await pending(w, "other");
  assert.equal(a.s.binding.principal, other.s.binding.principal);
  assert.equal(a.s.binding.url, other.s.binding.url);
  const b = secondVersion(w);
  pinOther(w, b, other);
  const guard = join(w.home, "guard.cjs");
  writeFileSync(guard, `
    const proto = require("node:http").ClientRequest.prototype;
    const end = proto.end;
    proto.end = function(body) {
      if (this.path === "/usage/report") {
        const turns = JSON.parse(body).turns;
        if (turns.length !== 1 || turns[0].turn !== process.env.EXPECTED) process.exit(91);
        console.log(turns[0].turn);
      }
      return end.apply(this, arguments);
    };
  `);
  const run = (dir: string, key: string, turn: string) => execute(process.execPath,
    ["--require", guard, join(dir, "hook.mjs"), "drain"], {
      cwd: w.home, env: { ...w.env, ISAC_MEMORY_API_KEY: key, EXPECTED: turn }, timeout: 5000,
    });
  const results = await Promise.all([run(w.dir, "a", a.turn.turn), run(b.dir, "c", other.turn.turn)]);
  assert.deepEqual(results.map(r => r.stdout.trim()), [a.turn.turn, other.turn.turn]);
  assert.deepEqual(w.posts.flat().sort(), [a.turn.turn, other.turn.turn].sort());
});

test("rollback-dist: 2 版の実プロセスを同時に動かし、各宛先に元の印だけが 1 回届く",async t => {
  const w = await world(t), dest = await world(t);
  const a = await pending(w);
  const url = w.env.MEMORY_SERVICE_URL;
  w.env.MEMORY_SERVICE_URL = dest.env.MEMORY_SERVICE_URL;
  const other = await pending(w,"other");
  const b = secondVersion(w);
  pinOther(w,b,other);
  const runB = b.run();
  w.env.MEMORY_SERVICE_URL = url;
  await Promise.all([runB,w.run(["drain"])]);
  assert.deepEqual(w.posts,[[a.turn.turn]]);
  assert.deepEqual(dest.posts,[[other.turn.turn]]);
});

for (const key of ["ISAC_MEMORY_API_KEY","MEMORY_SERVICE_URL"]) test("rollback-dist: CLI と送信役で A→B→A "+key, async t => {
  for (const expire of [false,true]) {
    const w = await world(t), dest = await world(t);
    const a = await pending(w);
    const first = w.env[key];
    w.env[key] = key === "MEMORY_SERVICE_URL" ? dest.env[key] : "b";
    const before = a.raw();
    assert.match(await w.prompt(),/この発言の印/);
    assert.equal(readFileSync(w.record("first"),"utf8").match(/^ref=/gm)?.length,2);
    const cli = spawnSync(process.execPath,[join(w.dir,"turn.mjs"),"--json","--session",a.s.sessionRef],{
      env:w.env,cwd:w.home,input:JSON.stringify({v:1,op:"none",input:{turn:a.turn.turn}}),encoding:"utf8",timeout:4000,
    });
    assert.equal(JSON.parse(cli.stdout).error.code,"DENIED");
    await w.run(["drain"]);
    assert.deepEqual(a.raw(),before);
    if (expire) {
      a.turn.createdAt = a.turn.updatedAt = new Date(Date.now()-9*86400000).toISOString();
      a.save();
      await w.run(["drain"]);
      assert.equal(w.session().turns[a.turn.turn],undefined);
      const entry = JSON.parse(readFileSync(join(w.home,"logs/runtime-usage.log"),"utf8"));
      assert.deepEqual(entry,{at:entry.at,count:1,reason:"expired"});
    }
    assert.equal(w.posts.length+dest.posts.length,0);
    w.env[key] = first;
    await w.run(["drain"]);
    await w.run(["drain"]);
    assert.deepEqual(w.posts,expire?[]:[[a.turn.turn]]);
    assert.equal(dest.posts.length,0);
  }
});

for (const mode of ["legacy","v1"]) test("rollback-dist: SessionStart の形式別の送信と Node 探索 "+mode, async t => {
  const w = await world(t);
  const hooks = join(w.home,"hooks");
  cpSync(join(import.meta.dirname,"../../.claude/hooks"),hooks,{recursive:true});
  const trace = join(w.home,"trace");
  writeFileSync(join(w.home,"bin/node"),'#!/bin/bash\necho "$*" >> "$HOME/trace"\nexec "$REAL_NODE" "$@"\n',{mode:0o700});
  const start = () => execute("bash",[join(hooks,"on-session-start.sh")],{cwd:w.home,timeout:5000,
    env:{...w.env,ISAC_RUNTIME:mode,ISAC_SKIP_BACKUP:"1",ISAC_SKIP_UPDATE_CHECK:"1",REAL_NODE:process.execPath,
      PATH:w.env.PATH+":"+process.env.PATH}});
  const sessionStart = async () => {
    const result = start();
    result.child.stdin!.end(JSON.stringify({session_id:"start",source:"startup"}));
    await result;
  };
  writeFileSync(join(w.home,"runtime/current"),w.profile.runtimeHash+"\n");
  if (mode === "legacy") {
    await sessionStart();
    assert.ok(!existsSync(trace));
  }
  const a = await pending(w);
  const other = await pending(w,"other");
  const legacy = join(w.home,"state/memory-report/turns");
  mkdirSync(legacy,{recursive:true});
  w.json(join(legacy,"deadbeef.json"),{matched:{},project_id:"demo",session_id:"old",created_at:new Date().toISOString()});
  writeFileSync(join(legacy,"deadbeef.done"),"");
  await sessionStart();
  for (let i=0;i<150 && (!existsSync(join(legacy,"deadbeef.sent")) || existsSync(a.marker) || existsSync(other.marker));i++)
    await new Promise(r=>setTimeout(r,20));
  assert.ok(existsSync(join(legacy,"deadbeef.sent")));
  assert.ok(!existsSync(a.marker) && !existsSync(other.marker));
  assert.deepEqual(w.posts.flat().sort(),[a.turn.turn,other.turn.turn,"deadbeef"].sort());
  assert.equal(w.posts.length,2);
  assert.equal(readFileSync(trace,"utf8").match(/hook.mjs drain$/gm)?.length,1);
});

import { drainVersion } from "../runtime/src/turn/marker";

test("rollback-dist: 全参照を照合し、逆引き・経路・目印の不一致は採用しない", () => {
  const dir = mkdir(), root = join(dir,"state/runtime"), index = "c".repeat(64), version = "d".repeat(64);
  const refs = ["a".repeat(64),"b".repeat(64)];
  for (const name of ["refs","routes","pending/v1"]) mkdirSync(join(root,name),{recursive:true});
  const route = join(root,"routes",index);
  const head = "format=1\nroute=v1\norigin="+index+"\nversion="+version+"\ngeneration=initial\n";
  writeFileSync(route,head+refs.map(ref=>"ref="+ref+"\n").join(""));
  for (const ref of refs) {
    assert.equal(drainVersion(dir,ref),null);
    writeFileSync(join(root,"refs",ref),"index="+index+"\n");
    assert.equal(drainVersion(dir,ref),version);
  }
  writeFileSync(route,head+"ref="+refs[1]+"\n");
  assert.equal(drainVersion(dir,refs[0]),null);
  const marker = join(root,"pending/v1",refs[1]);
  for (const bad of ["version="+version+"\n","version="+index+"\nupdated=1\nunsent=1\nopen=0\n"]) {
    writeFileSync(marker,bad);
    assert.equal(drainVersion(dir,refs[1]),null);
  }
});

test("rollback-dist: legacy の確定分は v1 の送信口に渡さない", async () => {
  const p = env(), log: string[] = [];
  put(p,session("new",[shownQueued("abcdef01")]));
  const legacy = join(p.root,"../../memory-report/turns");
  mkdirSync(legacy,{recursive:true});
  putRaw(join(legacy,"deadbeef.json"),{session_id:"old",project_id:"demo",matched:{},created_at:iso(NOW)});
  writeFileSync(join(legacy,"deadbeef.done"),"");
  await drainUsage(context(p),ports(log));
  assert.deepEqual(log.filter(x=>x.startsWith("send")),["send abcdef01"]);
  assert.deepEqual(readdirSync(legacy).sort(),["deadbeef.done","deadbeef.json"]);
});

test("cleanup: 8 日の境界・古い目印・鍵の中での再読・外側の経路は永続", async t => {
  const w = await world(t);
  const a = await pending(w);
  const ref = a.s.sessionRef;
  const index = routeIndex("claude-code","first");
  const route = join(w.paths.routes,index+".json");
  const origin = join(w.paths.origins,index+".json");
  const file = sessionFile(w.paths,ref);
  const before = readFileSync(w.record("first"));
  const now = Date.now()+EXPIRE_MS+10000;
  const old = iso(now-EXPIRE_MS);
  for (const path of [route,origin]) {
    const obj = JSON.parse(readFileSync(path,"utf8"));
    w.json(path,{...obj,updatedAt:old,confirmedAt:old});
  }
  a.s.updatedAt = a.turn.updatedAt = a.turn.finalizedAt = old;
  a.save();
  writeFileSync(a.marker,readFileSync(a.marker,"utf8").replace(/updated=\d+/,"updated=1"));
  const ctx = context(w.paths,now);
  const guard = protect([file,route,origin,a.marker],true);
  try { await drainUsage(context(w.paths,now-1000),null); } finally { guard(); }
  assert.ok(existsSync(file) && existsSync(a.marker));
  // 巡回から掃除までの間に操作が入った。古い一覧の値では消せない。
  let acquired = 0;
  ctx.lock.trace = e => {
    if (e.kind === "acquire" && e.name === "session" && ++acquired === 2) {
      a.s.updatedAt = iso(now-86400000);
      a.s.turns = {};
      a.save();
    }
  };
  const restore = protect([file,route,origin]);
  try { await drainUsage(ctx,null); } finally { restore(); }
  assert.ok(acquired >= 2);
  assert.ok(existsSync(file) && existsSync(route) && existsSync(origin));
  a.s.updatedAt = old;
  a.save();
  await drainUsage(context(w.paths,now),null);
  for (const path of [file,route,origin,a.marker]) assert.equal(existsSync(path),false,path);
  assert.deepEqual(readFileSync(w.record("first")),before);
  assert.ok(existsSync(join(w.root,"refs",ref)));
  assert.ok(existsSync(lockFile(w.paths,"session",ref)));
});

import fs, { utimesSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { appendUsageLog } from "../adapters/claude/src/drain";

// 変異試験でも、使用中の合成セッションへの削除要求は実行前に止める。
function protect(paths: string[], writes = false) {
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  const blocked: string[] = [];
  if (writes) fs.renameSync = (from,to) => {
    if (paths.includes(String(to))) { blocked.push(String(to)); throw Error("protected"); }
    rename(from,to);
  };
  fs.unlinkSync = path => {
    if (paths.includes(String(path))) { blocked.push(String(path)); throw Error("protected"); }
    unlink(path);
  };
  syncBuiltinESMExports();
  return () => {
    fs.renameSync = rename;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
    assert.deepEqual(blocked, []);
  };
}

test("cleanup: 目印が9日前でも本体が1日前なら残す。孤児、鍵の競合、停止、未知形式", async t => {
  const w = await world(t);
  const a = await pending(w);
  const now = Date.now()+9*86400000;
  const ref = a.s.sessionRef;
  const file = sessionFile(w.paths,ref);
  const index = routeIndex("claude-code","first");
  const origin = join(w.paths.origins,index+".json");
  const other = join(w.paths.origins,sha("other")+".json");
  cpSync(origin,other);
  unlinkSync(join(w.paths.routes,index+".json"));
  a.s.updatedAt = a.turn.updatedAt = a.turn.finalizedAt = iso(now-86400000);
  a.save();
  const saved = a.raw();
  const marker = readFileSync(a.marker);
  const restore = protect([file,a.marker,origin,other],true);
  try {
    await drainUsage(context(w.paths,now),null);
    assert.deepEqual(a.raw(),saved);
    assert.deepEqual(readFileSync(a.marker),marker);
    for (const value of ["{", {...a.s,v:2}]) {
      putRaw(file,value);
      const before = a.raw();
      await drainUsage(context(w.paths,now+EXPIRE_MS),null);
      assert.deepEqual(a.raw(),before);
    }
    writeFileSync(file,saved);
    const locked = hold(lockFile(w.paths,"session",ref));
    try { await drainUsage(context(w.paths,now+EXPIRE_MS),null); } finally { locked.release(); }
    await drainUsage(context(w.paths,now+EXPIRE_MS,{allowed:()=>false}),null);
    assert.deepEqual(a.raw(),saved);
    assert.deepEqual(readFileSync(a.marker),marker);
  } finally { restore(); }
  const r = await drainUsage(context(w.paths,now+EXPIRE_MS),null);
  assert.equal(r.lost,1);
  assert.ok(!existsSync(file) && !existsSync(a.marker));
  assert.deepEqual(readFileSync(origin),readFileSync(other));
});

test("cleanup: 同じ会話の別の本人が新しい間は全体を残す", async t => {
  const w = await world(t);
  const a = await pending(w);
  w.env.ISAC_MEMORY_API_KEY = "b";
  assert.match(await w.prompt(),/この発言の印/);
  const refs = Array.from(readFileSync(w.record("first"),"utf8").matchAll(/^ref=(.+)$/gm), m=>m[1]);
  assert.equal(refs.length,2);
  const b = stateOf(w.paths,refs[1]);
  const now = Date.now()+9*86400000;
  b.updatedAt = iso(now-86400000);
  put(w.paths,b);
  const restore = protect(refs.map(ref => sessionFile(w.paths,ref)));
  try { await drainUsage(context(w.paths,now),null); } finally { restore(); }
  assert.ok(existsSync(sessionFile(w.paths,a.s.sessionRef)));
  const locked = hold(lockFile(w.paths,"session",refs[1]));
  try { await drainUsage(context(w.paths,now+EXPIRE_MS),null); } finally { locked.release(); }
  for (const ref of refs) assert.ok(existsSync(sessionFile(w.paths,ref)));
  await drainUsage(context(w.paths,now+EXPIRE_MS),null);
  for (const ref of refs) assert.ok(!existsSync(sessionFile(w.paths,ref)));
});

test("cleanup: 8 日を超えた隔離済みの予約と古い一時ファイル・孤立保留印だけを外す", async t => {
  const w = await world(t);
  const a = await pending(w);
  const p = w.paths, ref = a.s.sessionRef, key = principalKey(a.s.binding);
  mkdirSync(p.quarantine,{recursive:true});
  writeFileSync(join(p.quarantine,"session-"+ref+".old.json"),"bad");
  reserve(p,key,[["12345678",ref]]);
  const holdDir = join(p.root,"drain-hold");
  mkdirSync(holdDir,{recursive:true});
  const id = sha("orphan");
  const stale = join(holdDir,id+"."+"a".repeat(32)+".json");
  const live = join(holdDir,id+"."+"b".repeat(32)+".json");
  const gen = join(p.root,"identity-gen-"+id+".json");
  const tmp = join(p.sessions,"."+ref+".json.99999999.abcdefabcdef.tmp");
  const running = tmp.replace("99999999",String(process.pid));
  const failed = join(holdDir,id+"."+"c".repeat(32)+".json");
  w.json(failed,{v:1,kind:"failed"});
  utimesSync(failed,NOW/1000,NOW/1000);
  const link = tmp.replace("abcdefabcdef","aaaaaaaaaaaa");
  symlinkSync(gen,link);
  const now = NOW + EXPIRE_MS;
  for (const file of [stale,live,gen,tmp,running]) {
    w.json(file,{v:1,kind:"sending",until:file===live ? now+10000 : NOW});
    utimesSync(file,NOW/1000-1,NOW/1000-1);
  }
  // 持ち主を隔離した後の版照合には外側の逆引きを使う。
  unlinkSync(sessionFile(p,ref));
  await drainUsage(context(p,now),null);
  assert.deepEqual(reservedTurns(p,key),["12345678"]);
  await drainUsage(context(p,now+1),null);
  assert.deepEqual(reservedTurns(p,key),[]);
  for (const file of [stale,tmp,failed]) assert.ok(!existsSync(file));
  for (const file of [live,gen,link,running]) assert.ok(existsSync(file));
});

test("cleanup: 利用報告ログは1 MiBを超えたときだけ1世代残す", () => {
  const dir = mkdir();
  mkdirSync(join(dir,"logs"));
  const file = join(dir,"logs/runtime-usage.log");
  const line = JSON.stringify({at:iso(NOW),reason:"expired",count:1});
  writeFileSync(file," ".repeat(1024*1024-line.length-1));
  appendUsageLog(dir,line);
  assert.equal(statSync(file).size,1024*1024);
  assert.ok(!existsSync(file+".1"));
  appendUsageLog(dir,line);
  assert.ok(existsSync(file+".1"));
  assert.equal(statSync(file+".1").mode & 0o777,0o600);
  appendUsageLog(dir,line);
  assert.ok(readFileSync(file,"utf8").endsWith(line+"\n"));
  assert.deepEqual(readdirSync(join(dir,"logs")).sort(),["runtime-usage.log","runtime-usage.log.1"]);
});

for (const fault of ["failure","stop","deadline","none"]) {
  test("cleanup: 本体の削除成功後にだけ目印を消す "+fault, async t => {
    const w = await world(t);
    const a = await pending(w);
    const ref = a.s.sessionRef;
    const file = sessionFile(w.paths,ref);
    const index = routeIndex("claude-code","first");
    const route = join(w.paths.routes,index+".json");
    const origin = join(w.paths.origins,index+".json");
    // 本体の保存後、不要になった目印だけが残った状態。
    if (fault !== "failure") putRaw(file,{...a.s,turns:{}});
    let stopped = false;
    const ctx = context(w.paths,Date.now()+9*86400000,{allowed:()=>!stopped});
    const unlink = fs.unlinkSync;
    const attempts: string[] = [];
    fs.unlinkSync = path => {
      const name = String(path);
      if ([file,a.marker,route,origin].includes(name)) {
        attempts.push(name);
        if (name === a.marker && existsSync(file)) throw Error("marker first");
        if (name === file && fault === "failure") throw Error("busy");
      }
      unlink(path);
      if (name === file && fault === "stop") stopped = true;
      if (name === file && fault === "deadline") ctx.deadline = 0;
    };
    syncBuiltinESMExports();
    try { await drainUsage(ctx,null); }
    finally { fs.unlinkSync = unlink; syncBuiltinESMExports(); }
    assert.deepEqual(attempts,fault === "none" ? [file,a.marker,route,origin] : [file]);
    assert.equal(existsSync(file),fault === "failure");
    if (!existsSync(file)) await drainUsage(context(w.paths,ctx.now()),null);
    assert.equal(existsSync(a.marker),fault !== "none");
    assert.ok(existsSync(w.record("first")) && existsSync(join(w.root,"refs",ref)));
  });
}

test("cleanup: pin の一時ファイルは8日以上かつ単独の通常ファイルだけ消す", async t => {
  const w = await world(t);
  await pending(w);
  const dir = join(w.root,"routes");
  const tmp = join(dir,".tmp.abCD1234");
  const keep = [tmp+"a",tmp.slice(0,-1),join(w.root,"refs",".tmp.abCD1234"),join(dir,".tmp.12345678")];
  for (const f of [tmp,...keep]) {
    writeFileSync(f,"");
    utimesSync(f,NOW/1000,NOW/1000);
  }
  fs.linkSync(keep[3],keep[3]+".link");
  symlinkSync(keep[0],join(dir,".tmp.abcdefgh"));
  await drainUsage(context(w.paths,NOW+EXPIRE_MS-1),null);
  assert.ok(existsSync(tmp));
  await drainUsage(context(w.paths,NOW+EXPIRE_MS),null);
  assert.ok(!existsSync(tmp));
  for (const f of [...keep,join(dir,".tmp.abcdefgh")]) assert.ok(existsSync(f));
});

test("cleanup: ログの改名に先を越されても新しいファイルに1行残す", () => {
  const dir = mkdir();
  mkdirSync(join(dir,"logs"));
  const file = join(dir,"logs/runtime-usage.log");
  const line = JSON.stringify({at:iso(NOW),reason:"expired",count:1});
  writeFileSync(file," ".repeat(1024*1024));
  const rename = fs.renameSync;
  fs.renameSync = (from,to) => {
    if (from === file) rename(from,to);
    rename(from,to);
  };
  syncBuiltinESMExports();
  try { appendUsageLog(dir,line); }
  finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.equal(readFileSync(file,"utf8"),line+"\n");
  assert.equal(statSync(file).mode & 0o777,0o600);
});

test("cleanup: 鍵の待機中に ctx.allowed だけが停止しても再試行しない", async t => {
  const w = await world(t);
  const a = await pending(w);
  const ref = a.s.sessionRef;
  putRaw(sessionFile(w.paths,ref),{...a.s,turns:{}});
  const key = sha("orphan");
  const dir = join(w.paths.root,"drain-hold");
  mkdirSync(dir,{recursive:true});
  const failed = join(dir,key+"."+"a".repeat(32)+".json");
  w.json(failed,{v:1,kind:"failed"});
  for (const file of [lockFile(w.paths,"route",routeIndex("claude-code","first")),lockFile(w.paths,"cache","identity-"+key)]) {
    let waits = 0;
    const ctx = context(w.paths,Date.now()+9*86400000,{allowed:()=>waits===0});
    ctx.lock.sleep = async () => { waits++; };
    const locked = hold(file);
    try { await drainUsage(ctx,null); } finally { locked.release(); }
    assert.equal(waits,1);
    assert.ok(existsSync(failed));
  }
});

test("cleanup: 健全な他版の古い会話を残し、破損した版は current が期限処理する", async t => {
  const w = await world(t);
  const a = await pending(w,"other");
  const b = secondVersion(w);
  const old = iso(Date.now()-9*86400000);
  const index = routeIndex("claude-code","other");
  for (const dir of [w.paths.routes,w.paths.origins]) {
    const path = join(dir,index+".json");
    w.json(path,{...JSON.parse(readFileSync(path,"utf8")),updatedAt:old,confirmedAt:old});
  }
  a.s.updatedAt = a.turn.createdAt = a.turn.updatedAt = a.turn.finalizedAt = old;
  pinOther(w,b,a);
  const before = a.raw();
  const marker = readFileSync(a.marker);
  await w.run(["drain","--sweep-only"]);
  assert.deepEqual(a.raw(),before);
  assert.deepEqual(readFileSync(a.marker),marker);
  writeFileSync(join(b.dir,"turn.mjs"),"broken");
  await w.run(["drain","--sweep-only"]);
  assert.ok(!existsSync(sessionFile(w.paths,a.s.sessionRef)) && !existsSync(a.marker));
  assert.ok(existsSync(w.record("other")) && existsSync(join(w.root,"refs",a.s.sessionRef)));
  assert.deepEqual(w.posts,[]);
});
