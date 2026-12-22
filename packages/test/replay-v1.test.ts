// legacy の基準データ（tests/replay/golden/*.direct.json）と、v1 の Claude Adapter（runHook）・ターン付き CLI（runTurnCli）の再生比較
// （Phase 3C Task 14）。台本は fixtures/replay-v1-adapt.ts の対応表で補ってから流す。台本・基準データ・expectations.json は変えない。
// 一時の HOME と ISAC_GLOBAL_DIR、台本のスタブ規則を返す偽の fetch（本物のサービスに接続しない）、試験用のマスクだけを使う。
import { installSqliteWarningFilter } from "../runtime/src/turn/lock";
installSqliteWarningFilter();

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backgroundCommand } from "../adapters/claude/src/spawn";
import { createClient } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import { parseContext } from "../adapters/claude/src/context";
import { ADAPT_TABLE, SCENARIO_STUB, adaptScenario, type AdaptRow } from "./fixtures/replay-v1-adapt";
import {
  ACCEPTED_DIFFS, OUT_OF_SCOPE, SCENARIO_NAMES, UNWRITABLE_MAP, V1_EXPECT, acceptedDetail, classOf, compareStep, comparedFields, expectedOutOfScope,
  intendedReasonCites, legacySettled, loadExpectations, loadGolden, loadScenario, noOwnerTodoSteps, replayV1, type ReplayRun,
} from "./fixtures/replay-v1";

/** リポジトリの根（dist-test/*.mjs から 2 つ上）。 */
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const runs = new Map<string, Promise<ReplayRun>>();
function run(name: string): Promise<ReplayRun> {
  let p = runs.get(name);
  if (!p) {
    p = replayV1(name);
    runs.set(name, p);
  }
  return p;
}
test.after(async () => {
  for (const p of runs.values()) { try { (await p).cleanup(); } catch { /* 失敗した再生は片付けの対象が無い */ } }
});

const TODO_LINE = "- 設定の優先順位の試験を足す";
type Json = Record<string, unknown>;

// ---- 手順ごとの比較 ----

for (const name of SCENARIO_NAMES) {
  for (const st of loadScenario(name).steps as Json[]) {
    const step = String(st.id);
    if (comparedFields(name, step).length === 0) continue;
    test(`replay-v1:${name}:${step}`, async () => {
      const r = await run(name);
      const verdicts = compareStep(r, step);
      assert.deepEqual(verdicts.map((v) => v.field).sort(), [...comparedFields(name, step)].sort(), "比べる項目がそろっている");
      const bad = verdicts.filter((v) => !v.ok);
      assert.deepEqual(bad, [], JSON.stringify(bad, null, 1));
    });
  }
}

// ---- 対応表 ----

test("replay-v1-adapt-table: 行は実在する手順・スタブを指し、台本に無い項目だけを補い、製品の検証は緩めていない", async () => {
  const names = new Set(SCENARIO_NAMES);
  for (const row of ADAPT_TABLE) {
    assert.ok(names.has(row.scenario), `${row.scenario} は台本に無い`);
    const sc = loadScenario(row.scenario);
    const steps = sc.steps as Json[];
    if (row.step === SCENARIO_STUB) {
      assert.ok(Array.isArray(sc.stub), `${row.scenario} に台本全体の stub が無い`);
      assert.ok(row.kind !== "combo" && row.kind !== "read-cli", `${row.kind} は手順を指す`);
    } else {
      const st = steps.find((s) => s.id === row.step);
      assert.ok(st, `${row.scenario}:${row.step} は手順に無い`);
      if (row.kind === "combo") assert.ok(st.event === "UserPromptSubmit" || st.event === "Stop", `${row.step} は発言か Stop`);
      else if (row.kind === "read-cli") assert.equal((st.cli as string[])[0], "isac-curl");
      else assert.ok(Array.isArray(st.stub), `${row.scenario}:${row.step} に stub が無い`);
      // 比べる手順だけを補う
      if (row.kind === "combo" || row.kind === "read-cli") assert.ok(comparedFields(row.scenario, row.step).length > 0, row.step);
    }
    assert.ok(row.reason.includes("3A の台本の省略") || row.kind === "read-cli", `${row.scenario}:${row.step} の理由`);
    if (row.kind === "context-current") assert.ok(row.reason.includes("owner の規則は Task 6"), "todo を保つ理由");
  }
  // 行は重ならない
  const keys = ADAPT_TABLE.map((r) => `${r.scenario}|${r.step}|${r.kind}`);
  assert.equal(new Set(keys).size, keys.length);
  // 補っても台本そのものは変わらず、2 回当てると上書きになるので例外
  for (const name of SCENARIO_NAMES) {
    const raw = loadScenario(name);
    const before = JSON.stringify(raw);
    const once = adaptScenario(raw);
    assert.equal(JSON.stringify(raw), before, `${name} の台本を変えた`);
    if (ADAPT_TABLE.some((r) => r.scenario === name)) {
      assert.throws(() => adaptScenario(once), /上書きしない|補う行が無い/, `${name} に 2 回当てられた`);
    }
  }
  // すでにある値を指す行は例外（台本の値を上書きしない）
  const bad: AdaptRow = { scenario: "turn-flow", step: SCENARIO_STUB, kind: "read-row", reason: "3A の台本の省略" };
  const pre = structuredClone(loadScenario("turn-flow")) as Json;
  const rule = (pre.stub as Json[]).find((r) => r.path_prefix === "/memory/") as Json;
  (rule.body as Json).scope = "global";
  assert.throws(() => adaptScenario(pre, [bad]), /上書きしない/);

  // 製品の検証は緩めていない: 補っていないスタブは INVALID_RESPONSE / invalid のまま、補えば通る
  const raw = loadScenario("turn-flow");
  const adapted = adaptScenario(raw);
  const body = (sc: Json, m: string, p: string) => ((sc.stub as Json[]).find((r) => r.method === m && r.path_prefix === p) as Json).body;
  const clientFor = (b: unknown) => createClient({
    baseUrl: "http://replay.stub.test", apiKey: null, actor: "test", now: Date.now, deadline: Date.now() + 5000,
    fetch: (async () => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
  });
  const code = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return e instanceof IsacError ? e.code : "other"; } };
  const findBody = { scenes: ["build"], query: "q", extra: 3, session_id: "s1" };
  assert.equal(await code(clientFor(body(raw, "POST", "/context/replay/find")).find("replay", findBody)), "INVALID_RESPONSE");
  assert.equal(await code(clientFor(body(adapted, "POST", "/context/replay/find")).find("replay", findBody)), "ok");
  assert.equal(await code(clientFor(body(raw, "GET", "/memory/")).readTurn("3f9a1c2e", "abcd1234")), "INVALID_RESPONSE");
  assert.equal(await code(clientFor(body(adapted, "GET", "/memory/")).readTurn("3f9a1c2e", "abcd1234")), "ok");
  assert.equal(parseContext(body(raw, "POST", "/context/"), { compat: false }).kind, "invalid");
  const ok = parseContext(body(adapted, "POST", "/context/"), { compat: false });
  assert.equal(ok.kind, "ok");
  // my_todos は台本の合成済みの todo を保つ（空にしない）
  assert.deepEqual(ok.kind === "ok" ? ok.todos.map((t) => t.id) : [], ["todo-1"]);
});

