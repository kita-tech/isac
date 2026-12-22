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
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { basename } from "node:path";
import { cpSync, readdirSync, renameSync } from "node:fs";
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
const MASK_DEFINITIONS = resolve(PKG, "..", ".claude", "hooks", "sensitive-patterns.json");
const KEY = "k-a-SYNTH";
const combo = { permissionMode: "acceptEdits", entry: "path", runtimeHash: "a".repeat(64),
  permissionDigest: "b".repeat(64), executableSha256: "c".repeat(64),
  styles: { find: "heredoc", read: "heredoc", report: "heredoc", none: "heredoc" } };
const TRIAL = { ...combo, record: { v: 1, combos: [combo] } };

// node test/measure-hook.mjs --dist <runtime/<hash>> --runs 20 --sessions 1000
if (process.argv.slice(2).some(arg => arg === "--dist" || arg.startsWith("--dist="))) {
  await distributed();
  process.exit(0);
}

if (MASK !== "test" && MASK !== "real") {
  console.error("ISAC_MEASURE_MASK は test か real");
  process.exit(2);
}
assert(Number.isSafeInteger(N) && N > 0, "回数は正の整数");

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

function lines(f) { return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== "") : []; }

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
function edit(sid, file_path) { return { session_id: sid, tool_name: "Edit", tool_input: { file_path }, permission_mode: "acceptEdits" }; }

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

