// Claude の Hook の入力の変換（packages/adapters/claude/src/input.ts）と設定の解決（config.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNotification, isStatusRequest, parseHookInput, type ClaudeHookName } from "../adapters/claude/src/input";
import { nodeOriginFs, resolveHookConfig, type OriginFs } from "../adapters/claude/src/config";
import type { ConfigFs } from "../runtime/src/config";
import { keyFingerprint } from "../runtime/src/turn/ids";
import { statePaths, type StatePaths } from "../runtime/src/turn/store";

const NOW = Date.parse("2026-12-15T01:02:03.004Z");
const O = { projectId: "demo", now: () => NOW, env: {} as NodeJS.ProcessEnv };
const parse = (name: ClaudeHookName, v: unknown, o: Partial<typeof O> = {}) =>
  parseHookInput(name, typeof v === "string" ? v : JSON.stringify(v), { ...O, ...o });
const base = (extra: Record<string, unknown> = {}) => ({ session_id: "s1", ...extra });
const ev = (body: unknown) => ({ v: 1, agent: "claude-code", sessionId: "s1", projectId: "demo", occurredAt: "2026-12-15T01:02:03.004Z", body });

// ---- input-events ----

test("input-events: UserPromptSubmit・Stop・SessionStart を EventV1 にする（permission_mode があれば permissionMode、無ければ null）", () => {
  assert.deepEqual(parse("UserPromptSubmit", base({ prompt: "こんにちは", permission_mode: "default", hook_event_name: "UserPromptSubmit" })), {
    kind: "event", event: ev({ kind: "user_message", text: "こんにちは", origin: "human" }), permissionMode: "default",
  });
  assert.deepEqual(parse("UserPromptSubmit", base({ prompt: "" })), {
    kind: "event", event: ev({ kind: "user_message", text: "", origin: "human" }), permissionMode: null,
  });
  assert.deepEqual(parse("Stop", base({ stop_hook_active: true, permission_mode: "plan" })), {
    kind: "event", event: ev({ kind: "turn_ended", stopHookActive: true }), permissionMode: "plan",
  });
  assert.deepEqual(parse("Stop", base({ stop_hook_active: false })), {
    kind: "event", event: ev({ kind: "turn_ended", stopHookActive: false }), permissionMode: null,
  });
  // stop_hook_active が無ければ false
  assert.deepEqual(parse("Stop", base()), { kind: "event", event: ev({ kind: "turn_ended", stopHookActive: false }), permissionMode: null });
  for (const source of ["startup", "resume", "clear", "compact"]) {
    assert.deepEqual(parse("SessionStart", base({ source })), {
      kind: "event", event: ev({ kind: "session_started", reason: source }), permissionMode: null,
    }, source);
  }
  // 発言の本文はそのまま（マスクは後段）。projectId は渡した値
  const r = parse("UserPromptSubmit", base({ prompt: "  a\tb\n" }), { projectId: "p2" });
  assert.ok(r.kind === "event");
  assert.equal(r.event.projectId, "p2");
  assert.deepEqual(r.event.body, { kind: "user_message", text: "  a\tb\n", origin: "human" });
});

test("input-events: SessionStart の source が 4 種類以外なら unsupported-event、文字列でなければ invalid-input", () => {
  for (const source of ["Startup", "", "other", "startup "]) {
    assert.deepEqual(parse("SessionStart", base({ source })), { kind: "skip", reason: "unsupported-event" }, source);
  }
  assert.deepEqual(parse("SessionStart", base()), { kind: "skip", reason: "invalid-input" });
  assert.deepEqual(parse("SessionStart", base({ source: 1 })), { kind: "skip", reason: "invalid-input" });
});

