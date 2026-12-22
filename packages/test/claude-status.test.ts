// 状態表示の子（packages/adapters/claude/src/status.ts。Phase 3C 決めること 6・Task 8）。
// 本物の bin/isac status の受け口は 3F。ここでは fixtures/status/ の試験用の受け口（合成の出力だけ）を本物のプロセスで起動し、
// 起動・停止・回収と受け口の取り決めを確かめる。模擬は「KILL の後もグループが残る」の分岐（status-unreaped-sim）だけ。
// 子の環境は PATH・HOME・LANG・LC_ALL・GIT_TERMINAL_PROMPT だけなので、残ったプロセスは /proc の環境ではなく、
// 受け口が一時の HOME に書く PID・PGID（pids）で探す。どの試験も、失敗しても、起動したグループを KILL で片付ける。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runStatusChild, statusEnv, type StatusRequest } from "../adapters/claude/src/status";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(PKG, "test", "fixtures", "status");
const fx = (name: string) => join(FIX, name);
const realKill = process.kill.bind(process);
/** 読み込んだ時点の process.kill（差し替えの復元先。ファイルの最後の試験で戻っていることを確かめる）。 */
const ORIGINAL_KILL = process.kill;

const REQ: StatusRequest = {
  url: "http://127.0.0.1:18100", projectId: "proj-synthetic", auth: "key", apiKey: "sk-synthetic-0001", remainingMs: 2345,
};
const EXPECTED_LINE =
  '{"v":1,"url":"http://127.0.0.1:18100","project_id":"proj-synthetic","auth":"key","api_key":"sk-synthetic-0001","remaining_ms":2345}';

type Pid = { role: string; pid: number; pgid: number };

