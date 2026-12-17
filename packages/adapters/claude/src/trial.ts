import { createHash } from "node:crypto";
import type { Capabilities } from "../../../runtime/src/turn/model";

export type CommandStyle = "heredoc" | "pipe";
export type CommandStyles = Record<"find" | "read" | "report" | "none", CommandStyle>;
export type ComboKey = {
  permissionMode: string; entry: "path" | "absolute"; styles: CommandStyles;
  runtimeHash: string; permissionDigest: string; executableSha256: string;
};
export type TrialSelection = Omit<ComboKey, "permissionMode" | "entry"> & { record: TrialRecord };
export type TrialRecord = { v: 1; combos: ComboKey[] };

export type CapabilityInputs = {
  optIn: boolean;
  trial: TrialRecord | null;
  permissionMode: string | null;
  styles: CommandStyles | null;
  runtimeHash: string | null; permissionDigest: string | null; executableSha256: string | null;
  entry: "path" | "absolute";
  entryPresent: boolean;
  stopRegistered: boolean | null;
  lockSupported: boolean;
  contextMode: "index" | "summary";
};

/** 組の識別子。組の SHA-256 の先頭 16 桁（項目の順は固定で、入力の順に依らない） */
export function comboId(k: ComboKey): string {
  return createHash("sha256").update(JSON.stringify([k.permissionMode, k.entry, k.styles.find, k.styles.read, k.styles.report, k.styles.none,
    k.runtimeHash, k.permissionDigest, k.executableSha256])).digest("hex").slice(0, 16);
}

/** 利用者の参加意思。環境変数 ISAC_V1_TURN_CLI が文字列 "1" のときだけ true（仕様 §3 の条件 2。単独では有効にならない） */
export function optInFromEnv(env: Record<string, string | undefined>): boolean {
  return env.ISAC_V1_TURN_CLI === "1";
}

/**
 * ホストの機能と、案内の形（mode）・今の組（combo）を決める。
 * turnCommands は contextMode が index・optIn・入口がある・Stop が登録済み・排他が使える・権限モードが分かる・確認記録に今の組がある、
 * のすべてのときだけ true。mode は turnCommands && turnEnd のときだけ index。combo は turnCommands のときだけ値。
 * 明示の summary は turnCommands:false・combo:null・mode:"summary"。
 * 残りの項目: turnEnd・blockCompletion は Stop の登録（stopRegistered === true）に従い、sessionStart・userMessage・toolEvents・
 * transcript・contextInjection は Claude Code の Hook が常に持つので true。
 */
export function capabilitiesFor(i: CapabilityInputs): { capabilities: Capabilities; mode: "index" | "summary"; combo: string | null } {
  const turnEnd = i.stopRegistered === true;
  const key = i.trial?.combos.find(c =>
    c.permissionMode === i.permissionMode && c.entry === i.entry &&
    c.runtimeHash === i.runtimeHash && c.permissionDigest === i.permissionDigest &&
    c.executableSha256 === i.executableSha256 && i.styles !== null &&
    c.styles.find === i.styles.find && c.styles.read === i.styles.read &&
    c.styles.report === i.styles.report && c.styles.none === i.styles.none) ?? null;
  const inRecord = key !== null;
  const turnCommands = i.contextMode === "index" && i.optIn && i.entryPresent && turnEnd && i.lockSupported && inRecord;
  const capabilities: Capabilities = {
    sessionStart: true, userMessage: true, toolEvents: true, transcript: true,
    turnEnd, turnCommands, blockCompletion: turnEnd, contextInjection: true,
  };
  return {
    capabilities,
    mode: turnCommands && turnEnd ? "index" : "summary",
    combo: turnCommands && key !== null ? comboId(key) : null,
  };
}