test("replay-v1-status: 配布版の子の 3 要求と出力を照合し、後続の注入と区別する", async () => {
  const r = await run("isac-status-direct");
  for (const g of loadGolden(r.scenario)) {
    const s = r.steps.get(g.step_id)!;
    assert.deepEqual(s.statusRequests, g.http.slice(0, 3));
    assert.equal(s.statusOutcome, "ok");
    if (g.step_id === "status-index") {
      assert.deepEqual(s.requests.map(q => [q.method, q.path]), [["GET", "/health"]]);
    } else {
      assert.ok(s.stdout.startsWith("## ISAC Status (CLI出力)"));
      assert.equal(V1_EXPECT.R123(r, g.step_id), null);
    }
  }
  assert.equal(r.steps.get("status-index")!.stdout, loadGolden(r.scenario)[0].stdout);
});

// ---- 範囲 ----

test("replay-v1-scope: 比べない手順の一覧と、範囲外の規則から作った一覧が両方向で一致し、理由は 3F（決めること 12）だけ", () => {
  const listed = OUT_OF_SCOPE.map((e) => `${e.scenario}:${e.step}:${e.fields === "*" ? "*" : [...e.fields].sort().join(",")}`).sort();
  const expected = expectedOutOfScope().map((e) => `${e.scenario}:${e.step}:${e.fields === "*" ? "*" : [...e.fields].sort().join(",")}`).sort();
  assert.deepEqual(listed, expected);
  for (const e of OUT_OF_SCOPE) {
    assert.ok(e.reason.startsWith("3F（決めること 12"), `${e.scenario}:${e.step} の理由: ${e.reason}`);
    assert.ok(e.fields !== "*", "3F（決めること 12）は SessionStart の項目だけ");
    const sc = loadScenario(e.scenario);
    assert.ok((sc.steps as Json[]).some((s) => s.id === e.step), `${e.scenario}:${e.step} は手順に無い`);
  }
  // SessionStart は起動と状態を比べ、標準出力・終了値・通信は 3F（決めること 12）。ワーカーの中の SessionStart は全部の項目を比べる
  for (const name of SCENARIO_NAMES) {
    for (const st of loadScenario(name).steps as Json[]) {
      const f = comparedFields(name, String(st.id));
      if (st.event !== "SessionStart" || f.length === 0) continue;
      const worker = (st.env as Json | undefined)?.ISAC_AUTO_SUMMARY_WORKER === "1";
      assert.deepEqual([...f].sort(), worker ? ["exit", "http", "spawns", "state", "stdout"] : ["spawns", "state"], `${name}:${String(st.id)}`);
    }
  }
  // 基準データのすべての手順が、比べるか範囲外のどちらか（両方でない）
  for (const name of SCENARIO_NAMES) {
    for (const g of loadGolden(name)) {
      const out = OUT_OF_SCOPE.find((e) => e.scenario === name && e.step === g.step_id && e.fields === "*");
      assert.ok((comparedFields(name, g.step_id).length > 0) !== Boolean(out), `${name}:${g.step_id}`);
    }
  }
});