test("input-events: PostToolUse の Edit / Write は file_changed、PreCompact・SessionEnd は context_compacting・session_ended", () => {
  const path = "/w/src/a b.ts";
  for (const tool of ["Edit", "Write"] as const) {
    const input = base({ tool_name: tool, tool_input: { file_path: path, content: "x" }, permission_mode: "acceptEdits" });
    assert.deepEqual(parse("PostToolUse", input), {
      kind: "event", event: ev({ kind: "file_changed", tool, path }), permissionMode: "acceptEdits",
    }, tool);
  }
  assert.deepEqual(parse("PreCompact", base({ trigger: "auto" })), { kind: "event", event: ev({ kind: "context_compacting" }), permissionMode: null });
  assert.deepEqual(parse("SessionEnd", base({ reason: "clear" })), { kind: "event", event: ev({ kind: "session_ended" }), permissionMode: null });
});

test("input-events: PostToolUse の失敗の応答と、Edit・Write 以外の道具は unsupported-event。欠落・成功の形は受ける", () => {
  const input = (over: Record<string, unknown>) => base({ tool_name: "Edit", tool_input: { file_path: "/w/a.ts" }, ...over });
  for (const tool_name of ["Read", "MultiEdit", "edit", "", undefined, 1]) {
    assert.deepEqual(parse("PostToolUse", input({ tool_name })), { kind: "skip", reason: "unsupported-event" }, String(tool_name));
  }
  for (const tool_response of ["failed", "", { success: false }, { is_error: true }, { filePath: "/w/a.ts", success: false }]) {
    assert.deepEqual(parse("PostToolUse", input({ tool_response })), { kind: "skip", reason: "unsupported-event" }, String(JSON.stringify(tool_response)));
  }
  for (const tool_response of [undefined, {}, { filePath: "/w/a.ts", type: "create" }, { success: true }, { is_error: false }]) {
    assert.equal(parse("PostToolUse", input({ tool_response })).kind, "event", String(JSON.stringify(tool_response)));
  }
});

test("input-events: PostToolUse のパスが空・文字列でない・絶対パスでない・対になっていないサロゲート → invalid-input", () => {
  const input = (tool_input: unknown) => base({ tool_name: "Write", tool_input });
  for (const file_path of ["", undefined, null, 1, ["/w/a"], "a.ts", "./a.ts", "../a.ts", "/w/a\udc00.ts", "/w/\ud800"]) {
    assert.deepEqual(parse("PostToolUse", input({ file_path })), { kind: "skip", reason: "invalid-input" }, String(JSON.stringify(file_path)));
  }
  for (const tool_input of [undefined, null, "/w/a.ts", ["/w/a.ts"]]) {
    assert.deepEqual(parse("PostToolUse", input(tool_input)), { kind: "skip", reason: "invalid-input" }, String(JSON.stringify(tool_input)));
  }
  // 対になったサロゲート（絵文字）は通る
  assert.equal(parse("PostToolUse", input({ file_path: "/w/😀.ts" })).kind, "event");
});

test("input-events: 知らない Hook 名は unsupported-event。PostToolUse・PreCompact・SessionEnd も入力と session_id を確かめる", () => {
  for (const n of ["PostToolUseFailure", "Notification", "SubagentStop"]) {
    assert.deepEqual(parse(n as ClaudeHookName, base({ tool_name: "Edit", tool_input: { file_path: "/w/a" } })),
      { kind: "skip", reason: "unsupported-event" }, n);
  }
  for (const n of ["PostToolUse", "PreCompact", "SessionEnd"] as const) {
    assert.deepEqual(parse(n, "not json"), { kind: "skip", reason: "invalid-input" }, n);
    assert.deepEqual(parse(n, { session_id: "a/b" }), { kind: "skip", reason: "invalid-session-id" }, n);
    assert.deepEqual(parse(n, {}), { kind: "skip", reason: "invalid-input" }, n);
    assert.deepEqual(parse(n, base(), { env: { ISAC_AUTO_SUMMARY_WORKER: "1" } }), { kind: "skip", reason: "worker" }, n);
  }
});

test("input-events: permission_mode が文字列でなければ null（イベントは捨てない）", () => {
  const r = parse("UserPromptSubmit", base({ prompt: "x", permission_mode: 3 }));
  assert.ok(r.kind === "event");
  assert.equal(r.permissionMode, null);
});

// ---- input-notification ----

