// 本人（/me・/health）と、本人・通信失敗のキャッシュ（Phase 3C 決めること 4・5・11・14）。
// - 本体: state/runtime/v1/cache/identity-<sha256([url, keyFingerprint, projectId])>.json（5 分）
// - 通信失敗: state/runtime/v1/cache/offline-<sha256([url, keyFingerprint])>.json（接続の確立の失敗だけ。30 秒。プロジェクトをまたいで共有）
// - 無効化の世代: state/runtime/v1/identity-gen-<本体と同じ sha>.json（cache/ と別の場所。401 / 403 で切り替える）
// - 送信役の保留印: state/runtime/v1/drain-hold/<本体と同じ sha>.<印ごとの乱数>.json（Phase 3D 決めること 3 (i)）。
//   通信中は {"v":1,"kind":"sending","until":<時刻>}、401・403 を受けた後は {"v":1,"kind":"failed"}。印は書き換えない。
// 本体は保存したときの世代（gen）と版（ver）を持ち、gen が今の世代と違えば読み・書き・採用のすべてで断る（revoked）。
// 書き込みは書き手ごとに一意の一時ファイルから置換し、他の書き手の一時ファイルと世代のファイルは消さない。
import { createHash, randomBytes } from "node:crypto";
import { linkSync, lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createClient } from "../../../client/src/client";
import { IsacError } from "../../../client/src/errors";
import { LockTimeout, withCacheLock } from "../../../runtime/src/turn/lock";
import type { SessionBinding } from "../../../runtime/src/turn/model";
import { writeFileAtomic, type StatePaths } from "../../../runtime/src/turn/store";
import type { Identity } from "../../../runtime/src/turn/turnops";
import type { HookConfig } from "./config";
import { CLAUDE_AGENT } from "./input";
import { isTransportError, type TransportError } from "./transport";

/** 本人のキャッシュの有効期間（ちょうどで期限切れ）。 */
export const IDENTITY_TTL_MS = 300_000;
/** 接続の確立の失敗の記録の有効期間（ちょうどで期限切れ）。 */
export const OFFLINE_TTL_MS = 30_000;
/** 接続の確立の時間切れ。/me・鍵なしの /health の期限も 今 + これ で区切る。 */
export const CONNECT_TIMEOUT_MS = 1_000;
/** /health の期限の上限（残り時間と短い方。決めること 14・§4 の短い /health）。 */
export const HEALTH_TIMEOUT_MS = 500;

export type CacheState = "fresh" | "expired" | "revoked" | "invalid" | "absent";
/** 無効化の世代（gen。読めなければ ""）と、本体の版（ver。本体が無い・壊れていれば null）。 */
export type CacheStamp = { gen: string; ver: string | null };

/** 送信役が取った保留印 1 件。 */
export type Hold = {
  name: string;
  /** 自分の印だけを消す（failed の印は消えない） */
  release(): void;
  /** 401・403 を受けた: failed の印を新しい名前で書き、書けたら自分の sending を消す。書けなければ false（sending が残る） */
  fail(): boolean;
};

export type IdentityStore = {
  read(now: number): { state: CacheState; identity: Identity | null; stamp: CacheStamp };
  /** withCacheLock の中で stamp が同じときだけ書く。書けなければ、先に書かれた値が本人・所属とも同じときだけ "same" */
  save(i: Identity, now: number, stamp: CacheStamp): Promise<"saved" | "same" | "rejected">;
  /** 世代のファイルを置換で切り替え、失敗したら世代のファイルを消す。どちらもできなければ "failed"（本体の削除は成功に数えない） */
  revoke(): Promise<"revoked" | "failed">;
  /** withCacheLock の中で、gen が今の世代と違う本体だけを消す */
  sweepStaleBody(): Promise<void>;
  /** HTTP 0 回で今の無効化の世代を読む（欠落・破損・読めなければ null = 本体を使わない） */
  genNow(): string | null;
  /** /me の前に世代を確立する（無ければ O_EXCL で作る。競合したら先の値）。確立できなければ null */
  establishGen(): Promise<string | null>;
  offline(now: number): boolean;
  markOffline(now: number): void;
  clearOffline(): void;
  /**
   * 本人のキャッシュの鍵の下で、本体が fresh・expired で印が 1 つも無いことを確かめ、sending の印を書く。
   * どれかが違う・鍵を取れない・書けないときは null。鍵は戻る前に放す。
   */
  hold(until: number): Promise<Hold | null>;
  /** own の名前を除いて、このプロジェクトの印があるか。drain-hold/ を読めなければ true（書きかけの一時ファイルは数えない） */
  held(own?: ReadonlySet<string>): boolean;
  /** 人の側の照合が解いてよい印（failed と、until < now の sending）の名前。読めない・壊れた印は入れない */
  releasableHolds(now: number): string[];
  /** 挙げた名前の印だけを消す（このプロジェクトの印でない名前は無視。消せなければ残る） */
  dropHolds(names: string[]): void;
};

