// 明示的な診断と復旧。通常の読み込みに伴う自動隔離は行わない。
import { closeSync, fchmodSync, fstatSync, openSync, constants, readFileSync, lstatSync, mkdirSync, readdirSync, renameSync, linkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { principalKey, routeIndex, sessionRef } from "./ids";
import { newLockBudget, withCacheLock, withLocks, withRecoverySession } from "./lock";
import type { PrincipalTurns, SessionState } from "./model";
import {
  checkPrincipal, checkRoute, checkSession, isLockName, lockFile, readOriginRecord, readRegular,
  writeFileAtomic, writePrincipal, type StatePaths,
} from "./store";

/** 鍵は使用中でも開かず、通常ファイルの数だけを表示する。 */
export function lockCount(p: StatePaths) {
  roots(p);
  return names(p.locks).filter(n => isLockName(n) && lstatSync(join(p.locks, n)).isFile()).length;
}

export type Finding = {
  code: "both-origins" | "origin-unusable" | "route-lost" | "unknown-format" |
    "principal-corrupt" | "salt-invalid" | "hold-broken";
  id: string;
};
const hex = /^[a-f0-9]{64}$/;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const file = (dir: string, id: string) => join(dir, id + ".json");
function refuse(): never { throw new Error("安全に復旧できません"); }
function directory(dir: string) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) refuse();
  return !!st;
}
function regular(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1)) refuse();
  return st;
}
function roots(p: StatePaths) {
  const runtime = dirname(p.root);
  for (const d of [dirname(dirname(runtime)), dirname(runtime), runtime, p.root]) directory(d);
}
function names(dir: string) { return directory(dir) ? readdirSync(dir).sort() : []; }
function ids(dir: string) {
  return names(dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).map(n => n.slice(0, 64));
}
function json(path: string, strict = false): Record<string, unknown> | null {
  const r = readRegular(path);
  if (strict && r.kind === "unusable") refuse();
  if (r.kind !== "ok") return null;
  try { return JSON.parse(r.text); } catch { return null; }
}
function newer(v: Record<string, unknown> | null) { return typeof v?.v === "number" && v.v !== 1; }
function principalIds(p: StatePaths) {
  const keys = new Set(ids(p.principals));
  for (const name of names(p.quarantine)) {
    const m = /^principal-([a-f0-9]{64})\.\d+\.json$/.exec(name);
    if (m) keys.add(m[1]);
  }
  return keys;
}
function owner(s: SessionState) { return routeIndex(s.binding.agent, s.httpSessionId); }
function sessions(p: StatePaths, findings?: Finding[]) {
  const list: SessionState[] = [];
  for (const ref of ids(p.sessions)) {
    const path = file(p.sessions, ref);
    if (!findings) regular(path);
    const v = json(path, !findings);
    if (checkSession(v) !== "ok") {
      if (!findings) refuse(); // 帰属を確認できない状態で一部だけ復旧しない
      if (newer(v)) findings.push({ code: "unknown-format", id: ref });
      continue;
    }
    const s = v as unknown as SessionState;
    if (s.sessionRef !== ref || sessionRef({ ...s.binding, sessionId: s.httpSessionId }) !== ref) {
      if (!findings) refuse();
      continue;
    }
    list.push(s);
  }
  return list;
}

/** 復旧対象は完全な識別子か、一意な 12 桁だけで選ぶ。 */
export function recoveryId(p: StatePaths, kind: "session" | "principal", prefix: string) {
  roots(p);
  if (!hex.test(prefix) && !/^[a-f0-9]{12}$/.test(prefix)) refuse();
  const keys = kind === "principal" ? principalIds(p) : new Set([...ids(p.routes), ...ids(p.origins)]);
  for (const s of sessions(p, [])) keys.add(kind === "principal" ? principalKey(s.binding) : owner(s));
  const candidates = [...keys].filter(id => id.startsWith(prefix));
  return candidates.length === 1 ? candidates[0] : refuse();
}

