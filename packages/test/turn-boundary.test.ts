// 発言の世代と表示のリセットの記録（runtime/src/turn/boundary.ts。Phase 3F Task 1）。
// 記録そのものの読み書きと、Claude の入口（runHook）から見た Stop の結果・表示のリセットを確かめる。
// 一時の HOME と ISAC_GLOBAL_DIR と偽の Memory Service だけを使い、本物のサービスには接続しない。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { nodeConfigFs, runHook, type HookIo } from "../adapters/claude/src/hook";
import type { ClaudeHookName } from "../adapters/claude/src/input";
import { lockSupportFile } from "../adapters/claude/src/probe";
import type { TrialRecord } from "../adapters/claude/src/trial";
import { readBoundary, recordBoundary } from "../runtime/src/turn/boundary";
import { handleDetailed } from "../runtime/src/turn/handle";
import { routeIndex, sessionRef } from "../runtime/src/turn/ids";
import type { SessionState } from "../runtime/src/turn/model";
import { statePaths, type StatePaths } from "../runtime/src/turn/store";
import { memoryStub } from "./fixtures/memory-stub";
import { boundaryJson, withWriteFaults } from "./fixtures/write-faults";

const ROOT_SKIP = typeof process.getuid === "function" && process.getuid() === 0
  ? "root はファイルの権限を無視するので、書けなくする試験は意味を持たない（CI は root でない）" : false;
const T0 = Date.parse("2026-12-17T00:00:00Z");
const URL_ = "http://stub.test";
const KEY_A = "k-a-SYNTH";
const KEY_B = "k-b-SYNTH";
const SID = "sess-1";
const AGENT = "claude-code";
const RIDX = routeIndex(AGENT, SID);
const REF = sessionRef({ url: URL_, principal: "user:u1", projectId: "demo", agent: AGENT, sessionId: SID });
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
const TRIAL: TrialRecord = { v: 1, combos: [{ permissionMode: "acceptEdits", style: "heredoc", entry: "path" }] };

const dirs: string[] = [];
test.after(() => {
  for (const d of dirs) {
    try { chmodSync(join(d, "global", "state", "runtime", "v1", "boundaries"), 0o700); } catch { /* 無い */ }
    rmSync(d, { recursive: true, force: true });
  }
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "isac-boundary-")));
  dirs.push(d);
  return d;
}

// ---- 記録の読み書き ----

const RI = "a".repeat(64);
const OH = "b".repeat(64);
const fileOf = (p: StatePaths, ri = RI, oh = OH) => join(p.root, "boundaries", `${ri}-${oh}.json`);

test("boundary-record-kinds: 発言は世代を替えてリセットの値を引き継ぎ、compact は世代を保ってリセットだけ、startup・clear は両方を替える", () => {
  const p = statePaths(tmp());
  assert.deepEqual(readBoundary(p, RI, OH), { promptGen: null, resetGen: null }, "記録が無い");
  const first = recordBoundary(p, RI, OH, "user_message", T0)!;
  assert.equal(first.resetGen, null);
  assert.deepEqual(readBoundary(p, RI, OH), { promptGen: first.promptGen, resetGen: null });
  const compact = recordBoundary(p, RI, OH, "compact", T0)!;
  assert.equal(compact.promptGen, first.promptGen, "compact は発言の途中なので世代を保つ");
  assert.equal(typeof compact.resetGen, "string");
  const next = recordBoundary(p, RI, OH, "user_message", T0)!;
  assert.notEqual(next.promptGen, first.promptGen);
  assert.equal(next.resetGen, compact.resetGen, "発言はリセットの値を引き継ぐ");
  let prev = next;
  for (const kind of ["startup", "clear"] as const) {
    const r = recordBoundary(p, RI, OH, kind, T0)!;
    assert.notEqual(r.promptGen, prev.promptGen, kind);
    assert.notEqual(r.resetGen, prev.resetGen, kind);
    prev = r;
  }
  assert.equal(statSync(fileOf(p)).mode & 0o777, 0o600);
  assert.equal(statSync(join(p.root, "boundaries")).mode & 0o777, 0o700);
  // 書き込み障害の試験（fixtures/write-faults.ts）が、ほかの状態の JSON と見分けるための並び
  assert.ok(readFileSync(fileOf(p), "utf8").startsWith('{"v":1,"promptGen":'));
  // 別の起点は別のファイル
  const other = recordBoundary(p, RI, "c".repeat(64), "user_message", T0)!;
  assert.equal(readBoundary(p, RI, OH).promptGen, prev.promptGen);
  assert.equal(readBoundary(p, RI, "c".repeat(64)).promptGen, other.promptGen);
});

