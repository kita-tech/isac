// Phase 3E: 本物のマスク（runtime/src/mask.ts）を入れた全送信経路の漏れ・失敗の試験（Task 3・4）。
// HookIo は fixtures/hook-test-io.ts の createTestHookIo で作り、maskDefinitions にリポジトリの定義を渡す。
// 通信は偽の Memory Service（fixtures/memory-stub.ts）だけで、入力は合成の値だけを使う。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { runHook, type HookIo } from "../adapters/claude/src/hook";
import type { ClaudeHookName } from "../adapters/claude/src/input";
import { compatUrl } from "../adapters/claude/src/context";
import { lockSupportFile } from "../adapters/claude/src/probe";
import type { TrialRecord } from "../adapters/claude/src/trial";
import { createMask, maskDetailed, parsePatterns } from "../runtime/src/mask";
import { sessionRef } from "../runtime/src/turn/ids";
import type { SessionState } from "../runtime/src/turn/model";
import { statePaths, type StatePaths } from "../runtime/src/turn/store";
import { runTurnCli, type TurnCliResult } from "../cli/src/turn";
import type { V1Response } from "../runtime/src/types";
import { acceptUsage, runSpawnedDrain } from "./fixtures/drain-child";
import { createTestHookIo, type HookTestConfig } from "./fixtures/hook-test-io";
import { OVERLAP_CASES, PATH_SAMPLES, SAMPLES } from "./fixtures/mask-corpus";
import { json, memoryStub, type StubAction, type StubRequest, type StubRow } from "./fixtures/memory-stub";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFS = resolve(PKG, "..", ".claude", "hooks", "sensitive-patterns.json");
const T0 = Date.parse("2026-12-17T00:00:00Z");
const URL_ = "http://stub.test";
const KEY = "k-mask-SYNTH";
const SID = "sess-mask-1";
const AGENT = "claude-code";
const TRIAL: TrialRecord = { v: 1, combos: [{ permissionMode: "acceptEdits", style: "heredoc", entry: "path" }] };
const TURN_RE = /この発言の印: ([0-9a-f]{8})/;
const FIND_PATH = "/context/demo/find";

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

type Seen = { requests: StubRequest[]; diags: string[]; outputs: string[]; dirs: string[] };

/** ディレクトリ以下の全ファイルの中身。 */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(readFileSync(p, "utf8"));
  }
  return out;
}

const decoded = (u: string): string => { try { return decodeURIComponent(u); } catch { return u; } };

/** 各値のすべての 8 文字の断片（8 文字未満なら全体）が、要求・診断・出力・状態のどこにも無い。失敗の文に値を出さない。 */
function assertNoLeak(secrets: string[], seen: Seen): void {
  const texts: Array<[string, string]> = [];
  for (const q of seen.requests) {
    texts.push(["本文", typeof q.body === "string" ? q.body : JSON.stringify(q.body)]);
    texts.push(["URL", q.url], ["URL（復号後）", decoded(q.url)]);
    texts.push(["ヘッダー", JSON.stringify(q.headers)]);
  }
  for (const d of seen.diags) texts.push(["診断", d]);
  for (const o of seen.outputs) texts.push(["出力", o]);
  for (const d of seen.dirs) for (const f of filesUnder(d)) texts.push(["状態のファイル", f]);
  secrets.forEach((x, k) => {
    for (let i = 0; i <= Math.max(0, x.length - 8); i++) {
      const frag = x.slice(i, i + 8);
      for (const [where, t] of texts) assert.ok(!t.includes(frag), `秘密値 ${k} の断片が${where}に出た`);
    }
  });
}