/** キャッシュの置き場を決める値（Ruling P6。CLI の経路でも ResolvedConfig と塩から作れるように狭める）。 */
export type StoreConfig = Pick<HookConfig, "baseUrl" | "keyFingerprint" | "projectId">;

export type IdentityStoreOptions = {
  /** キャッシュの鍵の待ちに使う時計（既定 Date.now）。待ちは min(50 ms, deadline まで) */
  clock?: () => number;
  /** キャッシュの鍵の期限（既定 clock() + 50）。 */
  deadline?: () => number;
  /** 状態の時計（hold が本体を確かめるときの今。既定 Date.now） */
  now?: () => number;
  /** 診断（理由と件数だけ）。キャッシュの鍵が取れなかったときなど */
  diag?: (d: { op: "identity-cache"; reason: "LOCK_TIMEOUT" | "LOCK_ERROR"; count: 1 }) => void;
  /**
   * 試験用の差し込み口。failGenReplace・failGenUnlink: revoke の世代の置換・削除を失敗させる。
   * beforeGenLink: establishGen が世代のファイルを link で置く直前に呼ぶ（作成の競合の模擬）。
   * failHoldSending・failHoldFailed: 保留印（sending・failed）の書き込みを失敗させる。failHoldRemove: 印の削除を失敗させる。
   */
  faults?: {
    failGenReplace?: boolean; failGenUnlink?: boolean; beforeGenLink?: () => void;
    failHoldSending?: boolean; failHoldFailed?: boolean; failHoldRemove?: boolean;
  };
};

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const unique = (): string => randomBytes(16).toString("hex");
const GEN_RE = /^[0-9a-f]{32}$/;
const HOLD_RE = /^[0-9a-f]{64}\.[0-9a-f]{32}\.json$/;

/** キャッシュのファイルのパス（試験からも使う）。 */
export function cacheFiles(
  paths: StatePaths, cfg: StoreConfig,
): { body: string; offline: string; gen: string; lockKey: string; holdDir: string; holdPrefix: string } {
  const id = sha256(JSON.stringify([cfg.baseUrl, cfg.keyFingerprint, cfg.projectId]));
  const off = sha256(JSON.stringify([cfg.baseUrl, cfg.keyFingerprint]));
  const cache = join(paths.root, "cache");
  return {
    body: join(cache, `identity-${id}.json`),
    offline: join(cache, `offline-${off}.json`),
    gen: join(paths.root, `identity-gen-${id}.json`),
    lockKey: `identity-${id}`,
    holdDir: join(paths.root, "drain-hold"),
    holdPrefix: `${id}.`,
  };
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

type Body = { identity: Identity; fetchedAt: number; gen: string; ver: string };

/** 本体を読む。無ければ "absent"、壊れている・形が違えば "invalid"（ver が読めればそれも返す）。 */
function readBody(file: string): { kind: "absent" } | { kind: "invalid"; ver: string | null } | { kind: "ok"; body: Body } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "invalid", ver: null };
  }
  let j: unknown;
  try { j = JSON.parse(text); } catch { return { kind: "invalid", ver: null }; }
  if (!isRec(j)) return { kind: "invalid", ver: null };
  const ver = typeof j.ver === "string" ? j.ver : null;
  const i = j.identity;
  if (
    j.v !== 1 || typeof j.gen !== "string" || ver === null || !Number.isSafeInteger(j.fetchedAt) || !isRec(i) ||
    typeof i.principal !== "string" || i.principal === "" || !isStrOrNull(i.userId) || !isStrOrNull(i.teamId) ||
    !(i.sharedAdmin === null || typeof i.sharedAdmin === "boolean")
  ) return { kind: "invalid", ver };
  return {
    kind: "ok",
    body: {
      identity: { principal: i.principal, userId: i.userId, teamId: i.teamId, sharedAdmin: i.sharedAdmin as boolean | null },
      fetchedAt: j.fetchedAt as number, gen: j.gen, ver,
    },
  };
}

