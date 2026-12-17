import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { tmpdir } from "node:os";
import { diagnose, recoverIdentity, recoverPrincipalIndex, recoverSalt, recoverSession } from "../runtime/src/turn/diagnose";
import { fingerprintSalt, listSessionRefs, lockFile, peekSession, statePaths, writeSession } from "../runtime/src/turn/store";
import { principalKey, routeIndex, sessionRef } from "../runtime/src/turn/ids";
import { holdHere } from "./fixtures/scenario-world";
import { withWriteFaults } from "./fixtures/write-faults";
import { memoryStub } from "./fixtures/memory-stub";
import { TEST_TRIAL_SELECTION } from "./fixtures/trial-fixture";
import { nodeOriginFs } from "../adapters/claude/src/config";
import { nodeConfigFs, runHook } from "../adapters/claude/src/hook";

const index = routeIndex("claude-code", "first");
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "diagnose-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = statePaths(dir);
  assert.deepEqual(diagnose(p, Date.now()), []);
  assert.ok(!existsSync(p.root));
  writeFileSync(join(dir, ".isac.yaml"), "project_id: demo\n");
  const stub = memoryStub({ keys: { synth: { userId: "u", teamId: null, shared: false } } });
  async function prompt(id: string, ...ids: string[]) {
    const r = await runHook("UserPromptSubmit", {
      stdin: JSON.stringify({ session_id: id, prompt: "合成", permission_mode: "acceptEdits" }),
      env: { HOME: dir, ISAC_GLOBAL_DIR: dir, CLAUDE_PROJECT_DIR: dir, ISAC_CONTEXT_MODE: "index",
        ISAC_V1_TURN_CLI: "1", MEMORY_SERVICE_URL: "http://stub.test", ISAC_MEMORY_API_KEY: "synth" },
      fs: nodeConfigFs, originFs: nodeOriginFs, now: Date.now, clock: Date.now, fetch: stub.fetch,
      mask: async s => s, random8: () => ids.shift() ?? "cccccccc", trial: () => TEST_TRIAL_SELECTION,
      stopRegistered: () => true, entryPresent: () => true, entry: { kind: "path" }, statusFile: null,
      gitEmail: async () => null, probe: async () => ({ ok: true }), spawnBackground: () => {}, diag: () => {},
    });
    await r.afterWrite?.();
    return r.stdout;
  }
  assert.match(await prompt("first", "aaaaaaaa"), /aaaaaaaa/);
  const ref = listSessionRefs(p)[0];
  const r = peekSession(p, ref);
  if (r.kind !== "ok") throw new Error("session");
  const s = r.value;
  const key = principalKey(s.binding);
  function another() {
    const binding = { ...s.binding, originHash: "other", projectId: "second" };
    const id = sessionRef({ ...binding, sessionId: "first" });
    writeSession(p, id, { ...s, sessionRef: id, binding, turns: {}, latest: null });
    return join(p.sessions, id + ".json");
  }
  assert.deepEqual(diagnose(p, Date.now()), []);
  return { p, stub, prompt, another, key, session: join(p.sessions, ref + ".json"),
    origin: join(p.origins, index + ".json"), route: join(p.routes, index + ".json"),
    principal: join(p.principals, key + ".json"), salt: join(p.secret, "fingerprint-salt") };
}

for (const code of ["both-origins", "origin-unusable", "route-lost", "unknown-format", "principal-corrupt", "salt-invalid", "hold-broken"]) {
  test(code + " を読み取りだけで検出", async t => {
    const { p, another, origin, route, principal, salt } = await fixture(t);
    switch (code) {
      case "both-origins": another(); unlinkSync(route); break;
      case "route-lost": unlinkSync(route); break;
      case "origin-unusable": writeFileSync(origin, "{"); break;
      case "unknown-format": writeFileSync(route, '{"v":2}'); break;
      case "principal-corrupt": writeFileSync(principal, "broken"); break;
      case "salt-invalid": writeFileSync(salt, "bad"); break;
      case "hold-broken": {
        const dir = join(p.root, "drain-hold");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, index + "." + "a".repeat(32) + ".json"), "{}");
      }
    }
    const snapshot = () => readdirSync(p.root, { recursive: true, withFileTypes: true })
      .map(e => [e.parentPath, e.name, e.isFile() && readFileSync(join(e.parentPath, e.name))]);
    const before = snapshot();
    assert.ok(diagnose(p, Date.now()).some(f => f.code === code));
    assert.deepEqual(snapshot(), before);
  });
}