/** 一時の HOME を作り、試験の終わりに（失敗しても）記録された全グループを KILL してから消す。 */
function home(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "isac-status-"));
  t.after(() => {
    for (const p of pidsOf(dir)) {
      for (const g of [p.pgid, p.pid]) {
        if (Number.isInteger(g) && g > 1) { try { realKill(-g, "SIGKILL"); } catch { /* 既に無い */ } }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function pidsOf(dir: string): Pid[] {
  const f = join(dir, "pids");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => {
    const [role, pid, pgid] = l.trim().split(/\s+/);
    return { role, pid: Number(pid), pgid: Number(pgid) };
  });
}

function env(dir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8",
    ISAC_MEMORY_API_KEY: "sk-must-not-pass", MEMORY_SERVICE_URL: "http://127.0.0.1:1", ISAC_TEST_RUN: "1", OTHER_VAR: "x",
  };
}

/** process.kill(-pgid, 0) / process.kill(pid, 0) が ESRCH か。 */
function gone(target: number): boolean {
  try { realKill(target, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

type KillCall = { target: number; sig: string | number; t: number };
/** process.kill を記録付きで差し替える（本物に渡す）。fake を渡すとそちらを呼ぶ。 */
function spyKill(t: TestContext, fake?: (target: number, sig: string | number) => boolean): KillCall[] {
  const calls: KillCall[] = [];
  process.kill = ((target: number, sig: string | number = "SIGTERM") => {
    calls.push({ target, sig, t: Date.now() });
    return fake ? fake(target, sig) : realKill(target, sig);
  }) as typeof process.kill;
  // 重ねて呼ばれても、片付けの順に関係なく元の process.kill に戻す
  t.after(() => { process.kill = ORIGINAL_KILL; });
  return calls;
}
const signals = (calls: KillCall[]) => calls.filter((c) => c.sig !== 0 && c.sig !== "0");

/** 戻った後に、記録された全プロセスとグループが無いこと。 */
function assertAllGone(dir: string, pgid: number | null): void {
  const ps = pidsOf(dir);
  assert.ok(ps.length > 0, "受け口が PID を書いていない");
  assert.ok(pgid !== null && pgid > 1);
  for (const p of ps) {
    assert.equal(p.pgid, pgid, `${p.role} が別のグループ`);
    assert.ok(gone(-p.pgid), `グループ ${p.pgid} が残っている`);
    assert.ok(gone(p.pid), `${p.role} ${p.pid} が残っている`);
  }
}

const opts = (dir: string, deadline: number, extra: Record<string, number> = {}) =>
  ({ deadline, now: Date.now, env: env(dir), ...extra });

test("statusEnv: PATH・HOME・LANG・LC_ALL と GIT_TERMINAL_PROMPT=0 だけ", () => {
  const e = statusEnv({
    PATH: "/usr/bin", HOME: "/h", LANG: "C.UTF-8", LC_ALL: "C", ISAC_MEMORY_API_KEY: "k", MEMORY_SERVICE_URL: "u",
    GIT_TERMINAL_PROMPT: "1", ISAC_TEST_RUN: "1",
  });
  assert.deepEqual(e, { PATH: "/usr/bin", HOME: "/h", LANG: "C.UTF-8", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" });
  assert.deepEqual(statusEnv({}), { GIT_TERMINAL_PROMPT: "0" });
});

test("status-contract: 照合済みの値を 1 行の JSON で渡し、引数は status だけ、鍵と接続先の環境を渡さない", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "expected"), EXPECTED_LINE);
  const r = await runStatusChild(fx("contract.sh"), REQ, opts(dir, Date.now() + 3000));
  assert.equal(readFileSync(join(dir, "stdin"), "utf8"), EXPECTED_LINE);
  assert.deepEqual(r, { outcome: "ok", output: "CONTRACT-OK\n", pgid: r.pgid });
  assert.equal(readFileSync(join(dir, "argv"), "utf8"), "status\n");
  const childEnv = readFileSync(join(dir, "env"), "utf8").split("\n");
  assert.ok(childEnv.includes("GIT_TERMINAL_PROMPT=0"));
  for (const name of ["ISAC_MEMORY_API_KEY", "MEMORY_SERVICE_URL", "ISAC_TEST_RUN", "OTHER_VAR"]) {
    assert.ok(!childEnv.some((l) => l.startsWith(name + "=")), `${name} が渡っている`);
  }
  assertAllGone(dir, r.pgid);
});

test("status-contract: 匿名（auth anonymous・api_key null）も取り決めの形で渡す", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "expected"),
    '{"v":1,"url":"http://127.0.0.1:18100","project_id":"proj-synthetic","auth":"anonymous","api_key":null,"remaining_ms":2345}');
  const r = await runStatusChild(fx("contract.sh"), { ...REQ, auth: "anonymous", apiKey: null }, opts(dir, Date.now() + 3000));
  assert.equal(r.outcome, "ok");
});

test("status-contract: 値を 1 つずつ変えた要求は受け口が終了 4 で断り failed・出力なし", async (t) => {
  const variants: [string, StatusRequest][] = [
    ["url", { ...REQ, url: "http://127.0.0.1:18101" }],
    ["projectId", { ...REQ, projectId: "proj-other" }],
    ["auth", { ...REQ, auth: "anonymous" }],
    ["apiKey", { ...REQ, apiKey: "sk-synthetic-0002" }],
    ["apiKey null", { ...REQ, apiKey: null }],
    ["remainingMs", { ...REQ, remainingMs: 2344 }],
  ];
  for (const [name, req] of variants) {
    await t.test(name, async (st) => {
      const dir = home(st);
      writeFileSync(join(dir, "expected"), EXPECTED_LINE);
      const r = await runStatusChild(fx("contract.sh"), req, opts(dir, Date.now() + 3000));
      assert.equal(r.outcome, "failed");
      assert.equal(r.output, "");
      assertAllGone(dir, r.pgid);
    });
  }
});

test("status-contract: 残り時間は整数で渡す", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "expected"), EXPECTED_LINE);
  const r = await runStatusChild(fx("contract.sh"), { ...REQ, remainingMs: 2345.9 }, opts(dir, Date.now() + 3000));
  assert.equal(r.outcome, "ok");
});