test("replay-v1-intended-section: 詳細設計の節だけを引く理由は R268 だけで認める", () => {
  const r268 = loadExpectations().find((e) => e.id === "R268")!;
  assert.equal(intendedReasonCites("R268", r268.reason), true);
  assert.equal(intendedReasonCites("R185", "03-hook-typescript.md §3 だけを引く"), false);
  assert.equal(intendedReasonCites("R268", "理由なし"), false);
});

test("replay-v1-modes: legacy が index で流した発言は組を補って index で、組の無い発言は summary で流す（背景の通知とつながらない発言は handle を呼ばない）", async () => {
  // down-prompt・down-stop は legacy では index（ISAC_CONTEXT_MODE なし）。つながらない index の道を比べるため組を補う
  for (const step of ["down-prompt", "down-stop"]) {
    assert.ok(ADAPT_TABLE.some((r) => r.scenario === "failures" && r.step === step && r.kind === "combo"), step);
  }
  // Stop の down-stop も、補った組で index と決まる
  assert.equal((await run("failures")).steps.get("down-stop")!.capsMode, "index");
  let stopSteps = 0;
  let stopNoCombo = 0;
  for (const name of SCENARIO_NAMES) {
    const sc = loadScenario(name);
    const base = (sc.env as Json | undefined)?.ISAC_CONTEXT_MODE;
    const r = await run(name);
    for (const st of sc.steps as Json[]) {
      const step = String(st.id);
      if (!r.steps.has(step) || st.event !== "UserPromptSubmit") continue;
      // ワーカーの中の発言は入力の段階で終わる（組も mode も無い。R237・R238 で比べる）
      if ((st.env as Json | undefined)?.ISAC_AUTO_SUMMARY_WORKER === "1") {
        assert.equal(r.steps.get(step)!.mode, null, `${name}:${step}`);
        continue;
      }
      const legacyMode = (st.env as Json | undefined)?.ISAC_CONTEXT_MODE ?? base ?? "index";
      const prompt = String((st.input as Json).prompt);
      const combo = ADAPT_TABLE.some((x) => x.scenario === name && x.step === step && x.kind === "combo");
      const v = r.steps.get(step)!;
      // Hook が決めた mode（製品の capabilitiesFor に Hook と同じ入力を渡した値）。handle を呼んだときは ctx.mode と同じ
      if (v.mode !== null) assert.equal(v.mode, v.capsMode, `${name}:${step}`);
      // legacy が index なら組を補ってある。補った発言は index、補っていない発言は summary
      assert.equal(combo, legacyMode === "index", `${name}:${step} の組`);
      assert.equal(v.capsMode, combo ? "index" : "summary", `${name}:${step} の mode`);
      // handle を呼ばないのは、背景の通知（入力の段階で見送る）と、つながらない手順（down-prompt。本人が取れない）だけ。
      // 空の発言は handle まで届き、handle が何も出さない（R110）
      const skipped = prompt.startsWith("<task-notification>") || step === "down-prompt";
      assert.equal(v.mode === null, skipped, `${name}:${step} の handle`);
    }
    // Stop も同じ: 組を補った手順は index、組の無い手順は summary（組が無ければ止めない）
    for (const st of sc.steps as Json[]) {
      const step = String(st.id);
      if (!r.steps.has(step) || st.event !== "Stop") continue;
      const combo = ADAPT_TABLE.some((x) => x.scenario === name && x.step === step && x.kind === "combo");
      const v = r.steps.get(step)!;
      if (!combo) {
        assert.equal(v.capsMode, "summary", `${name}:${step} の mode（組なし）`);
        assert.equal(v.stdout, "", `${name}:${step}: 組の無い Stop は止めない`);
      } else {
        assert.equal(v.capsMode, "index", `${name}:${step} の mode（組あり）`);
      }
      stopSteps++;
      if (!combo) stopNoCombo++;
    }
  }
  // 試験の前提: Stop の手順がある（3A の台本の Stop はどれも組を補っているので、組の無い Stop は下の変種で作る）
  assert.ok(stopSteps > 0, `Stop ${stopSteps}・組なし ${stopNoCombo}`);
  // 組を補うと止める Stop から、その組の行だけを外して流す。組が無ければ summary で、止めない
  const tf = await run("turn-flow");
  const blocking = (loadScenario("turn-flow").steps as Json[])
    .filter((x) => x.event === "Stop" && tf.steps.get(String(x.id))?.stdout.includes('"decision":"block"'))
    .map((x) => String(x.id));
  assert.ok(blocking.length > 0, "前提: 組を補うと止める Stop がある");
  const target = blocking[0];
  const r2 = await replayV1("turn-flow", undefined,
    ADAPT_TABLE.filter((x) => !(x.scenario === "turn-flow" && x.step === target && x.kind === "combo")));
  try {
    const v = r2.steps.get(target)!;
    assert.equal(v.combo, false, `前提: ${target} に組を補っていない`);
    assert.equal(v.capsMode, "summary", `${target}: 組の無い Stop は summary`);
    assert.equal(v.stdout, "", `${target}: 組の無い Stop は止めない`);
  } finally {
    r2.cleanup();
  }
});

