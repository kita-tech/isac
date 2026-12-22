// 状態の永続化（packages/runtime/src/turn/store.ts）。往復・隔離・異常終了の点・塩の同時作成・鍵のパスを確かめる。
// 子プロセスとして起動されたとき（ISAC_SALT_CHILD）は、本物の fingerprintSalt を呼んで値を出すだけで終わる。
// ISAC_FSIZE_CHILD のときは、ファイルの大きさの上限（prlimit --fsize）の下で小さい状態を書いた後に大きい状態を上書きし、結果を出す。
import { fingerprintSalt, readSession as readS, statePaths, writeSession as writeS } from "../runtime/src/turn/store";
if (process.env.ISAC_SALT_CHILD) {
  process.stdout.write(fingerprintSalt(statePaths(process.env.ISAC_SALT_CHILD)).toString("hex"));
  process.exit(0);
}
if (process.env.ISAC_FSIZE_CHILD) {
  const p = statePaths(process.env.ISAC_FSIZE_CHILD);
  const ref = "d".repeat(64);
  const small = {
    v: 1 as const, sessionRef: ref,
    binding: { url: "http://x", keyFingerprint: "fp", originHash: "oh", agent: "codex", projectId: "p", principal: "anonymous", teamId: null },
    httpSessionId: "h", latest: null, displayGen: 0, seen: [] as string[], injected: [] as string[], turns: {}, updatedAt: "2026-12-15T00:00:00Z",
  };
  writeS(p, ref, small);
  const before = readS(p, ref).kind;
  const big = { ...small, seen: Array.from({ length: 900 }, (_, i) => `memory${i}`) };
  let outcome = "returned";
  try { writeS(p, ref, big); } catch (e) { outcome = (e as { code?: string }).code ?? (e as Error).name; }
  const after = readS(p, ref);
  process.stdout.write(JSON.stringify({
    before, requested: Buffer.byteLength(JSON.stringify(big)), outcome, read: after.kind,
    seen: after.kind === "ok" ? after.value.seen.length : null,
  }));
  process.exit(0);
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { withWriteFaults } from "./fixtures/write-faults";
import { beginBoundary } from "../runtime/src/turn/handle";
import { principalKey, routeIndex } from "../runtime/src/turn/ids";
import { IsacError } from "../client/src/errors";
import type { PrincipalTurns, RouteState, SessionState, TurnRecord } from "../runtime/src/turn/model";
import {
  StoreCrash, conversationHasUnknownFormat, findOtherOriginSession, lockFile, peekSession, readOriginRecord, readPrincipal, readRoute, readSession,
  removeRoute, sessionHasUnknownFormat, writeOriginRecord, writePrincipal, writeRoute, writeSession,
} from "../runtime/src/turn/store";


const REF = "a".repeat(64);
const mode = (p: string) => statSync(p).mode & 0o777;
const dirs = new Set<string>();
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "isac-store-"));
  dirs.add(d);
  return d;
}
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const turn: TurnRecord = {
  turn: "0123abcd", createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z", utterance: "u1", displayGen: 1,
  scenes: ["build"], candidates: ["m1"], matched: { m1: ["build", "extra"] }, overflow: [], searched: true, report: null,
  emptyReport: false, blocked: false, status: "open", finalizedAt: null, send: "none", skipUsage: false,
};
const session = (extra: Partial<SessionState> = {}): SessionState => ({
  v: 1, sessionRef: REF,
  binding: { url: "http://x", keyFingerprint: "fp", originHash: "oh", agent: "codex", projectId: "p", principal: "anonymous", teamId: null },
  httpSessionId: "h", latest: "0123abcd", displayGen: 1, seen: ["m1"], injected: [], turns: { "0123abcd": turn },
  updatedAt: "2026-12-15T00:00:00Z", ...extra,
});
const route: RouteState = { v: 1, utterance: "u1", sessionRef: REF, stopTurn: null, updatedAt: "2026-12-15T00:00:00Z" };
const principal: PrincipalTurns = { v: 1, reserved: { "0123abcd": { sessionRef: REF, at: "2026-12-15T00:00:00Z" } } };

test("store-roundtrip: 3 種類とも往復し、0700/0600 になる", () => {
  const p = statePaths(tmp());
  writeSession(p, REF, session());
  writeRoute(p, "r1", route);
  writePrincipal(p, "pk1", principal);
  assert.deepEqual(readSession(p, REF), { kind: "ok", value: session() });
  assert.deepEqual(readRoute(p, "r1"), { kind: "ok", value: route });
  assert.deepEqual(readPrincipal(p, "pk1"), { kind: "ok", value: principal });
  for (const d of [p.sessions, p.routes, p.principals]) assert.equal(mode(d), 0o700);
  assert.equal(mode(join(p.sessions, `${REF}.json`)), 0o600);
  assert.equal(mode(join(p.routes, "r1.json")), 0o600);
  assert.equal(mode(join(p.principals, "pk1.json")), 0o600);
  assert.deepEqual(readSession(p, "b".repeat(64)), { kind: "absent" });
});

