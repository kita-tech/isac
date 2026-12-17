// Hook の試験用の入口（test/fixtures/hook-test-main.ts）を本物の別プロセスで繰り返し起動して時間を測る（Phase 3C Task 13 の Step 5）。
// npm test には入れない。使い方（packages/ から。Node 24 以上）:
//   ISAC_MEASURE_MASK=test|real node test/measure-hook.mjs [回数（既定 20）] [経路の絞り込み]
// マスクの種類は ISAC_MEASURE_MASK（既定 real）。real は .claude/hooks/sensitive-patterns.json を読む本物のマスク、
// test は試験用（SYNTH-SECRET-[0-9a-f]{8} → [MASKED:test]）。期待値を持つ経路は、1 回でも違えば表の後に終了 1。
// 経路ごとに 1 回の予備の後に N 回流し、起動から子の終了まで（親の時計。Hook の子＝判定の保持者・git・状態表示は Hook が
// 終了までに回収する）の中央値・最大値、子の中の「プロセスの開始から run の入口まで」、経路別の HTTP の数、子の数、終了値を出す。
// 初回（新しい一時の世界。本人のキャッシュなし）と継続（同じ世界の続き）を分ける。「子の数」は 1 回あたりに入口が起動した
// 判定の保持者・git と、状態表示の受け口の先頭の数。閉じたポートへの接続（拒否）はスタブに届かないので HTTP の数に入らない。
// 接続先はループバックのスタブ（test/fixtures/stub-server.ts）、HOME・ISAC_GLOBAL_DIR は一時ディレクトリ。
// 実際の発言は使わない（合成の文だけ）。
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(PKG, "test", "fixtures");
const N = Number(process.argv[2] ?? 20);
const ONLY = process.argv[3] ?? null;
const MASK = process.env.ISAC_MEASURE_MASK || "real";
if (MASK !== "test" && MASK !== "real") {
  console.error("ISAC_MEASURE_MASK は test か real");
  process.exit(2);
}
const MASK_DEFINITIONS = resolve(PKG, "..", ".claude", "hooks", "sensitive-patterns.json");
const KEY = "k-a-SYNTH";
const combo = { permissionMode: "acceptEdits", entry: "path", runtimeHash: "a".repeat(64),
  permissionDigest: "b".repeat(64), executableSha256: "c".repeat(64),
  styles: { find: "heredoc", read: "heredoc", report: "heredoc", none: "heredoc" } };
const TRIAL = { ...combo, record: { v: 1, combos: [combo] } };

// 入口とスタブを esbuild で束ねる（build.mjs の生成物は増やさない）
const BUNDLE = mkdtempSync(join(tmpdir(), "isac-measure-bundle-"));
const ESBUILD = join(PKG, "node_modules", ".bin", "esbuild");
const bundle = (src, out) => execFileSync(ESBUILD, [
  join(FIX, src), "--bundle", "--platform=node", "--format=esm", `--outfile=${join(BUNDLE, out)}`, "--log-level=warning",
], { stdio: ["ignore", "ignore", "inherit"] });
bundle("hook-test-main.ts", "hook-test-main.mjs");
bundle("stub-server.ts", "stub-server.mjs");
const ENTRY = join(BUNDLE, "hook-test-main.mjs");
const { startStubServer } = await import(pathToFileURL(join(BUNDLE, "stub-server.mjs")).href);

const cleanups = [];
process.on("exit", () => { for (const f of cleanups.reverse()) { try { f(); } catch { /* 片付けの失敗は無視 */ } } });