test("replay-v1-scope-3d: 比べない手順の理由に「3D」の行が無く、3D の送信・編集の手順はすべて比べる", () => {
  assert.deepEqual(OUT_OF_SCOPE.filter((e) => e.reason.startsWith("3D")).map((e) => `${e.scenario}:${e.step}`), []);
  const threeD = [
    ...(loadScenario("summary-and-edit").steps as Json[]).map((s) => ["summary-and-edit", String(s.id)]),
    ["session-lifecycle", "send-1"], ["turn-flow", "send-accepted"], ["turn-flow", "send-rejected"], ["turn-flow", "send-500"],
    ["turn-flow", "send-retry"], ["turn-flow-skip", "send-after-skip"],
  ];
  assert.equal(threeD.length, 19 + 6);
  for (const [name, step] of threeD) assert.deepEqual(comparedFields(name, step).sort(), ["exit", "http", "spawns", "state", "stdout"], `${name}:${step}`);
});

// ---- 3D: 利用報告・編集の記録・バックアップ ----

const usageTurns = (list: { method: string; path: string; body: unknown }[]): Json[] =>
  list.filter((q) => q.method === "POST" && q.path === "/usage/report")
    .flatMap((q) => ((q.body as Json).turns as Json[]))
    .sort((a, b) => (`${a.session_id} ${a.turn}` < `${b.session_id} ${b.turn}` ? -1 : 1));

function checkReplayFailure(r: ReplayRun, step: string, problem: string): void {
  const steps = new Map(r.steps).set(step, { ...r.steps.get(step)!, problems: [problem] });
  const verdicts = compareStep({ ...r, steps }, step);
  assert.deepEqual(verdicts.map((v) => v.field), comparedFields(r.scenario, step));
  for (const v of verdicts) {
    assert.equal(v.ok, false, `${step}:${v.field}`);
    assert.equal(v.detail, problem);
    assert.equal(v.accepted, undefined);
  }
}