test("store-corrupt: 切れた JSON・版が数でない・turns が配列は隔離され、消えず、次は absent", () => {
  const cases: [string, string][] = [
    ["truncated", JSON.stringify(session()).slice(0, 40)],
    ["no-version", JSON.stringify({ ...session(), v: undefined })],
    ["string-version", JSON.stringify({ ...session(), v: "2" })],
    ["turns-array", JSON.stringify({ ...session(), turns: [] })],
    ["bad-turn", JSON.stringify({ ...session(), turns: { x: { turn: "x" } } })],
    ["not-object", "[]"],
  ];
  for (const [name, text] of cases) {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    writeFileSync(join(p.sessions, `${REF}.json`), text);
    assert.deepEqual(readSession(p, REF), { kind: "quarantined", reason: "corrupt" }, name);
    const q = readdirSync(p.quarantine);
    assert.equal(q.length, 1, name);
    assert.match(q[0], new RegExp(`^session-${REF}\\.\\d+\\.json$`));
    assert.equal(readFileSync(join(p.quarantine, q[0]), "utf8"), text, `${name}: 元の内容を残す`);
    assert.equal(mode(p.quarantine), 0o700);
    assert.deepEqual(readSession(p, REF), { kind: "absent" }, name);
  }
});

test("store-corrupt: 経路と予約も隔離する。隔離は積み上がり、消えない", () => {
  const p = statePaths(tmp());
  mkdirSync(p.routes, { recursive: true });
  mkdirSync(p.principals, { recursive: true });
  for (let i = 0; i < 2; i++) {
    writeFileSync(join(p.routes, "r1.json"), `{"v":1,"utterance":5}`);
    assert.equal(readRoute(p, "r1").kind, "quarantined");
  }
  writeFileSync(join(p.principals, "k.json"), `{"v":1,"reserved":5}`);
  assert.deepEqual(readPrincipal(p, "k"), { kind: "quarantined", reason: "corrupt" });
  assert.equal(readdirSync(p.quarantine).length, 3);
});