/** 一時の世界（本人のキャッシュなし・判定のキャッシュあり）。 */
async function world({ mode = "index", lockCache = true, statusFile = null, keyless = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-measure-")));
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
  const locks = join(gd, "state", "runtime", "v1", "locks");
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  for (let p = locks; p.length > gd.length - 1; p = dirname(p)) chmodSync(p, 0o700);
  if (lockCache) {
    writeFileSync(join(dirname(locks), "lock-support.json"), JSON.stringify({
      realpath: realpathSync(locks), dev: statSync(locks).dev, ok: true, at: new Date().toISOString(),
    }), { mode: 0o600 });
  }
  const server = await startStubServer({
    keys: { [KEY]: { userId: "u1", teamId: "t1", shared: false } },
    layers: { project_recent: [{ id: "m1", content: "BODY-m1-SYNTH", headline: "H-m1" }] },
  });
  const config = {
    holder: join(FIX, "lock-holder.mjs"), statusFile, trial: TRIAL, stopRegistered: true, entryPresent: true,
    entry: { kind: "path" },
    pidFile: join(dir, "child-pids"), timesFile: join(dir, "times"), spawnedFile: null, diagFile: null,
    maskDefinitions: MASK === "real" ? MASK_DEFINITIONS : null,
  };
  writeFileSync(join(dir, "hook-test.json"), JSON.stringify(config));
  const env = {
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: mode, ISAC_V1_TURN_CLI: "1",
    PATH: process.env.PATH, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1",
    MEMORY_SERVICE_URL: server.url, ISAC_HOOK_TEST_CONFIG: join(dir, "hook-test.json"),
  };
  if (!keyless) env.ISAC_MEMORY_API_KEY = KEY;
  const w = { dir, env, server, config, seq: 0 };
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  w.close = async () => { await server.stop().catch(() => undefined); };
  return w;
}

const lines = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== "") : []);

/** 1 回起動する。起動から exit・標準出力と標準エラーの close まで（親の時計）。 */
function runOnce(w, event, input) {
  rmSync(w.config.timesFile, { force: true });
  const req0 = w.server.requests.length;
  const kids0 = lines(w.config.pidFile).length + lines(join(w.env.HOME, "pids")).filter((l) => l.startsWith("leader ")).length;
  return new Promise((resolveRun, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [ENTRY, "claude", event], { env: w.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    let code = null;
    let closed = 0;
    let exited = false;
    const hard = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* 無い */ } }, 20_000);
    const done = () => {
      if (!exited || closed < 2) return;
      clearTimeout(hard);
      const ms = performance.now() - t0;
      let times = null;
      try { times = JSON.parse(readFileSync(w.config.timesFile, "utf8")); } catch { /* 無い */ }
      let leftover = false;
      // Hook のグループ（判定の保持者・git を含む）と、状態表示の受け口が書いた PGID のどれかが残っていれば数える
      const groups = [child.pid, ...lines(join(w.env.HOME, "pids")).map((l) => Number(l.split(" ")[2])).filter((g) => g > 1)];
      for (const g of groups) { try { process.kill(-g, 0); leftover = true; } catch { /* ESRCH: 残っていない */ } }
      const http = {};
      for (const q of w.server.requests.slice(req0)) http[`${q.method} ${q.path}`] = (http[`${q.method} ${q.path}`] ?? 0) + 1;
      resolveRun({ ms, code, out, times, http, kids: lines(w.config.pidFile).length + lines(join(w.env.HOME, "pids")).filter((l) => l.startsWith("leader ")).length - kids0, leftover });
    };
    child.stdout.on("data", (b) => { out += String(b); });
    child.stdout.on("close", () => { closed++; done(); });
    child.stderr.on("close", () => { closed++; done(); });
    child.on("exit", (c) => { exited = true; code = c; done(); });
    child.on("error", reject);
    child.stdin.on("error", () => { /* 読まずに終わった */ });
    child.stdin.end(JSON.stringify(input));
  });
}

const ups = (sid, prompt) => ({ session_id: sid, prompt, permission_mode: "acceptEdits" });
const edit = (sid, file_path) => ({ session_id: sid, tool_name: "Edit", tool_input: { file_path }, permission_mode: "acceptEdits" });

// 3E の長い入力（合成）。20,000 文字の日本語と、900,000 バイトの 2 種類
const LONG_JA = "これは性能の計測のための合成の日本語の文です。".repeat(1000).slice(0, 20_000);
const fill = (unit, bytes) => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
// どのパターンにも残りが出ない入力（a の連続・eyJ の始まり・END の無い BEGIN の行）
const NO_RESIDUE = fill(`${"a".repeat(200)} eyJ${"a".repeat(60)}\n-----BEGIN PRIVATE KEY-----\n`, 900_000);
// 本物のマスクでは残りの検査の予算を使い切り、送らない
const PASSWORDS = fill("password=", 900_000);