test("経路の鍵を奪わず、全起点の元のバイト列をまとめて残し、別の会話に触れない", async t => {
  const { p, another, prompt, origin, route, session } = await fixture(t);
  await prompt("other", "bbbbbbbb");
  const other = join(p.routes, routeIndex("claude-code", "other") + ".json");
  const before = readFileSync(other);
  writeFileSync(origin, Buffer.from([0xff, 1]));
  const files = [origin, route, session, another()];
  const bytes = files.map(f => readFileSync(f));
  const release = await holdHere(lockFile(p, "route", index));
  try { await assert.rejects(recoverSession(p, index)); } finally { release(); }
  assert.ok(files.every(f => existsSync(f)));
  await recoverSession(p, index);
  const [dir] = readdirSync(p.quarantine);
  assert.match(dir, /^recovered-\d+$/);
  files.forEach((f, i) => {
    assert.ok(!existsSync(f));
    assert.deepEqual(readFileSync(join(p.quarantine, dir, relative(p.root, f))), bytes[i]);
  });
  assert.deepEqual(readFileSync(other), before);
  assert.equal(listSessionRefs(p).length, 1);
});

test("未知形式とリンクでは一部だけ退避しない", async t => {
  const { p, origin, route, session } = await fixture(t);
  writeFileSync(route, '{"v":2}');
  await assert.rejects(recoverSession(p, index));
  unlinkSync(route);
  symlinkSync(session, route);
  await assert.rejects(recoverSession(p, index));
  assert.ok(existsSync(origin) && existsSync(session));
});

test("索引を復旧すると別会話で既存の印を発行しない", async t => {
  const { p, key, principal, prompt } = await fixture(t);
  writeFileSync(principal, "broken");
  await recoverPrincipalIndex(p, key);
  assert.match(await prompt("other", "aaaaaaaa", "bbbbbbbb"), /bbbbbbbb/);
});

test("本人の復旧後の発言で /me を一度だけ呼ぶ", async t => {
  const { p, stub, prompt } = await fixture(t);
  const count = () => stub.requests.filter(q => q.url.endsWith("/me")).length;
  const n = count();
  await recoverIdentity(p);
  await prompt("first", "bbbbbbbb");
  assert.equal(count(), n + 1);
  await prompt("first");
  assert.equal(count(), n + 1);
});

test("塩の元のバイト列を退避して再生成", async t => {
  const { p, salt } = await fixture(t);
  const old = readFileSync(salt);
  await recoverSalt(p);
  assert.deepEqual(readFileSync(join(p.quarantine, readdirSync(p.quarantine)[0], relative(p.root, salt))), old);
  assert.notDeepEqual(fingerprintSalt(p), old);
});

test("二つ目のセッションの鍵が使用中なら一つ目も戻す", async t => {
  const { p, another, session, route, origin } = await fixture(t);
  const second = another();
  const refs = listSessionRefs(p).sort();
  const release = await holdHere(lockFile(p, "session", refs[1]));
  try { await assert.rejects(recoverSession(p, index)); } finally { release(); }
  assert.ok([second, session, route, origin].every(path => existsSync(path)));
  await recoverSession(p, index);
  assert.equal(listSessionRefs(p).length, 0);
});