type World = {
  dir: string; gd: string; home: string; origin: string; paths: StatePaths; env: NodeJS.ProcessEnv;
  stub: ReturnType<typeof memoryStub>;
  on: ((req: StubRequest) => StubAction | undefined) | null;
  t: number;
  skew: number;
  maskDefinitions: string;
  /** createTestHookIo の mask を包む（期限の時計を進める試験） */
  wrap: ((mask: (s: string) => Promise<string>) => (s: string) => Promise<string>) | null;
  seen: Seen;
  spawned: string[];
  clock(): number;
  run(name: ClaudeHookName, input: unknown): Promise<string>;
  cli(req: unknown, o?: { clock?: () => number; mask?: (s: string) => Promise<string> }): Promise<TurnCliResult & { res: V1Response }>;
};

function world(o: { mode?: "index" | "summary"; defs?: string } = {}): World {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "isac-mask-hook-")));
  dirs.push(dir);
  const home = join(dir, "home");
  const gd = join(dir, "global");
  const origin = join(dir, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  writeFileSync(join(origin, ".isac.yaml"), "project_id: demo\n");
  const paths = statePaths(gd);
  mkdirSync(paths.locks, { recursive: true, mode: 0o700 });
  writeFileSync(lockSupportFile(paths), JSON.stringify({
    realpath: realpathSync(paths.locks), dev: statSync(paths.locks).dev, ok: true, at: new Date(T0).toISOString(),
  }), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {
    HOME: home, ISAC_GLOBAL_DIR: gd, CLAUDE_PROJECT_DIR: origin, ISAC_CONTEXT_MODE: o.mode ?? "index", ISAC_V1_TURN_CLI: "1",
    MEMORY_SERVICE_URL: URL_, ISAC_MEMORY_API_KEY: KEY, ISAC_AUTO_SUMMARY: "0", PATH: process.env.PATH,
  };
  const layers = { project_recent: [{ id: "m1", content: "BODY-m1", headline: "H-m1" } as StubRow] };
  let n = 0;
  const w: World = {
    dir, gd, home, origin, paths, env, on: null, t: T0, skew: 0, maskDefinitions: o.defs ?? DEFS, wrap: null, spawned: [],
    seen: { requests: [], diags: [], outputs: [], dirs: [gd, home] },
    stub: undefined as unknown as World["stub"],
    clock: () => Date.now() + w.skew,
    async run(name, input) {
      const config: HookTestConfig = {
        holder: join(PKG, "test", "fixtures", "lock-holder.mjs"), statusFile: null, trial: TRIAL, stopRegistered: true,
        entryPresent: true, style: "heredoc", entry: { kind: "path" }, pidFile: null, timesFile: null, spawnedFile: null,
        diagFile: null, maskDefinitions: w.maskDefinitions,
      };
      const base = createTestHookIo({ config, env: w.env, stdin: JSON.stringify(input), clock: w.clock });
      const io: HookIo = {
        ...base, now: () => w.t, fetch: w.stub.fetch, mask: w.wrap ? w.wrap(base.mask!) : base.mask,
        random8: () => (0xa0000000 + ++n).toString(16),
        gitEmail: async () => null, probe: async () => ({ ok: true }),
        spawnBackground: (kind) => { w.spawned.push(kind); },
        diag: (d) => { w.seen.diags.push(`${d.op} ${d.reason}`); },
      };
      const r = await runHook(name, io);
      assert.equal(r.exitCode, 0);
      // 本物の入口は標準出力に書けた後に呼ぶ（見せた印が付き、送信の対象になる）
      await r.afterWrite?.();
      w.seen.outputs.push(r.stdout);
      return r.stdout;
    },
    async cli(req, c = {}) {
      const real = createMask(w.maskDefinitions);
      const r = await runTurnCli(["--json", "--session", ref(), "--agent", AGENT], {
        stdin: Readable.from([Buffer.from(JSON.stringify(req), "utf8")]), env: w.env, cwd: w.origin,
        mask: c.mask ?? real, fetch: w.stub.fetch, now: () => w.t, ...(c.clock ? { clock: c.clock } : {}),
      });
      w.seen.outputs.push(r.stdout, r.stderr);
      return { ...r, res: JSON.parse(r.stdout) as V1Response };
    },
  };
  w.stub = memoryStub({
    keys: { [KEY]: { userId: "u1", teamId: "t1", shared: false } }, layers,
    on: (req) => w.on?.(req),
  });
  w.seen.requests = w.stub.requests;
  return w;
}

const ref = (): string => sessionRef({ url: URL_, principal: "user:u1", projectId: "demo", agent: AGENT, sessionId: SID });
const ups = (prompt: string) => ({ session_id: SID, prompt, permission_mode: "acceptEdits" });
const stopIn = () => ({ session_id: SID, stop_hook_active: false, permission_mode: "acceptEdits" });
const edit = (file_path: string) => ({
  session_id: SID, tool_name: "Edit", tool_input: { file_path }, permission_mode: "acceptEdits",
});
const contextReqs = (w: World) => w.stub.requests.filter((q) => q.path === "/context/demo");
const posts = (w: World) => contextReqs(w).filter((q) => q.method === "POST");
const gets = (w: World) => contextReqs(w).filter((q) => q.method === "GET");
const finds = (w: World) => w.stub.requests.filter((q) => q.path === FIND_PATH);
const stores = (w: World) => w.stub.requests.filter((q) => q.path === "/store");
const queryOf = (q: StubRequest): string =>
  q.method === "GET" ? new URL(q.url).searchParams.get("query")! : (q.body as { query: string }).query;
const sessionOf = (w: World): SessionState | null => {
  const f = join(w.paths.sessions, `${ref()}.json`);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as SessionState) : null;
};
const turnOf = (out: string): string => {
  const t = TURN_RE.exec(out)?.[1];
  assert.ok(t, `印が出る: ${out}`);
  return t!;
};
const post405 = (w: World) => (q: StubRequest): StubAction | undefined =>
  q.method === "POST" && q.path === "/context/demo" ? json({ detail: "Method Not Allowed" }, 405) : undefined;
