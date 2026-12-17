import type { CommandStyle, ComboKey, TrialSelection } from "../../adapters/claude/src/trial";

export const uniform = (style: CommandStyle) => ({ find: style, read: style, report: style, none: style });
export const TEST_COMBO: ComboKey = {
  permissionMode: "acceptEdits", entry: "path", styles: uniform("heredoc"),
  runtimeHash: "a".repeat(64), permissionDigest: "b".repeat(64), executableSha256: "c".repeat(64),
};
export const TEST_TRIAL_SELECTION: TrialSelection = { ...TEST_COMBO, record: { v: 1, combos: [TEST_COMBO] } };
