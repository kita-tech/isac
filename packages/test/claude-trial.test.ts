// 試行条件と turnCommands（packages/adapters/claude/src/trial.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { capabilitiesFor, comboId, optInFromEnv, type CapabilityInputs, type ComboKey } from "../adapters/claude/src/trial";

import { TEST_COMBO, uniform } from "./fixtures/trial-fixture";
const KEY: ComboKey = { ...TEST_COMBO, permissionMode: "default" };
const ok = (o: Partial<CapabilityInputs> = {}): CapabilityInputs => ({
  optIn: true, trial: { v: 1, combos: [KEY, { ...KEY, permissionMode: "plan", styles: uniform("pipe"), entry: "absolute" }] },
  ...KEY, entryPresent: true, stopRegistered: true, lockSupported: true,
  contextMode: "index", ...o,
});
const off = (r: ReturnType<typeof capabilitiesFor>) => {
  assert.equal(r.capabilities.turnCommands, false);
  assert.equal(r.mode, "summary");
  assert.equal(r.combo, null);
};

test("trial-match: 記録にある組は turnCommands:true・index・combo は comboId と同じ", () => {
  const r = capabilitiesFor(ok());
  assert.equal(r.capabilities.turnCommands, true);
  assert.equal(r.capabilities.turnEnd, true);
  assert.equal(r.mode, "index");
  assert.equal(r.combo, comboId(KEY));
  const r2 = capabilitiesFor(ok({ ...KEY, permissionMode: "plan", styles: uniform("pipe"), entry: "absolute" }));
  assert.equal(r2.capabilities.turnCommands, true);
  assert.equal(r2.combo, comboId({ ...KEY, permissionMode: "plan", styles: uniform("pipe"), entry: "absolute" }));
});

test("trial-mode-missing: permissionMode が null なら false・summary・combo:null", () => off(capabilitiesFor(ok({ permissionMode: null }))));

test("trial-unknown-mode: 記録に無いモード・書き方・入口の表記は false", () => {
  off(capabilitiesFor(ok({ permissionMode: "acceptEdits" })));
  off(capabilitiesFor(ok({ styles: uniform("pipe") })));
  off(capabilitiesFor(ok({ entry: "absolute" })));
  off(capabilitiesFor(ok({ trial: null })));
  off(capabilitiesFor(ok({ trial: { v: 1, combos: [] } })));
});

test("trial-optin-required: optIn:false は false", () => off(capabilitiesFor(ok({ optIn: false }))));

test("summary-explicit: contextMode:summary は条件がそろっても turnCommands:false・combo:null・summary", () => {
  off(capabilitiesFor(ok({ contextMode: "summary" })));
});

test("stop-unregistered・entry-absent・lock-unsupported は summary", () => {
  off(capabilitiesFor(ok({ stopRegistered: false })));
  off(capabilitiesFor(ok({ stopRegistered: null })));
  off(capabilitiesFor(ok({ entryPresent: false })));
  off(capabilitiesFor(ok({ lockSupported: false })));
  assert.equal(capabilitiesFor(ok({ stopRegistered: false })).capabilities.turnEnd, false);
});

test("combo-id-stable: 同じ組で同じ値・項目の順に依らない・別の組で別の値・16 桁の小文字 16 進", () => {
  const a = comboId(KEY);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(comboId({ ...KEY }), a);
  assert.equal(comboId({ ...KEY, styles: uniform("heredoc") }), a);
  assert.notEqual(comboId({ ...KEY, permissionMode: "plan" }), a);
  assert.notEqual(comboId({ ...KEY, styles: uniform("pipe") }), a);
  assert.notEqual(comboId({ ...KEY, entry: "absolute" }), a);
});

test("trial-optin-env: optIn は ISAC_V1_TURN_CLI が文字列 1 のときだけ", () => {
  assert.equal(optInFromEnv({ ISAC_V1_TURN_CLI: "1" }), true);
  for (const v of [undefined, "", "0", "true", " 1", "1 "]) assert.equal(optInFromEnv({ ISAC_V1_TURN_CLI: v }), false);
});

test("確認した版・権限・実行実体のいずれかが不明なら summary", () => {
  for (const field of ["runtimeHash", "permissionDigest", "executableSha256", "styles"]) {
    off(capabilitiesFor(ok({ [field]: null })));
  }
});