/** 発言に混ぜる試料。断片の検査の相手は secret。 */
const PROMPT_SAMPLES = SAMPLES;
const PROMPT = `作業の相談\n${PROMPT_SAMPLES.map((x) => x.match).join("\n")}\n以上`;
const SECRETS = PROMPT_SAMPLES.map((x) => x.secret);
const find = (turn: string, query: string) => ({ v: 1, op: "find", input: { scenes: ["design"], query, turn } });
const report = (turn: string) => ({ v: 1, op: "report", input: { turn, use: ["m1"], skip: [], unread: "rest" } });
function findOne(w: World): void {
  const prev = w.on;
  w.on = (q) => (q.path === FIND_PATH
    ? json({ scene: [{ id: "m1", headline: "H-m1", review_flag: null, scenes: ["design"] }], extra: [] })
    : prev?.(q));
}

// ---- Task 3: 発言・検索語の全経路 ----

test("index-post-masked / summary-post-masked: POST の query はマスク済みで、秘密値の断片がどこにも無い", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    await w.run("UserPromptSubmit", ups(PROMPT));
    assert.equal(posts(w).length, 1, mode);
    assert.ok(queryOf(posts(w)[0]).includes("[MASKED:password]"), mode);
    assertNoLeak(SECRETS, w.seen);
  }
});

test("summary-405-get-masked: 互換 GET は 1 回で、query は POST と同じ", async () => {
  const w = world({ mode: "summary" });
  w.on = post405(w);
  await w.run("UserPromptSubmit", ups(PROMPT));
  assert.equal(gets(w).length, 1);
  assert.equal(queryOf(gets(w)[0]), queryOf(posts(w)[0]));
  assert.ok(queryOf(gets(w)[0]).includes("[MASKED:password]"));
  assertNoLeak(SECRETS, w.seen);
});

