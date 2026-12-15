// 状態の排他（packages/runtime/src/turn/lock.ts）。node:sqlite の BEGIN IMMEDIATE による鍵の取り合い・待ちの予算・
// 異常終了からの復旧・順序・診断・警告の抑止・保存先で使えるかの確認を、一時ディレクトリと別プロセスで確かめる。
// 子プロセスとして起動されたとき（ISAC_WARN_CHILD）は、警告の抑止を入れて警告を出すだけで終わる。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
if (process.env.ISAC_WARN_CHILD) {
  installSqliteWarningFilter();
  installSqliteWarningFilter(); // 2 回呼んでも同じ
  process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
  process.emitWarning(new Error("SQLite is an experimental feature (as Error)"), { type: "ExperimentalWarning" } as never);
  if (process.env.ISAC_WARN_CHILD === "other") {
    process.emitWarning("other-warning-visible", "DeprecationWarning");
    process.emitWarning("Fetch is an experimental feature", "ExperimentalWarning");
  }
  setTimeout(() => process.exit(0), 50);
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { IsacError } from "../client/src/errors";
import {
  LockTimeout, newLockBudget, probeLockSupport, remainingWait, withCacheLock, withLocks,
  type LockOptions, type LockStage,
} from "../runtime/src/turn/lock";
import { lockFile, statePaths, type StatePaths } from "../runtime/src/turn/store";
import { withWriteFaults } from "./fixtures/write-faults";

// node:sqlite は警告の抑止を入れてから読む（子の試験の標準エラーを汚さないため、静的には読まない）
const { DatabaseSync } = process.env.ISAC_WARN_CHILD ? ({} as typeof import("node:sqlite")) : (installSqliteWarningFilter(), await import("node:sqlite"));

if (!process.env.ISAC_WARN_CHILD) {

const HOLDER = fileURLToPath(new URL("../test/fixtures/lock-holder.mjs", import.meta.url));
const S1 = "a".repeat(64);
const S2 = "b".repeat(64);
const dirs = new Set<string>();
const children = new Set<ChildProcess>();
function paths(): StatePaths {
  const d = mkdtempSync(join(tmpdir(), "isac-lock-"));
  dirs.add(d);
  const p = statePaths(d);
  mkdirSync(p.locks, { recursive: true, mode: 0o700 });
  return p;
}
const gone = (pid: number) => {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
};
test.after(async () => {
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      const done = new Promise((r) => c.once("exit", r));
      c.kill("SIGKILL");
      await done;
    }
    assert.ok(gone(c.pid!), "子が残っていない");
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Holder = { pid: number; child: ChildProcess; kill(): Promise<void>; ready: Promise<void>; pidSeen: Promise<void> };
/** 鍵を持つ別プロセスを起動し、handle をすぐ返す。ready は「locked」、pidSeen は「pid <n>」で解決する。kill は SIGKILL して exit を待つ。 */
function startHolder(file: string, script = HOLDER): Holder {
  const child = spawn(process.execPath, [script, file], { stdio: ["ignore", "pipe", "ignore"] });
  children.add(child);
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGKILL");
    await done;
  };
  let out = "";
  let onLocked!: () => void, onPid!: () => void, fail!: (e: Error) => void, failPid!: (e: Error) => void;
  const ready = new Promise<void>((res, rej) => { onLocked = res; fail = rej; });
  const pidSeen = new Promise<void>((res, rej) => { onPid = res; failPid = rej; });
  ready.catch(() => {});
  pidSeen.catch(() => {});
  child.stdout!.on("data", (b) => {
    out += b;
    if (/^pid \d+\n/.test(out)) onPid();
    if (out.includes("locked\n")) onLocked();
  });
  const bad = (e: Error) => { fail(e); failPid(e); };
  child.on("error", bad);
  child.on("exit", () => bad(new Error(`holder exited: ${out}`)));
  return { pid: child.pid!, child, kill, ready, pidSeen };
}
/** 起動して「locked」（または「pid」）まで待つ */
async function spawnHolder(file: string, script = HOLDER, waitFor: "locked" | "pid" = "locked"): Promise<Holder> {
  const h = startHolder(file, script);
  await (waitFor === "pid" ? h.pidSeen : h.ready);
  return h;
}

const realOpts = (extra: Partial<LockOptions> = {}): LockOptions => ({
  now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 10, op: "find", stage: "before-request", ...extra,
});
const budget = (maxWaitMs = 2000) => newLockBudget({ deadline: Date.now() + 60_000, maxWaitMs });

/** 同じプロセスの別の接続で鍵を持つ（試験の中で BUSY を確実に起こす） */
function hold(file: string): { release(): void } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=0");
  db.exec("BEGIN IMMEDIATE");
  return { release() { db.exec("ROLLBACK"); db.close(); } };
}
/** 別の接続で取れるかを 1 回だけ試す */
function canTake(file: string): boolean {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
    return true;
  } catch (e) {
    if ((e as { errcode?: number }).errcode === 5) return false;
    throw e;
  } finally { db.close(); }
}