function readGen(file: string): string | null {
  try {
    const j: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRec(j) && j.v === 1 && typeof j.gen === "string" && GEN_RE.test(j.gen) ? j.gen : null;
  } catch {
    return null;
  }
}

/** 人の側の照合が解いてよい印か。 */
function releasableHold(file: string, now: number): boolean {
  try {
    const j: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRec(j) || j.v !== 1) return false;
    if (j.kind === "failed") return true;
    return j.kind === "sending" && Number.isSafeInteger(j.until) && (j.until as number) < now;
  } catch {
    return false;
  }
}

const sameIdentity = (a: Identity, b: Identity): boolean => a.principal === b.principal && a.teamId === b.teamId;

/** 本人のキャッシュ（Ruling P6: 置き場は接続先・鍵の指紋・プロジェクトだけで決める）。 */
export function identityStore(paths: StatePaths, cfg: StoreConfig, o: IdentityStoreOptions = {}): IdentityStore {
  const f = cacheFiles(paths, cfg);
  const clock = o.clock ?? Date.now;

  async function locked<T>(fn: () => T, onTimeout: T): Promise<T> {
    const deadline = o.deadline ? o.deadline() : clock() + 50;
    try {
      return await withCacheLock(paths, f.lockKey, { deadline, now: clock }, fn);
    } catch (e) {
      if (e instanceof IsacError && e.code === "CONFIG") return onTimeout;
      try { o.diag?.({ op: "identity-cache", reason: e instanceof LockTimeout ? "LOCK_TIMEOUT" : "LOCK_ERROR", count: 1 }); } catch { /* 診断の失敗は無視 */ }
      return onTimeout;
    }
  }

  /** このプロジェクトの印の名前（書きかけの一時ファイルは . で始まるので接頭辞で外れる）。読めなければ null */
  function listHolds(): string[] | null {
    try {
      return readdirSync(f.holdDir).filter((n) => n.startsWith(f.holdPrefix));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
      // 無いのは印なし。先の無いリンクは「読めない」
      try { lstatSync(f.holdDir); return null; } catch { return []; }
    }
  }
  const ownHoldName = (n: string): boolean => n.startsWith(f.holdPrefix) && HOLD_RE.test(n);
  function writeHold(content: { v: 1; kind: "sending"; until: number } | { v: 1; kind: "failed" }): string | null {
    if (paths.allowed?.() === false) return null;
    const name = `${f.holdPrefix}${unique()}.json`;
    try {
      if (content.kind === "sending" ? o.faults?.failHoldSending : o.faults?.failHoldFailed) throw new Error("injected");
      writeFileAtomic(join(f.holdDir, name), JSON.stringify(content));
      return name;
    } catch {
      return null;
    }
  }
  function removeHold(name: string): void {
    if (paths.allowed?.() === false) return;
    try {
      if (o.faults?.failHoldRemove) throw new Error("injected");
      unlinkSync(join(f.holdDir, name));
    } catch { /* 無くてよい。消せなければ保留のまま */ }
  }

  const store: IdentityStore = {
    genNow: () => readGen(f.gen),

    read(now) {
      const gen = readGen(f.gen);
      const b = readBody(f.body);
      if (b.kind === "absent") return { state: "absent", identity: null, stamp: { gen: gen ?? "", ver: null } };
      if (b.kind === "invalid") return { state: "invalid", identity: null, stamp: { gen: gen ?? "", ver: b.ver } };
      const stamp = { gen: gen ?? "", ver: b.body.ver };
      // 取得時刻が未来なら壊れたものとして扱う
      if (b.body.fetchedAt > now) return { state: "invalid", identity: null, stamp };
      // 世代が読めない・本体の世代が今と違えば、無効にしたものとして使わない
      if (gen === null || b.body.gen !== gen) return { state: "revoked", identity: null, stamp };
      const state: CacheState = now - b.body.fetchedAt >= IDENTITY_TTL_MS ? "expired" : "fresh";
      return { state, identity: { ...b.body.identity }, stamp };
    },

    async save(i, now, stamp) {
      return locked((): "saved" | "same" | "rejected" => {
        const gen = readGen(f.gen);
        // 世代が読んだときと違えば、値が同じでも書かない
        if (gen === null || gen !== stamp.gen) return "rejected";
        const b = readBody(f.body);
        const curVer = b.kind === "absent" ? null : b.kind === "invalid" ? b.ver : b.body.ver;
        if (curVer === stamp.ver) {
          const body = { v: 1, identity: i, fetchedAt: now, gen, ver: unique() };
          try {
            writeFileAtomic(f.body, JSON.stringify(body));
          } catch {
            return "rejected";
          }
          return "saved";
        }
        // 版が進んでいる: 同じ世代で先に保存された有効な本人・所属が今回と同じときだけ使ってよい
        if (b.kind === "ok" && b.body.gen === gen && sameIdentity(b.body.identity, i)) return "same";
        return "rejected";
      }, "rejected");
    },

    async revoke() {
      if (paths.allowed?.() === false) return "failed";
      let result: "revoked" | "failed" = "failed";
      try {
        // (1) 世代のファイルを新しい一意の値に置換する
        if (o.faults?.failGenReplace) throw new Error("injected");
        writeFileAtomic(f.gen, JSON.stringify({ v: 1, gen: unique() }));
        result = "revoked";
      } catch {
        // (2) 置換できなければ、世代のファイル自体を消して失効させる
        try {
          if (o.faults?.failGenUnlink) throw Object.assign(new Error("injected"), { code: "EINJECTED" });
          if (paths.allowed?.() === false) return "failed";
          unlinkSync(f.gen);
          result = "revoked";
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") result = "revoked";
        }
      }
      // 本体は消さない（掃除は sweepStaleBody。本体の削除は無効化の成功に数えない）
      return result;
    },

    async sweepStaleBody() {
      await locked(() => {
        const gen = readGen(f.gen);
        const b = readBody(f.body);
        if (b.kind === "absent") return;
        // 今の世代で書かれた有効な本体は消さない
        if (b.kind === "ok" && gen !== null && b.body.gen === gen) return;
        try { unlinkSync(f.body); } catch { /* 消せなくても使われない */ }
      }, undefined);
    },

    async establishGen() {
      if (paths.allowed?.() === false) return null;
      const g = readGen(f.gen);
      if (g !== null) return g;
      const fresh = unique();
      let exists = false;
      try { lstatSync(f.gen); exists = true; } catch { exists = false; }
      if (exists) {
        // 壊れている・読めない: 新しい一意の世代で置き換える（世代が変わるので、既存の本体は使われない）
        try { writeFileAtomic(f.gen, JSON.stringify({ v: 1, gen: fresh })); } catch { return null; }
        return readGen(f.gen);
      }
      // 無い: 一意の一時ファイルを作り、link で排他的に置く。先を越されたら先の値を使う（上書きしない）
      const dir = dirname(f.gen);
      const tmp = join(dir, `.${basename(f.gen)}.${process.pid}.${unique()}.tmp`);
      try {
        writeFileAtomic(tmp, JSON.stringify({ v: 1, gen: fresh }));
      } catch {
        return null;
      }
      try {
        o.faults?.beforeGenLink?.();
        if (paths.allowed?.() === false) return null;
        linkSync(tmp, f.gen);
        return fresh;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return readGen(f.gen);
        return null;
      } finally {
        try { unlinkSync(tmp); } catch { /* 無くてよい */ }
      }
    },

    offline(now) {
      try {
        const j: unknown = JSON.parse(readFileSync(f.offline, "utf8"));
        if (!isRec(j) || j.v !== 1 || !Number.isSafeInteger(j.at)) return false;
        const at = j.at as number;
        return at <= now && now - at < OFFLINE_TTL_MS;
      } catch {
        return false;
      }
    },
    markOffline(now) {
      if (paths.allowed?.() === false) return;
      try { writeFileAtomic(f.offline, JSON.stringify({ v: 1, at: now })); } catch { /* 残せなくてもよい */ }
    },
    clearOffline() {
      if (paths.allowed?.() === false) return;
      try { unlinkSync(f.offline); } catch { /* 無くてよい */ }
    },

    async hold(until) {
      return locked((): Hold | null => {
        const state = store.read((o.now ?? Date.now)()).state;
        if ((state !== "fresh" && state !== "expired") || store.held()) return null;
        const name = writeHold({ v: 1, kind: "sending", until });
        if (name === null) return null;
        return {
          name,
          release: () => removeHold(name),
          fail: () => {
            // 先に failed を書く（印が 1 つも無い瞬間を作らない）
            if (writeHold({ v: 1, kind: "failed" }) === null) return false;
            removeHold(name);
            return true;
          },
        };
      }, null);
    },
    held(own) {
      const names = listHolds();
      return names === null || names.some((n) => !own?.has(n));
    },
    releasableHolds(now) {
      return (listHolds() ?? []).filter((n) => ownHoldName(n) && releasableHold(join(f.holdDir, n), now));
    },
    dropHolds(names) {
      for (const n of names) if (ownHoldName(n)) removeHold(n);
    },
  };
  return store;
}