test("boundary-record-unreadable: 壊れた記録は作り直し、未知の形式（版が 1 でない）は本体でも退避でも移動も上書きもしない", () => {
  const p = statePaths(tmp());
  recordBoundary(p, RI, OH, "clear", T0);
  writeFileSync(fileOf(p), "{broken");
  assert.deepEqual(readBoundary(p, RI, OH), { promptGen: null, resetGen: null });
  const made = recordBoundary(p, RI, OH, "user_message", T0)!;
  assert.equal(readBoundary(p, RI, OH).promptGen, made.promptGen);
  for (const which of ["", ".prev"]) {
    const q = statePaths(tmp());
    recordBoundary(q, RI, OH, "clear", T0);
    const file = fileOf(q) + which;
    writeFileSync(file, '{"v":2,"promptGen":"x","resetGen":"y","at":"z"}');
    const names = readdirSync(join(q.root, "boundaries")).sort();
    const body = readFileSync(file, "utf8");
    assert.equal(recordBoundary(q, RI, OH, "user_message", T0), null, which);
    assert.deepEqual(readBoundary(q, RI, OH), { promptGen: null, resetGen: null }, which);
    assert.deepEqual(readdirSync(join(q.root, "boundaries")).sort(), names, which);
    assert.equal(readFileSync(file, "utf8"), body, which);
  }
});

// ---- Claude の入口から ----

type World = {
  dir: string; origin: string; paths: StatePaths; env: NodeJS.ProcessEnv;
  diags: string[];
  /** 本物の入口と同じく、標準出力に書けたら afterWrite を呼ぶ */
  hook(name: ClaudeHookName, input: unknown, over?: Partial<HookIo>): Promise<string>;
  /** afterWrite を呼ばない（案内を出せなかった場面） */
  raw(name: ClaudeHookName, input: unknown, over?: Partial<HookIo>): Promise<string>;
};

function world(): World {
  const dir = tmp();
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
  const stub = memoryStub({
    keys: { [KEY_A]: { userId: "u1", teamId: "t1", shared: false }, [KEY_B]: { userId: "u2", teamId: "t1", shared: false } },
    layers: { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1" }] },
  });
  let n = 0;
  const diags: string[] = [];
  const run = async (name: ClaudeHookName, input: unknown, over: Partial<HookIo>, wrote: boolean) => {
    const r = await runHook(name, {
      stdin: JSON.stringify(input), env: w.env, fs: nodeConfigFs, originFs: nodeOriginFs,
      now: () => T0, clock: Date.now, fetch: stub.fetch, mask: async (s) => s,
      random8: () => (0xa0000000 + ++n).toString(16),
      trial: () => TRIAL, stopRegistered: () => true, entryPresent: () => true,
      style: "heredoc", entry: { kind: "path" }, statusFile: null, gitEmail: async () => null,
      probe: async () => ({ ok: true }), spawnBackground: () => {}, diag: (d) => { diags.push(d.reason); },
      ...over,
    });
    assert.equal(r.exitCode, 0);
    if (wrote && r.stdout !== "") await r.afterWrite?.();
    return r.stdout;
  };
  const w: World = {
    dir, origin, paths, env, diags,
    hook: (name, input, over = {}) => run(name, input, over, true),
    raw: (name, input, over = {}) => run(name, input, over, false),
  };
  return w;
}

const ups = (prompt: string) => ({ session_id: SID, prompt, permission_mode: "acceptEdits" });
const stopIn = () => ({ session_id: SID, stop_hook_active: false, permission_mode: "acceptEdits" });
const compactIn = () => ({ session_id: SID, source: "compact" });
const sessionFile = (w: World) => join(w.paths.sessions, `${REF}.json`);
const session = (w: World) => JSON.parse(readFileSync(sessionFile(w), "utf8")) as SessionState;
const setSeen = (w: World, seen: string[]) => writeFileSync(sessionFile(w), JSON.stringify({ ...session(w), seen }), { mode: 0o600 });
const originFile = (w: World) =>
  join(w.paths.root, "boundaries", `${RIDX}-${createHash("sha256").update(realpathSync(w.origin), "utf8").digest("hex")}.json`);
/** .isac.yaml をリンク切れにして、設定を解決できなくする。戻り値で直す。 */
function breakConfig(w: World): () => void {
  const f = join(w.origin, ".isac.yaml");
  unlinkSync(f);
  symlinkSync(join(w.dir, "no-such-file"), f);
  return () => { unlinkSync(f); writeFileSync(f, "project_id: demo\n"); };
}
async function issue(w: World, prompt = "作業"): Promise<string> {
  const out = await w.hook("UserPromptSubmit", ups(prompt));
  const t = TURN_RE.exec(out)?.[1];
  assert.ok(t !== undefined, `印が出る: ${out}`);
  return t!;
}
function assertBlocks(out: string, turn: string): void {
  const j = JSON.parse(out) as { decision: string; reason: string };
  assert.equal(j.decision, "block");
  assert.ok(j.reason.includes(turn), j.reason);
}

test("stale-after-unusable-message: 設定が使えない発言をはさんだら、その前の印では止めない", async () => {
  const w = world();
  const t = await issue(w);
  const restore = breakConfig(w);
  assert.equal(await w.hook("UserPromptSubmit", ups("設定が壊れている間の発言")), "");
  restore();
  assert.equal(await w.hook("Stop", stopIn()), "");
  assert.deepEqual([session(w).turns[t].status, session(w).turns[t].blocked, session(w).turns[t].send], ["missing", false, "queued"]);
});

test("unshown-turn-not-blocked: 案内を出していない印（shown も find も無い）では止めず、missing・送らないで確定する", async () => {
  const w = world();
  assert.match(await w.raw("UserPromptSubmit", ups("作業")), TURN_RE);
  assert.equal(await w.hook("Stop", stopIn()), "");
  const [t] = Object.values(session(w).turns);
  assert.deepEqual([t.status, t.blocked, t.send, t.shown], ["missing", false, "none", undefined]);
});

test("changed-before-output-not-blocked: 保存の後・出力の前に設定が変わった印では止めない", async () => {
  const w = world();
  const out = await w.hook("UserPromptSubmit", ups("作業"), {
    handle: async (...a) => { const r = await handleDetailed(...a); w.env.ISAC_MEMORY_API_KEY = KEY_B; return r; },
  });
  assert.equal(out, "");
  w.env.ISAC_MEMORY_API_KEY = KEY_A;
  assert.equal(Object.keys(session(w).turns).length, 1, "試験の前提（印は保存されている）");
  assert.equal(await w.hook("Stop", stopIn()), "");
});

test("other-origin-keeps-turn: 別の起点の発言は、こちらの印を失効させない（元の起点の Stop はちょうど 1 回止める）", async () => {
  const w = world();
  const t = await issue(w);
  const other = join(w.dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, ".isac.yaml"), "project_id: demo\n");
  w.env.CLAUDE_PROJECT_DIR = other;
  assert.equal(await w.hook("UserPromptSubmit", ups("別の起点の発言")), "");
  w.env.CLAUDE_PROJECT_DIR = w.origin;
  assertBlocks(await w.hook("Stop", stopIn()), t);
  assert.equal(await w.hook("Stop", stopIn()), "", "1 回だけ");
});

