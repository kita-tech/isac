// PostToolUse（Edit / Write）の編集の記録（Phase 3D Task 6）。状態（印・経路・起点の記録・キャッシュ）は作らず、POST /store を 1 回だけ送る。
// 除外するファイル名の判定と、要約の有無の前の設定の解決は呼び出し側（hook.ts）が行う。どこで止まっても保存 0 回で、
// 結果が分からなくても再送せず、手元にも残さない。/me などの別の通信はしない。
// 順: 自動要約が有効なら終わり → 排他の確認 → キャッシュの状態と無効化の世代を控える → マスク → 本人か git の email → 本文
// → 起点の確認 → 直前の照合 → POST /store。
import { createClient } from "../../../client/src/client";
import { IsacError } from "../../../client/src/errors";
import { buildEditRecord } from "../../../runtime/src/edit";
import { checkEditOrigin } from "../../../runtime/src/turn/handle";
import { routeIndex } from "../../../runtime/src/turn/ids";
import { CACHE_LOCK_MAX_WAIT_MS } from "../../../runtime/src/turn/lock";
import type { EventV1 } from "../../../runtime/src/turn/model";
import { fingerprintSalt, statePaths } from "../../../runtime/src/turn/store";
import { resolveHookConfig, type HookConfig } from "./config";
import type { HookIo } from "./hook";
import { identityStore, ownerFor, type IdentityStore } from "./identity";
import { CLAUDE_AGENT } from "./input";
import { lockSupportFor } from "./probe";

/** POST /store の期限の上限（呼び出しの残り時間と短い方）。 */
export const EDIT_STORE_MS = 3_000;

/** 編集の記録を 1 回保存する（file_changed のイベントだけ）。deadline は io.clock の時計の、呼び出しの期限。 */
export async function recordEdit(io: HookIo, cfg: HookConfig, event: EventV1, deadline: number): Promise<void> {
  const body = event.body;
  if (body.kind !== "file_changed" || cfg.autoSummary) return;
  const paths = statePaths(cfg.globalDir);
  paths.allowed = io.allowed;
  if (!(await lockSupportFor("PostToolUse", null, paths, io, deadline))) return;

  const diag = (op: string, reason: string): void => {
    try { io.diag({ op, reason, count: 1 }); } catch { /* 診断の失敗は結果を変えない */ }
  };
  const store = identityStore(paths, cfg, {
    clock: io.clock, deadline: () => Math.min(io.clock() + CACHE_LOCK_MAX_WAIT_MS, deadline), diag: (d) => diag(d.op, d.reason),
  });
  const cached = store.read(io.now());
  if (cached.state === "revoked" || store.offline(io.now())) return;
  // 無効化の世代は、本人を読んだ read と同じ読み取りの値を控える（取り直すと、その間の無効化で古い本人と新しい世代が組になる）
  const gen = cached.stamp.gen;

  let masked: unknown;
  try {
    masked = await io.mask!(body.path);
  } catch {
    masked = null;
  }
  if (typeof masked !== "string" || masked === "") {
    diag("edit", "MASK_FAILED");
    return;
  }

  // 本人と所属は、キャッシュが fresh のときだけ使う（認可の根拠にはしない。権限はサーバーが鍵で判定する）
  const identity = cached.state === "fresh" ? cached.identity : null;
  const gitEmail = (): Promise<string | null> => io.gitEmail(cfg.origin);
  let owner: string | null;
  try {
    owner = identity === null ? await gitEmail() : await ownerFor(identity, gitEmail);
  } catch {
    owner = null;
  }
  const built = buildEditRecord({
    maskedPath: masked, projectId: cfg.projectId, sessionId: event.sessionId,
    user: owner || io.env.USER || "unknown", teamId: identity?.teamId ?? null,
  });
  if ("skip" in built) {
    diag("edit", built.skip === "metadata-limit" ? "METADATA_LIMIT" : "INVALID_PATH");
    return;
  }

  if (io.allowed?.() === false) return;
  const origin = await checkEditOrigin({
    paths, routeIndex: routeIndex(CLAUDE_AGENT, event.sessionId), deadline, now: io.now, originHash: cfg.originHash,
    lock: { allowed: io.allowed, now: io.clock, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) },
    diag: (d) => diag(d.op, d.reason),
  });
  if (origin !== "ok") return;

  // 直前の照合。この後、POST の開始までに待ちを挟まない
  if (!unchanged(io, cfg, store, gen) || io.allowed?.() === false) return;
  const client = createClient({
    baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, fetch: io.fetch, now: io.clock, actor: CLAUDE_AGENT,
    deadline: Math.min(deadline, io.clock() + EDIT_STORE_MS),
  });
  try {
    await client.storeEdit(built.ok);
  } catch (e) {
    if (io.allowed?.() === false) return;
    const code = e instanceof IsacError ? e.code : "INTERNAL";
    diag("edit", code);
    if (code !== "AUTH" && code !== "DENIED") return;
    let revoked: "revoked" | "failed";
    try { revoked = await store.revoke(); } catch { revoked = "failed"; }
    if (revoked === "failed") diag("edit", "REVOKE_FAILED");
  }
}

/** 設定（接続先・鍵・起点・プロジェクト・自動要約）・無効化の世代・通信失敗の記録が、控えたときのままか。 */
function unchanged(io: HookIo, cfg: HookConfig, store: IdentityStore, gen: string): boolean {
  const again = resolveHookConfig(io.env, io.fs, p => {
    if (io.allowed?.() === false) throw Error("v1 stopped");
    p.allowed = io.allowed;
    return (io.salt ?? fingerprintSalt)(p);
  }, io.originFs);
  return !("skip" in again) && again.originHash === cfg.originHash && again.baseUrl === cfg.baseUrl
    && again.keyFingerprint === cfg.keyFingerprint && again.projectId === cfg.projectId && !again.autoSummary
    && !store.offline(io.now()) && (store.genNow() ?? "") === gen; // 世代は POST に最も近い最後に照らす
}