test("lock-budget: remainingWait は 2 秒の残りと期限までの短い方で、負にならない", () => {
  const b = newLockBudget({ deadline: 10_000 });
  assert.equal(b.limitMs, 2000);
  assert.equal(b.spentMs, 0);
  assert.equal(remainingWait(b, 0), 2000);
  assert.equal(remainingWait(b, 9_000), 1000);
  b.spentMs = 1500;
  assert.equal(remainingWait(b, 0), 500);
  assert.equal(remainingWait(b, 9_800), 200);
  assert.equal(remainingWait(b, 20_000), 0);
  b.spentMs = 2500;
  assert.equal(remainingWait(b, 0), 0);
  assert.equal(newLockBudget({ deadline: 5, maxWaitMs: 300 }).limitMs, 300);
});

test("lock-busy-then-free: 2 つ目は 1 つ目が終わるまで待って取れる。持ち続けると LockTimeout", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  const order: string[] = [];
  const first = withLocks({ session: f }, budget(), realOpts(), async () => {
    order.push("first-in");
    await new Promise((r) => setTimeout(r, 80));
    order.push("first-out");
  });
  await new Promise((r) => setImmediate(r));
  const b2 = budget();
  const second = withLocks({ session: f }, b2, realOpts(), () => { order.push("second-in"); return 7; });
  assert.equal(await second, 7);
  await first;
  assert.deepEqual(order, ["first-in", "first-out", "second-in"]);
  assert.ok(b2.spentMs > 0, "待った時間を予算に足す");

  let release!: () => void;
  const holding = withLocks({ session: f }, budget(), realOpts(), () => new Promise<void>((r) => { release = r; }));
  await new Promise((r) => setTimeout(r, 10));
  const b3 = budget(150);
  await assert.rejects(withLocks({ session: f }, b3, realOpts(), () => 1), (e) => e instanceof LockTimeout);
  assert.ok(b3.spentMs >= 150 && b3.spentMs < 400, `spent ${b3.spentMs}`);
  release();
  await holding;
});

test("lock-deadline-after-wait: 待ってから取れても全体の期限を過ぎていれば LockTimeout（fn を呼ばず鍵も放す）。待たずに取れたなら期限の後でも 1 回は取れる", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  let clock = 1000;
  let holder: { release(): void } | null = hold(f);
  const diags: unknown[] = [];
  const o: LockOptions = {
    now: () => clock, pollMs: 20, op: "user_message", stage: "issue", diag: (d) => diags.push(d),
    // 待ちの間に期限（1010）を 1 ms 越え、その間に相手が鍵を放す
    sleep: async (ms) => { clock += ms + 1; holder?.release(); holder = null; },
  };
  let called = 0;
  const b = newLockBudget({ deadline: 1010, maxWaitMs: 2000 });
  await assert.rejects(withLocks({ session: f }, b, o, () => { called++; return 1; }), (e) => e instanceof LockTimeout);
  assert.equal(called, 0, "期限の後に取れた鍵の中で状態を変えない");
  assert.equal(clock, 1011);
  assert.deepEqual(diags, [{ op: "user_message", stage: "issue", reason: "LOCK_TIMEOUT", count: 1 }]);
  assert.equal(canTake(f), true, "取った鍵は放してある");

  // 期限より前に取れたら通常どおり
  clock = 1000;
  holder = hold(f);
  const o2: LockOptions = { ...o, sleep: async (ms) => { clock += ms - 1; holder?.release(); holder = null; } };
  assert.equal(await withLocks({ session: f }, newLockBudget({ deadline: 1010 }), o2, () => "in"), "in");

  // 期限の後でも、競合の無い鍵は待ちの予算 0 で 1 回は取れる（HTTP の時間切れの後の取り直し）
  clock = 5000;
  assert.equal(await withLocks({ session: f }, newLockBudget({ deadline: 1010 }), o, () => "once"), "once");
});

test("lock-shared-budget: 通信の前に 1,500 ms 待った後、取り直しで残り 500 ms / 期限まで 300 ms だけ待つ", async () => {
  for (const c of [{ toDeadline: 3000, expectWait: 500 }, { toDeadline: 300, expectWait: 300 }]) {
    const p = paths();
    const f = lockFile(p, "session", S1);
    let clock = 1_000_000;
    let phase1 = true;
    let holder = hold(f);
    const sleeps: { ms: number; remaining: number }[] = [];
    const b = newLockBudget({ deadline: clock + 1500 + 100 + c.toDeadline });
    const o = (pollMs: number): LockOptions => ({
      now: () => clock, pollMs, op: "find", stage: phase1 ? "before-request" : "reacquire",
      sleep: async (ms) => {
        sleeps.push({ ms, remaining: remainingWait(b, clock) });
        clock += ms;
        if (phase1 && clock - 1_000_000 >= 1500) holder.release();
      },
    });
    await withLocks({ session: f }, b, o(100), () => "read");
    assert.equal(b.spentMs, 1500);
    assert.equal(clock - 1_000_000, 1500);
    // 通信（100 ms）。鍵は持たない。待ちの合計には数えない
    phase1 = false;
    clock += 100;
    holder = hold(f);
    sleeps.length = 0;
    await assert.rejects(withLocks({ session: f }, b, o(70), () => "never"), (e) => e instanceof LockTimeout);
    const waited = sleeps.reduce((a, s) => a + s.ms, 0);
    assert.equal(waited, c.expectWait, `期限まで ${c.toDeadline}`);
    assert.ok(sleeps.every((s) => s.ms <= s.remaining && s.ms <= 70), "待ちの間隔が残りを超えない");
    assert.equal(sleeps.at(-1)!.ms, c.expectWait % 70 || 70);
    assert.equal(b.spentMs, 1500 + c.expectWait);
    holder.release();
  }
});