test("status-exit-codes: 0 → ok と出力、3 → auth、2 → source-missing、1 → failed（ok 以外は出力なし）", async (t) => {
  const cases: [string, string, string][] = [
    ["ok.sh", "ok", "ISAC status (synthetic)\n"],
    ["auth.sh", "auth", ""],
    ["source-missing.sh", "source-missing", ""],
    ["fail.sh", "failed", ""],
  ];
  for (const [file, outcome, output] of cases) {
    await t.test(file, async (st) => {
      const dir = home(st);
      const calls = spyKill(st);
      const r = await runStatusChild(fx(file), REQ, opts(dir, Date.now() + 3000));
      assert.equal(r.outcome, outcome);
      assert.equal(r.output, output);
      assert.equal(signals(calls).length, 0, "すぐ終わる子にシグナルを送った");
      assert.ok(calls.some((c) => c.target === -r.pgid! && c.sig === 0), "グループの消滅を確かめていない");
      assertAllGone(dir, r.pgid);
    });
  }
});

test("status-open-grandchild: 標準出力を開いたまま TERM を無視する孫 → 期限で止めて回収し timed-out", async (t) => {
  const dir = home(t);
  const calls = spyKill(t);
  const start = Date.now();
  const deadline = start + 800;   // 期限（deadline − 300）は start + 500
  const r = await runStatusChild(fx("open-grandchild.sh"), REQ, opts(dir, deadline));
  const elapsed = Date.now() - start;
  assert.equal(r.outcome, "timed-out");
  assert.equal(r.output, "");
  assert.ok(elapsed <= 500 + 600, `経過 ${elapsed} ms`);
  const sigs = signals(calls);
  assert.equal(sigs[0]?.sig, "SIGTERM");
  assert.ok(sigs[0].t - start >= 480, "期限の前に止めた");
  assert.ok(sigs.some((c) => c.sig === "SIGKILL" && c.target === -r.pgid!));
  assert.ok(pidsOf(dir).some((p) => p.role === "grandchild"));
  assertAllGone(dir, r.pgid);
});

test("status-closed-grandchild: 出力を閉じた孫が残る → 200 ms 待って TERM、期限の内に消えれば ok（出力あり）", async (t) => {
  const dir = home(t);
  const calls = spyKill(t);
  const start = Date.now();
  const r = await runStatusChild(fx("closed-grandchild.sh"), REQ, opts(dir, start + 3000));
  assert.equal(r.outcome, "ok");
  assert.equal(r.output, "ISAC status (synthetic, closed grandchild)\n");
  const sigs = signals(calls);
  assert.deepEqual(sigs.map((c) => [c.target, c.sig]), [[-r.pgid!, "SIGTERM"]], "TERM だけで消えるはず");
  // 先頭の終了と EOF は起動の後なので、groupWaitMs（200 ms）を待てば TERM は起動から 200 ms 以上後になる
  // （試験の時計だけで測る。受け口の時刻は WSL2 でずれることがあるので比べない）
  assert.ok(existsSync(join(dir, "leader_done")));
  assert.ok(sigs[0].t - start >= 200, `起動から ${sigs[0].t - start} ms で TERM（200 ms 待っていない）`);
  assert.ok(pidsOf(dir).some((p) => p.role === "grandchild"));
  assertAllGone(dir, r.pgid);
});

