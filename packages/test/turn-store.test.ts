// 状態の永続化（packages/runtime/src/turn/store.ts）。往復・隔離・異常終了の点・塩の同時作成・鍵のパスを確かめる。
// 子プロセスとして起動されたとき（ISAC_SALT_CHILD）は、本物の fingerprintSalt を呼んで値を出すだけで終わる。
import { fingerprintSalt, statePaths } from "../runtime/src/turn/store";
if (process.env.ISAC_SALT_CHILD) {
  process.stdout.write(fingerprintSalt(statePaths(process.env.ISAC_SALT_CHILD)).toString("hex"));
  process.exit(0);
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IsacError } from "../client/src/errors";
import type { PrincipalTurns, RouteState, SessionState, TurnRecord } from "../runtime/src/turn/model";
import {
  StoreCrash, lockFile, readPrincipal, readRoute, readSession, writePrincipal, writeRoute, writeSession,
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

test("store-corrupt: 切れた JSON・v:2・turns が配列は隔離され、消えず、次は absent", () => {
  const cases: [string, string, "corrupt" | "unknown-format"][] = [
    ["truncated", JSON.stringify(session()).slice(0, 40), "corrupt"],
    ["v2", JSON.stringify({ ...session(), v: 2 }), "unknown-format"],
    ["turns-array", JSON.stringify({ ...session(), turns: [] }), "corrupt"],
    ["bad-turn", JSON.stringify({ ...session(), turns: { x: { turn: "x" } } }), "corrupt"],
    ["not-object", "[]", "corrupt"],
  ];
  for (const [name, text, reason] of cases) {
    const p = statePaths(tmp());
    mkdirSync(p.sessions, { recursive: true });
    writeFileSync(join(p.sessions, `${REF}.json`), text);
    assert.deepEqual(readSession(p, REF), { kind: "quarantined", reason }, name);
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
  writeFileSync(join(p.principals, "k.json"), `{"v":9}`);
  assert.deepEqual(readPrincipal(p, "k"), { kind: "quarantined", reason: "unknown-format" });
  assert.equal(readdirSync(p.quarantine).length, 3);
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
  assert.throws(() => lockFile(p, "session", "../x"), (e) => e instanceof IsacError);
  const dir = fileURLToPath(new URL("../runtime/src/turn/", import.meta.url));
  assert.ok(readdirSync(dir).includes("lock.ts"), "排他（lock.ts）も検査の対象に入る");
  for (const f of readdirSync(dir)) {
    if (f === "store.ts") continue;
    const src = readFileSync(join(dir, f), "utf8");
    assert.ok(!/["'`][^"'`\n]*(locks\/|\.sqlite)/.test(src), `${f} に鍵のパスの文字列がある`);
  }
});