test("input-notification: 背景の通知で始まる発言は notification、途中に含むだけなら human", () => {
  const origin = (prompt: string) => {
    const r = parse("UserPromptSubmit", base({ prompt }));
    assert.ok(r.kind === "event" && r.event.body.kind === "user_message");
    return r.event.body;
  };
  for (const p of ["<task-notification>done</task-notification>", "Another Claude session sent a message: hi", " \n\t<task-notification>x", "\r\nAnother Claude session sent a message"]) {
    assert.equal(isNotification(p), true, JSON.stringify(p));
    assert.deepEqual(origin(p), { kind: "user_message", text: p, origin: "notification" });
  }
  for (const p of ["見て <task-notification>", "x Another Claude session sent a message", "<task-notification", "another claude session sent a message", "<TASK-NOTIFICATION>"]) {
    assert.equal(isNotification(p), false, JSON.stringify(p));
    assert.equal(origin(p).origin, "human", JSON.stringify(p));
  }
  // 通知では状態表示の要求にしない
  assert.equal(isStatusRequest("<task-notification>"), false);
});

// ---- input-status ----

test("input-status: 発言の全体が isac status のときだけ statusRequested", () => {
  for (const p of ["isac status", "ISAC STATUS", "\tisac\tstatus  ", "  Isac   Status"]) {
    assert.equal(isStatusRequest(p), true, JSON.stringify(p));
    const r = parse("UserPromptSubmit", base({ prompt: p }));
    assert.ok(r.kind === "event");
    assert.deepEqual(r.event.body, { kind: "user_message", text: p, origin: "human", statusRequested: true });
  }
  for (const p of ["isac statuses", "isac status --no-cache", "例\nisac status", "isac status\r", "isac status\n", "isacstatus", "isac", "status", "isac  status x", "　isac status"]) {
    assert.equal(isStatusRequest(p), false, JSON.stringify(p));
    const r = parse("UserPromptSubmit", base({ prompt: p }));
    assert.ok(r.kind === "event");
    assert.deepEqual(r.event.body, { kind: "user_message", text: p, origin: "human" }, JSON.stringify(p));
  }
});

// ---- input-malformed ----

test("input-malformed: JSON でない・オブジェクトでない・prompt が文字列でない → invalid-input", () => {
  for (const s of ["", "not json", "{", "[]", "null", "1", '"s"', "{\"session_id\":\"s1\",}"]) {
    assert.deepEqual(parseHookInput("UserPromptSubmit", s, O), { kind: "skip", reason: "invalid-input" }, JSON.stringify(s));
  }
  for (const prompt of [1, null, true, ["x"], { a: 1 }]) {
    assert.deepEqual(parse("UserPromptSubmit", base({ prompt })), { kind: "skip", reason: "invalid-input" }, JSON.stringify(prompt));
  }
  assert.deepEqual(parse("UserPromptSubmit", base()), { kind: "skip", reason: "invalid-input" }, "prompt が無い");
  assert.deepEqual(parse("Stop", base({ stop_hook_active: "true" })), { kind: "skip", reason: "invalid-input" });
});

test("input-malformed: session_id が無い・文字列でない → invalid-input、形が違う → invalid-session-id", () => {
  for (const n of ["UserPromptSubmit", "Stop", "SessionStart"] as const) {
    const extra = { prompt: "x", source: "startup" };
    assert.deepEqual(parse(n, extra), { kind: "skip", reason: "invalid-input" }, n);
    assert.deepEqual(parse(n, { ...extra, session_id: 1 }), { kind: "skip", reason: "invalid-input" }, n);
    assert.deepEqual(parse(n, { ...extra, session_id: null }), { kind: "skip", reason: "invalid-input" }, n);
    for (const sid of ["", "a".repeat(129), "../x", "a/b", "a b", "a.b", "あ", "s1\n"]) {
      assert.deepEqual(parse(n, { ...extra, session_id: sid }), { kind: "skip", reason: "invalid-session-id" }, `${n} ${JSON.stringify(sid)}`);
    }
    // 1 文字・128 文字ちょうどは通る
    for (const sid of ["a", "a".repeat(128), "A-z_09"]) {
      const r = parse(n, { ...extra, session_id: sid });
      assert.ok(r.kind === "event", `${n} ${sid}`);
      assert.equal(r.event.sessionId, sid);
    }
  }
});