/**
 * 処理の開始時に使った本人（start）が今も有効か（HTTP 0 回。ターン付き操作の stillValid の本人の部分）。
 * 世代が開始時と同じ（世代のファイルと、読んだ本体の stamp の両方。2 つの読み取りの間の取り直しも見分ける）で、
 * キャッシュの本人・所属が開始時と同じこと（版は比べない: 強制の /me が同じ本人・所属を書き直しても有効のまま）。
 * 設定の解決し直し（接続先・鍵・起点・プロジェクト）は呼び出し側（Hook・ターン付き CLI）が行う。
 */
export function cacheStillValid(store: IdentityStore, start: { gen: string; identity: Identity }, now: number): boolean {
  if (store.genNow() !== start.gen) return false;
  const r = store.read(now);
  if ((r.state !== "fresh" && r.state !== "expired") || r.identity === null) return false;
  if (r.stamp.gen !== start.gen) return false;
  return sameIdentity(r.identity, start.identity);
}

export type HealthResult = { kind: "ok"; authRequired: boolean } | { kind: "unreachable" } | { kind: "slow" } | { kind: "invalid" };

/**
 * 期限付きの GET /health（鍵は送らない）。期限は deadline と clock() + 500 ms の短い方。
 * 有効な成功応答（200 で auth_required が真偽値の JSON）だけを ok とする。接続の確立の失敗は unreachable、
 * 接続した後の時間切れは slow、それ以外（5xx・壊れた本文・リダイレクト）は invalid。
 */