/** ファイルの作成・隔離・鍵の取得・通信をせず、固定のコードと識別子だけを返す。 */
export function diagnose(p: StatePaths, _now: number): Finding[] {
  roots(p);
  const out: Finding[] = [];
  const origins = new Map<string, Set<string>>();
  const keys = principalIds(p);
  for (const s of sessions(p, out)) {
    const id = owner(s);
    if (!origins.has(id)) origins.set(id, new Set());
    origins.get(id)!.add(s.binding.originHash);
    if (Object.keys(s.turns).length) keys.add(principalKey(s.binding));
  }
  for (const id of new Set([...ids(p.routes), ...ids(p.origins), ...origins.keys()])) {
    const r = json(file(p.routes, id));
    const o = json(file(p.origins, id));
    if (newer(r) || newer(o)) {
      out.push({ code: "unknown-format", id });
      continue;
    }
    const hashes = origins.get(id) ?? new Set<string>();
    const origin = readOriginRecord(p, id);
    if (origin.kind === "unusable") out.push({ code: "origin-unusable", id });
    if (origin.kind === "ok") hashes.add(origin.value.originHash);
    if (checkRoute(r) !== "ok") out.push({ code: "route-lost", id });
    else if (typeof r?.originHash === "string") hashes.add(r.originHash);
    if (hashes.size > 1) out.push({ code: "both-origins", id });
  }
  for (const id of keys) {
    const v = json(file(p.principals, id));
    if (checkPrincipal(v) !== "ok") out.push({ code: newer(v) ? "unknown-format" : "principal-corrupt", id });
  }
  const boundaries = join(p.root, "boundaries");
  for (const name of names(boundaries)) {
    if (/^[a-f0-9]{64}-[a-f0-9]{64}\.json(\.prev)?$/.test(name) && newer(json(join(boundaries, name)))) {
      out.push({ code: "unknown-format", id: name.slice(0, 64) });
    }
  }
  try {
    directory(p.secret);
    const salt = join(p.secret, "fingerprint-salt");
    const st = regular(salt);
    if (st ? st.size !== 32 || readRegular(salt).kind !== "ok" : origins.size > 0) refuse();
  } catch { out.push({ code: "salt-invalid", id: digest("fingerprint-salt") }); }
  const holds = join(p.root, "drain-hold");
  try {
    for (const name of names(holds)) {
      const m = /^([a-f0-9]{64})\./.exec(name);
      if (!m) continue;
      const v = json(join(holds, name));
      if (/^[a-f0-9]{64}\.[a-f0-9]{32}\.json$/.test(name) && v?.v === 1 &&
          (v.kind === "failed" || (v.kind === "sending" && Number.isSafeInteger(v.until)))) continue;
      out.push({ code: newer(v) ? "unknown-format" : "hold-broken", id: m[1] });
    }
  } catch { out.push({ code: "hold-broken", id: digest("drain-hold") }); }
  return out;
}

function checkedLock(p: StatePaths, kind: Parameters<typeof lockFile>[1], id: string) {
  directory(p.locks);
  const path = lockFile(p, kind, id);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) regular(path + suffix);
  return path;
}
function locked(p: StatePaths, kind: "route" | "principal", id: string, fn: () => void) {
  roots(p);
  if (!hex.test(id)) refuse();
  return withLocks({ [kind]: checkedLock(p, kind, id) }, newLockBudget({ deadline: Date.now() + 2000 }),
    { now: Date.now, sleep, op: "recover", stage: "write" }, fn);
}