test("lock-crash: 鍵を持つ別プロセスを SIGKILL すると、次の withLocks が 100 ms 以内に取れる（5 回）", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  for (let i = 0; i < 5; i++) {
    const h = await spawnHolder(f);
    assert.equal(canTake(f), false, "持っている間は取れない");
    await h.kill();
    assert.ok(gone(h.pid));
    const t0 = Date.now();
    await withLocks({ session: f }, budget(), realOpts(), () => undefined);
    assert.ok(Date.now() - t0 < 100, `${Date.now() - t0} ms`);
  }
});

test("lock-holder-pid: 取得の知らせが来なくても PID で止めて回収できる", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  const h1 = await spawnHolder(f);
  const h2 = await spawnHolder(f, HOLDER, "pid"); // 取れずに異常終了するか、まだ取得を待っている
  await h2.kill();
  assert.ok(gone(h2.pid));
  await h1.kill();
  assert.ok(gone(h1.pid));
});

test("lock-order: 3 種類の組を同時に回してもデッドロックせず 2 秒以内に終わり、取得は常に経路 → 本人 → セッション", async () => {
  const p = paths();
  const route = lockFile(p, "route", "r1");
  const principal = lockFile(p, "principal", "k1");
  const session = lockFile(p, "session", S1);
  const rank = { route: 0, principal: 1, session: 2 };
  const run = async (set: Parameters<typeof withLocks>[0]) => {
    const events: { kind: string; name: keyof typeof rank }[] = [];
    for (let i = 0; i < 15; i++) {
      await withLocks(set, budget(), realOpts({ pollMs: 2, trace: (e) => events.push(e) }), async () => {
        await new Promise((r) => setImmediate(r));
      });
    }
    let last = -1;
    for (const e of events) {
      if (e.kind === "release") { last = -1; continue; }
      assert.ok(rank[e.name] > last, `順序: ${JSON.stringify(events)}`);
      last = rank[e.name];
    }
  };
  const t0 = Date.now();
  await Promise.all([run({ session, principal, route }), run({ session, principal }), run({ session })]);
  assert.ok(Date.now() - t0 < 2000);
});