export async function health(transport: typeof fetch, baseUrl: string, deadline: number, clock: () => number): Promise<HealthResult> {
  return (await healthDetailed(transport, baseUrl, deadline, clock)).result;
}

type HealthDetail = { result: HealthResult; failure: TransportError | null };

async function healthDetailed(transport: typeof fetch, baseUrl: string, deadline: number, clock: () => number): Promise<HealthDetail> {
  const ms = Math.min(deadline - clock(), HEALTH_TIMEOUT_MS);
  if (ms <= 0) return { result: { kind: "slow" }, failure: null };
  let res: Response;
  let text: string;
  try {
    res = await transport(baseUrl + "/health", { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(ms), redirect: "error" });
    text = await res.text();
  } catch (e) {
    if (isTransportError(e)) {
      if (e.reason === "redirect" || e.reason === "INVALID_RESPONSE") return { result: { kind: "invalid" }, failure: e };
      return { result: e.phase === "connect" ? { kind: "unreachable" } : { kind: "slow" }, failure: e };
    }
    return { result: { kind: "unreachable" }, failure: null };
  }
  if (res.status !== 200) return { result: { kind: "invalid" }, failure: null };
  try {
    const j: unknown = JSON.parse(text);
    if (isRec(j) && typeof j.auth_required === "boolean") return { result: { kind: "ok", authRequired: j.auth_required }, failure: null };
  } catch { /* 壊れた本文 */ }
  return { result: { kind: "invalid" }, failure: null };
}

export type ResolveResult =
  | { kind: "ok"; identity: Identity; fetched: boolean; gen: string }
  | { kind: "unknown"; reason: "unreachable" | "slow" | "unsupported" | "invalid" | "offline" | "conflict" | "revoke-failed" }
  | { kind: "auth"; status: 401 | 403 };

