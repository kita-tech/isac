import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginBoundary, pruneReservations } from "../runtime/src/turn/handle";
import { probeLockSupport } from "../runtime/src/turn/lock";
import { statePaths, writePrincipal } from "../runtime/src/turn/store";
import { controlAllows, controlCheck, readControl } from "../runtime/src/turn/control";

test("制御は改行付きの正規の一行、実ディレクトリ、同じ世代に限る", t => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "state/runtime");
  mkdirSync(root, { recursive: true });
  const file = join(root, "v1-control");
  assert.deepEqual(readControl(dir), { kind: "stopped", reason: "missing" });
  assert.deepEqual(readControl("relative"), { kind: "stopped", reason: "invalid" });
  assert.equal(controlCheck({ ISAC_GLOBAL_DIR: "relative" }, "v")(), false);
  for (const value of ["", "off\n", "on initial", "on initial\n\n", "on initial\0\n",
    ...["a".repeat(31), "a".repeat(33), "A".repeat(32)].map(g => "on " + g + "\n")]) {
    writeFileSync(file, value);
    assert.deepEqual(readControl(dir), { kind: "stopped", reason: value === "off\n" ? "off" : "invalid" }, value);
  }
  for (const gen of ["initial", "a".repeat(32)]) {
    writeFileSync(file, "on " + gen + "\n");
    assert.equal(controlAllows(dir, gen), true);
    assert.equal(controlAllows(dir, "b".repeat(32)), false);
  }
  if (process.getuid?.() !== 0) {
    chmodSync(file, 0);
    try { assert.deepEqual(readControl(dir), { kind: "stopped", reason: "unreadable" }); }
    finally { chmodSync(file, 0o600); }
  }
  renameSync(root, root + ".old");
  symlinkSync(root + ".old", root);
  assert.equal(readControl(dir).kind, "stopped");
});

test("非常停止が鍵取得と重なれば経路を隔離せず、予約も外さない", async t => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = statePaths(dir), routeIndex = "a".repeat(64), key = "b".repeat(64);
  mkdirSync(paths.routes, { recursive: true });
  const file = join(paths.routes, routeIndex + ".json");
  writeFileSync(file, "{");
  let active = true;
  const ctx = {
    paths, routeIndex, originHash: key, deadline: Date.now() + 3000, now: Date.now, diag: () => {},
    lock: {
      now: Date.now, sleep: async () => {}, allowed: () => active,
      trace: (event: { kind: string; name: string }) => {
        if (event.kind === "acquire" && event.name !== "principal") active = false;
      },
    },
  };
  assert.equal(await beginBoundary(ctx, "user_message"), null);
  assert.equal(active, false);
  assert.equal(readFileSync(file, "utf8"), "{");
  assert.equal(existsSync(paths.quarantine), false);
  active = true;
  writePrincipal(paths, key, { v: 1, reserved: { deadbeef: { sessionRef: routeIndex, at: new Date().toISOString() } } });
  const principal = join(paths.principals, key + ".json");
  const before = readFileSync(principal);
  assert.equal((await pruneReservations(ctx, key)).removed, 0);
  assert.equal(active, false);
  assert.deepEqual(readFileSync(principal), before);
});

test("非常停止が排他の判定中なら判定キャッシュを残さない", async t => {
  const dir = mkdtempSync(join(tmpdir(), "control-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let active = true;
  const cacheFile = join(dir, "lock-support.json");
  await probeLockSupport(join(dir, "locks"), {
    cacheFile, now: Date.now, allowed: () => active,
    spawnHolder: () => ({ pid: 1, ready: Promise.resolve().then(() => { active = false; }), kill: async () => {} }),
  });
  assert.equal(active, false);
  assert.equal(existsSync(cacheFile), false);
});