test("lock-release-order: 解放は取得の逆順", async () => {
  const p = paths();
  const events: string[] = [];
  await withLocks(
    { session: lockFile(p, "session", S1), route: lockFile(p, "route", "r1"), principal: lockFile(p, "principal", "k1") },
    budget(), realOpts({ trace: (e) => events.push(`${e.kind}:${e.name}`) }), () => { events.push("fn"); },
  );
  assert.deepEqual(events, [
    "acquire:route", "acquire:principal", "acquire:session", "fn", "release:session", "release:principal", "release:route",
  ]);
  // 失敗した処理でも逆順に放す
  events.length = 0;
  await assert.rejects(withLocks({ route: lockFile(p, "route", "r1"), session: lockFile(p, "session", S1) },
    budget(), realOpts({ trace: (e) => events.push(`${e.kind}:${e.name}`) }), () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(events, ["acquire:route", "acquire:session", "release:session", "release:route"]);
  // 後ろの鍵が競合したら、先に取った鍵も放してからやり直す
  events.length = 0;
  const h = hold(lockFile(p, "session", S1));
  setTimeout(() => h.release(), 30);
  await withLocks({ route: lockFile(p, "route", "r1"), session: lockFile(p, "session", S1) },
    budget(), realOpts({ trace: (e) => events.push(`${e.kind}:${e.name}`) }), () => undefined);
  assert.deepEqual(events.slice(0, 2), ["acquire:route", "release:route"]);
  assert.deepEqual(events.slice(-4), ["acquire:route", "acquire:session", "release:session", "release:route"]);
});

test("lock-one-session: 鍵を持ったまま入れ子の withLocks で鍵を取ろうとすると INTERNAL。外の鍵は放される", async () => {
  const p = paths();
  const f1 = lockFile(p, "session", S1);
  const f2 = lockFile(p, "session", S2);
  await assert.rejects(
    withLocks({ session: f1 }, budget(), realOpts(), () => withLocks({ session: f2 }, budget(), realOpts(), () => 1)),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  // 本人の鍵の中から経路の鍵（順序の逆）も INTERNAL
  await assert.rejects(
    withLocks({ principal: lockFile(p, "principal", "k1") }, budget(), realOpts(),
      () => withLocks({ route: lockFile(p, "route", "r1") }, budget(), realOpts(), () => 1)),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.ok(canTake(f1) && canTake(f2));
  // 入れ子でなければ（別々の非同期の流れ）別のセッションを同時に持てる
  let r1!: () => void;
  const a = withLocks({ session: f1 }, budget(), realOpts(), () => new Promise<void>((r) => { r1 = r; }));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await withLocks({ session: f2 }, budget(), realOpts(), () => 2), 2);
  r1();
  await a;
  // 経路の鍵の中からセッションの鍵（順序どおりでも）も INTERNAL（1 回の呼び出しで組ごと取る）
  await assert.rejects(
    withLocks({ route: lockFile(p, "route", "r1") }, budget(), realOpts(),
      () => withLocks({ session: f1 }, budget(), realOpts(), () => 3)),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.ok(canTake(lockFile(p, "route", "r1")) && canTake(f1));
  // 鍵を取らない入れ子は通る
  assert.equal(await withLocks({ session: f1 }, budget(), realOpts(), () => withLocks({}, budget(), realOpts(), () => 4)), 4);
  // 外の withLocks を抜けた後の呼び出しは取れる（同じ非同期の流れでも）
  assert.equal(await withLocks({ route: lockFile(p, "route", "r1") }, budget(), realOpts(), () => 5), 5);
  assert.equal(await withLocks({ session: f2 }, budget(), realOpts(), () => 6), 6);
});

/** 別プロセスで 1 回だけ BEGIN IMMEDIATE を試す（"busy" / "acquired"）。同じプロセスの記述子とは無関係に OS の鍵を見る */
function childTry(file: string): string {
  const script = "const d=new(require('node:sqlite').DatabaseSync)(process.argv[1]);"
    + "try{d.exec('PRAGMA busy_timeout=0');d.exec('BEGIN IMMEDIATE');console.log('acquired');d.exec('ROLLBACK')}"
    + "catch(e){console.log(e.errcode===5?'busy':'error')}finally{d.close()}";
  const r = spawnSync(process.execPath, ["--no-warnings", "-e", script, file], { encoding: "utf8", timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("lock-same-process-contender: 同じプロセスの別の処理が 0 ms 待ちで時間切れになっても、持ち主の鍵は外れない（別プロセスは busy のまま）", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>((r) => { entered = r; });
  const released = new Promise<void>((r) => { release = r; });
  const a = withLocks({ session: f }, budget(), realOpts(), async () => { entered(); await released; });
  await held;
  const ino = statSync(f).ino;
  assert.equal(childTry(f), "busy", "A が持つ間、別プロセスは取れない");
  await assert.rejects(
    withLocks({ session: f }, newLockBudget({ deadline: Date.now() + 5000, maxWaitMs: 0 }), realOpts(), () => 1),
    (e) => e instanceof LockTimeout,
    "同じプロセスの B は 0 ms 待ちで時間切れ",
  );
  assert.equal(childTry(f), "busy", "B の失敗の後も、A が持つ間は別プロセスが取れない");
  // 既存の鍵のファイルは消さない・置き換えない
  assert.equal(statSync(f).ino, ino);
  release();
  await a;
  assert.equal(childTry(f), "acquired", "A が放した後だけ取れる");
  assert.equal(statSync(f).ino, ino);
});

test("lock-no-steal: 持ち主が生きている間は、ファイルの時刻を 1 日前にしても取れない。ファイルは消えない", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  const h = await spawnHolder(f);
  const old = (Date.now() - 86_400_000) / 1000;
  utimesSync(f, old, old);
  await assert.rejects(withLocks({ session: f }, budget(150), realOpts(), () => 1), (e) => e instanceof LockTimeout);
  assert.ok(statSync(f).isFile());
  assert.equal(Math.round(statSync(f).mtimeMs / 1000), Math.round(old));
  await h.kill();
  assert.equal(await withLocks({ session: f }, budget(), realOpts(), () => 1), 1);
});

test("lock-release-before-io: withLocks を抜けた直後に、別の接続で経路・セッションの両方を取れる", async () => {
  const p = paths();
  const route = lockFile(p, "route", "r1");
  const session = lockFile(p, "session", S1);
  await withLocks({ route, session }, budget(), realOpts(), () => {
    assert.equal(canTake(route), false);
    assert.equal(canTake(session), false);
  });
  assert.equal(canTake(route), true);
  assert.equal(canTake(session), true);
  await assert.rejects(withLocks({ route, session }, budget(), realOpts(), async () => { throw new Error("x"); }), /x/);
  assert.equal(canTake(route), true);
  assert.equal(canTake(session), true);
});

test("lock-files-remain: 処理の後も .sqlite は 0 バイト・0600 で残り、ディレクトリは 0700", async () => {
  const d = mkdtempSync(join(tmpdir(), "isac-lock-"));
  dirs.add(d);
  const p = statePaths(d); // locks/ はまだ無い
  const files = [lockFile(p, "route", "r1"), lockFile(p, "principal", "k1"), lockFile(p, "session", S1)];
  await withLocks({ route: files[0], principal: files[1], session: files[2] }, budget(), realOpts(), () => undefined);
  assert.equal(statSync(p.locks).mode & 0o777, 0o700);
  for (const f of files) {
    const st = statSync(f);
    assert.equal(st.size, 0, f);
    assert.equal(st.mode & 0o777, 0o600, f);
  }
});

test("lock-diag-once: 時間切れ 1 回で診断は 1 件だけ（待ち直しを数えない）。BUSY 以外は LOCK_ERROR と INTERNAL", async () => {
  const p = paths();
  const f = lockFile(p, "session", S1);
  const h = hold(f);
  const diags: unknown[] = [];
  const stage: LockStage = "stop";
  await assert.rejects(
    withLocks({ session: f }, budget(100), realOpts({ pollMs: 5, op: "stop", stage, diag: (d) => diags.push(d) }), () => 1),
    (e) => e instanceof LockTimeout,
  );
  assert.deepEqual(diags, [{ op: "stop", stage: "stop", reason: "LOCK_TIMEOUT", count: 1 }]);
  h.release();
  // 成功なら診断なし
  diags.length = 0;
  await withLocks({ session: f }, budget(), realOpts({ diag: (d) => diags.push(d) }), () => 1);
  assert.equal(diags.length, 0);
  // fn の失敗は鍵の診断にしない
  await assert.rejects(withLocks({ session: f }, budget(), realOpts({ diag: (d) => diags.push(d) }), () => { throw new Error("fn"); }), /fn/);
  assert.equal(diags.length, 0);
  // 鍵のファイルがディレクトリ → 開けない（BUSY ではない）。待ち直さず INTERNAL、診断は LOCK_ERROR 1 件
  const bad = lockFile(p, "session", S2);
  mkdirSync(bad);
  const b = budget();
  const events: string[] = [];
  await assert.rejects(
    withLocks({ route: lockFile(p, "route", "r1"), session: bad }, b,
      realOpts({ op: "sweep", stage: "sweep", diag: (d) => diags.push(d), trace: (e) => events.push(`${e.kind}:${e.name}`) }), () => 1),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.deepEqual(diags, [{ op: "sweep", stage: "sweep", reason: "LOCK_ERROR", count: 1 }]);
  assert.equal(b.spentMs, 0);
  assert.deepEqual(events, ["acquire:route", "release:route"]);
  assert.equal(canTake(lockFile(p, "route", "r1")), true);
  // 診断が投げても結果は変わらない
  const h2 = hold(f);
  await assert.rejects(withLocks({ session: f }, budget(30), realOpts({ diag: () => { throw new Error("log"); } }), () => 1),
    (e) => e instanceof LockTimeout);
  h2.release();
});

test("sqlite-warning-filter: SQLite の ExperimentalWarning だけを捨て、ほかの警告は出る", async () => {
  const self = fileURLToPath(import.meta.url);
  const run = (mode: string) => new Promise<string>((resolve, reject) => {
    const c = spawn(process.execPath, [self], { env: { ...process.env, ISAC_WARN_CHILD: mode }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr!.on("data", (b) => { err += b; });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(err) : reject(new Error(`child exit ${code}: ${err}`))));
  });
  assert.equal(await run("sqlite"), "");
  const other = await run("other");
  assert.match(other, /other-warning-visible/);
  assert.match(other, /Fetch is an experimental feature/);
  assert.doesNotMatch(other, /SQLite/);
});

// ---- probeLockSupport ----
const probeEnv = () => {
  const p = paths();
  return { p, cacheFile: join(p.root, "lock-support.json"), now: () => Date.parse("2026-12-15T00:00:00Z") };
};
const readCache = (f: string) => JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;

test("probe-ok: 本物の別プロセスで競合と復旧を確かめ、キャッシュに realpath と st_dev を残す", async () => {
  const { p, cacheFile, now } = probeEnv();
  const pids: number[] = [];
  const r = await probeLockSupport(p.locks, {
    cacheFile, now, spawnHolder: (file) => { const h = startHolder(file); pids.push(h.pid); return h; },
  });
  assert.deepEqual(r, { ok: true });
  assert.equal(pids.length, 1);
  assert.ok(gone(pids[0]));
  const c = readCache(cacheFile);
  assert.deepEqual(Object.keys(c).sort(), ["at", "dev", "ok", "realpath"]);
  assert.equal(c.realpath, realpathSync(p.locks));
  assert.equal(c.dev, statSync(p.locks).dev);
  assert.equal(c.ok, true);
  assert.equal(c.at, "2026-12-15T00:00:00.000Z");
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
});

test("probe-cache-short-write: 判定のキャッシュも全部を書いてから置換する。残りが書けなければ置かず、判定は変えない", async () => {
  const cacheJson = (b: Buffer) => b.subarray(0, 12).toString() === '{"realpath":';
  for (const [steps, kept] of [[["short"], true], [["short", "zero"], false], [["short", "efbig"], false]] as const) {
    const { p, cacheFile, now } = probeEnv();
    const r = await withWriteFaults([...steps], () => probeLockSupport(p.locks, { cacheFile, now, spawnHolder: (file) => startHolder(file) }), cacheJson);
    assert.deepEqual(r.value, { ok: true }, steps.join(","));
    assert.ok(r.log.targeted >= 2, steps.join(","));
    if (kept) assert.equal(readCache(cacheFile).ok, true);
    else assert.equal(existsSync(cacheFile), false, `${steps.join(",")}: 途中までのキャッシュを置かない`);
    assert.deepEqual(readdirSync(p.root).filter((f) => f.endsWith(".tmp")), [], "一時ファイルが残らない");
  }
});

test("probe-cache-tmp-collision: 判定のキャッシュの一時ファイルの名前がぶつかっても（EEXIST）、相手の一時ファイルを消さない", async () => {
  const { p, cacheFile, now } = probeEnv();
  const origOpen = fs.openSync;
  let collided: string | null = null;
  (fs as { openSync: unknown }).openSync = function (file: fs.PathLike, flags: unknown, ...rest: unknown[]): number {
    if (collided === null && typeof file === "string" && /\.lock-support\..*\.tmp$/.test(file) && flags === "wx") {
      collided = file;
      // 同じ名前の一時ファイルを別の書き手が先に作った
      writeFileSync(file, "other", { mode: 0o600 });
      throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
    }
    return (origOpen as (...a: unknown[]) => number)(file, flags, ...rest);
  };
  syncBuiltinESMExports();
  let r;
  try {
    r = await probeLockSupport(p.locks, { cacheFile, now, spawnHolder: (file) => startHolder(file) });
  } finally {
    (fs as { openSync: unknown }).openSync = origOpen;
    syncBuiltinESMExports();
  }
  assert.deepEqual(r, { ok: true }, "キャッシュを残せなくても判定は変えない");
  assert.ok(collided !== null, "試験の前提: 一時ファイルの作成でぶつかった");
  assert.equal(readFileSync(collided!, "utf8"), "other", "相手の一時ファイルを消さない");
  assert.equal(existsSync(cacheFile), false);
});

test("probe-no-contention: 鍵を持たない偽の別プロセス → no-contention。子は回収される", async () => {
  const { p, cacheFile, now } = probeEnv();
  const pids: number[] = [];
  const idle = join(p.root, "idle.mjs");
  writeFileSync(idle, 'process.stdout.write(`pid ${process.pid}\\nlocked\\n`); setInterval(() => {}, 1 << 30);\n');
  const r = await probeLockSupport(p.locks, {
    cacheFile, now, timeoutMs: 200,
    spawnHolder: (file) => { const h = startHolder(file, idle); pids.push(h.pid); return h; },
  });
  assert.deepEqual(r, { ok: false, reason: "no-contention" });
  assert.ok(gone(pids[0]));
  const c = readCache(cacheFile);
  assert.equal(c.ok, false);
  assert.equal(c.reason, "no-contention");
  assert.equal(c.realpath, realpathSync(p.locks));
});

test("probe-no-recovery: SIGKILL の後も鍵が返らない → no-recovery", async () => {
  const { p, cacheFile, now } = probeEnv();
  let real: Holder | undefined;
  let killCalls = 0;
  const r = await probeLockSupport(p.locks, {
    cacheFile, now, timeoutMs: 200,
    // kill() は止めずに返る（鍵を持ち続ける）。取得は常に BUSY になる
    spawnHolder: (file) => {
      real = startHolder(file);
      return { pid: real.pid, ready: real.ready, kill: async () => { killCalls += 1; } };
    },
  });
  assert.deepEqual(r, { ok: false, reason: "no-recovery" });
  assert.ok(killCalls >= 2, "返る前にもう一度止めようとする");
  assert.equal(readCache(cacheFile).reason, "no-recovery");
  await real!.kill();
  assert.ok(gone(real!.pid));
});

test("probe-error: 子が起動しない・時間切れ・例外 → error。子は返った時点で残っていない", async () => {
  // 起動しない
  {
    const { p, cacheFile, now } = probeEnv();
    const r = await probeLockSupport(p.locks, { cacheFile, now, spawnHolder: () => { throw new Error("ENOENT"); } });
    assert.deepEqual(r, { ok: false, reason: "error" });
    assert.equal(readCache(cacheFile).reason, "error");
  }
  // 起動してすぐ終わる（ready が失敗する）
  {
    const { p, cacheFile, now } = probeEnv();
    const quit = join(p.root, "quit.mjs");
    writeFileSync(quit, "process.stdout.write(`pid ${process.pid}\\n`); process.exit(3);\n");
    let pid = 0;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now, timeoutMs: 500, spawnHolder: (file) => { const h = startHolder(file, quit); pid = h.pid; return h; },
    });
    assert.deepEqual(r, { ok: false, reason: "error" });
    assert.ok(gone(pid));
  }
  // 取得の知らせが来ない（時間切れ）。起動した子は返る前に止めて回収する（待たずに確かめる）
  {
    const { p, cacheFile, now } = probeEnv();
    const silent = join(p.root, "silent.mjs");
    writeFileSync(silent, "process.stdout.write(`pid ${process.pid}\\n`); setInterval(() => {}, 1 << 30);\n");
    let pid = 0;
    const t0 = Date.now();
    const r = await probeLockSupport(p.locks, {
      cacheFile, now, timeoutMs: 150, spawnHolder: (file) => { const h = startHolder(file, silent); pid = h.pid; return h; },
    });
    assert.deepEqual(r, { ok: false, reason: "error" });
    assert.ok(gone(pid), "返った時点で子が残っていない");
    assert.ok(Date.now() - t0 < 1000);
  }
  // ready が決して解決しない偽（子は本物）。返った時点で子が残っていない
  {
    const { p, cacheFile, now } = probeEnv();
    let pid = 0;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now, timeoutMs: 150,
      spawnHolder: (file) => { const h = startHolder(file); pid = h.pid; return { pid: h.pid, kill: h.kill, ready: new Promise<void>(() => {}) }; },
    });
    assert.deepEqual(r, { ok: false, reason: "error" });
    assert.ok(gone(pid), "返った時点で子が残っていない");
  }
  // kill() が終わらない（時間切れ）
  {
    const { p, cacheFile, now } = probeEnv();
    let real: Holder | undefined;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now, timeoutMs: 150,
      spawnHolder: (file) => { real = startHolder(file); return { pid: real.pid, ready: real.ready, kill: () => new Promise<void>(() => {}) }; },
    });
    assert.deepEqual(r, { ok: false, reason: "error" });
    await real!.kill();
    assert.ok(gone(real!.pid));
  }
  // 鍵のディレクトリが作れない（ファイルがある）
  {
    const { p, cacheFile, now } = probeEnv();
    const blocked = join(p.root, "not-a-dir");
    writeFileSync(blocked, "");
    const r = await probeLockSupport(join(blocked, "locks"), { cacheFile, now, spawnHolder: () => { throw new Error("unreached"); } });
    assert.deepEqual(r, { ok: false, reason: "error" });
  }
});

