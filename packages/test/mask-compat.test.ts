// Phase 3E: 旧版の sensitive-filter.sh との互換と、残りの検査。
// ISAC_UPDATE_MASK_GOLDEN=1 で、比べずに sh の出力を基準（mask-golden.json）に書き出す。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";
import { createMask, maskDetailed, parsePatterns, type MaskPatterns } from "../runtime/src/mask";
import { maskText } from "../runtime/src/filter";
import { execute } from "../runtime/src/execute";
import { validateRequest } from "../runtime/src/validate";
import { createClient } from "../client/src/client";
import { IsacError } from "../client/src/errors";
import { contextBody } from "../adapters/claude/src/context";
import {
  BOUNDARY_CASES, MASK_CASES, MASK_PATTERN_COUNT, OVERLAP_CASES, PATH_SAMPLES, SAMPLES,
} from "./fixtures/mask-corpus";

const FILTER = resolve(process.cwd(), "../.claude/hooks/sensitive-filter.sh");
const DEFS = resolve(process.cwd(), "../.claude/hooks/sensitive-patterns.json");
const GOLDEN = resolve(process.cwd(), "test/fixtures/mask-golden.json");
const TMP = mkdtempSync(join(tmpdir(), "isac-mask-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
const LONG = 10_000;

type Old = { filtered: string; detected: string[]; masking_error: boolean };

/** 本物の sh を標準入力で呼ぶ（10 秒で止める）。 */
function runShell(text: string): Promise<Old> {
  return new Promise<Old>((res, rej) => {
    const child = spawn("bash", [FILTER], { stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stdin.on("error", () => {});
    child.on("error", rej);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return rej(new Error(`sh の終了値 ${code}`));
      const r = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Old;
      res({ filtered: r.filtered, detected: r.detected, masking_error: r.masking_error });
    });
    child.stdin.end(text);
  });
}

/** 長い出力は SHA-256 にする（基準の形）。 */
export function compact(r: Old): Old {
  return r.filtered.length > LONG
    ? { ...r, filtered: "sha256:" + createHash("sha256").update(r.filtered, "utf8").digest("hex") }
    : r;
}

/** 同時に n 件まで。 */
async function pool<T, R>(items: ReadonlyArray<T>, n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await f(items[i]);
    }
  }));
  return out;
}

test("case ids are unique", () => {
  assert.equal(new Set(MASK_CASES.map((c) => c.id)).size, MASK_CASES.length);
});

test("shell-golden", async () => {
  const actual = await pool(MASK_CASES, 4, async (c) => [c.id, compact(await runShell(c.text))] as const);
  const obj = Object.fromEntries(actual);
  if (process.env.ISAC_UPDATE_MASK_GOLDEN === "1") {
    writeFileSync(GOLDEN, JSON.stringify(obj, null, 1) + "\n");
    return;
  }
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, Old>;
  assert.deepEqual(Object.keys(golden).sort(), Object.keys(obj).sort());
  for (const c of MASK_CASES) assert.deepEqual(obj[c.id], golden[c.id], c.id);
});

// ── TypeScript のマスク ─────────────────────────────────────────

type Def = { name: string; keep_prefix?: boolean; regex?: string; block?: { begin: string; end: string } };
const defs = (): Def[] => (JSON.parse(readFileSync(DEFS, "utf8")) as { patterns: Def[] }).patterns;
const patterns = (): MaskPatterns => parsePatterns(JSON.parse(readFileSync(DEFS, "utf8")));
const only = (d: Def): MaskPatterns => parsePatterns({ v: 1, patterns: [d] });
const pick = (r: { filtered: string; detected: string[]; masking_error: boolean }): Old =>
  compact({ filtered: r.filtered, detected: r.detected, masking_error: r.masking_error });

/** 秘密の 8 文字の断片（短ければ全体）がどれも text に無い。失敗の文に値を出さない。 */
function noFragment(text: string, secrets: ReadonlyArray<string>, label: string): void {
  for (const x of secrets) {
    const n = Math.max(1, x.length - 7);
    for (let i = 0; i < n; i++) assert.ok(!text.includes(x.slice(i, i + 8)), `${label}: 断片が残る`);
  }
}

async function failed(p: Promise<unknown>): Promise<IsacError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof IsacError);
    assert.equal(e.code, "FILTER_FAILED");
    return e;
  }
  return assert.fail("FILTER_FAILED にならない");
}