test("replay-v1-usage: 起動は memory-report-send.sh と送信役が対応し、送る本文は（session_id, turn）で並べると legacy と全項目が同じ。本人の確認は別に数える", async () => {
  // 起動の対応: legacy の memory-report-send.sh と v1 の "usage"（送信役の drain。巡回だけではない）
  const cmd = backgroundCommand("usage", { execPath: "node", drainEntry: "drain.mjs", globalDir: "g" });
  assert.deepEqual(cmd, { file: "node", args: ["drain.mjs", "drain"] });
  const sends = [
    ["session-lifecycle", "send-1"], ["turn-flow", "send-accepted"], ["turn-flow", "send-rejected"], ["turn-flow", "send-500"],
    ["turn-flow", "send-retry"], ["turn-flow-skip", "send-after-skip"],
  ];
  const sizes: number[] = [];
  for (const [name, step] of sends) {
    const r = await run(name);
    const s = r.steps.get(step)!;
    assert.equal(s.op, "send", `${name}:${step}`);
    checkReplayFailure(r, step, "送信役の失敗: ERROR");
    const legacy = loadGolden(name).filter((g) => g.step_id === step).flatMap((g) => g.http);
    const symbolized = JSON.parse(r.symbolize(JSON.stringify(s.requests))) as { method: string; path: string; body: unknown }[];
    for (const q of symbolized.filter((x) => x.path === "/usage/report")) {
      for (const t of (q.body as Json).turns as Json[]) {
        assert.match(String(t.shown_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, "shown_at は ISO 8601");
        t.shown_at = "<TIME>";
      }
    }
    assert.deepEqual(usageTurns(symbolized), usageTurns(legacy), `${name}:${step}`);
    const posts = symbolized.filter((q) => q.path === "/usage/report").length;
    assert.equal(posts, legacy.filter((q) => q.path === "/usage/report").length, `${name}:${step} の POST の数`);
    // 本人の再照合: 送るものがあるときだけ 1 回（匿名なので /health）。ほかの要求は無い
    const identity = symbolized.filter((q) => q.path !== "/usage/report").map((q) => `${q.method} ${q.path}`);
    assert.deepEqual(identity, posts > 0 ? ["GET /health"] : [], `${name}:${step}`);
    sizes.push(usageTurns(legacy).length);
  }
  assert.deepEqual(sizes, [1, 1, 2, 1, 1, 0], "前提: 台本の送信の発言の数");
});

test("replay-v1-settled: legacy の .rejected を v1 の skip と読むのは、送信を止めた台本だけ", () => {
  const state = { "memory-report/turns/<TURN1>.rejected": "", "memory-report/turns/<TURN2>.sent": "" };
  assert.deepEqual(legacySettled(state, false), { "<TURN1>": "skip", "<TURN2>": "sent" });
  assert.deepEqual(legacySettled(state, true), { "<TURN1>": "rejected", "<TURN2>": "sent" });
});

test("replay-v1-edit: 台本の編集の手順の POST /store は、全項目が legacy と同じ。/health・/projects/suggest は送らない（通信削減）", async () => {
  const r = await run("summary-and-edit");
  const storeOf = (list: { method: string; path: string; body: unknown }[]) =>
    list.filter((q) => q.method === "POST" && q.path === "/store").map((q) => q.body);
  const counts: Record<string, number> = {};
  for (const st of loadScenario("summary-and-edit").steps as Json[]) {
    if (st.event !== "PostToolUse") continue;
    const step = String(st.id);
    const legacy = loadGolden("summary-and-edit").filter((g) => g.step_id === step).flatMap((g) => g.http);
    const v1 = r.steps.get(step)!.requests;
    const got = JSON.parse(r.symbolize(JSON.stringify(storeOf(v1))));
    assert.deepEqual(got, storeOf(legacy), step);
    assert.deepEqual(v1.filter((q) => q.path === "/health" || q.path === "/projects/suggest"), [], step);
    assert.equal(v1.length, got.length, `${step}: ほかの要求がある`);
    counts[step] = got.length;
  }
  assert.deepEqual(counts, { "off-edit": 1, "off-write": 1, "off-read": 0, "on-edit": 0, "on-write": 0, "on-read": 0, "worker-edit": 0 });
});

test("replay-v1-backup-reasons: バックアップの起動は引数まで legacy と同じで、R091・R094・R097 の理由が台本の条件を書いている", async () => {
  const sc = loadScenario("session-lifecycle");
  const stepOf = (id: string) => (sc.steps as Json[]).find((s) => s.id === id)!;
  // 台本の条件: placed は memory-backup.py を置き、skipped は ISAC_SKIP_BACKUP=1、disabled は memory_backup_enabled: false
  assert.ok((stepOf("backup-placed").files as Json[]).some((f) => f.op === "write" && f.path === "global:hooks/memory-backup.py"));
  assert.equal((stepOf("backup-skipped").env as Json).ISAC_SKIP_BACKUP, "1");
  assert.ok((stepOf("backup-disabled").files as Json[]).some((f) => f.path === "global:config.yaml" && String(f.content).includes("memory_backup_enabled: false")));
  const r = await run("session-lifecycle");
  const backupArgs = (step: string) => r.steps.get(step)!.spawnArgs.filter((a) => a.some((x) => x.endsWith("memory-backup.py")));
  const legacyArgs = (step: string) => loadGolden("session-lifecycle").filter((g) => g.step_id === step)
    .flatMap((g) => g.spawns).filter((a) => a.some((x) => x.endsWith("memory-backup.py")));
  for (const step of ["backup-none", "backup-placed", "backup-skipped", "backup-disabled"]) {
    assert.deepEqual(backupArgs(step), legacyArgs(step), step);
    assert.equal(backupArgs(step).length, step === "backup-placed" ? 1 : 0, `${step} の Python の起動`);
    assert.equal(r.steps.get(step)!.spawns.filter((k) => k === "backup").length, step === "backup-placed" ? 1 : 0, step);
  }
  // 理由の文（expectations.json と replay-p03a.md の行は同じ文）
  const rows = loadExpectations();
  const doc = readFileSync(join(REPO_ROOT, "docs/superpowers/specs/2026-12-14-agent-runtime/replay-p03a.md"), "utf8");
  const must: Record<string, string[]> = {
    R091: ["memory-backup.py", "1 回起こす", "backup-age"],
    R094: ["ISAC_SKIP_BACKUP=1"],
    R097: ["memory_backup_enabled: false"],
  };
  for (const [id, words] of Object.entries(must)) {
    const row = rows.find((x) => x.id === id)!;
    for (const w of words) assert.ok(row.reason.includes(w), `${id}: ${row.reason}`);
    assert.ok(doc.includes(`| ${id} | \`${row.step}\` | * | semantic | ${row.reason} |`), `${id} の表の行`);
  }
  assert.ok(!rows.find((x) => x.id === "R094")!.reason.includes("24 時間"), "24 時間は起動の条件ではない");
  assert.ok(!rows.find((x) => x.id === "R097")!.reason.includes("ISAC_SKIP_BACKUP"), "disabled は設定の手順");
});

// ---- 分類と追加の検査 ----

test("replay-v1-classes: R006・R327 は intended、R008 は semantic、R290 は exact のまま比べ、追加の検査が通る", async () => {
  const rows = loadExpectations();
  assert.deepEqual(classOf(rows, "session-lifecycle", "prompt-1", "http"), { cls: "intended", id: "R006" });
  assert.deepEqual(classOf(rows, "failures", "find-locked", "http"), { cls: "intended", id: "R327" });
  assert.deepEqual(classOf(rows, "session-lifecycle", "find-1", "http"), { cls: "semantic", id: "R008" });
  assert.deepEqual(classOf(rows, "failures", "stop-locked", "stdout"), { cls: "exact", id: "R290" });
  // R008: ターン付き find の要求の scenes・query・session_id。その後は report-1（R011）
  const sl = await run("session-lifecycle");
  const find = sl.steps.get("find-1")!;
  const posts = find.requests.filter((q) => q.method === "POST" && q.path === "/context/replay/find");
  assert.equal(posts.length, 1);
  const legacy = loadGolden("session-lifecycle").find((g) => g.step_id === "find-1")!.http[0].body as Json;
  const b = posts[0].body as Json;
  assert.deepEqual([b.scenes, b.query, b.session_id], [legacy.scenes, legacy.query, legacy.session_id]);
  assert.equal(sl.order[sl.order.indexOf("find-1") + 1], "report-1");
  assert.equal(sl.steps.get("report-1")!.op, "report");
  // R290: 別プロセスが Stop の終わりまで排他を持ったうえで、Stop は block を返さない
  const fl = await run("failures");
  const stop = fl.steps.get("stop-locked")!;
  assert.equal(stop.stdout, "");
  assert.ok(fl.holder && fl.holder.acquiredBeforeFind && fl.holder.heldThroughStop && fl.holder.released, JSON.stringify(fl.holder));
});

test("replay-v1-intended-checked: intended の行ごとに v1 の期待値があり、理由が認める差か find-locked 以降の表を引き、R006・R327 を満たす", async () => {
  const rows = loadExpectations();
  const intended = rows.filter((e) => e.class === "intended");
  const compared = intended.filter((e) => {
    const f = comparedFields(e.scenario, e.step);
    return e.field === "*" ? f.length > 0 : f.includes(e.field);
  });
  assert.ok(compared.length > 0);
  for (const e of compared) {
    assert.ok(V1_EXPECT[e.id], `${e.id} に v1 の期待値が無い`);
    assert.ok(intendedReasonCites(e.id, e.reason), `${e.id} の理由が認める差の語句・表の行を引いていない`);
  }
  // 期待値は比べる intended の行だけに置く
  for (const id of Object.keys(V1_EXPECT)) assert.ok(compared.some((e) => e.id === id), `${id} は比べる intended の行でない`);
  // R006: v1 の POST /context の本文（query・max_tokens・session_id・record_access:false、exclude_ids の有無）
  const sl = await run("session-lifecycle");
  assert.equal(V1_EXPECT.R006(sl, "prompt-1"), null);
  const p1 = sl.steps.get("prompt-1")!.requests.filter((q) => q.method === "POST" && q.path === "/context/replay");
  assert.equal(p1.length, 1);
  const body = p1[0].body as Json;
  assert.equal(body.record_access, false);
  assert.equal(body.session_id, "s1");
  assert.equal(body.max_tokens, 2000);
  assert.equal(body.query, '設定の "優先順位" と {波括弧} を 確かめる');
  assert.ok(!("exclude_ids" in body), "legacy の prompt-1 は exclude_ids を送らない");
  // R327: find の HTTP が 0 回
  const fl = await run("failures");
  assert.equal(V1_EXPECT.R327(fl, "find-locked"), null);
  assert.deepEqual(fl.steps.get("find-locked")!.requests, []);
});

test("replay-v1-todo-kept: owner の無い 21 件の手順で、v1 の出力に合成済みの todo の行が出る。R305 は todo だけで、コマンドなし", async () => {
  const steps = noOwnerTodoSteps();
  assert.equal(steps.length, 21);
  for (const { scenario, step } of steps) {
    assert.ok(comparedFields(scenario, step).includes("stdout"), `${scenario}:${step} は比べる手順`);
    const s = (await run(scenario)).steps.get(step)!;
    assert.ok(s.stdout.split("\n").includes(TODO_LINE), `${scenario}:${step}\n${s.stdout}`);
  }
  const r305 = (await run("failures")).steps.get("unwritable-prompt")!;
  assert.ok(!r305.stdout.includes("memory --json"), r305.stdout);
  assert.ok(!/この発言の印/.test(r305.stdout), r305.stdout);
  assert.deepEqual(r305.stdout.split("\n").filter((l) => l.startsWith("- ")), [TODO_LINE]);
});

test("replay-v1-turn-flow-chain: R129 → R132 → R136 の順に find・read・report が流れ、それぞれ semantic で一致", async () => {
  const r = await run("turn-flow");
  const i = (s: string) => r.order.indexOf(s);
  assert.ok(i("find-hits") >= 0 && i("find-hits") < i("read") && i("read") < i("report-1"));
  assert.deepEqual(["find-hits", "read", "report-1"].map((s) => r.steps.get(s)!.op), ["find", "read", "report"]);
  const rows = loadExpectations();
  for (const [step, id] of [["find-hits", "R129"], ["read", "R132"], ["report-1", "R136"]] as const) {
    assert.deepEqual(classOf(rows, "turn-flow", step, "state"), { cls: "semantic", id });
    const bad = compareStep(r, step).filter((v) => !v.ok);
    assert.deepEqual(bad, [], `${step}: ${JSON.stringify(bad)}`);
  }
  // read は find が出した ID を、同じ印で読む
  const read = r.steps.get("read")!;
  const turn = r.steps.get("find-hits")!.turn;
  assert.ok(turn !== null);
  assert.deepEqual(read.requests.map((q) => `${q.method} ${q.path}?turn=${q.query.turn ?? ""}`), [`GET /memory/3f9a1c2e?turn=${turn}`]);
});

test("replay-v1-skip-usage: turn-flow-skip と R303 で send:\"skip\"、usage の起動 0 回", async () => {
  const skip = await run("turn-flow-skip");
  const s1 = skip.steps.get("stop-1")!;
  assert.deepEqual(s1.spawns, []);
  assert.deepEqual(s1.sends, { "<TURN1>": "skip" });
  assert.ok(skip.allSkipUsage, "送信を止めた設定で作った印はすべて skipUsage");
  const fl = await run("failures");
  const r303 = fl.steps.get("stop-before-unwritable")!;
  assert.deepEqual(r303.spawns, []);
  assert.equal(r303.sends["<TURN6>"], "skip");
  // 送信を止めない台本では、確定した印が送信待ちに入り、usage を 1 回起動する（ISAC_SKIP_USAGE_SEND を写していることの対照）
  const tf = await run("turn-flow");
  assert.deepEqual(tf.steps.get("stop-1")!.spawns, ["usage"]);
  assert.equal(tf.steps.get("stop-1")!.sends["<TURN1>"], "queued");
});

test("replay-v1-directives: steps[].v1 の指示を持つ手順をすべて再現した", async () => {
  const withDirective: string[] = [];
  for (const name of SCENARIO_NAMES) {
    for (const st of loadScenario(name).steps as Json[]) if (st.v1 !== undefined) withDirective.push(`${name}:${String(st.id)}`);
  }
  assert.deepEqual(withDirective.sort(), ["failures:find-locked", "prompt-kinds:status"]);
  // R112 statusCli:"source-missing": 入口と固定版を残し、status に渡すソースだけが無い。summary に切り替わらない
  const pk = await run("prompt-kinds");
  const st = pk.steps.get("status")!;
  assert.equal(st.statusOutcome, "source-missing");
  assert.equal(st.mode, "index");
  assert.equal(st.stdout, "");
  assert.deepEqual(st.requests, []);
  // 状態表示の子: グループ（PGID）と受け口が書いた PID が、終わった後に消えている
  const sc = pk.children.filter((c) => c.kind === "status");
  assert.ok(sc.some((c) => c.target === "pgid") && sc.some((c) => c.target === "pid"), JSON.stringify(pk.children));
  for (const c of sc) assert.ok(c.gone && c.id > 1, `状態表示の ${c.target} ${c.id} が残っている`);
  // R287・R290 holdSessionLockThrough:"stop-locked": find の前に別プロセスが v1 のセッションの鍵を取り、Stop の終わりまで持ち、最後に解放
  const fl = await run("failures");
  assert.ok(fl.holder, "鍵を持つ別プロセスを起動した");
  assert.deepEqual(
    [fl.holder.acquiredBeforeFind, fl.holder.heldThroughStop, fl.holder.released, fl.holder.through],
    [true, true, true, "stop-locked"],
  );
  // 鍵の保持者は止めた後に PID で消えている
  const hc = fl.children.filter((c) => c.kind === "holder");
  assert.equal(hc.length, 1, JSON.stringify(fl.children));
  assert.ok(hc[0].gone && hc[0].id > 1, `鍵の保持者 ${hc[0].id} が残っている`);
  const find = fl.steps.get("find-locked")!;
  const res = find.response as { ok: boolean; error?: { code: string; reason?: string } };
  assert.deepEqual([res.ok, res.error?.code, res.error?.reason], [false, "CONFLICT", "LOCK_TIMEOUT"]);
});

test("replay-v1-unwritable-alignment: legacy の書けない手順と、v1 の書けない場所（経路は書けて、セッションと予約に書けない）の対応", async () => {
  // legacy の files の chmod と v1 の場所の対応はこの表だけ
  const legacyOps: string[] = [];
  for (const st of loadScenario("failures").steps as Json[]) {
    for (const op of (st.files as Json[] | undefined) ?? []) if (op.op === "chmod") legacyOps.push(`${String(st.id)} ${String(op.path)} ${String(op.mode)}`);
  }
  assert.deepEqual(UNWRITABLE_MAP.map((m) => `${m.step} ${m.legacyPath} ${m.legacyMode}`), legacyOps);
  assert.deepEqual(UNWRITABLE_MAP.map((m) => [m.step, m.v1Dirs, m.v1Mode]), [
    ["unwritable-prompt", ["sessions", "principals"], 0o500],
    ["restore-writable", ["sessions", "principals"], 0o700],
  ]);
  const fl = await run("failures");
  const up = fl.steps.get("unwritable-prompt")!;
  assert.deepEqual(up.writable, { routes: true, sessions: false, principals: false });
  // 経路は書けたので発言の区切りは経路に残り、セッションの記録は変わらない
  assert.equal(up.routeChanged, true);
  assert.equal(up.sessionChanged, false);
  const rw = fl.steps.get("restore-writable")!;
  assert.deepEqual(rw.writable, { routes: true, sessions: true, principals: true });
});

/** 手順 1 つの spawns だけを替えた再生（元の再生は変えない）。 */
const withSpawns = (r: ReplayRun, step: string, spawns: string[]): ReplayRun =>
  ({ ...r, steps: new Map(r.steps).set(step, { ...r.steps.get(step)!, spawns }) });

test("replay-v1-accepted-diffs: 承認した差は R184 と R310 の spawns だけ", async () => {
  assert.deepEqual(ACCEPTED_DIFFS.map((d) => [d.scenario, d.step, d.field, d.id, d.legacy, d.v1]), [
    ["turn-flow", "prompt-5", "spawns", "R184", [], ["usage"]],
    ["failures", "unwritable-start", "spawns", "R310", [], ["usage"]],
  ]);
  assert.equal(classOf(loadExpectations(), "turn-flow", "prompt-5", "spawns").id, "R184");
  // 基準データと再生の値そのもの
  assert.deepEqual(loadGolden("turn-flow").filter((x) => x.step_id === "prompt-5").map((x) => x.spawns), [[]]);
  const r = await run("turn-flow");
  assert.deepEqual(r.steps.get("prompt-5")!.spawns, ["usage"]);
  // R184 の状態と、この手順のほかの項目は今までどおり legacy と比べる
  assert.deepEqual(compareStep(r, "prompt-5").map((v) => [v.field, v.id, v.ok, v.accepted !== undefined]).sort(), [
    ["exit", "R187", true, false], ["http", "R186", true, false], ["spawns", "R184", true, true],
    ["state", "R184", true, false], ["stdout", "R185", true, false],
  ]);
  const failures = await run("failures");
  assert.deepEqual(loadGolden("failures").filter((x) => x.step_id === "unwritable-start").map((x) => [x.name, x.spawns]), [
    ["on-session-start.sh", []],
    ["on-auto-summary.sh session-start", []],
  ]);
  assert.deepEqual(failures.steps.get("unwritable-start")!.spawns, ["usage"]);
  assert.deepEqual(compareStep(failures, "unwritable-start").map((v) => [v.field, v.id, v.ok, v.accepted !== undefined]).sort(), [
    ["spawns", "R310", true, true], ["state", "R310", true, false],
  ]);
  for (const name of SCENARIO_NAMES) {
    const x = await run(name);
    for (const step of x.order) {
      for (const v of compareStep(x, step)) {
        const approved = (name === "turn-flow" && step === "prompt-5") || (name === "failures" && step === "unwritable-start");
        assert.equal(v.accepted !== undefined, approved && v.field === "spawns", `${name}:${step}:${v.field}`);
      }
    }
  }
});

test("replay-v1-accepted-diffs-exact: 承認した値のほかは、legacy と同じ（起動なし）でも落ち、ほかの手順では usage の起動を認めない", async () => {
  const r = await run("turn-flow");
  const spawnsOf = (x: ReplayRun, step: string) => compareStep(x, step).find((v) => v.field === "spawns")!;
  for (const d of ACCEPTED_DIFFS) {
    const original = await run(d.scenario);
    checkReplayFailure(original, d.step, "要約の登録: 終了 1");
    for (const spawns of [[], ["usage", "usage"], ["backup"], ["usage-sweep"], ["backup", "usage"]]) {
      const v = spawnsOf(withSpawns(original, d.step, spawns), d.step);
      assert.equal(v.ok, false, `${d.id} v1 ${JSON.stringify(spawns)}`);
      assert.equal(v.accepted, undefined, `${d.id} v1 ${JSON.stringify(spawns)}`);
    }
    // legacy の側の値も固定する
    assert.equal(acceptedDetail(d, [], ["usage"]), "");
    for (const legacy of [["usage"], ["backup"]]) {
      assert.notEqual(acceptedDetail(d, legacy, ["usage"]), "", `${d.id} legacy ${JSON.stringify(legacy)}`);
    }
  }
  // 同じ起動の差でも、ほかの人の発言では通さない
  for (const step of ["prompt-2", "prompt-3", "prompt-4"]) {
    assert.equal(spawnsOf(r, step).ok, true, step);
    assert.equal(spawnsOf(withSpawns(r, step, ["usage"]), step).ok, false, step);
  }
});

test("replay-v1-accepted-diffs-skip: 送信の対象でない印なら、同じ prompt-5 で確定しても usage を起こさない", async () => {
  const r = await replayV1("turn-flow", (sc) => { (sc.sandbox as Json).send_enabled = false; });
  try {
    const s = r.steps.get("prompt-5")!;
    assert.ok(r.allSkipUsage);
    // 前の発言の報告は、送信する設定のときと同じく確定している
    const status = (x: ReplayRun) => Object.values(x.steps.get("prompt-5")!.state.s2.turns).map((t) => t.status).sort();
    assert.deepEqual(status(r), ["open", "reported"]);
    assert.deepEqual(status(r), status(await run("turn-flow")));
    assert.deepEqual([...new Set(Object.values(s.sends))].includes("queued"), false);
    assert.deepEqual(s.spawns, []);
  } finally {
    r.cleanup();
  }
});

test("replay-v1-summary-headline: 見出しのある記憶を summary で出すと、v1 は見出しと本文を同じ行に出し、比較は見出しと本文の両方を照らす（R114）", async () => {
  // 3A の台本の /context の行には見出しが無い（対応表は null で補う）ので、見出しを足した変種でも流す
  const HEAD = "設定の優先順位の決まり。設定を読む処理を書くときに要る";
  const r = await replayV1("prompt-kinds", (sc) => {
    const rule = (sc.stub as Json[]).find((x) => x.method === "POST" && x.path_prefix === "/context/")!;
    ((rule.body as Json).project_decisions as Json[])[0].headline = HEAD;
  });
  try {
    const s = r.steps.get("summary-1")!;
    assert.ok(s.stdout.includes(`- ${HEAD}: 設定は .isac.secrets.yaml を環境変数より優先する ⚠️要確認\n`), s.stdout);
    const v = compareStep(r, "summary-1").find((x) => x.field === "stdout")!;
    assert.equal(v.ok, true, v.detail);
    // 見出しを落とした出力は、応答の見出しと本文に合わないとして落ちる
    s.stdout = s.stdout.replace(`${HEAD}: `, "");
    const bad = compareStep(r, "summary-1").find((x) => x.field === "stdout")!;
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /見出しと本文に合わない/);
  } finally {
    r.cleanup();
  }
});