test("probe-overall-deadline: deadline を渡すと、どの段階も応答しない保持者でも、合計が deadline − 開始 + 100 ms 以内で ok:false", async () => {
  // ready も kill も決して終わらない偽の保持者（子は本物で、試験の最後に止める）。段階ごとの既定 2,000 ms は deadline で削られる
  for (const budgetMs of [300, 50]) {
    const { p, cacheFile } = probeEnv();
    let real: Holder | undefined;
    const t0 = Date.now();
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => Date.now(), deadline: t0 + budgetMs,
      spawnHolder: (file) => { real = startHolder(file); return { pid: real.pid, ready: new Promise<void>(() => {}), kill: () => new Promise<void>(() => {}) }; },
    });
    const took = Date.now() - t0;
    assert.equal(r.ok, false, `${budgetMs}`);
    assert.ok(took <= budgetMs + 100, `合計 ${took} ms（期限 ${budgetMs} ms）`);
    await real!.kill();
    assert.ok(gone(real!.pid));
  }
  // 期限が既に過ぎていれば、子を起動せずに ok:false
  {
    const { p, cacheFile } = probeEnv();
    let spawned = 0;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => Date.now(), deadline: Date.now() - 1,
      spawnHolder: () => { spawned++; throw new Error("unreached"); },
    });
    assert.equal(r.ok, false);
    assert.equal(spawned, 0);
  }
  // deadline を渡さなければ 3B のまま（段階ごとの timeoutMs だけ）
  {
    const { p, cacheFile, now } = probeEnv();
    const pids: number[] = [];
    const r = await probeLockSupport(p.locks, { cacheFile, now, spawnHolder: (file) => { const h = startHolder(file); pids.push(h.pid); return h; } });
    assert.deepEqual(r, { ok: true });
    assert.ok(gone(pids[0]));
  }
});

