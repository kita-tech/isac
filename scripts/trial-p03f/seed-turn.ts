// 試行専用。実際の発行処理に合成の試行条件を渡す。確認記録は書かない。
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { permissionDigest } from "../../packages/adapters/claude/src/trial-file";
import { createHookIo } from "../../packages/adapters/claude/src/io";
import { runHook } from "../../packages/adapters/claude/src/hook";
import { routeIndex } from "../../packages/runtime/src/turn/ids";
import { readControl } from "../../packages/runtime/src/turn/control";
import { writeFileAtomic } from "../../packages/runtime/src/turn/store";
import { TEST_COMBO } from "../../packages/test/fixtures/trial-fixture";

const dir = realpathSync(dirname(fileURLToPath(import.meta.url)));
const global = join(dir, "home/.isac");
const project = join(dir, "project");
const env = {
  HOME: join(dir, "home"), ISAC_GLOBAL_DIR: global, CLAUDE_PROJECT_DIR: project,
  PATH: join(global, "bin"), ISAC_V1_TURN_CLI: "1", ISAC_CONTEXT_MODE: "index",
  MEMORY_SERVICE_URL: process.env.MEMORY_SERVICE_URL,
};
const url = readFileSync(join(dir, "url"), "utf8").trim();
if (process.env.ISAC_GLOBAL_DIR !== global || process.env.CLAUDE_PROJECT_DIR !== project ||
    process.env.HOME !== env.HOME || process.env.ISAC_MEMORY_API_KEY || process.env.ISAC_V1_TRIAL_PROFILE ||
    Number(url.split(":").at(-1)) > 65535 ||
    env.MEMORY_SERVICE_URL !== url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url)) throw Error("trial only");
const version = readFileSync(join(global, "runtime/current"), "utf8").trim();
const control = readControl(global);
if (control.kind !== "on" || !/^[a-f0-9]{64}$/.test(version)) throw Error("runtime unavailable");
const { generation } = control;
const origin = createHash("sha256").update(project).digest("hex");

const [entry, style, permissionMode, launcher] = process.argv.slice(2);
if (process.argv.length !== 6 || !["path", "absolute"].includes(entry) ||
    !["pipe", "heredoc"].includes(style) || !["acceptEdits", "auto"].includes(permissionMode) ||
    !["interactive", "-p"].includes(launcher)) throw Error("invalid trial arguments");
const realPath = realpathSync(join(global, "bin/isac"));
const permissions = permissionDigest([
  join(project, ".claude/settings.json"), join(project, ".claude/settings.local.json"),
  join(dir, "home/.claude/settings.json"),
]);
// 未確認項目は空欄のまま、人が記入する原稿だけを更新する。
writeFileAtomic(join(dir, "trial-record.example.json"), JSON.stringify({ v: 1, profiles: [{
  name: "", originHash: origin, claudeVersion: "", runtimeHash: version, permissionDigest: permissions,
  trusted: false, interactive: launcher !== "-p", settingSources: "project", managed: null,
  permissionMode, entry, executable: { realPath, sha256: createHash("sha256").update(readFileSync(realPath)).digest("hex") },
  styles: { find: style, read: style, report: style, none: style }, confirmedAt: "",
}] }, null, 2) + "\n");

async function issue() {
  const session_id = "p03f-probe-" + randomUUID();
  const file = join(global, "state/runtime/routes", routeIndex("claude-code", session_id));
  writeFileAtomic(file, `format=1\nroute=v1\norigin=${origin}\nversion=${version}\ngeneration=${generation}\n`);
  const stdin = Buffer.from(JSON.stringify({ session_id, prompt: "試行", permission_mode: permissionMode }));
  const io = createHookIo({ env, stdin, argv: [], versionDir: join(global, "runtime", version) });
  // 発行器の内部では PATH の入口を使う。実際の比較対象は下の合成コマンドで指定する。
  const combo = { ...TEST_COMBO, permissionMode };
  io.trial = () => ({ ...combo, record: { v: 1, combos: [combo] } });
  io.stopRegistered = () => true;
  io.spawnBackground = () => {};
  const result = await runHook("UserPromptSubmit", io);
  const turn = /この発言の印: ([a-f0-9]{8})/.exec(result.stdout)?.[1];
  const ref = /^ref=([a-f0-9]{64})$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (!turn || !ref) throw Error("seed-turn failed");
  await result.afterWrite?.();
  return { turn, ref };
}

const first = await issue();
const second = await issue();

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const executable = entry === "path" ? "isac" : quote(join(global, "bin/isac"));
console.log("# 次の5件を順に個別の Bash でそのまま実行。承認待ち・拒否は操作別に報告し、迂回しない。");
console.log("command -v isac");
for (const [op, fields] of Object.entries({
  find: { scenes: ["design"], query: "試行 '引用' {\"例\"}" }, read: { id: "m1" },
  report: { use: ["m1"], skip: [], unread: "rest" }, none: {},
})) {
  const { turn, ref } = op === "none" ? second : first;
  const body = JSON.stringify({ v: 1, op, input: { turn, ...fields } });
  const cmd = `${executable} memory --json --session ${ref} --agent claude-code`;
  console.log(style === "pipe" ? `printf '%s\\n' ${quote(body)} | ${cmd}` : `${cmd} <<'EOF'\n${body}\nEOF`);
}