test("store-unknown-format: 版が 1 でない数のセッション・経路・予約は unknown-format で、中身も場所も更新時刻も変えず、隔離を作らない", () => {
  const p = statePaths(tmp());
  const cases: [string, string, "session" | "route" | "principal", string, () => unknown][] = [
    [p.sessions, REF, "session", JSON.stringify({ ...session(), v: 2 }), () => readSession(p, REF)],
    [p.routes, "r1", "route", JSON.stringify({ ...route, v: 0 }), () => readRoute(p, "r1")],
    [p.principals, "pk1", "principal", `{"v":9}`, () => readPrincipal(p, "pk1")],
  ];
  for (const [dir, id, kind, text, read] of cases) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${id}.json`);
    writeFileSync(file, text);
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(file, old, old);
    for (let i = 0; i < 2; i++) assert.deepEqual(read(), { kind: "unknown-format" }, kind);
    const newer = () => conversationHasUnknownFormat(p, { routeIndex: "r1", sessionRef: REF, principalKey: "pk1" });
    assert.equal(newer(), true, kind);
    assert.equal(readFileSync(file, "utf8"), text, `${kind}: 中身`);
    assert.equal(statSync(file).mtimeMs, old.getTime(), `${kind}: 更新時刻`);
    assert.equal(existsSync(p.quarantine), false, `${kind}: 隔離しない`);
    // 無い・壊れている・今の版は新しい形式ではない
    for (const other of ["{", "{}", "[]", `{"v":"2"}`, `{"v":1}`]) {
      writeFileSync(file, other);
      assert.equal(newer(), false, `${kind}: ${other}`);
    }
    rmSync(file);
    assert.equal(newer(), false, `${kind}: 無い`);
  }
});

test("store-conversation-unknown-format: 経路が指すセッション・そのセッションの本人の予約・経路と予約に対応するセッションも見る。読むだけ", () => {
  const p = statePaths(tmp());
  const s = session();
  const key = principalKey(s.binding);
  const index = routeIndex(s.binding.agent, s.httpSessionId);
  const sessionFile = join(p.sessions, `${REF}.json`);
  const routeFile = join(p.routes, `${index}.json`);
  const principalFile = join(p.principals, `${key}.json`);
  writeSession(p, REF, s);
  writeRoute(p, index, route);
  writePrincipal(p, key, principal);
  // 参照も本人も与えない（本人のキャッシュが無い呼び出し）: 経路が指すセッションから辿る
  const byRoute = () => conversationHasUnknownFormat(p, { routeIndex: index });
  assert.deepEqual([byRoute(), sessionHasUnknownFormat(p, s)], [false, false]);
  for (const [label, file] of [["経路", routeFile], ["経路が指すセッション", sessionFile], ["そのセッションの本人の予約", principalFile]] as const) {
    const before = readFileSync(file, "utf8");
    const newer = JSON.stringify({ ...JSON.parse(before), v: 2 });
    writeFileSync(file, newer);
    assert.equal(byRoute(), true, label);
    assert.equal(sessionHasUnknownFormat(p, s), true, label);
    assert.equal(readFileSync(file, "utf8"), newer, `${label}: 動かさない`);
    writeFileSync(file, before);
  }
  // 別の会話の経路は見ない
  writeFileSync(routeFile, JSON.stringify({ ...route, v: 2 }));
  assert.equal(conversationHasUnknownFormat(p, { routeIndex: routeIndex(s.binding.agent, "other") }), false);
  assert.equal(existsSync(p.quarantine), false);
});

test("store-pending-reset: 経路の pendingReset とセッションの resetApplied は省略・正しい形を読み、形が違えば隔離する（PR #207 再レビュー B）", () => {
  const route = { v: 1, utterance: "u", sessionRef: null, stopTurn: null, updatedAt: "2026-12-15T00:00:00.000Z" };
  const routeCases: [string, unknown, boolean][] = [
    ["absent", route, true],
    ["null", { ...route, pendingReset: null }, true],
    ["ok", { ...route, pendingReset: { sessionRef: REF, id: "abc" } }, true],
    ["no-id", { ...route, pendingReset: { sessionRef: REF } }, false],
    ["string", { ...route, pendingReset: "abc" }, false],
  ];
  for (const [name, v, ok] of routeCases) {
    const p = statePaths(tmp());
    mkdirSync(p.routes, { recursive: true });
    writeFileSync(join(p.routes, "r1.json"), JSON.stringify(v));
    assert.equal(readRoute(p, "r1").kind, ok ? "ok" : "quarantined", `route/${name}`);
  }
  for (const [name, extra, ok] of [["absent", {}, true], ["ok", { resetApplied: "abc" }, true], ["number", { resetApplied: 1 }, false]] as const) {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    writeFileSync(join(p.sessions, `${REF}.json`), JSON.stringify({ ...session(), ...extra }));
    assert.equal(readSession(p, REF).kind, ok ? "ok" : "quarantined", `session/${name}`);
  }
});

test("store-crash-points: rename 前は前の状態、後は新しい状態。一時ファイルは次の書き込みで片付く", () => {
  const p = statePaths(tmp());
  writeSession(p, REF, session());
  assert.throws(() => writeSession(p, REF, session({ latest: null }), { crashBeforeRename: true }), StoreCrash);
  assert.equal((readSession(p, REF) as { value: SessionState }).value.latest, "0123abcd");
  assert.ok(readdirSync(p.sessions).some((f) => f.endsWith(".tmp")), "一時ファイルが残る");
  assert.throws(() => writeSession(p, REF, session({ latest: null }), { crashAfterRename: true }), StoreCrash);
  assert.equal((readSession(p, REF) as { value: SessionState }).value.latest, null);
  writeSession(p, REF, session({ latest: "ffffffff" }));
  assert.deepEqual(readdirSync(p.sessions), [`${REF}.json`]);
});

test("store-write-fail: failWrite は INTERNAL で、前の状態を残す", () => {
  const p = statePaths(tmp());
  writeSession(p, REF, session());
  assert.throws(() => writeSession(p, REF, session({ latest: null }), { failWrite: true }),
    (e) => e instanceof IsacError && e.code === "INTERNAL");
  assert.equal((readSession(p, REF) as { value: SessionState }).value.latest, "0123abcd");
  assert.throws(() => writeRoute(p, "../x", route), (e) => e instanceof IsacError && e.code === "INTERNAL");
});

test("store-no-secrets: 書いたファイルに試験の秘密の文字列が出ない。塩は 0600", () => {
  const p = statePaths(tmp());
  const secret = "SECRET-QUERY-BODY-KEY-12345";
  // 秘密は状態の型に入る場所が無い。書いた全ファイルに出ないことを確かめる
  writeSession(p, REF, session());
  writeRoute(p, "r1", route);
  writePrincipal(p, "pk1", principal);
  const salt = fingerprintSalt(p);
  for (const d of [p.sessions, p.routes, p.principals, p.secret]) {
    for (const f of readdirSync(d)) assert.ok(!readFileSync(join(d, f)).includes(secret), f);
  }
  assert.equal(mode(join(p.secret, "fingerprint-salt")), 0o600);
  assert.equal(mode(p.secret), 0o700);
  assert.equal(salt.length, 32);
  assert.ok(fingerprintSalt(p).equals(salt), "2 回目も同じ");
});

test("store-short-write-resume: 短い書き込みの後に続きが書ければ、全部を書いてから置換し、読み直せる", async () => {
  const p = statePaths(tmp());
  writeSession(p, REF, session());
  const big = session({ seen: Array.from({ length: 900 }, (_, i) => `memory${i}`) });
  const r = await withWriteFaults(["short", "short"], () => writeSession(p, REF, big));
  assert.equal(r.error, undefined);
  assert.deepEqual(r.log.steps.slice(0, 3), ["short", "short", "pass"], "残りを書き足す");
  assert.deepEqual(readSession(p, REF), { kind: "ok", value: big });
  assert.deepEqual(readdirSync(p.sessions), [`${REF}.json`], "一時ファイルが残らない");
  // 経路・予約も同じ書き方
  const r2 = await withWriteFaults(["short"], () => { writeRoute(p, "r1", route); writePrincipal(p, "pk1", principal); });
  assert.equal(r2.error, undefined);
  assert.deepEqual(readRoute(p, "r1"), { kind: "ok", value: route });
  assert.deepEqual(readPrincipal(p, "pk1"), { kind: "ok", value: principal });
});

test("store-short-write-stuck: 残りが書けない（0 バイト・EFBIG）と置換せず、前の状態を残し、一時ファイルを消して INTERNAL", async () => {
  for (const tail of ["zero", "efbig"] as const) {
    const p = statePaths(tmp());
    writeSession(p, REF, session());
    const before = readFileSync(join(p.sessions, `${REF}.json`), "utf8");
    const r = await withWriteFaults(["short", tail], () => writeSession(p, REF, session({ latest: null, seen: ["m1", "m2"] })));
    assert.ok(r.error instanceof IsacError && r.error.code === "INTERNAL", `${tail}: ${String(r.error)}`);
    assert.equal(readFileSync(join(p.sessions, `${REF}.json`), "utf8"), before, tail);
    assert.deepEqual(readSession(p, REF), { kind: "ok", value: session() }, tail);
    assert.deepEqual(readdirSync(p.sessions), [`${REF}.json`], `${tail}: 一時ファイルを消す`);
  }
});

test("salt-short-write: 塩も全部を書いてから公開する。残りが書けなければ塩を置かず INTERNAL、次の呼び出しで作り直せる", async () => {
  const p = statePaths(tmp());
  const ok = await withWriteFaults(["short"], () => fingerprintSalt(p), () => true);
  assert.equal(ok.error, undefined, String(ok.error));
  assert.deepEqual(ok.log.steps.slice(0, 2), ["short", "pass"]);
  assert.equal(ok.value!.length, 32);
  assert.ok(readFileSync(join(p.secret, "fingerprint-salt")).equals(ok.value!));
  assert.deepEqual(readdirSync(p.secret), ["fingerprint-salt"]);

  for (const tail of ["zero", "efbig"] as const) {
    const q = statePaths(tmp());
    const r = await withWriteFaults(["short", tail], () => fingerprintSalt(q), () => true);
    assert.ok(r.error instanceof IsacError && r.error.code === "INTERNAL", `${tail}: ${String(r.error)}`);
    assert.deepEqual(readdirSync(q.secret), [], `${tail}: 途中の塩も一時ファイルも置かない`);
    const again = fingerprintSalt(q);
    assert.equal(again.length, 32, `${tail}: 次は作れる`);
  }
});

test("store-real-fsize: ファイルの大きさの上限（RLIMIT_FSIZE 4096）で途中までしか書けない上書きは INTERNAL で、前の状態を読める", (t) => {
  const which = spawnSync("prlimit", ["--version"], { encoding: "utf8" });
  if (which.error || which.status !== 0) {
    t.skip("prlimit が無いので、本物のファイルの大きさの上限の試験は流せない（模擬の store-short-write-* は流れる）");
    return;
  }
  const dir = tmp();
  const self = fileURLToPath(import.meta.url);
  // --core=0: 子が SIGXFSZ で落ちてもコアファイルを残さない。cwd も一時ディレクトリにする
  const r = spawnSync("prlimit", ["--fsize=4096:4096", "--core=0", process.execPath, self], {
    cwd: dir, env: { ...process.env, ISAC_FSIZE_CHILD: dir }, encoding: "utf8", timeout: 20_000,
  });
  assert.equal(r.status, 0, `${r.status} ${r.signal} ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.ok(out.requested > 4096, "上限を超える大きさを書く");
  assert.deepEqual(out, { before: "ok", requested: out.requested, outcome: "INTERNAL", read: "ok", seen: 0 });
  assert.deepEqual(readdirSync(join(statePaths(dir).sessions)), [`${"d".repeat(64)}.json`], "一時ファイルが残らない");
  assert.equal(existsSync(join(dir, "core")), false, "コアファイルを残さない");
});