test("probe-deadline-no-cache: 判定の途中で期限を過ぎたら、結果を lock-support.json に書かない（§9.5「排他の判定」）", async () => {
  // 1) 応答しない保持者で、期限 t0+150 の段階が期限で切られる → ok:false、キャッシュは無い
  {
    const { p, cacheFile } = probeEnv();
    let real: Holder | undefined;
    const t0 = Date.now();
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => Date.now(), deadline: t0 + 150,
      spawnHolder: (file) => { real = startHolder(file); return { pid: real.pid, ready: new Promise<void>(() => {}), kill: () => new Promise<void>(() => {}) }; },
    });
    assert.equal(r.ok, false);
    assert.equal(existsSync(cacheFile), false, "期限で切られた判定はキャッシュに残さない");
    await real!.kill();
    assert.ok(gone(real!.pid));
  }
  // 1b) 時計が進まない（now() は期限の前のまま）でも、期限で短くした段階が時間切れなら残さない
  {
    const { p, cacheFile } = probeEnv();
    let real: Holder | undefined;
    const frozen = 1_000_000;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => frozen, deadline: frozen + 150,
      spawnHolder: (file) => { real = startHolder(file); return { pid: real.pid, ready: new Promise<void>(() => {}), kill: () => new Promise<void>(() => {}) }; },
    });
    assert.equal(r.ok, false);
    assert.equal(existsSync(cacheFile), false, "期限で短くした段階で切れた判定は、時計が期限の前でも残さない");
    await real!.kill();
    assert.ok(gone(real!.pid));
  }
  // 2) 判定は最後まで済んだが、書く時点で期限を過ぎている（子を止めた所で時計が期限に達する）→ キャッシュは無い
  {
    const { p, cacheFile } = probeEnv();
    let clock = 1_000_000;
    const deadline = clock + 1_000;
    let pid = 0;
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => clock, deadline,
      spawnHolder: (file) => {
        const h = startHolder(file);
        pid = h.pid;
        return { pid: h.pid, ready: h.ready, kill: async () => { await h.kill(); clock = deadline; } };
      },
    });
    assert.equal(typeof r.ok, "boolean");
    assert.equal(existsSync(cacheFile), false, "書く時点で now() >= deadline なら残さない");
    assert.ok(gone(pid));
  }
  // 3) 対照: 期限の内に終われば書く（段階の待ちを期限で短くした場合も、ok まで済めば書く）
  for (const ahead of [5_000, 1_500]) {
    const { p, cacheFile } = probeEnv();
    const r = await probeLockSupport(p.locks, {
      cacheFile, now: () => Date.now(), deadline: Date.now() + ahead, spawnHolder: (file) => startHolder(file),
    });
    assert.deepEqual(r, { ok: true }, `${ahead}`);
    assert.equal(readCache(cacheFile).ok, true, `${ahead}`);
  }
});