test("get-never-on-failure: POST の失敗・/me の 401 では互換 GET を送らない", async () => {
  const failures: Array<[string, (q: StubRequest) => StubAction | undefined]> = [
    ...[401, 403, 404, 500].map((s) => [String(s), (q: StubRequest) =>
      q.method === "POST" && q.path === "/context/demo" ? json({ detail: "x" }, s) : undefined] as [string, (q: StubRequest) => StubAction | undefined]),
    ["timeout", (q) => (q.method === "POST" && q.path === "/context/demo" ? { kind: "hang" } : undefined)],
    ["me-401", (q) => (q.path === "/me" ? json({ detail: "x" }, 401) : undefined)],
  ];
  for (const [name, on] of failures) {
    const w = world({ mode: "summary" });
    w.on = on;
    await w.run("UserPromptSubmit", ups(PROMPT));
    assert.equal(posts(w).length, name === "me-401" ? 0 : 1, name);
    assert.equal(gets(w).length, 0, name);
    assertNoLeak(SECRETS, w.seen);
  }
});

test("overlap-no-send: 一部が残る入力は /context も find も送らず、印も案内も出さない", async () => {
  for (const c of OVERLAP_CASES) {
    const secrets = c.targets;
    for (const mode of ["index", "summary"] as const) {
      const w = world({ mode });
      if (mode === "summary") w.on = post405(w);
      assert.equal(await w.run("UserPromptSubmit", ups(c.text)), "", `${c.id} ${mode}`);
      assert.equal(contextReqs(w).length, 0, `${c.id} ${mode}`);
      assert.deepEqual(Object.keys(sessionOf(w)?.turns ?? {}), [], `${c.id} ${mode}`);
      assert.equal(await w.run("Stop", stopIn()), "", `${c.id} ${mode}`);
      assertNoLeak(secrets, w.seen);
    }
    const w = world();
    const turn = turnOf(await w.run("UserPromptSubmit", ups("作業")));
    const r = await w.cli(find(turn, c.text));
    assert.equal(finds(w).length, 0, c.id);
    assert.equal(r.res.ok, false, c.id);
    assert.equal((r.res as Extract<V1Response, { ok: false }>).error.code, "FILTER_FAILED", c.id);
    assert.equal(r.exitCode, 5, c.id);
    assertNoLeak(secrets, w.seen);
  }
});

test("mask-fail-closed-hook: 定義が無ければ /context を送らず、印・停止なし。診断は MASK_FAILED", async () => {
  for (const mode of ["index", "summary"] as const) {
    const w = world({ mode });
    // 前の発言で印を出しておく（index）。定義が無くなった後の発言は、前の印を Stop の対象に残さない
    await w.run("UserPromptSubmit", ups("前の作業"));
    const turnsBefore = Object.keys(sessionOf(w)?.turns ?? {});
    const n = contextReqs(w).length;
    w.maskDefinitions = join(w.dir, "no-definitions.json");
    assert.equal(await w.run("UserPromptSubmit", ups(PROMPT)), "", mode);
    assert.equal(contextReqs(w).length, n, mode);
    assert.deepEqual(Object.keys(sessionOf(w)?.turns ?? {}), turnsBefore, mode);
    assert.equal(await w.run("Stop", stopIn()), "", mode);
    assert.equal(w.seen.diags.filter((d) => d === "user_message MASK_FAILED").length, 1, mode);
    assertNoLeak(SECRETS, w.seen);
  }
});

/** 結果を返す前に期限の時計を 60 秒進めるマスク。 */
function skewAfter(w: World, mask: (s: string) => Promise<string>): (s: string) => Promise<string> {
  return async (s) => {
    const r = await mask(s);
    w.skew += 60_000;
    return r;
  };
}