test("salt-contest-ordered: 一時ファイルの fsync の直後に別のプロセスが塩を置くと、先に置かれた値を返し、ディスクも上書きしない", () => {
  const p = statePaths(tmp());
  const file = join(p.secret, "fingerprint-salt");
  const winner = Buffer.alloc(32, 27);
  const orig = fs.fsyncSync;
  let installed = false;
  // 自分の一時ファイルを fsync した直後（公開の直前）に、先着の値を確定先に置く（別のプロセスの公開を模す）
  (fs as { fsyncSync: unknown }).fsyncSync = function (fd: number): void {
    orig(fd);
    if (!installed) {
      installed = true;
      writeFileSync(file, winner, { flag: "wx", mode: 0o600 });
    }
  };
  syncBuiltinESMExports();
  let salt: Buffer;
  try { salt = fingerprintSalt(p); } finally {
    (fs as { fsyncSync: unknown }).fsyncSync = orig;
    syncBuiltinESMExports();
  }
  assert.ok(installed, "先着の値を置いた");
  assert.ok(salt.equals(winner), "戻り値は先着の値");
  assert.ok(readFileSync(file).equals(winner), "ディスクも先着の値のまま");
  assert.deepEqual(readdirSync(p.secret), ["fingerprint-salt"], "一時ファイルが残らない");
  assert.ok(fingerprintSalt(p).equals(winner), "次の呼び出しも同じ値");
});