test("status-ok-only-by-end: 期限（endAt）の後に分かった EOF では ok にしない（グループの回収が endAt ちょうどでも）", async (t) => {
  // 孫が標準出力を開いたまま残るので、endAt までに EOF が来ない。時計を endAt で 300 ms 止め、
  // その間に TERM でグループを回収させる（回収の時刻は endAt ちょうど）。EOF と回収は endAt の後に分かったことになる
  const dir = home(t);
  writeFileSync(join(dir, "term_ok"), "");
  const calls = spyKill(t);
  const start = Date.now();
  const deadline = start + 600;
  const endAt = deadline - 300;
  const PAUSE = 300;
  const now = (): number => {
    const real = Date.now();
    return real < endAt ? real : real < endAt + PAUSE ? endAt : real - PAUSE;
  };
  const r = await runStatusChild(fx("open-grandchild.sh"), REQ, { deadline, now, env: env(dir) });
  const sigs = signals(calls);
  assert.deepEqual(sigs.map((c) => c.sig), ["SIGTERM"], "前提: TERM だけで回収した");
  assert.ok(sigs[0].t - endAt < PAUSE, "前提: 時計を止めている間に止めた");
  assert.equal(r.outcome, "timed-out");
  assert.equal(r.output, "");
  assertAllGone(dir, r.pgid);
});

test("status-late-reap: 孫が TERM を無視し、KILL で消えたのが期限の後 → timed-out・出力なし", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "ignore_term"), "");
  const calls = spyKill(t);
  const start = Date.now();
  const r = await runStatusChild(fx("closed-grandchild.sh"), REQ, opts(dir, start + 260 + 300));
  assert.equal(r.outcome, "timed-out");
  assert.equal(r.output, "");
  const sigs = signals(calls);
  assert.deepEqual(sigs.map((c) => c.sig), ["SIGTERM", "SIGKILL"]);
  assert.ok(sigs[1].t - start > 260, "KILL が期限の前");
  assert.ok(Date.now() - start <= 260 + 300 + 100);
  assertAllGone(dir, r.pgid);
});

test("status-unreaped-sim: KILL の後もグループが残る（process.kill の模擬）→ unreaped・出力なし、全体の期限で戻る", async (t) => {
  const dir = home(t);
  // 本物にも送るが、結果はいつも「まだある」と返す（このテストの模擬はこの分岐だけ）
  const calls = spyKill(t, (target, sig) => { try { realKill(target, sig); } catch { /* 模擬: 残っているとみなす */ } return true; });
  const start = Date.now();
  const deadline = start + 1000;
  const r = await runStatusChild(fx("ok.sh"), REQ, opts(dir, deadline));
  assert.equal(r.outcome, "unreaped");
  assert.equal(r.output, "");
  assert.deepEqual(signals(calls).map((c) => c.sig), ["SIGTERM", "SIGKILL"]);
  assert.ok(Date.now() <= deadline + 100, `全体の期限を ${Date.now() - deadline} ms 超えた`);
});

test("status-wait-capped: 期限が先頭の終了の約 50 ms 後 → groupWaitMs を待たず期限で止めて timed-out", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "leader_sleep"), "0.2");
  const calls = spyKill(t);
  const start = Date.now();
  const end = start + 280;                       // 先頭は約 start + 200〜230 で終わる（期限はその約 50 ms 後）
  const r = await runStatusChild(fx("closed-grandchild.sh"), REQ, opts(dir, end + 300));
  assert.equal(r.outcome, "timed-out");
  assert.equal(r.output, "");
  const term = signals(calls)[0];
  assert.equal(term?.sig, "SIGTERM");
  // 前提: 先頭は 0.2 秒の待ちを終えて TERM の前に終わっている（TERM で止められていれば印は無い）
  assert.ok(existsSync(join(dir, "leader_done")), "前提: 先頭が TERM の前に終わっていない");
  // 先頭の終了は起動から 200 ms 以上後なので、groupWaitMs を待てば TERM は起動から 400 ms 以上後になる
  assert.ok(term.t - start < 400, `起動から ${term.t - start} ms で TERM（groupWaitMs を待った）`);
  assert.ok(term.t <= end + 100, `期限から ${term.t - end} ms 遅れて止めた`);
  assert.ok(Date.now() <= end + 300 + 100);
  assertAllGone(dir, r.pgid);
});