test("ts-deadline-after-mask: マスクの後に期限を過ぎていれば何も送らない（対照は送る）", async () => {
  for (const mode of ["index", "summary"] as const) {
    for (const expired of [false, true]) {
      const w = world({ mode });
      await w.run("UserPromptSubmit", ups("最初の作業"));
      const turns = Object.keys(sessionOf(w)?.turns ?? {});
      const n = contextReqs(w).length;
      if (expired) w.wrap = (m) => skewAfter(w, m);
      const out = await w.run("UserPromptSubmit", ups("次の作業"));
      assert.equal(contextReqs(w).length - n, expired ? 0 : 1, `${mode} ${expired}`);
      if (expired) {
        assert.equal(out, "", mode);
        assert.deepEqual(Object.keys(sessionOf(w)?.turns ?? {}), turns, mode);
      }
    }
  }
  for (const expired of [false, true]) {
    const w = world();
    await w.run("UserPromptSubmit", ups("最初の作業"));
    const n = stores(w).length;
    if (expired) w.wrap = (m) => skewAfter(w, m);
    w.on = (q) => (q.path === "/store" ? json({ id: "s1" }) : undefined);
    await w.run("PostToolUse", edit("/synthetic/proj/app.py"));
    assert.equal(stores(w).length - n, expired ? 0 : 1, `edit ${expired}`);
  }
  for (const expired of [false, true]) {
    const w = world();
    const turn = turnOf(await w.run("UserPromptSubmit", ups("作業")));
    findOne(w);
    const real = createMask(DEFS);
    const r = await w.cli(find(turn, "記憶の取得"), { clock: w.clock, ...(expired ? { mask: skewAfter(w, real) } : {}) });
    assert.equal(finds(w).length, expired ? 0 : 1, `find ${expired}`);
    if (expired) {
      const e = (r.res as Extract<V1Response, { ok: false }>).error;
      assert.equal(e.code, "UNAVAILABLE");
      assert.equal(e.message, "検索が時間切れになりました");
      assert.equal((e as { report_required?: boolean }).report_required, false);
      assert.equal(r.exitCode, 4);
    } else {
      assert.equal(r.res.ok, true);
    }
  }
});

test("ts-deadline-after-405: POST が 405 を返す時点で期限を過ぎれば互換 GET を送らない（対照は送る）", async () => {
  for (const expired of [false, true]) {
    const w = world({ mode: "summary" });
    w.on = (q) => {
      if (q.method !== "POST" || q.path !== "/context/demo") return undefined;
      if (expired) w.skew += 60_000;
      return json({ detail: "Method Not Allowed" }, 405);
    };
    const out = await w.run("UserPromptSubmit", ups("作業"));
    assert.equal(posts(w).length, 1, `POST ${expired}`);
    assert.equal(gets(w).length, expired ? 0 : 1, `GET ${expired}`);
    if (expired) assert.equal(out, "");
  }
});

test("mask-before-cut: 全体をマスクしてから 20,000 コードポイントに切る", async () => {
  const secret = "Zq7Kv3Nt9Rw2Lm";
  const prompt = "あ".repeat(19_987) + " pass" + "word=" + secret;
  const w = world({ mode: "summary" });
  await w.run("UserPromptSubmit", ups(prompt));
  const q = queryOf(posts(w)[0]);
  assert.equal(Array.from(q).length, 20_000);
  assert.ok(!q.includes(secret.slice(0, 3)));
  assertNoLeak([secret], w.seen);
});