/** 長い入力などの経路。継続の世界で、通常の発言を 1 回流して本人のキャッシュを作ってから測る。 */
const masked = (name, sid, run, expect) => ({
  name, fresh: false, expect,
  prepare: async (w) => { await runOnce(w, "UserPromptSubmit", ups(sid, "キャッシュを作る")); },
  run,
});
const SENT = { context: 1, store: 0, guided: true };

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/**
 * 経路の定義。first は毎回新しい世界（初回）、cont は同じ世界の続き（継続）。
 * prepare(w) は計測の前の準備（予備に含めない）、run(w, i) は 1 回分。
 */
const ROUTES = [
  { name: "通常（初回: /me + POST）", fresh: true, run: (w) => runOnce(w, "UserPromptSubmit", ups("s-first", "作業 SYNTH-SECRET-0123abcd")) },
  { name: "通常（継続: POST だけ）", fresh: false, run: (w, i) => runOnce(w, "UserPromptSubmit", ups("s-cont", `作業の続き ${i}`)) },
  {
    name: "既出あり（summary 継続: exclude_ids あり）", fresh: false, mode: "summary",
    prepare: async (w) => { await runOnce(w, "UserPromptSubmit", ups("s-seen", "最初")); },
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-seen", "続き")),
    check: (w) => { const b = w.server.requests.at(-1)?.body; return Array.isArray(b?.exclude_ids) && b.exclude_ids.includes("m1"); },
  },
  { name: "通知（HTTP 0）", fresh: false, run: (w) => runOnce(w, "UserPromptSubmit", ups("s-note", "<task-notification>done")) },
  {
    name: "遅延（初回: /context が 10 秒）", fresh: true, server: "context-slow",
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-slow", "作業")),
  },
  {
    name: "遅延（継続: /context が 10 秒）", fresh: false,
    prepare: async (w) => { await runOnce(w, "UserPromptSubmit", ups("s-slow-c", "キャッシュを作る")); w.server.setMode("context-slow"); },
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-slow-c", "作業")),
  },
  {
    name: "オフライン（初回: 閉じたポート）", fresh: true, stopped: true,
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-off", "作業")),
  },
  {
    name: "オフライン（継続: 通信失敗のキャッシュ）", fresh: false, stopped: true,
    prepare: async (w) => { await runOnce(w, "UserPromptSubmit", ups("s-off-c", "記録を作る")); },
    // 30 秒の記録が切れないうちに測る（20 回 × 数十 ms）
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-off-c", "作業")),
  },
  {
    name: "状態表示（継続: isac status。受け口 ok.sh）", fresh: false, statusFile: join(FIX, "status", "ok.sh"),
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-status", "isac status")),
  },
  {
    name: "状態表示（継続: 出力を開いた孫が TERM を無視。期限まで）", fresh: false, statusFile: join(FIX, "status", "open-grandchild.sh"),
    run: (w) => runOnce(w, "UserPromptSubmit", ups("s-status-g", "isac status")),
  },
  { name: "鍵なし（継続: git config user.email を子で読む）", fresh: false, keyless: true, run: (w) => runOnce(w, "UserPromptSubmit", ups("s-git", "作業")) },
  { name: "判定あり（初回: 判定のキャッシュなし）", fresh: true, lockCache: false, run: (w) => runOnce(w, "UserPromptSubmit", ups("s-probe", "作業")) },
  masked("長い発言（継続: 20,000 文字の日本語）", "s-ja", (w) => runOnce(w, "UserPromptSubmit", ups("s-ja", LONG_JA)), { test: SENT, real: SENT }),
  masked(
    "長い入力（継続: 900,000 バイト・残りなし）", "s-big", (w) => runOnce(w, "UserPromptSubmit", ups("s-big", NO_RESIDUE)),
    { test: SENT, real: SENT },
  ),
  masked(
    "長い入力（継続: 900,000 バイトの password=）", "s-pw", (w) => runOnce(w, "UserPromptSubmit", ups("s-pw", PASSWORDS)),
    { test: SENT, real: { context: 0, store: 0, guided: false } },
  ),
  masked(
    "編集の記録（継続: PostToolUse）", "s-edit", (w) => runOnce(w, "PostToolUse", edit("s-edit", "/synthetic/proj/src/app.py")),
    { test: { context: 0, store: 1, guided: false }, real: { context: 0, store: 1, guided: false } },
  ),
];