/** 固定の種の乱数（mulberry32）。 */
function rng(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const chars = (r: (n: number) => number, max: number): string =>
  Array.from({ length: 1 + r(max) }, () => ALNUM[r(ALNUM.length)]).join("");
const PARTS = [
  "api_key", "api-token", "access_token", "secret_key", "auth_token", "bearer ", "Bearer ", "password", "passwd", "AKIA",
  "aws_secret_access_key", "postgres://", "mysql://", "mongodb+srv://", "-----BEGIN PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----",
  "-----BEGIN EC PRIVATE KEY-----", "eyJ", "eyJ", ".", ".", "isac_", "sk-ant-", "sk-", "sk-proj-", "sk_live_", "rk_test_", "AIza",
  "https://hooks.slack.com/services/", "://", ":", "@", "ctx7sk-", "ghp_", "gho_", "github_pat_", "xoxb-", "xoxp-", "ntn_",
  "secret_", "secret", "credential", "[MASKED:password]",
];
const SEPS = ["=", " = ", ":", " ", "\n", "\t", "'", '"', "\u3000", "ああ", "😀", "-", "_", "/", "", "", ""];
function randomText(r: (n: number) => number, maxParts: number): string {
  let out = "";
  const n = 1 + r(maxParts);
  for (let i = 0; i < n; i++) {
    out += r(3) === 0 ? chars(r, 45) : PARTS[r(PARTS.length)];
    out += SEPS[r(SEPS.length)];
  }
  return out;
}

test("ts-golden", () => {
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, Old>;
  const p = patterns();
  for (const c of MASK_CASES) {
    const r = maskDetailed(c.text, p);
    assert.deepEqual(pick(r), golden[c.id], c.id);
    assert.equal(r.is_sensitive, r.detected.length > 0, c.id);
  }
});

test("ts-shell-random", async () => {
  const r = rng(20261217);
  const inputs = Array.from({ length: 100 }, () => randomText(r, 12));
  const p = patterns();
  const sh = await pool(inputs, 4, async (t) => compact(await runShell(t)));
  const diff = inputs.map((t, i) => [i, JSON.stringify(pick(maskDetailed(t, p))) === JSON.stringify(sh[i])] as const)
    .filter(([, same]) => !same).map(([i]) => i);
  assert.deepEqual(diff, [], "違う入力の番号");
});

test("residue-overlap", async () => {
  const p = patterns();
  const mask = createMask(DEFS);
  for (const c of OVERLAP_CASES) {
    assert.equal(maskDetailed(c.text, p).residue, c.residue, c.id);
    const e = await failed(mask(c.text));
    noFragment(e.message, c.targets, c.id);
  }
});

test("residue is null for ordinary forms", async () => {
  const gh = SAMPLES.find((x) => x.id === "github_token-ghp")!.match;
  const forms: Array<[string, string]> = [
    ["password-ghp", `password=${gh}`],
    ["secret-ghp", `secret=${gh}`],
    ["credential-api-key", `credential = ${SAMPLES[0].match}`],
    ["bearer-alnum", SAMPLES.find((x) => x.id === "bearer_token")!.match],
    ["pem", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----"],
    ["url-credentials", "接続 redis://admin:fakepw123@cache.internal:6379/0 を使う"],
    ["password-password", `password=password=${SAMPLES[6].secret}`],
  ];
  const p = patterns();
  for (const [id, text] of forms) {
    assert.equal(maskDetailed(text, p).residue, null, id);
    await createMask(DEFS)(text);
  }
});

test("residue-brute-equivalent", () => {
  const all = defs();
  const compiled = all.map((d) => ({
    d,
    g: d.regex ? new RegExp(d.regex, "gi") : null,
    y: d.regex ? new RegExp(d.regex, "iy") : null,
    block: d.block ? new RegExp(d.block.begin + "[\\s\\S]*?" + d.block.end, "gi") : null,
  }));
  const tag = (name: string) => `[MASKED:${name}]`;
  /** 置き換えの結果と、残った文字の元の位置（試験で独立に作る）。 */
  function replay(orig: string): { cur: string; pos: number[] } {
    let cur = orig;
    let pos = Array.from(orig, (_, i) => i);
    const apply = (re: RegExp, name: string, keep: boolean) => {
      re.lastIndex = 0;
      const next: string[] = [];
      const nextPos: number[] = [];
      let last = 0;
      const push = (s: string, p: number[]) => { next.push(s); for (const v of p) nextPos.push(v); };
      for (let m = re.exec(cur); m !== null; m = re.exec(cur)) {
        const k = keep ? (m[1] ?? "").length : 0;
        push(cur.slice(last, m.index + k), pos.slice(last, m.index + k));
        push(tag(name), Array.from(tag(name), () => -1));
        last = m.index + m[0].length;
      }
      push(cur.slice(last), pos.slice(last));
      cur = next.join("");
      pos = nextPos;
    };
    const test = (re: RegExp, s: string) => { re.lastIndex = 0; return re.test(s); };
    for (const c of compiled) {
      const re = c.g ?? c.block!;
      if (test(re, orig)) apply(re, c.d.name, c.d.keep_prefix === true);
    }
    for (const c of compiled) {
      const re = c.g ?? c.block!;
      if (!test(re, cur)) continue;
      apply(re, c.d.name, c.d.keep_prefix === true);
      if (test(re, cur)) { cur = "[MASKED:masking-failed]"; pos = Array.from(cur, () => -1); break; }
    }
    return { cur, pos };
  }
  /** 全位置から当てた、消えるべき位置の総当たり。 */
  function brute(orig: string): Uint8Array {
    const must = new Uint8Array(orig.length);
    for (const c of compiled) {
      const keep = c.d.keep_prefix === true;
      if (c.block) {
        c.block.lastIndex = 0;
        for (let m = c.block.exec(orig); m !== null; m = c.block.exec(orig)) must.fill(1, m.index, m.index + m[0].length);
        continue;
      }
      for (let p = 0; p < orig.length; p++) {
        c.y!.lastIndex = p;
        const m = c.y!.exec(orig);
        if (m !== null) must.fill(1, p + (keep ? (m[1] ?? "").length : 0), p + m[0].length);
      }
    }
    return must;
  }
  // sh の「左から重ならない一致」は全位置の一致に含まれる。逆に、一致の外の位置だけの一致は sh と同じ走査が当てる
  const p = patterns();
  const r = rng(7);
  let overlaps = 0;
  for (let n = 0; n < 20_000; n++) {
    const text = randomText(r, 6).replace(/\n+$/, "");
    const got = maskDetailed(text, p);
    if (got.residue === "budget") continue;
    const orig = Buffer.from(text, "utf8").toString("latin1");
    const { cur, pos } = replay(orig);
    assert.equal(got.filtered, Buffer.from(cur, "latin1").toString("utf8"), `filtered ${n}`);
    const must = brute(orig);
    const expected = pos.some((i) => i >= 0 && must[i] === 1);
    if (expected) overlaps++;
    assert.equal(got.residue === "overlap", expected, `overlap ${n}`);
  }
  assert.ok(overlaps > 10, `重なりのある入力が ${overlaps} 件しか無い（比べられていない）`);
});

test("samples-cover-definitions", async () => {
  const d = defs();
  assert.equal(SAMPLES.length, MASK_PATTERN_COUNT);
  assert.equal(SAMPLES.length, d.length);
  assert.equal(new Set(SAMPLES.map((x) => x.id)).size, SAMPLES.length);
  const excluded = SAMPLES.filter((x) => !PATH_SAMPLES.includes(x)).map((x) => x.id);
  assert.deepEqual(excluded, ["database_url-postgres", "database_url-mysql", "database_url-mongodb", "slack_webhook", "url_credentials"]);
  // 先に並ぶ別の名前が当たる・置き換えの中の語に後の定義が当たる組は、期待する印を持つ
  const marker: Record<string, string> = { secret_key: "[MASKED:[MASKED:notion_token]]" };
  const mask = createMask(DEFS);
  for (let i = 0; i < SAMPLES.length; i++) {
    const x = SAMPLES[i];
    assert.equal(x.name, d[i].name, x.id);
    assert.ok(x.secret.length >= 12 && x.match.includes(x.secret), x.id);
    const one = maskDetailed(x.match, only(d[i]));
    assert.deepEqual(one.detected, [x.name], x.id);
    assert.ok(!one.filtered.includes(x.secret), x.id);
    const out = await mask(x.match);
    assert.ok(!out.includes(x.secret), x.id);
    assert.ok(out.includes(marker[x.id] ?? `[MASKED:${x.name}]`), x.id);
  }
});

test("mask-cut-compat", async () => {
  const mask = createMask(DEFS);
  const body = (q: string) =>
    contextBody({ query: q, maxTokens: 100, sessionId: "s", owner: null, injected: [], mode: "summary" }).query as string;
  for (const c of BOUNDARY_CASES) {
    const sh = body(await maskText(c.text, { filterPath: FILTER, timeoutMs: 20_000 }));
    const ts = body(await mask(c.text));
    assert.equal(ts, sh, c.id);
    assert.ok(Array.from(ts).length <= 20_000, c.id);
    noFragment(ts, c.targets, c.id);
  }
});

test("definition-rules", () => {
  const sources = defs().flatMap((d) => (d.regex ? [d.regex] : [d.block!.begin, d.block!.end]));
  for (const src of sources) {
    assert.ok(/^[\x20-\x7e]+$/.test(src), `ASCII・改行なし: ${src}`);
    for (const m of src.matchAll(/\\(x[0-9A-Fa-f]{2}|[\s\S])/g)) {
      assert.ok(/^(x[0-9A-Fa-f]{2}|[tnfrb.+/\-\\])$/.test(m[1]), `使えないエスケープ \\${m[1]}: ${src}`);
    }
    assert.ok(!src.includes("[[:"), src);
    const bare = src.replace(/\\./g, "__").replace(/\[\^?\]?[^\]]*\]/g, "C");
    assert.ok(!/(\*|\+|\?|\})\+/.test(bare), `所有量指定子: ${src}`);
    assert.ok(!/\(\?<(?![!=])/.test(src), `名前付きグループ: ${src}`);
    assert.ok(!/\(\?[a-z-]+[):]/.test(src), `埋め込みフラグ: ${src}`);
    new RegExp(src, "gi");
  }
});