test("compact-while-unusable: 使えない間の compact のリセットは、次に確かめられた処理で 1 回だけ当たる", async () => {
  const w = world();
  await issue(w);
  setSeen(w, ["m1"]);
  const gen = session(w).displayGen;
  const restore = breakConfig(w);
  assert.equal(await w.hook("SessionStart", compactIn()), "");
  restore();
  assert.deepEqual(session(w).seen, ["m1"], "試験の前提（使えない間は当たらない）");
  await issue(w, "次の作業");
  assert.deepEqual([session(w).seen, session(w).displayGen], [[], gen + 1]);
  setSeen(w, ["m2"]);
  await w.hook("Stop", stopIn());
  await issue(w, "その次の作業");
  assert.deepEqual([session(w).seen, session(w).displayGen], [["m2"], gen + 1], "2 回目は当てない");
});

test("boundary-unwritable: 世代のファイルを書けないときは、発言を止めず、Stop で止めない", async () => {
  const w = world();
  writeFileSync(join(w.paths.root, "boundaries"), "");
  await issue(w);
  assert.ok(w.diags.includes("BOUNDARY_WRITE_FAILED"), JSON.stringify(w.diags));
  assert.equal(await w.hook("Stop", stopIn()), "");
});

test("write-only-failure: 前の印がある会話で、次の発言の新しい世代の書き込みだけが失敗しても、直った後の Stop は古い印で止めない", async () => {
  const w = world();
  const t = await issue(w);
  const restore = breakConfig(w);
  const f = await withWriteFaults(["efbig"], () => w.hook("UserPromptSubmit", ups("次の発言")), boundaryJson);
  assert.deepEqual([f.error, f.value, f.log.steps], [undefined, "", ["efbig"]]);
  assert.equal(existsSync(originFile(w)), false, "試験の前提（本体は退避され、新しい記録は無い）");
  assert.equal(existsSync(`${originFile(w)}.prev`), true);
  restore();
  assert.equal(await w.hook("Stop", stopIn()), "");
  assert.equal(session(w).turns[t].blocked, false);
});