test("probe-final-kill-floor: 期限ちょうどで段階が切られても、最後の子の回収は 50 ms 以上待つ", async () => {
  // ready が期限まで来ない。kill は 30 ms かかって終わる（期限の後でも回収を待つので、返った時点で子は残っていない）
  const { p, cacheFile } = probeEnv();
  let pid = 0;
  let killDone = false;
  const t0 = Date.now();
  const r = await probeLockSupport(p.locks, {
    cacheFile, now: () => Date.now(), deadline: t0 + 100,
    spawnHolder: (file) => {
      const h = startHolder(file);
      pid = h.pid;
      return { pid: h.pid, ready: new Promise<void>(() => {}), kill: async () => { await new Promise((res) => setTimeout(res, 30)); await h.kill(); killDone = true; } };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(killDone, true, "期限の後の最後の回収を 0 ms で諦めない");
  assert.ok(gone(pid), "返った時点で子が残っていない");
  assert.equal(existsSync(cacheFile), false);
});

// ---- キャッシュ専用の鍵（決めること 4） ----
const CK = "e".repeat(64);

test("cache-lock-exclusive: 別の接続が同じキャッシュの鍵を持つ間は本体を走らせず、50 ms で LockTimeout。放した後は取れる。残りが 20 ms なら 20 ms で諦める", async () => {
  const p = paths();
  const f = lockFile(p, "cache", CK);
  writeFileSync(f, "");
  const h = hold(f);
  let ran = 0;
  const t0 = Date.now();
  await assert.rejects(withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => { ran++; }), (e) => e instanceof LockTimeout);
  const took = Date.now() - t0;
  assert.equal(ran, 0, "持たれている間は本体を走らせない");
  assert.ok(took >= 45 && took < 50 + 400, `待ち ${took} ms`);
  // 時計を差し替えて、待ちの合計を正確に見る（既定 50 ms・残り 20 ms・maxWaitMs で短く）
  for (const [label, deadlineIn, maxWaitMs, want] of [["既定", 60_000, undefined, 50], ["残り 20 ms", 20, undefined, 20], ["maxWaitMs 30", 60_000, 30, 30]] as const) {
    let clock = 1_000_000;
    const slept: number[] = [];
    await assert.rejects(
      withCacheLock(p, CK, {
        deadline: clock + deadlineIn, ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
        now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; },
      }, () => { ran++; }),
      (e) => e instanceof LockTimeout, label,
    );
    assert.equal(slept.reduce((a, b) => a + b, 0), want, `${label}: 待ちの合計`);
    assert.equal(ran, 0, label);
  }
  h.release();
  assert.equal(await withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => { ran++; return "got"; }), "got");
  assert.equal(ran, 1);
  // 抜けた後は別の接続で取れる（鍵を放している）
  assert.ok(canTake(f));
  // 持っている間は、別の接続から取れない
  let release!: () => void;
  const holding = withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => new Promise<void>((r) => { release = r; }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(canTake(f), false, "withCacheLock の間は別の接続が BUSY");
  // 別のキャッシュの鍵は別のファイルなので同時に取れる（別の非同期の流れ）
  assert.equal(await withCacheLock(p, "f".repeat(64), { deadline: Date.now() + 60_000 }, () => 2), 2);
  release();
  await holding;
  assert.ok(canTake(f));
});

test("cache-lock-no-mix: withLocks の中で withCacheLock、withCacheLock の中で withLocks・withCacheLock は INTERNAL で本体を走らせない。鍵は放される", async () => {
  const p = paths();
  const sf = lockFile(p, "session", S1);
  const cf = lockFile(p, "cache", CK);
  let ran = 0;
  await assert.rejects(
    withLocks({ session: sf }, budget(), realOpts(), () => withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => { ran++; })),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.equal(ran, 0);
  await assert.rejects(
    withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => withLocks({ session: sf }, budget(), realOpts(), () => { ran++; })),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.equal(ran, 0);
  await assert.rejects(
    withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => withCacheLock(p, "f".repeat(64), { deadline: Date.now() + 60_000 }, () => { ran++; })),
    (e) => e instanceof IsacError && e.code === "INTERNAL",
  );
  assert.equal(ran, 0);
  assert.ok(canTake(sf) && canTake(cf), "外の鍵も放される");
  // 抜けた後は同じ流れで両方とも取れる
  assert.equal(await withCacheLock(p, CK, { deadline: Date.now() + 60_000 }, () => 1), 1);
  assert.equal(await withLocks({ session: sf }, budget(), realOpts(), () => 2), 2);
});

}
