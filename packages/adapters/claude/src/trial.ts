// 試行条件の組から turnCommands と組の識別子を計算する純粋な関数（Phase 3C 決めること 8）。
// 3C の組は 3 項目の合成データ。版・許可・実際のパスを含む全体の識別と確認記録のファイルの形は 3F。
import { createHash } from "node:crypto";
import type { Capabilities } from "../../../runtime/src/turn/model";

export type CommandStyle = "heredoc" | "pipe";
export type ComboKey = { permissionMode: string; style: CommandStyle; entry: "path" | "absolute" };
/** 確認記録。3C は差し替え口から受け取る（ファイルの形は 3F） */
export type TrialRecord = { v: 1; combos: ComboKey[] };

export type CapabilityInputs = {
  optIn: boolean;
  trial: TrialRecord | null;
  permissionMode: string | null;
  style: CommandStyle;
  entry: "path" | "absolute";
  entryPresent: boolean;
  stopRegistered: boolean | null;
  lockSupported: boolean;
  contextMode: "index" | "summary";
};

/** 組の識別子。SHA-256(JSON.stringify([permissionMode, style, entry])) の先頭 16 桁（項目の順は固定で、入力の順に依らない） */
export function comboId(k: ComboKey): string {
  return createHash("sha256").update(JSON.stringify([k.permissionMode, k.style, k.entry])).digest("hex").slice(0, 16);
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
  const key: ComboKey | null = i.permissionMode === null ? null : { permissionMode: i.permissionMode, style: i.style, entry: i.entry };
  const inRecord = key !== null && (i.trial?.combos.some(
    (c) => c.permissionMode === key.permissionMode && c.style === key.style && c.entry === key.entry,
  ) ?? false);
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
