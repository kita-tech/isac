// Claude Code の Hook の標準入力を IF-02 のイベント（EventV1）に変換する。
// 入力の原文・値はどこにも残さない（戻り値の skip の理由は固定の語だけ）。
import type { EventV1 } from "../../../runtime/src/turn/model";

export type ClaudeHookName = "SessionStart" | "UserPromptSubmit" | "Stop" | "PostToolUse" | "PreCompact" | "SessionEnd";

export type ParsedInput =
  | { kind: "event"; event: EventV1; permissionMode: string | null }
  | { kind: "skip"; reason: "invalid-input" | "invalid-session-id" | "unsupported-event" | "worker" };

/** Hook の入力の上限（UTF-8 のバイト数。ちょうどは受ける）。 */
export const MAX_INPUT_BYTES = 1024 * 1024;
/** Claude Code の Hook の agent。 */
export const CLAUDE_AGENT = "claude-code";

// ホストの session_id（03-hook-typescript.md §5 の 1）
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SOURCES = ["startup", "resume", "clear", "compact"] as const;
// u フラグでは、対になったサロゲートは 1 つの符号位置として読まれるので、これに当たるのは対になっていないものだけ
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
// 背景の通知（legacy の on-prompt.sh と同じ。先頭の [:space:] を除いてから見る）
const NOTIFICATION_PREFIXES = ["<task-notification>", "Another Claude session sent a message"];
const LEADING_SPACE = /^[ \t\n\r\v\f]*/;
// 発言の全体が「isac status」（大文字小文字を問わない。区切りと前後は空白・タブだけ。改行・CR を含めば違う）
const STATUS_RE = /^[ \t]*isac[ \t]+status[ \t]*$/i;

type Skip = Extract<ParsedInput, { kind: "skip" }>;
const skip = (reason: Skip["reason"]): Skip => ({ kind: "skip", reason });
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** 背景の通知（人の発言ではない）か。 */
export function isNotification(prompt: string): boolean {
  const s = prompt.replace(LEADING_SPACE, "");
  return NOTIFICATION_PREFIXES.some((p) => s.startsWith(p));
}

/** 状態表示の要求（発言の全体が isac status）か。 */
export function isStatusRequest(prompt: string): boolean {
  return STATUS_RE.test(prompt);
}

/** 入力を文字列にする。UTF-8 でない・上限を超える → null。先頭の U+FEFF は 1 つだけ除く（2 つ目・途中の BOM は残るので JSON として読めない）。 */
function decode(stdin: string | Uint8Array): string | null {
  let text: string;
  if (typeof stdin === "string") {
    if (LONE_SURROGATE.test(stdin)) return null;
    if (Buffer.byteLength(stdin, "utf8") > MAX_INPUT_BYTES) return null;
    text = stdin;
  } else {
    if (stdin.byteLength > MAX_INPUT_BYTES) return null;
    try {
      // ignoreBOM: true で BOM を残し、除くのは下の 1 か所にそろえる（文字列で渡されたときと同じ扱いにするため）
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdin);
    } catch {
      return null;
    }
  }
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/**
 * Hook の入力をイベントにする。stdin は文字列か、読んだままのバイト列（UTF-8 として厳密に読む）。
 * 順: 要約のワーカーの中 → worker、扱わない Hook → unsupported-event、入力の形 → invalid-input・invalid-session-id。
 */
export function parseHookInput(
  name: ClaudeHookName,
  stdin: string | Uint8Array,
  o: { projectId: string; now(): number; env: NodeJS.ProcessEnv },
): ParsedInput {
  if (o.env.ISAC_AUTO_SUMMARY_WORKER === "1") return skip("worker");
  if (name !== "UserPromptSubmit" && name !== "Stop" && name !== "SessionStart") return skip("unsupported-event");
  const text = decode(stdin);
  if (text === null) return skip("invalid-input");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return skip("invalid-input");
  }
  if (!isObj(raw)) return skip("invalid-input");
  if (typeof raw.session_id !== "string") return skip("invalid-input");
  if (!SESSION_ID_RE.test(raw.session_id)) return skip("invalid-session-id");

  let body: EventV1["body"];
  switch (name) {
    case "UserPromptSubmit": {
      const prompt = raw.prompt;
      // JSON の \ud800 のようなエスケープは、文字列の検査の後に対になっていないサロゲートになる
      if (typeof prompt !== "string" || LONE_SURROGATE.test(prompt)) return skip("invalid-input");
      if (isNotification(prompt)) body = { kind: "user_message", text: prompt, origin: "notification" };
      else if (isStatusRequest(prompt)) body = { kind: "user_message", text: prompt, origin: "human", statusRequested: true };
      else body = { kind: "user_message", text: prompt, origin: "human" };
      break;
    }
    case "Stop": {
      const active = raw.stop_hook_active ?? false;
      if (typeof active !== "boolean") return skip("invalid-input");
      body = { kind: "turn_ended", stopHookActive: active };
      break;
    }
    case "SessionStart": {
      const source = raw.source;
      if (typeof source !== "string") return skip("invalid-input");
      const reason = SOURCES.find((s) => s === source);
      if (reason === undefined) return skip("unsupported-event");
      body = { kind: "session_started", reason };
      break;
    }
  }
  const event: EventV1 = {
    v: 1,
    agent: CLAUDE_AGENT,
    sessionId: raw.session_id,
    projectId: o.projectId,
    occurredAt: new Date(o.now()).toISOString(),
    body,
  };
  return { kind: "event", event, permissionMode: typeof raw.permission_mode === "string" ? raw.permission_mode : null };
}