test("linear-forms-equivalent", () => {
  const d = defs();
  const forms = [
    {
      name: "url_credentials",
      old: "[a-z][a-z0-9+.-]*://[^/\\t\\n\\x0B\\f\\r :@]+:[^/\\t\\n\\x0B\\f\\r @]+@",
      parts: ["a", "B", "1", "+", ".", "-", "://", "://", ":", "@", "/", " ", "\n", "http", "x", "é", "://u:p@", "://u:", "p@"],
    },
    {
      name: "jwt",
      old: "eyJ[A-Za-z0-9_-]+\\.eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+",
      parts: ["eyJ", "eyJ", "eyj", "a", "B", "1", "_", "-", ".", ".", " ", "é", "eyJa.", "eyJb.", "eyJa.eyJ"],
    },
  ];
  const r = rng(99);
  for (const f of forms) {
    const now = d.find((x) => x.name === f.name)!;
    const oldRe = new RegExp(f.old, "gi");
    const newRe = new RegExp(now.regex!, "gi");
    let changed = 0;
    for (let n = 0; n < 20_000; n++) {
      const text = Array.from({ length: 1 + r(14) }, () => f.parts[r(f.parts.length)]).join("");
      const a = text.replace(oldRe, "[MASKED:x]");
      const b = text.replace(newRe, (_m, p1: string | undefined) => (p1 ?? "") + "[MASKED:x]");
      assert.equal(b, a, `${f.name} ${n}`);
      if (a !== text) changed++;
    }
    assert.ok(changed > 100, `${f.name}: 置き換えのある入力が ${changed} 件`);
  }
  const block = d.find((x) => x.block)!;
  const oldPem = new RegExp(
    "-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\\s\\S]*?-----END (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----", "gi",
  );
  const parts = ["-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----END PRIVATE KEY-----",
    "-----END EC PRIVATE KEY-----", "-----", "BEGIN", "abc", "\n", " ", "x"];
  let changed = 0;
  for (let n = 0; n < 20_000; n++) {
    const text = Array.from({ length: 1 + r(10) }, () => parts[r(parts.length)]).join("").replace(/\n+$/, "");
    const a = text.replace(oldPem, "[MASKED:private_key]");
    assert.equal(maskDetailed(text, only(block)).filtered, a, `pem ${n}`);
    if (a !== text) changed++;
  }
  assert.ok(changed > 100, `pem: 置き換えのある入力が ${changed} 件`);
});