test("boundary-dir-readonly（D15 の限界）: 退避も書き込みもできないと前の世代が残り、直った後の Stop は古い印で 1 回だけ止まる", { skip: ROOT_SKIP }, async () => {
  const w = world();
  const t = await issue(w);
  const restore = breakConfig(w);
  const dir = join(w.paths.root, "boundaries");
  chmodSync(dir, 0o500);
  try {
    assert.equal(await w.hook("UserPromptSubmit", ups("次の発言")), "");
  } finally { chmodSync(dir, 0o700); }
  assert.ok(w.diags.includes("BOUNDARY_WRITE_FAILED"), JSON.stringify(w.diags));
  restore();
  assertBlocks(await w.hook("Stop", stopIn()), t);
  assert.equal(await w.hook("Stop", stopIn()), "", "同じ印で 2 回は止めない");
});

test("reset-kept-after-write-failure: 世代の書き込みに失敗しても、前に記録した未適用の表示のリセットは当たる", async () => {
  const w = world();
  await issue(w);
  setSeen(w, ["m1"]);
  const restore = breakConfig(w);
  await w.hook("SessionStart", compactIn());
  const f = await withWriteFaults(["efbig"], () => w.hook("UserPromptSubmit", ups("次の発言")), boundaryJson);
  assert.deepEqual([f.error, f.log.steps], [undefined, ["efbig"]]);
  restore();
  await w.hook("Stop", stopIn());
  assert.deepEqual(session(w).seen, []);
});

test("resume-not-recorded: resume と背景の通知は世代を記録しない", async () => {
  const w = world();
  await issue(w);
  const before = readFileSync(originFile(w), "utf8");
  await w.hook("SessionStart", { session_id: SID, source: "resume" });
  await w.hook("UserPromptSubmit", ups("<task-notification>終わりました"));
  assert.equal(readFileSync(originFile(w), "utf8"), before);
});

test("boundary-corrupt-prev: 本体の破損後に書き込みも失敗しても未適用の退避を残す", async () => {
  const p = statePaths(tmp());
  const reset = recordBoundary(p, RI, OH, "compact", T0)!;
  recordBoundary(p, RI, OH, "user_message", T0);
  const file = fileOf(p);
  const prev = readFileSync(file + ".prev", "utf8");
  writeFileSync(file, "{broken");
  const r = await withWriteFaults(["efbig"], () => recordBoundary(p, RI, OH, "user_message", T0), boundaryJson);
  assert.deepEqual([r.value, r.log.steps], [null, ["efbig"]]);
  assert.equal(readFileSync(file + ".prev", "utf8"), prev);
  assert.deepEqual(readBoundary(p, RI, OH), { promptGen: null, resetGen: reset.resetGen });
  assert.equal(recordBoundary(p, RI, OH, "user_message", T0)?.resetGen, reset.resetGen);
});

test("boundary-unreadable-link: 読めない本体や退避は移動も置換もしない", () => {
  for (const suffix of ["", ".prev"]) {
    const p = statePaths(tmp());
    const file = fileOf(p);
    recordBoundary(p, RI, OH, "clear", T0);
    if (!suffix) unlinkSync(file);
    symlinkSync(file + ".missing", file + suffix);
    assert.equal(recordBoundary(p, RI, OH, "user_message", T0), null);
    assert.throws(() => readFileSync(file + suffix), /ENOENT/);
    assert.ok(readdirSync(join(p.root, "boundaries")).includes(RI + "-" + OH + ".json" + suffix));
  }
});

test("boundary-newer-hook: 未知版の本体・退避は書込み失敗と誤診断しない", async () => {
  for (const suffix of ["", ".prev"]) {
    const w = world();
    await issue(w);
    writeFileSync(originFile(w) + suffix, '{"v":2}');
    const before = session(w);
    w.diags.length = 0;
    assert.equal(await w.hook("UserPromptSubmit", ups("次")), "");
    assert.deepEqual(w.diags, ["UNKNOWN_FORMAT"]);
    assert.deepEqual(session(w), before);
  }
});

test("boundary-serialized: R0 を読んだ発言の置換前には compact を割り込ませず、直後の R1 を次の発言へ渡す", async () => {
  const p = statePaths(tmp());
  const first = recordBoundary(p, RI, OH, "clear", T0)!;
  let nested: ReturnType<typeof recordBoundary> | undefined;
  let attempted = false;
  const r = await withWriteFaults([], () => recordBoundary(p, RI, OH, "user_message", T0), b => {
    if (!attempted && boundaryJson(b)) {
      attempted = true;
      nested = recordBoundary(p, RI, OH, "compact", T0);
    }
    return false;
  });
  assert.equal(attempted, true);
  assert.equal(nested, null);
  assert.equal(r.value?.resetGen, first.resetGen);
  const compact = recordBoundary(p, RI, OH, "compact", T0)!;
  assert.notEqual(compact.resetGen, first.resetGen);
  assert.equal(compact.promptGen, r.value?.promptGen);
  assert.equal(recordBoundary(p, RI, OH, "user_message", T0)?.resetGen, compact.resetGen);
});