test("索引の置換に失敗しても元のバイト列が残り、再試行できる", async t => {
  const { p, principal, key } = await fixture(t);
  const old = Buffer.from([255, 0, 13]);
  writeFileSync(principal, old);
  const { error } = await withWriteFaults(["efbig"], () => recoverPrincipalIndex(p, key));
  assert.ok(error);
  assert.deepEqual(readFileSync(principal), old);
  await recoverPrincipalIndex(p, key);
  assert.deepEqual(readFileSync(join(p.quarantine, readdirSync(p.quarantine)[0], relative(p.root, principal))), old);
});

test("隔離済みの索引を見つけ、再構築後は再度の復旧を促さない", async t => {
  const { p, principal, key } = await fixture(t);
  mkdirSync(p.quarantine);
  unlinkSync(principal);
  writeFileSync(join(p.quarantine, "principal-" + key + ".1.json"), "broken");
  assert.deepEqual(diagnose(p, Date.now()), [{ code: "principal-corrupt", id: key }]);
  await recoverPrincipalIndex(p, key);
  assert.deepEqual(diagnose(p, Date.now()), []);
});

test("未知の予約・セッションと退避先のリンクは復旧でも上書きしない", async t => {
  const { p, principal, key, session, salt } = await fixture(t);
  const future = '{"v":2}';
  writeFileSync(principal, future);
  await assert.rejects(recoverPrincipalIndex(p, key));
  assert.equal(readFileSync(principal, "utf8"), future);
  writeFileSync(session, future);
  await assert.rejects(recoverSession(p, index));
  assert.equal(readFileSync(session, "utf8"), future);
  const old = readFileSync(salt);
  symlinkSync(p.secret, p.quarantine);
  await assert.rejects(recoverSalt(p));
  assert.deepEqual(readFileSync(salt), old);
});

test("起点と経路だけでも衝突を検出し、未知版なら復旧を勧めない", async t => {
  const { p, session, origin, route } = await fixture(t);
  const record = JSON.parse(readFileSync(origin, "utf8"));
  writeFileSync(origin, JSON.stringify({ ...record, originHash: "b".repeat(64) }));
  const conflict = [{ code: "both-origins", id: index }];
  assert.deepEqual(diagnose(p, 0), conflict);
  unlinkSync(session);
  assert.deepEqual(diagnose(p, 0), conflict);
  unlinkSync(route);
  writeFileSync(origin, '{"v":2}');
  assert.deepEqual(diagnose(p, 0), [{ code: "unknown-format", id: index }]);
});

test("帰属不明の破損セッションとハードリンクでは退避を始めない", async t => {
  const { p, session, origin, route } = await fixture(t);
  const broken = join(p.sessions, "d".repeat(64) + ".json");
  writeFileSync(broken, "{");
  await assert.rejects(recoverSession(p, index));
  unlinkSync(broken);
  fs.linkSync(session, join(p.root, "alias"));
  await assert.rejects(recoverSession(p, index));
  assert.ok([session, origin, route].every(f => existsSync(f)));
  assert.ok(!existsSync(p.quarantine));
});

async function caches(t: TestContext) {
  const { p } = await fixture(t);
  const dir = join(p.root, "cache");
  const name = readdirSync(dir).find(n => n.startsWith("identity-"))!;
  const body = join(dir, name);
  const gen = join(p.root, name.replace("identity-", "identity-gen-"));
  const hold = join(p.root, "drain-hold", name.slice(9, -5) + "." + "a".repeat(32) + ".json");
  mkdirSync(dirname(hold), { recursive: true });
  writeFileSync(hold, '{"v":1,"kind":"failed"}');
  const key = "offline-" + "a".repeat(64);
  const offline = join(dir, key + ".json");
  writeFileSync(offline, Buffer.from([255, 0, 13]));
  const files = [body, offline, gen, hold];
  const bytes = files.map(f => readFileSync(f));
  const saved = (f: string) => join(p.quarantine, readdirSync(p.quarantine)[0], relative(p.root, f));
  return { p, body, gen, offline, files, bytes, saved, lock: lockFile(p, "cache", key) };
}