// 元の相対パスを保つ。退避先は毎回排他的に作り、同じ時刻の別の復旧と混ぜない。
function destination(p: StatePaths) {
  directory(p.quarantine);
  mkdirSync(p.quarantine, { recursive: true, mode: 0o700 });
  for (let n = Date.now(); ; n++) {
    const base = join(p.quarantine, "recovered-" + n);
    try { mkdirSync(base, { mode: 0o700 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; throw e; }
    return (path: string) => {
      const to = join(base, relative(p.root, path));
      roots(p);
      if (!directory(p.quarantine) || !directory(base)) refuse();
      if (!directory(dirname(to))) mkdirSync(dirname(to), { mode: 0o700 });
      return to;
    };
  }
}

type Move = { path: string; to: string; dev: number; ino: number };

// rename に成功した時点で戻す対象に含める。移動前のファイルには chmod しない。
function transfer(path: string, to: string, done: Move[]) {
  if (!directory(dirname(path)) || !regular(path) || newer(json(path, true))) refuse();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || regular(to)) refuse();
    renameSync(path, to);
    const moved = regular(to);
    if (!moved || moved.dev !== st.dev || moved.ino !== st.ino) refuse();
    done.push({ path, to, dev: st.dev, ino: st.ino });
    fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
}

// link は元の名前が再作成されていれば失敗する。退避先のすり替えも拒む。
function restore(p: StatePaths, { path, to, dev, ino }: Move) {
  roots(p);
  for (const dir of [p.quarantine, dirname(dirname(to)), dirname(to), dirname(path)]) {
    if (!directory(dir)) refuse();
  }
  const st = regular(to);
  if (!st || st.dev !== dev || st.ino !== ino) refuse();
  linkSync(to, path);
  unlinkSync(to);
}

/** 会話の鍵の中で対象を確定し、起点を最後に移す。途中で失敗したら逆順に戻す。 */
export async function recoverSession(p: StatePaths, index: string) {
  await locked(p, "route", index, () => {
    const paths = sessions(p).filter(s => owner(s) === index).map(s => file(p.sessions, s.sessionRef));
    for (const dir of [p.routes, p.origins]) {
      directory(dir);
      const path = file(dir, index);
      if (regular(path)) paths.push(path);
    }
    if (!paths.length || paths.some(path => newer(json(path, true)))) refuse();
    const dest = destination(p);
    const done: Move[] = [];
    function underLock(path: string, fn: () => void) {
      if (dirname(path) === p.sessions) {
        withRecoverySession(checkedLock(p, "session", basename(path, ".json")), fn);
      } else fn();
    }
    try {
      for (const path of paths) underLock(path, () => transfer(path, dest(path), done));
    } catch (e) {
      for (const move of done.reverse()) {
        try { underLock(move.path, () => restore(p, move)); } catch { /* 競合時は退避先を残す */ }
      }
      throw e;
    }
  });
}

// 無効化はキャッシュの鍵を待たずに世代を置換・削除する。復元時にも照合する。
function generation(p: StatePaths, path: string) {
  const name = basename(path);
  if (!name.startsWith("identity-")) return null;
  const gen = join(p.root, name.replace("identity-", "identity-gen-"));
  if (!regular(gen)) return null;
  const r = readRegular(gen);
  return r.kind === "ok" ? r.text : refuse();
}

/** キャッシュの本体と通信失敗の記録を退避する。世代・鍵・送信中の保留印は残す。 */
export async function recoverIdentity(p: StatePaths) {
  roots(p);
  const dir = join(p.root, "cache");
  const paths = names(dir).filter(n => /^(identity|offline)-[a-f0-9]{64}\.json$/.test(n)).map(n => join(dir, n));
  if (!paths.length) return;
  function underLock(path: string, fn: () => void) {
    roots(p);
    const key = basename(path, ".json");
    checkedLock(p, "cache", key);
    return withCacheLock(p, key, { deadline: Date.now() + 50 }, () => {
      roots(p);
      checkedLock(p, "cache", key);
      fn();
    });
  }
  // 鍵を重ねず全件を検査し、退避・復元の際にも一つずつ取り直す。
  for (const path of paths) {
    await underLock(path, () => {
      if (!directory(dir) || !regular(path) || newer(json(path, true))) refuse();
      generation(p, path);
    });
  }
  const dest = destination(p);
  const done: Move[] = [];
  const generations = new Map<string, string | null>();
  try {
    for (const path of paths) {
      await underLock(path, () => {
        generations.set(path, generation(p, path));
        transfer(path, dest(path), done);
      });
    }
  } catch (e) {
    for (const move of done.reverse()) {
      try {
        await underLock(move.path, () => {
          if (generation(p, move.path) === generations.get(move.path)) restore(p, move);
        });
      } catch { /* 鍵・世代・元の名前を確認できなければ退避先を残す */ }
    }
    throw e;
  }
}

// 置換失敗時にも再試行できるよう、元ファイルのリンク数を変えずに複製する。
function backup(p: StatePaths, path: string) {
  const bytes = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
  writeFileAtomic(destination(p)(path), bytes);
}

/** 既存の予約も残し、同じ接続先・本人の全セッションから印を補う。 */
export async function recoverPrincipalIndex(p: StatePaths, key: string) {
  await locked(p, "principal", key, () => {
    directory(p.principals);
    const path = file(p.principals, key);
    const old = regular(path);
    const v = json(path, true);
    if (newer(v)) refuse();
    const value: PrincipalTurns = checkPrincipal(v) === "ok" ? v as PrincipalTurns : { v: 1, reserved: {} };
    for (const s of sessions(p)) {
      if (principalKey(s.binding) !== key) continue;
      for (const [turn, t] of Object.entries(s.turns)) {
        if (!/^[a-f0-9]{8}$/.test(turn) || turn !== t.turn) refuse();
        value.reserved[turn] = { sessionRef: s.sessionRef, at: t.createdAt };
      }
    }
    if (old) backup(p, path);
    writePrincipal(p, key, value);
  });
}

/** 旧い塩を保存してから、同じディレクトリの一時ファイルから新しい塩に置換する。 */
export async function recoverSalt(p: StatePaths) {
  await locked(p, "principal", digest("fingerprint-salt"), () => {
    directory(p.secret);
    const path = join(p.secret, "fingerprint-salt");
    if (regular(path)) backup(p, path);
    writeFileAtomic(path, randomBytes(32));
  });
}