test("compat-url-limit-real-mask: マスク後の URL が 2,048 バイトまでなら GET を 1 回、超えれば 0 回", async () => {
  const secret = "Zq7Kv3Nt9Rw2Lm";
  const head = "pass" + "word=" + secret + " 日本語 と 空白 &=#%+? ";
  const w = world({ mode: "summary" });
  w.on = post405(w);
  await w.run("UserPromptSubmit", ups("準備"));
  await w.run("UserPromptSubmit", ups(head));
  const first = gets(w).at(-1)!.url;
  assert.ok(new URL(first).searchParams.get("exclude_ids") === "m1", "exclude_ids を含む");
  assert.ok(new URL(first).searchParams.get("session_id") === SID);
  assert.ok(queryOf(gets(w).at(-1)!).includes("[MASKED:password]"));
  const base = Buffer.byteLength(first, "utf8");
  for (const [size, gn] of [[2_047, 1], [2_048, 1], [2_049, 0]] as const) {
    const ng = gets(w).length;
    const np = posts(w).length;
    await w.run("UserPromptSubmit", ups(head + "a".repeat(size - base)));
    assert.equal(posts(w).length - np, 1, `POST ${size}`);
    assert.equal(gets(w).length - ng, gn, `GET ${size}`);
    if (gn === 1) assert.equal(Buffer.byteLength(gets(w).at(-1)!.url, "utf8"), size);
  }
  assert.ok(w.seen.diags.every((d) => !d.includes("query=")), "診断に URL を残さない");
  assertNoLeak([secret], w.seen);
  // 長さの判定は compatUrl（URL 全体）で行う
  assert.equal(compatUrl(URL_, "demo", { query: "x".repeat(3_000), maxTokens: 1, sessionId: SID, exclude: [] }), null);
});

test("turn-find-masked: find の query はマスク済み。定義が無ければ find を送らず FILTER_FAILED", async () => {
  const w = world();
  const turn = turnOf(await w.run("UserPromptSubmit", ups("作業")));
  findOne(w);
  const r = await w.cli(find(turn, PROMPT));
  assert.equal(r.res.ok, true, JSON.stringify(r.res));
  assert.equal(finds(w).length, 1);
  assert.ok(queryOf(finds(w)[0]).includes("[MASKED:password]"));
  assertNoLeak(SECRETS, w.seen);

  const x = world();
  const t2 = turnOf(await x.run("UserPromptSubmit", ups("作業")));
  x.maskDefinitions = join(x.dir, "no-definitions.json");
  const f = await x.cli(find(t2, PROMPT));
  assert.equal(finds(x).length, 0);
  const e = (f.res as Extract<V1Response, { ok: false }>).error;
  assert.equal(e.code, "FILTER_FAILED");
  assert.equal((e as { report_required?: boolean }).report_required, false);
  assert.equal(f.exitCode, 5);
  assertNoLeak(SECRETS, x.seen);
});

test("no-leak-whole-turn: find → report → Stop → 送信役まで通して秘密値が出ない", async () => {
  const w = world();
  const turn = turnOf(await w.run("UserPromptSubmit", ups(PROMPT)));
  findOne(w);
  const r = await w.cli(find(turn, PROMPT));
  assert.equal(r.res.ok, true, JSON.stringify(r.res));
  await r.afterWrite!();
  assert.equal((await w.cli(report(turn))).res.ok, true);
  assert.equal(await w.run("Stop", stopIn()), "");
  w.on = acceptUsage;
  assert.ok(w.spawned.length > 0);
  for (const kind of w.spawned) await runSpawnedDrain(kind, { env: w.env, dir: w.dir, gd: w.gd, t: w.t, stub: w.stub });
  assert.ok(w.stub.requests.some((q) => q.path === "/usage/report"), "送信役が送った");
  assertNoLeak(SECRETS, w.seen);
});

// ---- Task 4: 編集のパスとファイル名 ----

/** 編集の記録を 1 回流し、/store の本文（送らなければ null）を返す。 */
async function editOnce(path: string, defs = DEFS): Promise<{ w: World; body: Record<string, unknown> | null }> {
  const w = world({ defs });
  w.on = (q) => (q.path === "/store" ? json({ id: "s1" }) : undefined);
  await w.run("PostToolUse", edit(path));
  assert.ok(stores(w).length <= 1);
  return { w, body: stores(w).length === 1 ? (stores(w)[0].body as Record<string, unknown>) : null };
}
const meta = (b: Record<string, unknown>) => b.metadata as Record<string, string>;