for (const fault of ["link", "busy", "success"]) {
  test("本人と通信失敗の一括退避 " + fault, async t => {
    const { p, files, bytes, saved, lock } = await caches(t);
    if (fault === "success") await recoverIdentity(p);
    else {
      if (fault === "link") symlinkSync(files[2], lock);
      const release = fault === "busy" ? await holdHere(lock) : () => {};
      try { await assert.rejects(recoverIdentity(p)); } finally { release(); }
      assert.ok(!existsSync(p.quarantine));
    }
    files.forEach((f, i) => {
      const moved = fault === "success" && i < 2;
      if (moved) {
        assert.ok(!existsSync(f));
        assert.equal(fs.statSync(saved(f)).mode & 0o777, 0o600);
      }
      assert.deepEqual(readFileSync(moved ? saved(f) : f), bytes[i]);
    });
  });
}

for (const fault of ["rename", "chmod", "recreate", "revoke", "future"]) {
  test("後続キャッシュの退避失敗 " + fault, async t => {
    const { p, body, offline, gen, bytes, saved } = await caches(t);
    fs.chmodSync(offline, 0o640);
    const rename = fs.renameSync;
    const chmod = fs.fchmodSync;
    let moved = false;
    fs.renameSync = (from, to) => {
      if (from === offline && fault !== "chmod") {
        if (fault === "recreate") writeFileSync(body, "new");
        if (fault === "revoke") writeFileSync(gen, '{"v":1,"gen":"' + "b".repeat(32) + '"}');
        throw new Error("rename");
      }
      rename(from, to);
      if (from === body) {
        moved = true;
        if (fault === "future") writeFileSync(offline, '{"v":2}');
      }
    };
    fs.fchmodSync = (fd, mode) => {
      if (fault === "chmod" && !existsSync(offline)) throw new Error("chmod");
      chmod(fd, mode);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(recoverIdentity(p), fault === "future" ? /安全/ : /rename|chmod/); }
    finally { fs.renameSync = rename; fs.fchmodSync = chmod; syncBuiltinESMExports(); }
    assert.ok(moved);
    if (fault === "recreate" || fault === "revoke") {
      assert.deepEqual(readFileSync(saved(body)), bytes[0]);
      if (fault === "recreate") assert.equal(readFileSync(body, "utf8"), "new");
      else assert.ok(!existsSync(body));
    } else assert.deepEqual(readFileSync(body), bytes[0]);
    assert.equal(fs.statSync(offline).mode & 0o777, 0o640);
    assert.deepEqual(readFileSync(offline), fault === "future" ? Buffer.from('{"v":2}') : bytes[1]);
  });
}

test("三件目の鍵がリンクに変わったら逆順に戻す", async t => {
  const { p, body, offline, bytes } = await caches(t);
  const key = "offline-" + "f".repeat(64);
  const last = join(dirname(body), key + ".json");
  writeFileSync(last, "{}");
  const rename = fs.renameSync;
  const link = fs.linkSync;
  const order: string[] = [];
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (from === offline) symlinkSync(last, lockFile(p, "cache", key) + "-wal");
  };
  fs.linkSync = (from, to) => {
    order.push(String(to));
    link(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(recoverIdentity(p), /安全/); }
  finally { fs.renameSync = rename; fs.linkSync = link; syncBuiltinESMExports(); }
  assert.deepEqual(order, [offline, body]);
  assert.deepEqual(readFileSync(body), bytes[0]);
  assert.deepEqual(readFileSync(offline), bytes[1]);
  assert.equal(readFileSync(last, "utf8"), "{}");
});

test("経路の移動に失敗しても元のモードを変えず、セッションを戻す", async t => {
  const { p, route, session } = await fixture(t);
  fs.chmodSync(route, 0o640);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === route) throw new Error("rename");
    rename(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(recoverSession(p, index), /rename/); }
  finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.equal(fs.statSync(route).mode & 0o777, 0o640);
  assert.ok(existsSync(session));
});