test("salt-concurrent: 4 つの子プロセスが同時に呼んでも全員が同じ 32 バイトを返す", async () => {
  const dir = tmp();
  const self = fileURLToPath(import.meta.url);
  const run = () => new Promise<string>((resolve, reject) => {
    const c = spawn(process.execPath, [self], { env: { ...process.env, ISAC_SALT_CHILD: dir }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (b) => { out += b; });
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`child exit ${code}`))));
  });
  const outs = await Promise.all([run(), run(), run(), run()]);
  assert.equal(outs[0].length, 64);
  assert.ok(outs.every((o) => o === outs[0]), "全員同じ値");
  const onDisk = readFileSync(join(statePaths(dir).secret, "fingerprint-salt")).toString("hex");
  assert.equal(onDisk, outs[0]);
  assert.deepEqual(readdirSync(statePaths(dir).secret), ["fingerprint-salt"], "一時ファイルが残らない");
});

test("lock-file-path: lockFile のパスと、store.ts 以外に鍵のパスの文字列が無い", () => {
  const p = statePaths("/g");
  assert.equal(lockFile(p, "session", REF), `/g/state/runtime/v1/locks/${REF}.sqlite`);
  assert.equal(lockFile(p, "route", "r1"), "/g/state/runtime/v1/locks/route-r1.sqlite");
  assert.equal(lockFile(p, "principal", "k1"), "/g/state/runtime/v1/locks/principal-k1.sqlite");
  assert.equal(lockFile(p, "cache", "c1"), "/g/state/runtime/v1/locks/cache-c1.sqlite");
  assert.throws(() => lockFile(p, "cache", "../x"), (e) => e instanceof IsacError);
  assert.throws(() => lockFile(p, "session", "../x"), (e) => e instanceof IsacError);
  const dir = fileURLToPath(new URL("../runtime/src/turn/", import.meta.url));
  assert.ok(readdirSync(dir).includes("lock.ts"), "排他（lock.ts）も検査の対象に入る");
  for (const f of readdirSync(dir)) {
    if (f === "store.ts") continue;
    const src = readFileSync(join(dir, f), "utf8");
    assert.ok(!/["'`][^"'`\n]*(locks\/|\.sqlite)/.test(src), `${f} に鍵のパスの文字列がある`);
  }
});

test("store-optional-fields: セッションの origin、印の combo・team は文字列・null（combo・team）・無しなら読め、数値なら隔離する", () => {
  const sessionCases: [string, Record<string, unknown>, boolean][] = [
    ["origin-absent", {}, true],
    ["origin-string", { origin: "/synthetic/origin" }, true],
    ["origin-number", { origin: 1 }, false],
    ["origin-null", { origin: null }, false],
  ];
  const turnCases: [string, Record<string, unknown>, boolean][] = [
    ["absent", {}, true],
    ["combo-string", { combo: "combo-1" }, true],
    ["combo-null", { combo: null }, true],
    ["combo-number", { combo: 1 }, false],
    ["team-string", { team: "t1" }, true],
    ["team-null", { team: null }, true],
    ["team-number", { team: 1 }, false],
    ["both", { combo: "combo-1", team: null }, true],
  ];
  const all: [string, SessionState, boolean][] = [
    ...sessionCases.map(([n, extra, ok]): [string, SessionState, boolean] => [`session/${n}`, { ...session(), ...extra } as SessionState, ok]),
    ...turnCases.map(([n, extra, ok]): [string, SessionState, boolean] => [`turn/${n}`, session({ turns: { "0123abcd": { ...turn, ...extra } as TurnRecord } }), ok]),
  ];
  for (const [name, v, ok] of all) {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    writeFileSync(join(p.sessions, `${REF}.json`), JSON.stringify(v));
    const r = readSession(p, REF);
    assert.equal(r.kind, ok ? "ok" : "quarantined", name);
    if (ok) assert.deepEqual(r.kind === "ok" ? r.value : null, v, `${name}: 値をそのまま読む`);
  }
  // 書いて読み直しても項目が残る
  const p = statePaths(tmp());
  const s = session({ origin: "/synthetic/origin", turns: { "0123abcd": { ...turn, combo: "combo-1", team: null } } });
  writeSession(p, REF, s);
  assert.deepEqual(readSession(p, REF), { kind: "ok", value: s });
});

test("peek-session-no-side-effect: peekSession は壊れたファイルを corrupt、新しい形式を unknown-format と返し、動かさず隔離のファイルも作らない", () => {
  const cases: [string, string, "corrupt" | "unknown-format"][] = [
    ["truncated", JSON.stringify(session()).slice(0, 40), "corrupt"],
    ["v2", JSON.stringify({ ...session(), v: 2 }), "unknown-format"],
    ["bad-origin", JSON.stringify({ ...session(), origin: 5 }), "corrupt"],
  ];
  for (const [name, text, kind] of cases) {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    const file = join(p.sessions, `${REF}.json`);
    writeFileSync(file, text);
    assert.deepEqual(peekSession(p, REF), { kind }, name);
    assert.equal(readFileSync(file, "utf8"), text, `${name}: 元の場所のまま`);
    assert.equal(existsSync(p.quarantine), false, `${name}: 隔離のファイルを作らない`);
    // 2 回目も同じ（読むだけ）
    assert.deepEqual(peekSession(p, REF), { kind }, name);
  }
  const p = statePaths(tmp());
  assert.deepEqual(peekSession(p, REF), { kind: "absent" });
  assert.equal(existsSync(p.root), false, "無いときもディレクトリを作らない");
  writeSession(p, REF, session({ origin: "/synthetic/origin" }));
  assert.deepEqual(peekSession(p, REF), { kind: "ok", value: session({ origin: "/synthetic/origin" }) });
  assert.throws(() => peekSession(p, "../x"), (e) => e instanceof IsacError);
});

test("reset-shape: 経路の resetAll・originHash・stopGen は空でない文字列か無し。pendingReset（null 以外）と resetAll の両方があれば隔離する（Review Focus 6）", () => {
  const route = { v: 1, utterance: "u", sessionRef: null, stopTurn: null, updatedAt: "2026-12-15T00:00:00.000Z" };
  const cases: [string, unknown, boolean][] = [
    ["resetAll-ok", { ...route, resetAll: "abc" }, true],
    ["resetAll-number", { ...route, resetAll: 1 }, false],
    ["resetAll-empty", { ...route, resetAll: "" }, false],
    ["resetAll-null", { ...route, resetAll: null }, false],
    ["both", { ...route, resetAll: "abc", pendingReset: { sessionRef: REF, id: "x" } }, false],
    ["pending-null-and-resetAll", { ...route, resetAll: "abc", pendingReset: null }, true],
    ["originHash-ok", { ...route, originHash: "o1" }, true],
    ["originHash-number", { ...route, originHash: 1 }, false],
    ["originHash-empty", { ...route, originHash: "" }, false],
    ["stopGen-ok", { ...route, stopGen: "g1" }, true],
    ["stopGen-number", { ...route, stopGen: 2 }, false],
    ["stopGen-empty", { ...route, stopGen: "" }, false],
  ];
  for (const [name, v, ok] of cases) {
    const p = statePaths(tmp());
    mkdirSync(p.routes, { recursive: true });
    writeFileSync(join(p.routes, "r1.json"), JSON.stringify(v));
    assert.equal(readRoute(p, "r1").kind, ok ? "ok" : "quarantined", name);
  }
});

test("provisional-shape: 経路の provisional は無しか true だけ。true なら起点があり Stop の対象が無い（PR #210 レビュー B）", () => {
  const route = { v: 1, utterance: "u", sessionRef: null, stopTurn: null, updatedAt: "2026-12-15T00:00:00.000Z", originHash: "o1" };
  const { originHash: _o, ...noOrigin } = route;
  const cases: [string, unknown, boolean][] = [
    ["absent", route, true],
    ["true", { ...route, provisional: true }, true],
    ["true-reset", { ...route, provisional: true, resetAll: "abc" }, true],
    ["false", { ...route, provisional: false }, false],
    ["null", { ...route, provisional: null }, false],
    ["string", { ...route, provisional: "true" }, false],
    ["number", { ...route, provisional: 1 }, false],
    ["no-origin", { ...noOrigin, provisional: true }, false],
    ["stop-turn", { ...route, provisional: true, stopTurn: "0123abcd" }, false],
    ["confirmed-stop-turn", { ...route, stopTurn: "0123abcd" }, true],
  ];
  const got = cases.map(([name, v]) => {
    const p = statePaths(tmp());
    mkdirSync(p.routes, { recursive: true });
    writeFileSync(join(p.routes, "r1.json"), JSON.stringify(v));
    return [name, readRoute(p, "r1").kind];
  });
  assert.deepEqual(got, cases.map(([name, , ok]) => [name, ok ? "ok" : "quarantined"]));
});

test("remove-route: 経路を消す。無ければ何もせず、消せなければ INTERNAL。別の経路は残す", () => {
  const p = statePaths(tmp());
  removeRoute(p, "r1");
  writeRoute(p, "r1", route);
  writeRoute(p, "r2", route);
  removeRoute(p, "r1");
  assert.deepEqual([readRoute(p, "r1").kind, readRoute(p, "r2").kind], ["absent", "ok"]);
  removeRoute(p, "r1");
  mkdirSync(join(p.routes, "r3.json"));
  assert.throws(() => removeRoute(p, "r3"), (e) => e instanceof IsacError && e.code === "INTERNAL");
  assert.throws(() => removeRoute(p, "../r2"), (e) => e instanceof IsacError && e.code === "INTERNAL");
});

test("reset-shape-boundary: 壊れた経路（両方ある・数値の resetAll）は、区切りの前半で隔離して今の起点で新しく始め、例外にしない", async () => {
  const route = { v: 1, utterance: "u", sessionRef: REF, stopTurn: "0123abcd", updatedAt: "2026-12-15T00:00:00.000Z", originHash: "o1" };
  for (const [name, v] of [
    ["both", { ...route, resetAll: "abc", pendingReset: { sessionRef: REF, id: "x" } }],
    ["resetAll-number", { ...route, resetAll: 7 }],
  ] as const) {
    const p = statePaths(tmp());
    mkdirSync(p.routes, { recursive: true });
    writeFileSync(join(p.routes, "r1.json"), JSON.stringify(v));
    const b = await beginBoundary({
      paths: p, routeIndex: "r1", lock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), pollMs: 2 },
      maxWaitMs: 200, diag: () => {}, deadline: Date.now() + 10_000, now: () => Date.parse("2026-12-15T00:00:00Z"), originHash: "o1",
    }, "clear");
    assert.ok(b !== null && b.kind === "clear", name);
    assert.equal(b.routeUsable, false, `${name}: 隔離した経路は使えない印にする`);
    const r = readRoute(p, "r1");
    assert.ok(r.kind === "ok", name);
    assert.deepEqual([r.value.sessionRef, r.value.stopTurn, r.value.originHash, r.value.resetAll, r.value.pendingReset], [null, null, "o1", b.utterance, undefined], name);
    assert.equal(readdirSync(p.quarantine).filter((f) => f.startsWith("route-r1.")).length, 1, `${name}: 隔離する`);
  }
});