export type ResolveOptions = {
  /** 状態に残す時計（取得時刻・期限） */
  now(): number;
  /** 呼び出しの期限の時計（deadline と同じ時計） */
  clock(): number;
  deadline: number;
  fetch: typeof fetch;
  allowed?(): boolean;
  /** 新しいキャッシュも使わず、必ず /me（鍵なしなら /health）を呼ぶ。通信失敗の記録も読まない */
  force?: boolean;
  /** 通信失敗の記録を読まない（ターン付き CLI の明示の操作）。成功したら記録は消す */
  ignoreOffline?: boolean;
  /**
   * 送信役の照合: 無効化の世代がこの値と違えば、世代を作らず HTTP 0 回で conflict。保存もこの世代のときだけ通る。
   * 指定したときは保留印を解かない。
   */
  expectGen?: string;
  /**
   * 401 / 403 のとき、ここでキャッシュを無効にするか（既定 true）。ターン付き CLI は turnops が ctx.revoke を 1 回呼ぶので false にする
   * （世代を 2 回進めない）。
   */
  revokeOnAuth?: boolean;
};

/**
 * 接続の確立の失敗（通信失敗として 30 秒残す）。送り口の接続の時間切れ・誤りのほか、接続の確立の前に中断された場合も、
 * その要求に割り当てた時間を全体の期限で削られずに使い切ったとき（full）は失敗に数える。/me は期限を 今 + 1,000 ms
 * （接続の時間切れと同じ）にするので、呼び出し元の中断が送り口の接続の時間切れより先に来るため。全体の期限で削られた中断は数えない。
 */
const connectFailed = (e: TransportError | null, full: boolean): boolean =>
  e !== null && e.phase === "connect" && (e.reason !== "aborted" || full);

/**
 * 本人を決める。新しいキャッシュがあれば HTTP 0 回。無ければ（期限切れ・無効・壊れている・無い）世代を確立してから、
 * 鍵があれば GET /me（期限は min(deadline, clock() + 1,000) の Client をそのたびに作る）、鍵が無ければ /health の auth_required:false で匿名。
 * /me に対応していなければ（404 など）unsupported で、鍵を外して試さない。401 / 403 は（revokeOnAuth なら）無効にして auth。
 * 保存できなかった応答は使わない（conflict）。接続の確立の失敗で通信失敗を残し、どこかで応答を得たら消す。
 * expectGen の無い（人の側の）照合が保存まで通ったら、送る前に控えた保留印を解く。
 */