test("mask-failed-closed", async () => {
  const path = join(TMP, "defs.json");
  const mask = createMask(path);
  const value = SAMPLES[6];
  noFragment((await failed(mask(value.match))).message, [value.secret], "missing");
  for (const bad of ['{"v":1,"patterns":[', '{"v":1,"patterns":[]}', '{"v":2,"patterns":[{"name":"x","regex":"a"}]}',
    '{"v":1,"patterns":[{"name":"x","regex":"("}]}', '{"v":1,"patterns":[{"name":"X","regex":"a"}]}',
    '{"v":1,"patterns":[{"name":"x","regex":"a","block":{"begin":"b","end":"c"}}]}',
    '{"v":1,"patterns":[{"name":"x","regex":"パス"}]}', "null"]) {
    writeFileSync(path, bad);
    await failed(mask(value.match));
  }
  writeFileSync(path, readFileSync(DEFS, "utf8"));
  assert.equal(await mask(value.match), "[MASKED:password]");
  // 成功した定義は覚える（消えても使える）
  rmSync(path);
  assert.equal(await mask(value.match), "[MASKED:password]");
  await failed(createMask(DEFS)("sec" + "ret=ntn_a"));
});

test("mask-zero-width-fails", async () => {
  const path = join(TMP, "zero-width.json");
  // 順に意味がある: 止まらなくなる形（begin と end がどちらも空に一致）は最後。検査を外すと、その前で落ちる
  const bad: Def[] = [
    { name: "x", regex: "z*" },
    { name: "x", block: { begin: "z*", end: "c" } },
    { name: "x", block: { begin: "z*", end: "END" } }, // 終端が無い入力（abc）でも失敗する
    { name: "x", block: { begin: "a", end: "z*" } },
    { name: "x", block: { begin: "a*", end: "b*" } },
  ];
  for (const d of bad) {
    writeFileSync(path, JSON.stringify({ v: 1, patterns: [d] }));
    await failed(createMask(path)("abc"));
    assert.throws(() => maskDetailed("abc", only(d)), (e) => e instanceof IsacError && e.code === "FILTER_FAILED");
  }
});