test("other-origin-session: 同じ会話・agent で起点だけが違うセッションを探す。読むだけで、壊れたもの・読めないもの・一時ファイルは飛ばし、ディレクトリが無ければ無し", () => {
  const want = { httpSessionId: "h", agent: "codex", originHash: "now" };
  const none = statePaths(tmp());
  const go = () => true;
  assert.equal(findOtherOriginSession(none, want, go), "none");
  assert.equal(fs.existsSync(none.root), false, "ディレクトリを作らない");
  const hit = JSON.stringify(session());
  const s = session();
  const cases: [string, string, string, boolean][] = [
    ["hit", `${REF}.json`, hit, true],
    ["same-origin", `${REF}.json`, JSON.stringify({ ...s, binding: { ...s.binding, originHash: "now" } }), false],
    ["other-agent", `${REF}.json`, JSON.stringify({ ...s, binding: { ...s.binding, agent: "claude-code" } }), false],
    ["other-conversation", `${REF}.json`, JSON.stringify({ ...s, httpSessionId: "h2" }), false],
    ["id-elsewhere", `${REF}.json`, JSON.stringify({ ...s, httpSessionId: "h2", seen: ["h"] }), false],
    ["id-after-head", `${REF}.json`, JSON.stringify({ ...s, binding: { ...s.binding, url: `http://x/${"a".repeat(5000)}` } }), true],
    ["other-after-head", `${REF}.json`, JSON.stringify({ ...s, httpSessionId: "h2", binding: { ...s.binding, url: `http://x/${"a".repeat(5000)}` } }), false],
    ["spaced", `${REF}.json`, JSON.stringify(s, null, 2), true],
    ["corrupt", `${REF}.json`, hit.slice(0, -1), false],
    ["unknown-format", `${REF}.json`, JSON.stringify({ ...s, v: 2 }), false],
    ["temp", `.${REF}.json.1.abc.tmp`, hit, false],
    ["dot-json", `.${REF}.json`, hit, false],
  ];
  const got = cases.map(([name, file, text]) => {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    mkdirSync(join(p.sessions, "dir.json"));   // 読めないもの（飛ばす）
    writeFileSync(join(p.sessions, file), text);
    const r = findOtherOriginSession(p, want, go) === "found";
    assert.equal(readFileSync(join(p.sessions, file), "utf8"), text, name);
    assert.equal(fs.existsSync(p.quarantine), false, name);
    return [name, r];
  });
  assert.deepEqual(got, cases.map(([name, , , r]) => [name, r]));
});