test("status-term-ignored: 先頭が TERM を無視 → 100 ms 後に KILL、期限で止めたので timed-out", async (t) => {
  const dir = home(t);
  const calls = spyKill(t);
  const start = Date.now();
  const r = await runStatusChild(fx("term-ignore.sh"), REQ, opts(dir, start + 300 + 300));
  assert.equal(r.outcome, "timed-out");
  assert.equal(r.output, "");
  const sigs = signals(calls);
  assert.deepEqual(sigs.map((c) => [c.target, c.sig]), [[-r.pgid!, "SIGTERM"], [-r.pgid!, "SIGKILL"]]);
  const gap = sigs[1].t - sigs[0].t;
  assert.ok(gap >= 95 && gap < 300, `TERM から KILL まで ${gap} ms`);
  assertAllGone(dir, r.pgid);
});

test("status-spawn-fail: 存在しない・実行できないファイル → failed、pgid null、シグナル 0 回", async (t) => {
  const dir = home(t);
  const noexec = join(dir, "noexec.sh");
  writeFileSync(noexec, "#!/bin/bash\nexit 0\n", { mode: 0o644 });
  // 差し替えは 1 回だけ（繰り返しの中で重ねると、片付けの順で差し替えが残る）。記録は回ごとに空にする
  const calls = spyKill(t);
  for (const file of [join(dir, "missing.sh"), noexec]) {
    calls.length = 0;
    const r = await runStatusChild(file, REQ, opts(dir, Date.now() + 3000));
    assert.deepEqual(r, { outcome: "failed", output: "", pgid: null });
    assert.equal(calls.length, 0, "起動に失敗したのに process.kill を呼んだ");
  }
});

test("status-output-cap: 64 KiB ちょうどは ok、超えたら failed・出力なしで期限の内に回収、NUL を含めば failed", async (t) => {
  const cases: [string, (d: string) => void, string, number | null][] = [
    ["65536 バイト", (d) => writeFileSync(join(d, "size"), "65536"), "ok", 65536],
    ["65537 バイト", (d) => writeFileSync(join(d, "size"), "65537"), "failed", null],
    ["1 MiB", () => {}, "failed", null],
    ["NUL を含む", (d) => writeFileSync(join(d, "nul"), ""), "failed", null],
  ];
  for (const [name, setup, outcome, len] of cases) {
    await t.test(name, async (st) => {
      const dir = home(st);
      setup(dir);
      const start = Date.now();
      const r = await runStatusChild(fx("flood.sh"), REQ, opts(dir, start + 3000));
      assert.equal(r.outcome, outcome);
      if (len === null) assert.equal(r.output, "");
      else assert.equal(r.output, "a".repeat(len));
      assert.ok(Date.now() - start < 2700, "期限の内に戻っていない");
      assertAllGone(dir, r.pgid);
    });
  }
});

test("status-no-budget: 待ち時間の残りが 0 以下なら起動しない（failed）", async (t) => {
  const dir = home(t);
  writeFileSync(join(dir, "expected"), EXPECTED_LINE);
  const calls = spyKill(t);
  const now = Date.now();
  for (const deadline of [now + 300, now + 100, now - 1000]) {   // 終了の余裕 300 ms を引くと 0 以下
    const r = await runStatusChild(fx("contract.sh"), REQ, { deadline, now: () => now, env: env(dir) });
    assert.deepEqual(r, { outcome: "failed", output: "", pgid: null });
  }
  assert.equal(existsSync(join(dir, "pids")), false, "子を起動した");
  assert.equal(calls.length, 0);
});

// ---- 最後に置く（ほかの試験の後に走る） ----

test("status-kill-restored: どの試験の後も process.kill は元のまま（spyKill の差し替えが残らない）", () => {
  assert.equal(process.kill, ORIGINAL_KILL);
});

test("状態表示の装飾だけを除き、CLI の行と囲みを維持する", async () => {
  const { renderStatus } = await import("../adapters/claude/src/render");
  assert.equal(renderStatus("\x1b[1;32m緑\x1b[0m\n  next\n"), [
    "## ISAC Status (CLI出力)",
    "以下は `isac status` コマンドの実際の出力です。この内容をそのまま表示してください。",
    "```", "緑", "  next", "```",
  ].join("\n"));
});
