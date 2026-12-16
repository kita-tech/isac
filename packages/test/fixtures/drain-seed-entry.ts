// tests/test_agent_drain.py が送信役の前提の状態を作る入口（配布しない）。
// 標準入力の {sessions:[{sessionId, turns:[…]}]} を、確定済み・送信待ち・案内を出せた印にして、製品の部品で書く。
// 本人のキャッシュは本物の Memory Service の /me で、排他の判定は本物の鍵の保持者（lock-holder.mjs）で作る。
// 接続先と HOME は呼び出し側が隔離する。標準出力は作ったセッションの参照と本人の JSON 1 行。
import { nodeOriginFs, resolveHookConfig } from "../../adapters/claude/src/config";
import { nodeConfigFs } from "../../adapters/claude/src/hook";
import { CONNECT_TIMEOUT_MS, identityStore, resolveIdentity, toBinding } from "../../adapters/claude/src/identity";
import { CLAUDE_AGENT } from "../../adapters/claude/src/input";
import { lockSupportFor, nodeProbe } from "../../adapters/claude/src/probe";
import { createTransport } from "../../adapters/claude/src/transport";
import { sessionRef } from "../../runtime/src/turn/ids";
import type { SessionState, TurnRecord } from "../../runtime/src/turn/model";
import { fingerprintSalt, statePaths, writeSession } from "../../runtime/src/turn/store";
import type { Scene } from "../../runtime/src/types";

type SeedTurn = {
  turn: string;
  status: "reported" | "forced" | "missing" | "interrupted";
  scenes: Scene[];
  matched: Record<string, Scene[]>;
  /** null は報告なし */
  report: { use: string[]; skip: string[] } | null;
};
type Seed = { sessions: { sessionId: string; turns: SeedTurn[] }[] };

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const seed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Seed;
  // 束ねた入口は別の場所に出るので、鍵の保持者のパスは引数で受け取る
  const holder = process.argv[2];
  if (!holder) throw new Error("holder");

  const cfg = resolveHookConfig(process.env, nodeConfigFs, fingerprintSalt, nodeOriginFs);
  if ("skip" in cfg) throw new Error(`config: ${cfg.skip}`);
  const paths = statePaths(cfg.globalDir);
  const deadline = Date.now() + 20_000;
  const probed = await lockSupportFor("SessionStart", "startup", paths, { probe: nodeProbe(holder, Date.now), clock: Date.now }, deadline);
  if (!probed) throw new Error("lock support");
  const identity = await resolveIdentity(identityStore(paths, cfg), cfg, {
    now: Date.now, clock: Date.now, deadline, fetch: createTransport({ connectTimeoutMs: CONNECT_TIMEOUT_MS }), force: true,
  });
  if (identity.kind !== "ok") throw new Error(`identity: ${identity.kind}`);
  const binding = toBinding(cfg, identity.identity);

  const now = Date.now();
  const refs: string[] = [];
  let order = 0;
  for (const s of seed.sessions) {
    const ref = sessionRef({
      url: binding.url, principal: binding.principal, projectId: binding.projectId, agent: CLAUDE_AGENT, sessionId: s.sessionId,
    });
    const turns: Record<string, TurnRecord> = {};
    for (const t of s.turns) {
      // 送る順（createdAt の古い順）を、指定した順にそろえる
      const at = new Date(now - 60_000 + order++).toISOString();
      const candidates = Object.keys(t.matched);
      turns[t.turn] = {
        turn: t.turn, createdAt: at, updatedAt: at, utterance: `u-${t.turn}`, displayGen: 0, scenes: t.scenes, candidates,
        matched: t.matched, overflow: [], searched: candidates.length > 0,
        report: t.report === null ? null : { ...t.report, unread: "rest", at }, emptyReport: false, blocked: t.status === "forced",
        status: t.status, finalizedAt: at, send: "queued", skipUsage: false, shown: true, team: identity.identity.teamId,
      };
    }
    const state: SessionState = {
      v: 1, sessionRef: ref, binding, httpSessionId: s.sessionId, latest: null, displayGen: 0, seen: [], injected: [], turns,
      updatedAt: new Date(now - 1_000).toISOString(),
    };
    writeSession(paths, ref, state);
    refs.push(ref);
  }
  process.stdout.write(`${JSON.stringify({ refs, principal: binding.principal, teamId: binding.teamId })}\n`);
}

await main();