test("other-origin-session-bound: ファイルごとに続けてよいかを確かめ、止められたら stopped。止まる前に見つかれば found、全部見れば none", () => {
  const want = { httpSessionId: "h", agent: "codex", originHash: "now" };
  const p = statePaths(tmp());
  const limit = (n: number) => { let i = 0; return () => i++ < n; };
  writeSession(p, REF, session());
  assert.equal(findOtherOriginSession(p, want, limit(0)), "stopped");
  assert.equal(findOtherOriginSession(p, want, limit(1)), "found");
  const q = statePaths(tmp());
  for (const c of ["b", "c", "d"]) writeSession(q, c.repeat(64), session({ httpSessionId: "h2" }));
  assert.equal(findOtherOriginSession(q, want, limit(2)), "stopped");
  assert.equal(findOtherOriginSession(q, want, limit(3)), "none");
});

test("origin-record: 会話の起点の記録を書いて読む。無ければ absent、使えなければ unusable で、読んでも隔離・削除しない", () => {
  const rec = { v: 1 as const, originHash: "o1", confirmedAt: "2026-12-15T00:00:00.000Z" };
  const none = statePaths(tmp());
  assert.deepEqual(readOriginRecord(none, "r1"), { kind: "absent" });
  assert.equal(fs.existsSync(none.root), false, "ディレクトリを作らない");
  const p = statePaths(tmp());
  writeOriginRecord(p, "r1", rec);
  assert.deepEqual(readOriginRecord(p, "r1"), { kind: "ok", value: rec });
  assert.deepEqual(readOriginRecord(p, "r2"), { kind: "absent" });
  assert.deepEqual([mode(p.origins), mode(join(p.origins, "r1.json"))], [0o700, 0o600]);
  assert.throws(() => writeOriginRecord(p, "r1", rec, { failWrite: true }), (e) => e instanceof IsacError && e.code === "INTERNAL");
  const bad: [string, string][] = [
    ["empty", ""], ["cut", JSON.stringify(rec).slice(0, -1)], ["array", "[]"], ["v2", JSON.stringify({ ...rec, v: 2 })],
    ["no-origin", JSON.stringify({ v: 1, confirmedAt: rec.confirmedAt })], ["empty-origin", JSON.stringify({ ...rec, originHash: "" })],
    ["number-origin", JSON.stringify({ ...rec, originHash: 1 })], ["no-date", JSON.stringify({ v: 1, originHash: "o1" })],
    ["oversize", JSON.stringify(rec) + " ".repeat(5000)],
  ];
  const got = bad.map(([name, text]) => {
    writeFileSync(join(p.origins, "r1.json"), text);
    const k = readOriginRecord(p, "r1").kind;
    assert.equal(readFileSync(join(p.origins, "r1.json"), "utf8"), text, name);
    return [name, k];
  });
  assert.deepEqual(got, bad.map(([name]) => [name, "unusable"]));
  assert.equal(fs.existsSync(p.quarantine), false);
  const q = statePaths(tmp());
  mkdirSync(q.root, { recursive: true });
  writeFileSync(q.origins, "");   // ディレクトリの場所にファイル: 無いとは言えない
  assert.deepEqual(readOriginRecord(q, "r1"), { kind: "unusable" });
  assert.throws(() => readOriginRecord(p, "../x"), (e) => e instanceof IsacError);
});