// Phase 3F。配布物は書き換えず、Linux の subreaper で別グループに移った子も回収する。
// 前景の完了と、SessionStart が意図して裏で起こす巡回の完了を分ける。
function supervise(argv, input, env, deadline) {
  const supervisor = `
import ctypes,json,os,selectors,signal,subprocess,sys,time
if ctypes.CDLL(None).prctl(36,1,0,0,0): raise OSError("subreaper")

def children(pid):
    with open("/proc/%d/task/%d/children"%(pid,pid)) as f:
        return list(map(int,f.read().split()))

def inherited(pid):
    try:
        for fd in os.listdir("/proc/%d/fd"%pid):
            try:
                target=os.readlink("/proc/%d/fd/%s"%(pid,fd))
                if target in streams: return streams[target]+" fd "+fd
            except FileNotFoundError: pass
        for p in children(pid):
            match=inherited(p)
            if match: return match
    except FileNotFoundError: return False

def stop(*args):
    raise TimeoutError("supervisor interrupted")

signal.signal(signal.SIGTERM,stop)
signal.signal(signal.SIGALRM,stop)
signal.setitimer(signal.ITIMER_REAL,int(sys.argv[1])/1000+1)
try:
    selector=selectors.DefaultSelector()
    start=time.monotonic()
    child=subprocess.Popen(sys.argv[2:],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    streams={os.readlink("/proc/self/fd/%d"%fd):name for fd,name in
             [(0,"stdin"),(child.stdout.fileno(),"stdout"),(child.stderr.fileno(),"stderr")]}
    pidfd=os.pidfd_open(child.pid)
    for fd in (pidfd,child.stdout,child.stderr):
        selector.register(fd,selectors.EVENT_READ)
    out=bytearray()
    # wait と両方の EOF を独立に監視。親終了時には stdin と複製された fd も調べる。
    held=False
    while selector.get_map():
        for key,_ in selector.select():
            if key.fd==pidfd:
                code=child.wait()
                selector.unregister(pidfd)
                for p in children(os.getpid()):
                    held=inherited(p)
                    if held: break
            else:
                data=os.read(key.fd,65536)
                if not data: selector.unregister(key.fd)
                elif key.fileobj is child.stdout: out.extend(data)
    end=time.monotonic()
    signal.alarm(6)
    limit=end+5
    adopted=0
    while True:
        try: pid,status=os.waitpid(-1,os.WNOHANG)
        except ChildProcessError: break
        if pid:
            adopted+=1
            if status: raise RuntimeError("background failure")
        elif time.monotonic()>=limit: raise RuntimeError("remaining children")
        else: time.sleep(.002)
    stats=dict(ms=(end-start)*1000,allMs=(time.monotonic()-start)*1000,code=code,adopted=adopted,held=held)
    os.write(3,json.dumps(stats).encode())
    sys.stdout.buffer.write(out)
finally:
    signal.alarm(0)
    # 別グループの子も、親を回収するたびに subreaper の直下に移る。
    while True:
        for pid in children(os.getpid()):
            try: os.kill(pid,signal.SIGKILL)
            except ProcessLookupError: pass
        try: os.wait()
        except ChildProcessError: break
`;
  return new Promise((done, fail) => {
    const child = spawn("python3", ["-c", supervisor, String(deadline), ...argv], {
      env, cwd: env.CLAUDE_PROJECT_DIR, detached: true, stdio: ["pipe", "pipe", "inherit", "pipe"],
    });
    let out = "", stats = "";
    child.stdout.setEncoding("utf8").on("data", b => out += b);
    child.stdio[3].on("data", b => stats += b);
    const interrupt = () => {
      process.exitCode = 1;
      child.kill("SIGTERM");
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const timer = setTimeout(() => child.kill("SIGKILL"), deadline + 10000);
    child.on("error", fail);
    child.on("close", code => {
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      if (process.exitCode || code !== 0 || !stats) return fail(Error("監視失敗 " + code));
      done({ ...JSON.parse(stats), out });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

async function distributed() {
  const { values } = parseArgs({ options: {
    dist: { type: "string" }, runs: { type: "string", default: "20" }, sessions: { type: "string", default: "1000" },
  } });
  const runs = Number(values.runs), count = Number(values.sessions);
  assert(Number.isSafeInteger(runs) && runs > 0 && Number.isSafeInteger(count) && count > 0);
  assert.equal(process.platform, "linux", "子の監視には Linux が必要");
  assert(values.dist, "配布版の場所が必要");
  const dist = realpathSync(values.dist);
  const hash = v => createHash("sha256").update(v).digest("hex");
  const version = hash(readFileSync(join(dist, "manifest.json")));
  assert.equal(basename(dist), version);
  const home = realpathSync(mkdtempSync("/var/tmp/isac-dist-"));
  const gd = join(home, ".isac"), project = join(home, "demo"), bin = join(home, ".local/bin");
  const state = join(gd, "state/runtime"), root = join(state, "v1");
  const runtime = join(gd, "runtime"), current = join(runtime, "current");
  const put = (path, data) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
  };
  const read = path => readFileSync(path, "utf8");
  const session = ref => join(root, "sessions", ref + ".json");
  const index = sid => hash("claude-code\n" + sid);
  const route = sid => join(state, "routes", index(sid));
  const origin = hash(project);
  const pin = sid => put(route(sid), "format=1\nroute=v1\norigin=" + origin + "\nversion=" + version + "\ngeneration=initial\n");
  const env = {
    HOME: home, TMPDIR: tmpdir(), ISAC_GLOBAL_DIR: gd, ISAC_LOCAL_BIN_DIR: bin, CLAUDE_PROJECT_DIR: project,
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"), LANG: "C.UTF-8",
    GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", ISAC_SKIP_UPDATE_CHECK: "1", ISAC_SKIP_BACKUP: "1",
    ISAC_SKIP_USAGE_SEND: "1", ISAC_AUTO_SUMMARY: "0", ISAC_V1_TURN_CLI: "1", ISAC_V1_TRIAL_PROFILE: "synthetic",
  };
  const memory = { id: "m1", scope: "project", scope_id: "demo", type: "knowledge", content: "sample-body",
    headline: "sample-title", revision: 1, review_flag: null, deprecated: false, provisional: false, session_id: null, access_count: 0 };
  const context = JSON.stringify({ global_knowledge: [], team_knowledge: [], project_decisions: [],
    project_recent: [memory], my_todos: [], total_tokens: 4 });
  const requests = [];
  let bytes = 0, maxBytes = 0;
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url.split("?")[0];
    requests.push(req.method + " " + path);
    const bodies = {
      "/health": { status: "healthy", auth_required: false },
      "/me": { user_id: "demo@example.invalid", team_id: null, role: "member", is_admin: false, is_shared_admin_key: false, projects: [] },
      "/stats/demo": { project_id: "demo", stats: {}, total_memories: 1 },
      "/projects/suggest": { exact_match: true, project_id: "demo", suggestions: [] },
      "/context/demo/find": { scene: [{ id: "m1", headline: memory.headline, scenes: ["design"], review_flag: null }], extra: [] },
      "/memory/m1": memory, "/store": { id: "m2" },
    };
    res.setHeader("Content-Type", "application/json");
    if (path === "/context/demo") {
      const body = context.padEnd(bytes);
      if (!bytes) maxBytes = Math.max(maxBytes, Buffer.byteLength(body));
      res.end(body);
    } else if (Object.hasOwn(bodies, path)) res.end(JSON.stringify(bodies[path]));
    else { res.statusCode = 404; res.end("{}"); }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    env.MEMORY_SERVICE_URL = "http://127.0.0.1:" + server.address().port;
    put(join(project, ".isac.yaml"), "project_id: demo\n");
    execFileSync("bash", [join(PKG, "../bin/isac"), "install"], { env, cwd: project });
    assert.equal(read(current), version + "\n", "このソースのビルドを指定する");
    const dir = join(runtime, version);
    assert.deepEqual(readdirSync(dist).sort(), readdirSync(dir).sort());
    for (const name of readdirSync(dir)) assert(readFileSync(join(dir, name)).equals(readFileSync(join(dist, name))));
    const hook = join(dir, "hook.mjs");
    execFileSync(process.execPath, [hook, "--self-test"], { env, cwd: project });
    // 切替元だけは同じ実行ファイルの別 manifest。切替先は常に実配布版。
    const manifest = JSON.parse(read(join(dir, "manifest.json")));
    const previous = JSON.stringify({ ...manifest, inputDigest: hash("previous") }) + "\n";
    const old = join(runtime, hash(previous));
    cpSync(dir, old, { recursive: true });
    put(join(old, "manifest.json"), previous);
    execFileSync(process.execPath, [join(old, "hook.mjs"), "--self-test"], { env, cwd: project });
    const permissions = { allow: ["Bash(isac-memory-report:*)"] };
    put(join(project, ".claude/settings.json"), { permissions, hooks: { Stop: [{ hooks: [{ command: "on-stop-memory-report.sh" }] }] } });
    // 空の一時 HOME だけの合成入力。Claude は起動しない。
    put(join(home, ".claude.json"), { projects: { [project]: { hasTrustDialogAccepted: true } } });
    const transcript_path = join(home, "synthetic.jsonl");
    put(transcript_path, { version: "synthetic" });
    const exe = join(gd, "bin/isac");
    put(join(state, "trial-record.json"), { v: 1, profiles: [{
      name: "synthetic", originHash: origin, claudeVersion: "synthetic", runtimeHash: version,
      permissionDigest: hash(JSON.stringify([permissions, {}, {}])), trusted: true, interactive: false, settingSources: "project",
      managed: false, permissionMode: "acceptEdits", entry: "path", executable: { realPath: realpathSync(exe), sha256: hash(readFileSync(exe)) },
      styles: combo.styles, confirmedAt: new Date().toISOString(),
    }] });
    env.ISAC_MEMORY_API_KEY = KEY;
    const trace = join(home, "timing");
    // Node の書き込み完了・exit と探索の範囲だけを観測する。配布版の時計・返り値は変えない。
    const observer = join(home, "observer.cjs");
    put(observer, `
const fs = require("node:fs");
const { readdirSync, openSync, renameSync } = fs;
let start, scan, files = 0;
const file = require("node:path").basename(process.argv[1] || "");
let writes = 0, completed = 0, lastWrite;
if (file === "hook.mjs" || file === "turn.mjs") {
  const write = process.stdout.write;
  process.stdout.write = function(...args) {
    writes++;
    const callback = args.at(-1);
    if (typeof callback === "function") {
      args[args.length - 1] = function(...result) {
        if (!result[0]) {
          lastWrite = performance.now();
          completed++;
        }
        return Reflect.apply(callback, this, result);
      };
    }
    return Reflect.apply(write, this, args);
  };
}
if (process.env.MEASURE_SCAN) {
  fs.readdirSync = function(path, ...args) {
    if (path.endsWith("/sessions")) start = performance.now();
    return readdirSync(path, ...args);
  };
  fs.openSync = function(path, ...args) {
    const fd = openSync(path, ...args);
    if (start && !scan && String(path).includes("/sessions/")) files++;
    return fd;
  };
  fs.renameSync = function(from, to) {
    const result = renameSync(from, to);
    if (start && to.includes("/origins/")) scan = performance.now() - start;
    return result;
  };
  require("node:module").syncBuiltinESMExports();
}
process.on("exit", () => {
  const ms = performance.now();
  fs.appendFileSync(process.env.MEASURE_TRACE, JSON.stringify({
    file, arg: process.argv[2], ms, files, scan, writes, completed,
    tail: lastWrite === undefined ? null : ms - lastWrite
  }) + "\\n");
});
`);
    env.NODE_OPTIONS = "--require=" + JSON.stringify(observer);
    env.MEASURE_TRACE = trace;
    // 要約を無効にした SessionEnd は無出力。経路の検証を抜けて設定判定に達したことを確認する。
    const endCheck = join(home, "end-check");
    put(endCheck, `trap 'if [[ "$EVENT" == session-end && "$ENABLED" == 0 ]]; then echo ok > "$HOME/end-ok"; fi' EXIT\n`);
    const rows = new Map();
    const samples = (name, ms) => {
      if (!rows.has(name)) rows.set(name, []);
      rows.get(name).push(ms);
    };
    console.log(process.version, version, count);
    const script = name => ["bash", join(gd, "hooks", name + ".sh")];
    async function run(name, argv, input, node, deadline = 5000) {
      requests.length = 0;
      put(trace, "");
      const r = await supervise(argv, input, env, deadline).catch(error => {
        throw new Error(name + " 監視失敗", { cause: error });
      });
      const times = lines(trace).map(l => JSON.parse(l));
      const main = times.filter(t => node === "drain" ? t.arg === "drain" : t.file === node && t.arg !== "drain");
      console.error(name, r.ms, r.allMs, r.code, r.adopted, requests.join(","), JSON.stringify(times));
      assert(!r.held, name + " 裏の子が標準入出力を保持 " + r.held + " " + r.ms);
      assert.equal(r.code, 0, name);
      assert(r.ms <= deadline, name + " 制限超過 " + r.ms);
      assert(!requests.includes("POST /usage/report"));
      if (node) {
        assert.equal(main.length, 1, name);
        const { ms, writes, completed, tail } = main[0];
        samples(name + " Node", ms);
        assert.equal(writes, completed, name + " 書込完了の計測漏れ");
        assert.equal(writes > 0, r.out.length > 0, name + " 出力との不一致");
        if (writes) {
          assert(Number.isFinite(tail) && tail >= 0 && tail <= ms, name);
          samples(name + " 書込後", tail);
        } else {
          assert.equal(tail, null, name);
          console.error(name, "無出力");
        }
      }
      if (env.MEASURE_SCAN) {
        assert.equal(main[0].files, count);
        assert(main[0].scan < 500);
        samples(name + " 探索", main[0].scan);
      }
      if (name.includes("SessionStart")) {
        if (node && name !== "v1 SessionStart startup") assert(times.some(t => t.arg === "drain"));
        samples(name + " 回収", r.allMs);
      }
      else assert.equal(r.adopted, 0, name);
      samples(name, r.ms);
      return r.out;
    }
    let seed;
    const input = session_id => ({ session_id, permission_mode: "acceptEdits", transcript_path });
    for (const mode of ["legacy", "v1"]) {
      env.ISAC_RUNTIME = mode;
      const v1 = mode === "v1", node = v1 ? "hook.mjs" : null;
      for (let i = 0; i < runs; i++) {
        const sid = mode + i, event = input(sid);
        if (v1) {
          put(current, hash(previous) + "\n");
          put(current + ".new", version + "\n");
          renameSync(current + ".new", current);
        }
        const start = async source => {
          const out = await run(mode + " SessionStart " + source, script("on-session-start"), { ...event, source }, node);
          assert(read(route(sid)).includes("route=" + mode + "\n"));
          if (v1) assert(read(route(sid)).includes("version=" + version + "\n"));
          if (v1 && !i && source === "startup") {
            assert(existsSync(join(root, "routes", index(sid) + ".json")));
          } else assert.match(out, /Memory connected.*demo/);
        };
        await start("startup");
        const prompt = await run(mode + " UserPromptSubmit", script("on-prompt"), { ...event, prompt: "合成作業" }, node);
        assert(requests.includes("POST /context/demo"));
        const turn = prompt.match(/この発言の印: ([a-f0-9]{8})/)?.[1];
        assert(turn);
        const stop = await run(mode + " Stop", script("on-stop-memory-report"), { ...event, stop_hook_active: false }, node);
        assert.equal(JSON.parse(stop).decision, "block");
        assert(stop.includes(turn));
        if (v1) {
          const ref = prompt.match(/--session ([a-f0-9]{64})/)[1];
          seed = JSON.parse(read(session(ref)));
          const cli = [exe, "memory", "--json", "--session", ref, "--agent", "claude-code"];
          for (const op of ["find", "read"]) {
            const args = op === "find" ? { scenes: ["design"], query: "合成作業" } : { id: "m1" };
            const out = await run("v1 " + op, cli, { v: 1, op, input: { turn, ...args } }, "turn.mjs");
            assert.equal(JSON.parse(out).ok, true);
            assert(out.includes(op === "find" ? memory.headline : memory.content));
            assert(requests.includes(op === "find" ? "POST /context/demo/find" : "GET /memory/m1"));
          }
        }
        for (const source of ["resume", "compact", "clear"]) await start(source);
        await run(mode + " PostToolUse", script("post-edit"), edit(sid, join(project, "app.py")), node);
        assert(requests.includes("POST /store"));
        rmSync(join(home, "end-ok"), { force: true });
        env.BASH_ENV = endCheck;
        assert.equal(await run(mode + " SessionEnd", [...script("on-auto-summary"), "session-end"], event, null, 1500), "");
        delete env.BASH_ENV;
        assert.equal(read(join(home, "end-ok")), "ok\n");
        assert.deepEqual(requests, []);
        if (v1) assert.equal(await run("v1 SessionEnd 直接", [process.execPath, hook, "claude", "SessionEnd"], event, node, 1500), "");
      }
    }
    console.log("通常 /context 最大 bytes", maxBytes);
    for (const mode of ["summary", "index"]) {
      env.ISAC_CONTEXT_MODE = mode;
      for (bytes of [1048576, 1048577]) {
        const sid = mode + bytes;
        pin(sid);
        const out = await run("D8 " + mode + " " + bytes, script("on-prompt"), { ...input(sid), prompt: "合成作業" }, "hook.mjs");
        assert(requests.includes("POST /context/demo"));
        const shown = mode === "summary" ? out.includes(memory.content) : /この発言の印: [a-f0-9]{8}/.test(out);
        assert.equal(shown, bytes === 1048576);
      }
    }
    bytes = 0;
    env.ISAC_CONTEXT_MODE = "index";
    // 実際に発行された状態を元に、会話ごとの参照と経路、目印を整合させる。
    const sessions = join(root, "sessions"), pending = join(state, "pending/v1");
    rmSync(sessions, { recursive: true });
    rmSync(pending, { recursive: true, force: true });
    const b = seed.binding;
    const turn = seed.latest;
    const before = new Date(Date.now() - 26 * 3600000).toISOString();
    const refs = [];
    for (let i = 0; i < count; i++) {
      const sid = "seed" + i, ref = hash(JSON.stringify([b.url, b.principal, b.projectId, b.agent, sid]));
      refs.push(ref);
      pin(sid);
      put(route(sid), read(route(sid)) + "ref=" + ref + "\n");
      put(join(state, "refs", ref), "index=" + index(sid) + "\n");
    }
    const cache = join(root, "cache");
    const identity = join(cache, readdirSync(cache).find(n => n.startsWith("identity-")));
    for (let i = 0; i < runs; i++) {
      for (const cold of [true, false]) {
        for (const [j, ref] of refs.entries()) {
          const id = j.toString(16).padStart(8, "0");
          const record = { ...seed.turns[turn], turn: id, createdAt: before, updatedAt: before };
          put(session(ref), { ...seed, httpSessionId: "seed" + j, sessionRef: ref, latest: id, turns: { [id]: record } });
          put(join(pending, ref), "version=" + version + "\nupdated=" + Math.floor(Date.now()/1000) + "\nunsent=0\nopen=1\n");
        }
        const label = cold ? "キャッシュなし" : "キャッシュあり";
        const pages = () => execFileSync("python3", ["-c", `
import ctypes,mmap,os,sys,time
libc=ctypes.CDLL(None)
for directory in sys.argv[2:]:
    for name in os.listdir(directory):
        with open(os.path.join(directory,name),"rb") as f:
            cold=sys.argv[1]=="cold"
            if cold: os.fsync(f.fileno())
            else: f.read()
            with mmap.mmap(f.fileno(),0,access=mmap.ACCESS_COPY) as m:
                vec=(ctypes.c_ubyte*((len(m)+mmap.PAGESIZE-1)//mmap.PAGESIZE))()
                for attempt in range(10):
                    if cold: os.posix_fadvise(f.fileno(),0,0,os.POSIX_FADV_DONTNEED)
                    if libc.mincore(ctypes.c_void_p(ctypes.addressof(ctypes.c_char.from_buffer(m))),len(m),vec): raise OSError("mincore")
                    if all(bool(v&1)!=cold for v in vec): break
                    time.sleep(.002)
                else: raise RuntimeError("page cache")
`, cold ? "cold" : "warm", sessions, pending], { env });
        const sid = "scan" + cold + i;
        pin(sid);
        if (cold) {
          rmSync(identity);
          rmSync(join(root, "lock-support.json"));
        }
        pages();
        env.MEASURE_SCAN = "1";
        const out = await run("発言 " + label, script("on-prompt"), { ...input(sid), prompt: "合成作業" }, "hook.mjs");
        delete env.MEASURE_SCAN;
        assert.equal(requests.includes("GET /me"), cold);
        assert.match(out, /この発言の印: [a-f0-9]{8}/);
        const ref = out.match(/--session ([a-f0-9]{64})/)[1];
        rmSync(session(ref));
        rmSync(join(pending, ref));
        assert.equal(readdirSync(sessions).length, count);
        assert.equal(readdirSync(pending).length, count);
        const identityData = read(identity);
        if (cold) rmSync(identity);
        pages();
        await run("巡回 " + label, [process.execPath, hook, "drain", "--sweep-only"], {}, "drain", 60000);
        assert.deepEqual(requests, []);
        for (const ref of refs) {
          const s = JSON.parse(read(session(ref)));
          assert.equal(Object.values(s.turns)[0].status, "interrupted");
        }
        if (cold) put(identity, identityData);
      }
    }
    console.log("| 場面 | 回数 | p50 | p95 | 最大 | 残存子 |");
    console.log("|---|---:|---:|---:|---:|---:|");
    for (const [name, xs] of rows) {
      xs.sort((a,b) => a-b);
      const p = q => xs[Math.ceil(q*xs.length)-1].toFixed(2);
      console.log("| " + [name, xs.length, p(.5), p(.95), p(1), 0].join(" | ") + " |");
    }
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