test("input-malformed: UTF-8 でない入力 → invalid-input", () => {
  const good = Buffer.from(JSON.stringify(base({ prompt: "日本語" })), "utf8");
  const r = parseHookInput("UserPromptSubmit", good, O);
  assert.ok(r.kind === "event");
  assert.deepEqual(r.event.body, { kind: "user_message", text: "日本語", origin: "human" });
  // 不正なバイト列
  const bad = Buffer.concat([Buffer.from('{"session_id":"s1","prompt":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]);
  assert.deepEqual(parseHookInput("UserPromptSubmit", bad, O), { kind: "skip", reason: "invalid-input" });
  // 途中で切れた多バイト文字
  const cut = Buffer.concat([Buffer.from('{"session_id":"s1","prompt":"'), Buffer.from("あ").subarray(0, 2), Buffer.from('"}')]);
  assert.deepEqual(parseHookInput("UserPromptSubmit", cut, O), { kind: "skip", reason: "invalid-input" });
  // 文字列で渡された対になっていないサロゲート（\\ud800 のエスケープは JSON の中の値として届く）
  assert.deepEqual(parseHookInput("UserPromptSubmit", '{"session_id":"s1","prompt":"\ud800"}', O), { kind: "skip", reason: "invalid-input" });
  assert.deepEqual(parse("UserPromptSubmit", base({ prompt: "a\udc00b" })), { kind: "skip", reason: "invalid-input" });
  // 対になったサロゲート（絵文字）は通る
  assert.equal(parse("UserPromptSubmit", base({ prompt: "😀" })).kind, "event");
});

test("input-malformed: 1 MiB を超える入力 → invalid-input（ちょうどは通る）", () => {
  const MiB = 1024 * 1024;
  const shell = JSON.stringify(base({ prompt: "" }));
  const exact = JSON.stringify(base({ prompt: "a".repeat(MiB - shell.length) }));
  assert.equal(Buffer.byteLength(exact), MiB);
  assert.equal(parseHookInput("UserPromptSubmit", exact, O).kind, "event");
  assert.equal(parseHookInput("UserPromptSubmit", Buffer.from(exact), O).kind, "event");
  const over = JSON.stringify(base({ prompt: "a".repeat(MiB - shell.length + 1) }));
  assert.deepEqual(parseHookInput("UserPromptSubmit", over, O), { kind: "skip", reason: "invalid-input" });
  assert.deepEqual(parseHookInput("UserPromptSubmit", Buffer.from(over), O), { kind: "skip", reason: "invalid-input" });
  // バイト数で数える（多バイト文字）
  const jp = JSON.stringify(base({ prompt: "あ".repeat(Math.ceil((MiB - shell.length) / 3) + 1) }));
  assert.ok(jp.length < MiB && Buffer.byteLength(jp) > MiB);
  assert.deepEqual(parseHookInput("UserPromptSubmit", jp, O), { kind: "skip", reason: "invalid-input" });
});

test("hook-input-bom: 先頭の U+FEFF 1 つだけは受ける（バイト列・文字列）。2 つ目・途中の BOM は invalid-input", () => {
  const json = JSON.stringify(base({ prompt: "日本語" }));
  const want = { kind: "user_message", text: "日本語", origin: "human" };
  // バイト列: EF BB BF + JSON
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, "utf8")]);
  const rb = parseHookInput("UserPromptSubmit", bytes, O);
  assert.ok(rb.kind === "event", JSON.stringify(rb));
  assert.deepEqual(rb.event.body, want);
  // 文字列
  const rs = parseHookInput("UserPromptSubmit", "﻿" + json, O);
  assert.ok(rs.kind === "event", JSON.stringify(rs));
  assert.deepEqual(rs.event.body, want);
  // BOM が 2 つ
  const two = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(json, "utf8")]);
  assert.deepEqual(parseHookInput("UserPromptSubmit", two, O), { kind: "skip", reason: "invalid-input" });
  assert.deepEqual(parseHookInput("UserPromptSubmit", "﻿﻿" + json, O), { kind: "skip", reason: "invalid-input" });
  // 途中（区切りの位置）の BOM
  const mid = '{"session_id":"s1",﻿"prompt":"x"}';
  assert.deepEqual(parseHookInput("UserPromptSubmit", mid, O), { kind: "skip", reason: "invalid-input" });
  assert.deepEqual(parseHookInput("UserPromptSubmit", Buffer.from(mid, "utf8"), O), { kind: "skip", reason: "invalid-input" });
  // 前に空白があってからの BOM も先頭ではない
  assert.deepEqual(parseHookInput("UserPromptSubmit", " ﻿" + json, O), { kind: "skip", reason: "invalid-input" });
  // 発言の本文の中の U+FEFF はそのまま
  const inner = parseHookInput("UserPromptSubmit", "﻿" + JSON.stringify(base({ prompt: "﻿a" })), O);
  assert.ok(inner.kind === "event");
  assert.deepEqual(inner.event.body, { kind: "user_message", text: "﻿a", origin: "human" });
});