async function measure(route) {
  const results = [];
  let shared = null;
  const make = async () => {
    const w = await world({
      mode: route.mode ?? "index", lockCache: route.lockCache ?? true, statusFile: route.statusFile ?? null, keyless: route.keyless ?? false,
    });
    if (route.server) w.server.setMode(route.server);
    if (route.stopped) await w.server.stop();
    return w;
  };
  for (let i = 0; i <= N; i++) {
    let w;
    if (route.fresh) w = await make();
    else {
      if (shared === null) { shared = await make(); if (route.prepare) await route.prepare(shared); }
      w = shared;
    }
    const r = await route.run(w, i);
    if (route.check && !route.check(w)) throw new Error(`${route.name}: 前提が崩れた`);
    if (i > 0) results.push(r);   // 1 回目は予備
    if (route.fresh) await w.close();
  }
  if (shared) await shared.close();
  const ms = results.map((r) => r.ms);
  const pre = results.map((r) => r.times?.preRunMs ?? NaN);
  const http = {};
  for (const r of results) for (const [k, v] of Object.entries(r.http)) http[k] = (http[k] ?? 0) + v;
  const httpPer = Object.entries(http).map(([k, v]) => `${k}×${(v / results.length).toFixed(2).replace(/\.00$/, "")}`).join(", ") || "0";
  const kids = [...new Set(results.map((r) => r.kids))].join("/");
  const codes = [...new Set(results.map((r) => r.code))].join("/");
  const isGuided = (r) => /この発言の印: [0-9a-f]{8}|## 関連する記憶|ISAC status/.test(r.out);
  const guided = results.filter(isGuided).length;
  const want = route.expect?.[MASK];
  const unexpected = [];
  if (want) {
    results.forEach((r, i) => {
      const got = { context: r.http["POST /context/demo"] ?? 0, store: r.http["POST /store"] ?? 0, guided: isGuided(r) };
      if (got.context !== want.context || got.store !== want.store || got.guided !== want.guided) {
        unexpected.push(`${route.name} ${i + 1} 回目: 期待 ${JSON.stringify(want)} 実際 ${JSON.stringify(got)}`);
      }
    });
  }
  const leftovers = results.filter((r) => r.leftover).length;
  return {
    name: route.name, n: results.length, median: median(ms), max: Math.max(...ms), preMedian: median(pre), preMax: Math.max(...pre),
    httpPer, kids, codes, guided, leftovers, unexpected,
  };
}

console.log(`Node ${process.version}・${N} 回（各経路の前に予備 1 回）・マスクは ${MASK}（${MASK === "real" ? "本物" : "試験用 [MASKED:test]"}）`);
console.log("| 経路 | n | 中央値 ms | 最大 ms | 開始→run 入口 中央値/最大 ms | 1 回あたりの HTTP | 子の数 | 終了値 | 案内あり | 残ったグループ |");
console.log("|---|---|---|---|---|---|---|---|---|---|");
const unexpected = [];
for (const route of ROUTES.filter((r) => ONLY === null || r.name.includes(ONLY))) {
  const s = await measure(route);
  unexpected.push(...s.unexpected);
  console.log(`| ${s.name} | ${s.n} | ${s.median.toFixed(0)} | ${s.max.toFixed(0)} | ${s.preMedian.toFixed(0)}/${s.preMax.toFixed(0)} | ${s.httpPer} | ${s.kids} | ${s.codes} | ${s.guided}/${s.n} | ${s.leftovers} |`);
}
rmSync(BUNDLE, { recursive: true, force: true });
if (unexpected.length > 0) {
  console.error(unexpected.join("\n"));
  process.exitCode = 1;
}