export async function resolveIdentity(
  store: IdentityStore, cfg: Pick<HookConfig, "baseUrl" | "apiKey">, o: ResolveOptions,
): Promise<ResolveResult> {
  const force = o.force === true;
  const expect = o.expectGen;
  if (expect !== undefined && store.genNow() !== expect) return { kind: "unknown", reason: "conflict" };
  // 照合の後にも世代は変わりうるので、本体を読むたびにその読みの世代も照らす
  const moved = (s: CacheStamp): boolean => expect !== undefined && s.gen !== expect;
  if (!force) {
    const r = store.read(o.now());
    if (moved(r.stamp)) return { kind: "unknown", reason: "conflict" };
    if (r.state === "fresh" && r.identity) return { kind: "ok", identity: r.identity, fetched: false, gen: r.stamp.gen };
  }
  if (!force && !o.ignoreOffline && store.offline(o.now())) return { kind: "unknown", reason: "offline" };
  // expectGen があるときは作らず待たない（上の照合から /me の開始まで await を挟まない）
  if (o.allowed?.() === false) return { kind: "unknown", reason: "conflict" };
  const gen = expect ?? (await store.establishGen());
  if (gen === null) return { kind: "unknown", reason: "conflict" };
  const before = store.read(o.now());
  if (moved(before.stamp)) return { kind: "unknown", reason: "conflict" };
  const stamp: CacheStamp = { gen, ver: before.stamp.ver };
  const startedAt = o.clock();
  const deadline = Math.min(o.deadline, startedAt + CONNECT_TIMEOUT_MS);
  // 残り時間が無ければ新しい通信を始めない
  if (deadline - o.clock() <= 0) return { kind: "unknown", reason: "slow" };
  // 失敗の確定の後に始めた照合だけが保留を解けるので、送る前に控える（照合の途中に増えた印は残る）
  const releasable = expect === undefined ? store.releasableHolds(o.now()) : [];

  let identity: Identity;
  if (cfg.apiKey !== null) {
    let failure: TransportError | null = null;
    const tracked = (async (input: string | URL | Request, init?: RequestInit) => {
      try {
        return await o.fetch(input, init);
      } catch (e) {
        failure = isTransportError(e) ? e : null;
        throw e;
      }
    }) as typeof fetch;
    const client = createClient({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, fetch: tracked, deadline, now: o.clock, actor: CLAUDE_AGENT });
    try {
      const me = await client.me();
      if (o.allowed?.() === false) return { kind: "unknown", reason: "conflict" };
      store.clearOffline();
      identity = { principal: `user:${me.user_id}`, userId: me.user_id, teamId: me.team_id, sharedAdmin: me.is_shared_admin_key };
    } catch (e) {
      if (o.allowed?.() === false) return { kind: "unknown", reason: "conflict" };
      const code = e instanceof IsacError ? e.code : "INTERNAL";
      if (code === "AUTH" || code === "DENIED") {
        store.clearOffline();
        const status = code === "AUTH" ? 401 : 403;
        if (o.revokeOnAuth !== false && (await store.revoke()) === "failed") return { kind: "unknown", reason: "revoke-failed" };
        return { kind: "auth", status };
      }
      const f = failure as TransportError | null;
      if (f !== null) {
        if (connectFailed(f, deadline - startedAt >= CONNECT_TIMEOUT_MS)) {
          store.markOffline(o.now());
          return { kind: "unknown", reason: "unreachable" };
        }
        if (f.phase === "connect") return { kind: "unknown", reason: "unreachable" };
        if (f.reason === "redirect" || f.reason === "INVALID_RESPONSE") return { kind: "unknown", reason: "invalid" };
        return { kind: "unknown", reason: "slow" };
      }
      // HTTP の応答は得た（失敗の記録は消す）
      store.clearOffline();
      if (code === "NOT_FOUND" || code === "INVALID_INPUT") return { kind: "unknown", reason: "unsupported" };
      return { kind: "unknown", reason: "invalid" };
    }
  } else {
    const h = await healthDetailed(o.fetch, cfg.baseUrl, deadline, o.clock);
    if (o.allowed?.() === false) return { kind: "unknown", reason: "conflict" };
    // 鍵なしの /health は 500 ms まで。その 500 ms を削られずに使い切って接続できなければ失敗に数える
    if (connectFailed(h.failure, deadline - startedAt >= HEALTH_TIMEOUT_MS)) store.markOffline(o.now());
    else if (h.result.kind === "ok" || h.result.kind === "invalid") store.clearOffline();
    switch (h.result.kind) {
      case "ok":
        // 認証が要るのに鍵が無ければ本人は決まらない
        if (h.result.authRequired) return { kind: "unknown", reason: "unsupported" };
        identity = { principal: "anonymous", userId: null, teamId: null, sharedAdmin: null };
        break;
      case "unreachable": return { kind: "unknown", reason: "unreachable" };
      case "slow": return { kind: "unknown", reason: "slow" };
      default: return { kind: "unknown", reason: "invalid" };
    }
  }
  const saved = await store.save(identity, o.now(), stamp);
  if (o.allowed?.() === false || saved === "rejected") return { kind: "unknown", reason: "conflict" };
  store.dropHolds(releasable);
  return { kind: "ok", identity, fetched: true, gen };
}

/** 照合値を作る（agent は claude-code）。 */
export function toBinding(cfg: Pick<HookConfig, "baseUrl" | "keyFingerprint" | "originHash" | "projectId">, i: Identity): SessionBinding {
  return {
    url: cfg.baseUrl, keyFingerprint: cfg.keyFingerprint, originHash: cfg.originHash, agent: CLAUDE_AGENT,
    projectId: cfg.projectId, principal: i.principal, teamId: i.teamId,
  };
}

/**
 * /context の owner（決めること 11）。個人の鍵（sharedAdmin が false で user_id があり "anonymous" でない）は user_id、
 * 匿名・共有の管理者キー・判定の無い版（sharedAdmin:null）は起点の git の email（無ければ null = 送らない）。
 */
export async function ownerFor(i: Identity, gitEmail: () => Promise<string | null>): Promise<string | null> {
  if (i.userId !== null && i.userId !== "anonymous" && i.sharedAdmin === false) return i.userId;
  try {
    const e = await gitEmail();
    return typeof e === "string" && e !== "" ? e : null;
  } catch {
    return null;
  }
}