// ---- input-worker ----

test("input-worker: ISAC_AUTO_SUMMARY_WORKER=1 なら何の入力でも worker", () => {
  const env = { ISAC_AUTO_SUMMARY_WORKER: "1" };
  for (const n of ["UserPromptSubmit", "Stop", "SessionStart", "PostToolUse"] as const) {
    assert.deepEqual(parse(n, base({ prompt: "x", source: "startup" }), { env }), { kind: "skip", reason: "worker" }, n);
    assert.deepEqual(parse(n, "not json", { env }), { kind: "skip", reason: "worker" }, n);
  }
  for (const v of ["0", "", "true", " 1"]) {
    assert.equal(parse("UserPromptSubmit", base({ prompt: "x" }), { env: { ISAC_AUTO_SUMMARY_WORKER: v } }).kind, "event", JSON.stringify(v));
  }
});

// ---- 設定の解決（config.ts） ----

const GD = "/g/.isac";
const CFG = `${GD}/config.yaml`;
function mkfs(files: Record<string, string | null>, odd: string[] = []): ConfigFs {
  return {
    exists: (p) => p in files || odd.includes(p),
    isFile: (p) => p in files,
    readFile: (p) => (p in files ? files[p] : null),
  };
}
/** 実体パスの表（リンク → 先）と、ディレクトリの一覧。表に無いパスは「無い」。 */
function mkofs(real: Record<string, string>, dirs: string[]): OriginFs {
  return { realpath: (p) => real[p] ?? null, isDirectory: (p) => dirs.includes(p) };
}
const OFS = mkofs({ "/w": "/w", "/link": "/w" }, ["/w"]);
const SALT = Buffer.alloc(32, 7);
const henv = (o: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ISAC_GLOBAL_DIR: GD, CLAUDE_PROJECT_DIR: "/w", ...o });
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
function cfgOf(env: NodeJS.ProcessEnv, files: Record<string, string | null>, ofs = OFS, odd: string[] = []) {
  const salted: StatePaths[] = [];
  const r = resolveHookConfig(env, mkfs(files, odd), (p) => (salted.push(p), SALT), ofs);
  return { r, salted };
}
const ok = (x: ReturnType<typeof cfgOf>) => {
  assert.ok(!("skip" in x.r), JSON.stringify(x.r));
  return x.r;
};

test("config: 起点は CLAUDE_PROJECT_DIR の実体パス、originHash はその SHA-256。鍵の指紋は塩つき", () => {
  const files = { "/w/.isac.yaml": "project_id: demo\n", [CFG]: "memory_service_url: http://m:1/\nmemory_api_key: k1\n" };
  const x = cfgOf(henv({ CLAUDE_PROJECT_DIR: "/link" }), files);
  const c = ok(x);
  assert.deepEqual(c, {
    origin: "/w", originHash: sha("/w"), baseUrl: "http://m:1", apiKey: "k1", keyFingerprint: keyFingerprint(SALT, "k1"),
    projectId: "demo", projectSource: "local", globalDir: GD, maxTokens: 2000, contextMode: "index", skipUsage: false,
    autoSummary: false, backupEnabled: true,
  });
  assert.deepEqual(x.salted, [statePaths(GD)]);
  // 鍵が無ければ指紋は "none"
  const n = ok(cfgOf(henv(), { "/w/.isac.yaml": "project_id: demo\n" }));
  assert.equal(n.apiKey, null);
  assert.equal(n.keyFingerprint, "none");
});