test("mask-trailing-and-nul", async () => {
  const mask = createMask(DEFS);
  assert.equal(await mask("abc\n\n"), "abc\n\n");
  assert.equal(await mask("pass\0word=abcd1234"), "[MASKED:password]");
  assert.equal(await mask("password=abcd1234\n"), "[MASKED:password]\n");
  assert.equal(await mask(""), "");
  assert.equal(await mask("  \t "), "  \t ");
  assert.equal(await mask("\n\n\n"), "\n\n\n");
  await failed(mask("\0"));
});

test("sh-timeout-no-send", async () => {
  const fake = join(TMP, "slow-filter.sh");
  writeFileSync(fake, "#!/bin/bash\ncat >/dev/null\nsleep 5\n");
  let requests = 0;
  const fetchFn = (async () => {
    requests++;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const ctx = {
    projectId: "demo", projectSource: "local" as const, agent: "cli" as const, writable: true,
    client: createClient({ baseUrl: "http://stub.test", apiKey: null, fetch: fetchFn, deadline: Date.now() + 30_000, now: Date.now, actor: "cli" }),
    mask: (t: string) => maskText(t, { filterPath: fake, timeoutMs: 200 }),
  };
  const reqs = [
    { v: 1, op: "find", input: { scenes: ["test"], query: "検索語", extra: 1 } },
    { v: 1, op: "save", input: { type: "knowledge", content: "本文", headline: "見出し", category: "test", tags: ["x"], scenes: ["test"] } },
  ];
  for (const q of reqs) {
    const res = await execute(ctx, validateRequest(q));
    assert.equal(res.ok ? "OK" : res.error.code, "FILTER_FAILED");
  }
  assert.equal(requests, 0);
});

test("mask-worst-case", async () => {
  const MiB = 1_048_576;
  const prefixes = SAMPLES.map((x) => (x.match === x.secret ? x.secret : x.match.slice(0, x.match.indexOf(x.secret))));
  const units = [...new Set([...prefixes.filter((u) => u !== ""), "a", "eyJ", "-----BEGIN PRIVATE KEY-----\n", "a://", "secret_"])];
  const mask = createMask(DEFS);
  await mask("x");
  const slow: string[] = [];
  for (const u of units) {
    const unit = Buffer.byteLength(u);
    const text = u.repeat(Math.floor(MiB / unit));
    const t0 = performance.now();
    await mask(text).catch((e: unknown) => assert.ok(e instanceof IsacError && e.code === "FILTER_FAILED"));
    const ms = performance.now() - t0;
    if (ms >= 1_000) slow.push(`${JSON.stringify(u.slice(0, 24))} ${Math.round(ms)}ms`);
  }
  assert.deepEqual(slow, []);
});
