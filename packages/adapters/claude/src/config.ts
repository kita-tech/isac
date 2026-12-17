// Claude Code の Hook の設定の解決。起点（CLAUDE_PROJECT_DIR の実体パス）から接続先・鍵・プロジェクトを決め、
// Hook だけが使う値（鍵の指紋・トークンの予算・注入の形・送信の停止）を足す。
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { IsacError } from "../../../client/src/errors";
import { lineValue, noQuotes, readGlobalConfig, resolveConfig, type ConfigFs } from "../../../runtime/src/config";
import { keyFingerprint } from "../../../runtime/src/turn/ids";
import { statePaths, type StatePaths } from "../../../runtime/src/turn/store";

export type HookConfig = {
  origin: string;
  originHash: string;
  baseUrl: string;
  apiKey: string | null;
  keyFingerprint: string;
  projectId: string;
  projectSource: "local" | "claude" | "global";
  globalDir: string;
  maxTokens: number;
  contextMode: "index" | "summary";
  /** ISAC_SKIP_USAGE_SEND === "1" */
  skipUsage: boolean;
  /** 自動要約が有効（要約の登録 on-auto-summary.sh と同じ判定）。有効なら編集の記録を保存しない */
  autoSummary: boolean;
  /** SessionStart のバックアップを起こしてよい設定（memory_backup_enabled が false でなく、ISAC_SKIP_BACKUP が 1 でない） */
  backupEnabled: boolean;
};

/**
 * 起点の解決に使うファイルシステム（ConfigFs には実体パスとディレクトリの判定が無いので別に渡す）。
 * realpath: リンクをすべてたどった実体パス。無い・リンク切れ・読めなければ null。
 * isDirectory: ディレクトリか（リンクは先をたどる）。確かめられなければ false。
 */
export type OriginFs = { realpath(p: string): string | null; isDirectory(p: string): boolean };

/** 本物のファイルシステムの OriginFs。 */
export const nodeOriginFs: OriginFs = {
  realpath(p) {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  },
  isDirectory(p) {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
};

/** /context の max_tokens の既定と範囲（Memory Service は 1〜100,000 で受ける）。 */
export const MAX_TOKENS_DEFAULT = 2000;
export const MAX_TOKENS_MIN = 1;
export const MAX_TOKENS_MAX = 100_000;

/**
 * MEMORY_MAX_TOKENS を読む（on-prompt.sh と同じ）。未設定・空・数字以外（符号・空白を含む）は既定、
 * 先頭の 0 を除いてから 1〜100,000 に丸める。
 */
export function maxTokensOf(v: string | undefined): number {
  if (v === undefined || !/^[0-9]+$/.test(v)) return MAX_TOKENS_DEFAULT;
  const digits = v.replace(/^0+/, "");
  if (digits.length > 6) return MAX_TOKENS_MAX;
  return Math.min(MAX_TOKENS_MAX, Math.max(MAX_TOKENS_MIN, Number(digits || "0")));
}

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * 起点（CLAUDE_PROJECT_DIR の実体パス）とその照合値。設定は読まない。無い・相対・ディレクトリでない・リンク切れは null。
 * 発言の世代の記録（boundary.ts）は、設定の解決より前にこの値だけで書く。
 */
export function hookOrigin(env: NodeJS.ProcessEnv, ofs: OriginFs): { origin: string; originHash: string } | null {
  const dir = env.CLAUDE_PROJECT_DIR || "";
  if (dir === "" || !isAbsolute(dir)) return null;
  const origin = ofs.realpath(dir);
  if (origin === null || origin === "" || !ofs.isDirectory(origin)) return null;
  return { origin, originHash: sha256(origin) };
}

/**
 * Hook の設定を決める。
 * - 起点: CLAUDE_PROJECT_DIR（絶対パス）の実体パスで、ディレクトリであること。無い・相対・ファイル・リンク切れ → no-origin
 *   （この場合は塩も作らない）。originHash は実体パスの SHA-256（小文字 16 進）。
 * - 接続先・鍵・プロジェクト: 起点を作業場所として resolveConfig（.isac.yaml → CLAUDE_PROJECT → default_project）。
 * - contextMode: ISAC_CONTEXT_MODE → config.yaml の context_mode。"summary" のときだけ summary、ほかはすべて index。
 *   config.yaml を読む必要があり、あって使えなければ config。
 * - autoSummary: ISAC_AUTO_SUMMARY（空なら無視）→ config.yaml の auto_summary_enabled の最初の行が 1・true・yes。
 * - backupEnabled: config.yaml の memory_backup_enabled の最初の行が false でなく、ISAC_SKIP_BACKUP が 1 でない。
 *   この 2 つは、読めない config.yaml を legacy のフック（grep）と同じく「値が無い」とする。
 * CONFIG の失敗は { skip: "config" }。塩の準備の失敗（状態の書き込み）は投げる（呼び出し側が終了 0 にする）。
 */
export function resolveHookConfig(
  env: NodeJS.ProcessEnv,
  fs: ConfigFs,
  salt: (paths: StatePaths) => Buffer,
  ofs: OriginFs,
): HookConfig | { skip: "no-origin" | "config" } {
  const at = hookOrigin(env, ofs);
  if (at === null) return { skip: "no-origin" };
  const { origin, originHash } = at;

  let resolved: ReturnType<typeof resolveConfig>;
  let contextMode: "index" | "summary";
  try {
    resolved = resolveConfig(env, origin, fs, { claudeProject: true });
    const mode = env.ISAC_CONTEXT_MODE || noQuotes(lineValue(readGlobalConfig(resolved.globalDir, fs), "context_mode", true) ?? "");
    contextMode = mode === "summary" ? "summary" : "index";
  } catch (e) {
    if (e instanceof IsacError && e.code === "CONFIG") return { skip: "config" };
    throw e;
  }

  const optional = (key: string): string => {
    try {
      return noQuotes(lineValue(readGlobalConfig(resolved.globalDir, fs), key, true) ?? "");
    } catch (e) {
      if (e instanceof IsacError && e.code === "CONFIG") return "";
      throw e;
    }
  };

  return {
    origin,
    originHash,
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    // 鍵が無ければ塩を作らない（指紋は "none"）
    keyFingerprint: resolved.apiKey === null ? "none" : keyFingerprint(salt(statePaths(resolved.globalDir)), resolved.apiKey),
    projectId: resolved.projectId,
    projectSource: resolved.projectSource,
    globalDir: resolved.globalDir,
    maxTokens: maxTokensOf(env.MEMORY_MAX_TOKENS),
    contextMode,
    skipUsage: env.ISAC_SKIP_USAGE_SEND === "1",
    autoSummary: ["1", "true", "yes"].includes(env.ISAC_AUTO_SUMMARY || optional("auto_summary_enabled")),
    backupEnabled: env.ISAC_SKIP_BACKUP !== "1" && optional("memory_backup_enabled") !== "false",
  };
}