test("origin-missing: CLAUDE_PROJECT_DIR が無い・空・相対・無いパス・ファイル・リンク切れ → no-origin", () => {
  const files = { "/w/.isac.yaml": "project_id: demo\n" };
  const ofs = mkofs({ "/w": "/w", "/f": "/f" }, ["/w"]);
  for (const d of [undefined, "", "w", "./w", "/none", "/f"]) {
    const x = cfgOf(henv({ CLAUDE_PROJECT_DIR: d }), files, ofs);
    assert.deepEqual(x.r, { skip: "no-origin" }, String(d));
    assert.deepEqual(x.salted, [], "塩を作らない");
  }
});

test("origin-missing: 本物のファイルシステム（nodeOriginFs）で、ファイル・リンク切れ・無いパス → no-origin、ディレクトリへのリンクは実体パス", () => {
  const t = mkdtempSync(join(tmpdir(), "isac-origin-"));
  try {
    const real = realpathSync(t);
    mkdirSync(join(real, "proj"));
    writeFileSync(join(real, "proj", ".isac.yaml"), "project_id: demo\n");
    writeFileSync(join(real, "file"), "x");
    symlinkSync(join(real, "nowhere"), join(real, "dangling"));
    symlinkSync(join(real, "proj"), join(real, "plink"));
    symlinkSync(join(real, "file"), join(real, "flink"));
    const fsReal: ConfigFs = {
      exists: (p) => p === join(real, "proj", ".isac.yaml"),
      isFile: (p) => p === join(real, "proj", ".isac.yaml"),
      readFile: (p) => (p === join(real, "proj", ".isac.yaml") ? "project_id: demo\n" : null),
    };
    const run = (d: string) => resolveHookConfig({ ISAC_GLOBAL_DIR: GD, CLAUDE_PROJECT_DIR: d }, fsReal, () => SALT, nodeOriginFs);
    for (const d of ["file", "dangling", "nowhere", "flink"]) assert.deepEqual(run(join(real, d)), { skip: "no-origin" }, d);
    const c = run(join(real, "plink"));
    assert.ok(!("skip" in c));
    assert.equal(c.origin, join(real, "proj"));
    assert.equal(c.originHash, sha(join(real, "proj")));
    assert.equal(nodeOriginFs.realpath(join(real, "nowhere")), null);
    assert.equal(nodeOriginFs.isDirectory(join(real, "file")), false);
    assert.equal(nodeOriginFs.isDirectory(join(real, "nowhere")), false);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("config-project-order: 起点の .isac.yaml → CLAUDE_PROJECT → default_project", () => {
  const all = { "/w/.isac.yaml": "project_id: local1\n", [CFG]: "default_project: g\n" };
  const a = ok(cfgOf(henv({ CLAUDE_PROJECT: "cp" }), all));
  assert.deepEqual([a.projectId, a.projectSource], ["local1", "local"]);
  const b = ok(cfgOf(henv({ CLAUDE_PROJECT: "cp" }), { [CFG]: "default_project: g\n" }));
  assert.deepEqual([b.projectId, b.projectSource], ["cp", "claude"]);
  const c = ok(cfgOf(henv(), { [CFG]: "default_project: g\n" }));
  assert.deepEqual([c.projectId, c.projectSource], ["g", "global"]);
  // 起点の親の .isac.yaml も見る（作業ディレクトリではなく起点から探す）
  const ofs = mkofs({ "/w/sub": "/w/sub" }, ["/w/sub"]);
  const d = ok(cfgOf(henv({ CLAUDE_PROJECT_DIR: "/w/sub", CLAUDE_PROJECT: "cp" }), all, ofs));
  assert.equal(d.projectId, "local1");
  // 決められない・不正 → config
  assert.deepEqual(cfgOf(henv(), {}).r, { skip: "config" });
  assert.deepEqual(cfgOf(henv({ CLAUDE_PROJECT: "a/b" }), { [CFG]: "default_project: g\n" }).r, { skip: "config" });
  assert.deepEqual(cfgOf(henv(), { "/w/.isac.yaml": "project_id: -x\n" }).r, { skip: "config" });
  assert.deepEqual(cfgOf(henv({ MEMORY_SERVICE_URL: "ftp://x" }), all).r, { skip: "config" });
  assert.deepEqual(cfgOf({ CLAUDE_PROJECT_DIR: "/w" }, all).r, { skip: "config" }, "HOME も ISAC_GLOBAL_DIR も無い");
});

test("config-max-tokens: MEMORY_MAX_TOKENS を 1〜100,000 に丸め、数字以外は 2,000", () => {
  const files = { "/w/.isac.yaml": "project_id: demo\n" };
  const cases: Array<[string | undefined, number]> = [
    [undefined, 2000], ["", 2000], ["0", 1], ["1", 1], ["2", 2], ["100000", 100000], ["100001", 100000], ["99999", 99999],
    ["abc", 2000], ["0002", 2], ["0000500", 500], ["-5", 2000], ["1.5", 2000], [" 5", 2000], ["5 ", 2000], ["1e3", 2000],
    ["9999999999999999999999", 100000], ["000", 1], ["０", 2000],
  ];
  for (const [v, want] of cases) {
    assert.equal(ok(cfgOf(henv({ MEMORY_MAX_TOKENS: v }), files)).maxTokens, want, JSON.stringify(v));
  }
});

test("config-context-mode: ISAC_CONTEXT_MODE → config.yaml の context_mode、知らない値は index", () => {
  const local = { "/w/.isac.yaml": "project_id: demo\n" };
  const mode = (env: Record<string, string | undefined>, cfg?: string | null, odd: string[] = []) => {
    const files: Record<string, string | null> = { ...local };
    if (cfg !== undefined) files[CFG] = cfg;
    return cfgOf(henv(env), files, OFS, odd).r;
  };
  const m = (r: ReturnType<typeof mode>) => ("skip" in r ? r : r.contextMode);
  assert.equal(m(mode({})), "index");
  assert.equal(m(mode({ ISAC_CONTEXT_MODE: "summary" })), "summary");
  assert.equal(m(mode({ ISAC_CONTEXT_MODE: "index" }, "context_mode: summary\n")), "index", "環境変数が設定より優先");
  assert.equal(m(mode({ ISAC_CONTEXT_MODE: "bogus" }, "context_mode: summary\n")), "index", "知らない値でも環境変数が勝つ");
  assert.equal(m(mode({ ISAC_CONTEXT_MODE: "" }, "context_mode: summary\n")), "summary", "空の環境変数は無いのと同じ");
  assert.equal(m(mode({}, 'context_mode: "summary" # c\n')), "summary");
  assert.equal(m(mode({}, "context_mode: 'summary'\r\n")), "summary");
  assert.equal(m(mode({}, "context_mode: Summary\n")), "index");
  assert.equal(m(mode({ ISAC_CONTEXT_MODE: "SUMMARY" })), "index");
  assert.equal(m(mode({}, "context_mode: summary\ncontext_mode: index\n")), "summary", "最初の行");
  assert.equal(m(mode({}, "  context_mode: summary\n")), "index", "行頭からの一致だけ");
  // 環境変数で決まれば壊れた config.yaml は読まない
  const env = { ISAC_CONTEXT_MODE: "summary", MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" };
  assert.equal(m(mode(env, null)), "summary");
  // 値が要るのに config.yaml が読めない・普通のファイルでない → config
  const env2 = { MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" };
  assert.deepEqual(mode(env2, null), { skip: "config" });
  assert.deepEqual(mode(env2, undefined, [CFG]), { skip: "config" });
  // config.yaml が無いだけなら index
  assert.equal(m(mode(env2)), "index");
});

test("config-skip-usage: ISAC_SKIP_USAGE_SEND=1 だけが skipUsage:true", () => {
  const files = { "/w/.isac.yaml": "project_id: demo\n" };
  assert.equal(ok(cfgOf(henv({ ISAC_SKIP_USAGE_SEND: "1" }), files)).skipUsage, true);
  for (const v of [undefined, "0", "", "true", "yes", " 1", "1 "]) {
    assert.equal(ok(cfgOf(henv({ ISAC_SKIP_USAGE_SEND: v }), files)).skipUsage, false, JSON.stringify(v));
  }
});

test("config-auto-summary: ISAC_AUTO_SUMMARY（空なら無視）→ config.yaml の auto_summary_enabled の最初の行が 1・true・yes のときだけ有効", () => {
  const local = { "/w/.isac.yaml": "project_id: demo\n" };
  const of = (env: Record<string, string | undefined>, cfg?: string | null, odd: string[] = []) => {
    const files: Record<string, string | null> = { ...local };
    if (cfg !== undefined) files[CFG] = cfg;
    return ok(cfgOf(henv(env), files, OFS, odd)).autoSummary;
  };
  for (const v of ["1", "true", "yes"]) assert.equal(of({ ISAC_AUTO_SUMMARY: v }), true, v);
  for (const v of ["0", "TRUE", "on", " 1", "no"]) assert.equal(of({ ISAC_AUTO_SUMMARY: v }, "auto_summary_enabled: true\n"), false, v);
  assert.equal(of({ ISAC_AUTO_SUMMARY: "" }, "auto_summary_enabled: true\n"), true, "空の環境変数は無いのと同じ");
  assert.equal(of({}), false);
  assert.equal(of({}, "auto_summary_enabled: \"yes\"  # c\n"), true);
  assert.equal(of({}, "auto_summary_enabled: 1\r\n"), true);
  assert.equal(of({}, "auto_summary_enabled: false\nauto_summary_enabled: true\n"), false, "最初の行");
  assert.equal(of({}, "auto_summary_enabled: true\nauto_summary_enabled: false\n"), true, "最初の行");
  assert.equal(of({}, "  auto_summary_enabled: true\n"), false, "行頭だけ");
  assert.equal(of({}, "auto_summary_enabled: true#x\n"), false);
  // 値が読めない config.yaml は、要約の登録（grep）と同じく「無い」
  const env = { ISAC_CONTEXT_MODE: "summary", MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" };
  assert.equal(of(env, null), false);
  assert.equal(of(env, undefined, [CFG]), false);
});

test("config-backup: memory_backup_enabled が false でなく、ISAC_SKIP_BACKUP が 1 でないときだけ有効", () => {
  const local = { "/w/.isac.yaml": "project_id: demo\n" };
  const of = (env: Record<string, string | undefined>, cfg?: string | null) => {
    const files: Record<string, string | null> = { ...local };
    if (cfg !== undefined) files[CFG] = cfg;
    return ok(cfgOf(henv(env), files)).backupEnabled;
  };
  assert.equal(of({}), true);
  assert.equal(of({}, "memory_backup_enabled: true\n"), true);
  assert.equal(of({}, "memory_backup_enabled: false\n"), false);
  assert.equal(of({}, "memory_backup_enabled: 'false' # c\r\n"), false);
  assert.equal(of({}, "memory_backup_enabled: 0\n"), true, "false だけが無効");
  assert.equal(of({}, "memory_backup_enabled: FALSE\n"), true);
  assert.equal(of({ ISAC_SKIP_BACKUP: "1" }), false);
  assert.equal(of({ ISAC_SKIP_BACKUP: "1" }, "memory_backup_enabled: true\n"), false);
  for (const v of ["0", "", "true", " 1"]) assert.equal(of({ ISAC_SKIP_BACKUP: v }), true, JSON.stringify(v));
  const env = { ISAC_CONTEXT_MODE: "summary", MEMORY_SERVICE_URL: "http://e", ISAC_MEMORY_API_KEY: "k" };
  assert.equal(of(env, null), true, "読めない config.yaml は「無い」");
});