test("edit-sample-as-filename: ファイル名が検出対象でも断片を送らない", async () => {
  let saved = 0;
  for (const s of PATH_SAMPLES) {
    const { w, body } = await editOnce(`/synthetic/proj/dir/${s.match}.py`);
    assertNoLeak([s.secret], w.seen);
    if (body === null) continue;
    saved++;
    for (const v of [meta(body).filename, body.content as string, body.headline as string]) {
      assert.ok(v.includes("[MASKED:"), `${s.id}: ${v}`);
    }
  }
  assert.ok(saved > PATH_SAMPLES.length / 2, `保存した件数 ${saved}`);
});

test("edit-sample-as-dirname: ディレクトリ名が検出対象でも断片を送らない", async () => {
  for (const s of PATH_SAMPLES) {
    const { w, body } = await editOnce(`/synthetic/proj/${s.match}/app.py`);
    assertNoLeak([s.secret], w.seen);
    if (body !== null) assert.ok((meta(body).file + meta(body).directory).includes("[MASKED:"), s.id);
  }
});

test("edit-basename-superset: ファイル名で当たる検出対象は、絶対パスでも当たる", () => {
  const p = parsePatterns(JSON.parse(readFileSync(DEFS, "utf8")));
  for (const s of PATH_SAMPLES) {
    const name = maskDetailed(`${s.match}.py`, p).detected;
    assert.ok(name.length > 0, s.id);
    const full = maskDetailed(`/synthetic/proj/dir/${s.match}.py`, p).detected;
    for (const d of name) assert.ok(full.includes(d), `${s.id}: ${d}`);
  }
});

test("edit-mask-consumes-tail: マスク後のパスから名前・ディレクトリ・分類を作る", async () => {
  const { body } = await editOnce("/synthetic/pass" + "word=abcd/app.py");
  assert.ok(body !== null);
  assert.equal(meta(body).file, "/synthetic/[MASKED:password]");
  assert.equal(meta(body).filename, "[MASKED:password]");
  assert.equal(meta(body).directory, "/synthetic");
  assert.deepEqual(body.tags, ["file-edit"]);
});

test("edit-headline-cut-after-mask: 見出しの切れ目にかかる値も断片を送らない", async () => {
  const sample = SAMPLES.find((x) => x.id === "github_token-ghp")!;
  const suffix = "」の編集の記録。このファイルの変更の経緯を追うときに要る";
  const room = 80 - 1 - Array.from(suffix).length;
  // 切り詰めは末尾を残すので、元の名前で切ると値の後ろ 20 文字が残る位置に置く
  const tail = "y".repeat(room - 1 - ".py".length - 20);
  assert.ok(tail.length > 0, `room ${room}`);
  const { w, body } = await editOnce(`/synthetic/proj/${"x".repeat(40)} ${sample.match} ${tail}.py`);
  assert.ok(body !== null);
  assert.ok((body.headline as string).startsWith("「…"), body.headline as string);
  assertNoLeak([sample.secret], w.seen);
});

test("edit-overlap-no-send: 一部が残るパスは保存せず、診断は edit MASK_FAILED", async () => {
  for (const c of OVERLAP_CASES) {
    if (/[\r\n]/.test(c.text)) continue;
    const { w, body } = await editOnce(`/synthetic/${c.text}/app.py`);
    assert.equal(body, null, c.id);
    assert.equal(w.seen.diags.filter((d) => d === "edit MASK_FAILED").length, 1, c.id);
    assertNoLeak(c.targets, w.seen);
  }
});

test("edit-mask-fail: 定義が無ければ保存せず、診断は edit MASK_FAILED", async () => {
  const { w, body } = await editOnce("/synthetic/proj/app.py", "/nonexistent/sensitive-patterns.json");
  assert.equal(body, null);
  assert.deepEqual(w.seen.diags, ["edit MASK_FAILED"]);
});
