// 配布済みの実プロセスを一時 HOME とループバックの受け口で動かす。
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { routeIndex } from "../../runtime/src/turn/ids";
import type { SessionState } from "../../runtime/src/turn/model";
import type { TrialProfile } from "../../adapters/claude/src/trial-file";
import { statePaths } from "../../runtime/src/turn/store";

export const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/** ビルド済みの一版を隔離した配布先に置く。 */
export function distribution() {
  const home = mkdtempSync(join(tmpdir(),"isac-f6-"));
  const source = join(import.meta.dirname,"../dist/runtime");
  const version = sha(readFileSync(join(source,"manifest.json")));
  const dir = join(home,"runtime",version);
  cpSync(source,dir,{recursive:true});
  return {home,dir,version};
}

/** 合成した本人と試行記録で実際の入口を実行する。 */
export async function world(t: TestContext) {
  const { home, dir, version } = distribution();
  const root = join(home,"state/runtime");
  const paths = { ...statePaths(home), versionHash: version };
  const calls: string[] = [];
  const posts: string[][] = [], jobs: string[][] = [];
  const reply = { hang: false, context: 200, me: 200 };
  const server = createServer(async (req,res) => {
    const url = req.url!;
    calls.push(url);
    let data = "";
    for await (const chunk of req) data += chunk;
    if (url === "/usage/report") {
      posts.push(JSON.parse(data).turns.map((item: { turn: string }) => item.turn));
      const dir = join(root,"jobs");
      jobs.push(existsSync(dir) ? readdirSync(dir).filter(n => /^\d+$/.test(n)).map(n => readFileSync(join(dir,n),"utf8")) : []);
    }
    res.statusCode = url === "/me" ? reply.me : url.startsWith("/context") ? reply.context : 200;
    res.setHeader("Content-Type","application/json");
    if (reply.hang) { res.write("{"); return; }
    res.end(JSON.stringify(url === "/me" ? {
      user_id: req.headers["x-api-key"] === "b" ? "u2" : "u1", team_id:null, role:"member",
      is_admin:false, is_shared_admin_key:false, projects:[],
    } : url === "/usage/report" ? {
      results: JSON.parse(data).turns.map(({turn,session_id}: {turn:string;session_id:string}) => ({turn,session_id,result:"accepted"})),
    } : { total_tokens:1, global_knowledge:[], team_knowledge:[], project_decisions:[], my_todos:[],
      project_recent:[{id:"m1",content:"summary-body",headline:null,review_flag:null}] }));
  });
  await new Promise<void>(r => server.listen(0,"127.0.0.1",r));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home,{recursive:true,force:true}); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  for (const d of [join(root,"routes"),join(home,".claude"),join(home,"bin")]) mkdirSync(d,{recursive:true});
  const env: NodeJS.ProcessEnv = { HOME:home, ISAC_GLOBAL_DIR:home, CLAUDE_PROJECT_DIR:home, ISAC_V1_TURN_CLI:"1",
    ISAC_V1_TRIAL_PROFILE:"trial", PATH:join(home,"bin"), MEMORY_SERVICE_URL:"http://127.0.0.1:"+addr.port, ISAC_MEMORY_API_KEY:"a" };
  const json = (path:string, obj:unknown) => writeFileSync(path,JSON.stringify(obj));
  const exe = join(home,"bin/isac");
  writeFileSync(exe,"#!/bin/sh\nexit 2\n",{mode:0o700});
  writeFileSync(join(home,".isac.yaml"),"project_id: demo\n");
  writeFileSync(join(root,"v1-control"),"on initial\n");
  json(join(home,".claude/settings.json"),{hooks:{Stop:[{hooks:[{command:"on-stop-memory-report.sh"}]}]}});
  json(join(home,".claude.json"),{projects:{[home]:{hasTrustDialogAccepted:true}}});
  const transcript_path = join(home,"history");
  json(transcript_path,{version:"2.1.346"});
  const profile: TrialProfile = { name:"trial", originHash:sha(home), runtimeHash:version, claudeVersion:"2.1.346",
    permissionMode:"acceptEdits", trusted:true, interactive:true, managed:false, settingSources:"project",
    permissionDigest:sha("[{},{},{}]"), entry:"path", executable:{realPath:exe,sha256:sha(readFileSync(exe))},
    confirmedAt:new Date().toISOString(), styles:{find:"pipe",read:"heredoc",report:"pipe",none:"heredoc"} };
  json(join(root,"trial-record.json"),{v:1,profiles:[profile]});
  const record = (sid:string) => join(root,"routes",routeIndex("claude-code",sid));
  for (const sid of ["first","other"]) writeFileSync(record(sid),
    "format=1\nroute=v1\norigin="+sha(home)+"\nversion="+version+"\ngeneration=initial\n");
  const run = (args:string[], sid = "first", input?: string) => new Promise<string>((resolve,reject) => {
    const child = spawn(process.execPath,[join(dir,"hook.mjs"),...args],{env,cwd:home,timeout:5000});
    let out = "";
    child.stdout.on("data", b => out += b);
    child.stdin.on("error",()=>{});
    child.stdin.end(input ?? JSON.stringify({session_id:sid,permission_mode:"acceptEdits",transcript_path,
      source:"resume",prompt:"この動作を詳しく確認してください",stop_hook_active:false}));
    child.on("close",code => code === 0 ? resolve(out) : reject(Error("exit "+code)));
  });
  const prompt = (sid = "first") => run(["claude","UserPromptSubmit"],sid);
  const session = (sid = "first") => {
    const ref = readFileSync(record(sid),"utf8").match(/ref=([a-f0-9]{64})/)![1];
    return JSON.parse(readFileSync(join(paths.sessions,ref+".json"),"utf8")) as SessionState;
  };
  return {home,dir,root,paths,env,posts,jobs,reply,profile,prompt,record,run,calls,session,json};
}
