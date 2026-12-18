import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createTransport } from "../adapters/claude/src/transport";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { routeIndex } from "../runtime/src/turn/ids";

test("1 MiB まで受理し、1 バイト超で接続を切る", async t => {
  const server = createServer((req,res) => {
    res.write("a".repeat(1048576));
    if (req.url === "/") res.end();
    else res.write("b");
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(r => server.listen(0,"127.0.0.1",r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = "http://127.0.0.1:" + addr.port;
  const send = createTransport({ connectTimeoutMs: 500 });
  assert.equal((await (await send(url)).text()).length,1048576);
  await assert.rejects(send(url+"/over",{ signal: AbortSignal.timeout(1000) }), { reason:"INVALID_RESPONSE" });
});

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
function distribution() {
  const home = mkdtempSync(join(tmpdir(),"isac-f6-"));
  const source = join(import.meta.dirname,"../dist/runtime");
  const version = sha(readFileSync(join(source,"manifest.json")));
  const dir = join(home,"runtime",version);
  cpSync(source,dir,{recursive:true});
  return {home,dir,version};
}

test("配布物の破損時はターン付き CLI が CONFIG", t => {
  const {home,dir} = distribution();
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  writeFileSync(join(dir,"lock-holder.mjs"),"");
  const r = spawnSync(process.execPath,[join(dir,"turn.mjs")],{env:{HOME:home},encoding:"utf8"});
  assert.equal(r.status,2);
  assert.equal(JSON.parse(r.stdout).error.code,"CONFIG");
});

import type { TestContext } from "node:test";
import type { SessionState } from "../runtime/src/turn/model";
import { selectTrial, type TrialProfile } from "../adapters/claude/src/trial-file";
import { createHookIo } from "../adapters/claude/src/io";
import { statePaths, writeSession, StoreCrash } from "../runtime/src/turn/store";

async function world(t: TestContext) {
  const { home, dir, version } = distribution();
  const root = join(home,"state/runtime");
  const paths = { ...statePaths(home), versionHash: version };
  const calls: string[] = [];
  const reply = { hang: false, context: 200, me: 200 };
  const server = createServer(async (req,res) => {
    const url = req.url!;
    calls.push(url);
    let data = "";
    for await (const chunk of req) data += chunk;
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
  return {home,dir,root,paths,env,reply,profile,prompt,record,run,calls,session,json};
}

test("配布版のマスクはソースの無い環境でも有効", async t => {
  const {home,dir} = distribution();
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const io = createHookIo({versionDir:dir,env:{HOME:home},stdin:Buffer.alloc(0),argv:[]});
  assert.ok((await io.mask!("password=example123456789")).includes("[MASKED:password]"));
});

test("配布版の確認記録は全条件を照合し、操作ごとの書式で案内する",async t => {
  const w = await world(t);
  const p = w.profile;
  const file = {v:1,profiles:[p]};
  assert.ok(selectTrial(file,p));
  for (const diff of [{name:""}, {originHash:sha("other")},{runtimeHash:sha("v")},{permissionDigest:sha("x")},
    {permissionMode:null},{claudeVersion:"unknown"},{trusted:null},{trusted:false},
    {executable:{...p.executable,realPath:"/other"}},{executable:{...p.executable,sha256:sha("changed")}}]) {
    assert.equal(selectTrial(file,{...p,...diff}),null);
  }
  for (const op of Object.keys(p.styles)) {
    assert.equal(selectTrial({v:1,profiles:[{...p,styles:{...p.styles,[op]:undefined}}]},p),null);
  }
  const out = await w.prompt();
  assert.match(out,/この発言の印/);
  assert.deepEqual([...out.matchAll(/```bash\n([^\n]+)/g)].map(m=>m[1].startsWith("printf")),[true,false,true,false]);
  w.env.ISAC_MEMORY_API_KEY = "b";
  assert.match(await w.prompt(),/この発言の印/);
  const refs = readFileSync(w.record("first"),"utf8").match(/^ref=.*$/gm)!;
  assert.equal(new Set(refs).size,2);
  for (const line of refs) assert.equal(readFileSync(join(w.root,"refs",line.slice(4)),"utf8"),"index="+routeIndex("claude-code","first")+"\n");
  delete w.env.ISAC_V1_TRIAL_PROFILE;
  assert.match(await w.prompt(),/summary-body/);
  assert.equal(await w.run(["claude","Stop"]),"");
});

test("配布版の破損、状態保存不能、逆引き失敗時は印を出さない",async t => {
  const w = await world(t);
  writeFileSync(w.paths.root,"blocked");
  assert.equal(await w.prompt(),"");
  assert.equal(await w.run(["claude","Stop"]),"");
  assert.equal(w.calls.length,0);
  rmSync(w.paths.root);
  writeFileSync(join(w.root,"refs"),"blocked");
  assert.equal(await w.prompt(),"");
  assert.ok(!existsSync(w.paths.sessions));
  rmSync(join(w.root,"refs"));
  w.calls.length = 0;
  const defs = join(w.dir,"sensitive-patterns.json");
  writeFileSync(defs,"{}");
  assert.equal(await w.prompt(),"");
  rmSync(defs);
  assert.equal(await w.prompt(),"");
  assert.equal(w.calls.length,0);
});

test("目印をセッションより先に置き、保存後にだけ消す",async t => {
  const w = await world(t);
  assert.match(await w.prompt(),/この発言の印/);
  const s = w.session();
  const marker = join(w.root,"pending/v1",s.sessionRef);
  rmSync(marker);
  const crash = () => writeSession(w.paths,s.sessionRef,s,{crashBeforeRename:true});
  assert.throws(crash,StoreCrash);
  assert.match(readFileSync(marker,"utf8"),/^version=[a-f0-9]{64}\nupdated=\d+\nunsent=0\nopen=1\n$/);
  s.turns = {};
  assert.throws(crash,StoreCrash);
  assert.ok(existsSync(marker));
  writeSession(w.paths,s.sessionRef,s);
  assert.ok(!existsSync(marker));
});

for (const status of [401,403]) test("配布版 /context "+status+" の子は巡回だけ。通常 drain は送る",async t => {
  const w = await world(t);
  assert.match(await w.prompt("other"),/この発言の印/);
  assert.match(await w.prompt(),/この発言の印/);
  const s = w.session();
  s.turns[s.latest!].report = {use:[],skip:[],unread:"rest",at:new Date().toISOString()};
  writeSession(w.paths,s.sessionRef,s);
  const other = w.session("other");
  const open = other.turns[other.latest!];
  open.createdAt = open.updatedAt = new Date(Date.now()-2*86400000).toISOString();
  const past = new Date(Date.now()-9*86400000).toISOString();
  other.turns.aaaaaaaa = {...open,turn:"aaaaaaaa",createdAt:past,updatedAt:past};
  writeSession(w.paths,other.sessionRef,other);
  const principal = join(w.paths.principals,readdirSync(w.paths.principals)[0]);
  const reservations = () => JSON.parse(readFileSync(principal,"utf8"));
  const pr = reservations();
  pr.reserved.bbbbbbbb = {sessionRef:other.sessionRef,at:past};
  w.json(principal,pr);
  w.calls.length = 0;
  await w.run(["drain","--unknown"]);
  assert.deepEqual(w.session("other"),other);
  assert.equal(w.calls.length,0);
  w.reply.context = status;
  assert.equal(await w.prompt(),"");
  for (let i=0;i<100 && reservations().reserved.bbbbbbbb;i++) await new Promise(r=>setTimeout(r,20));
  assert.equal(reservations().reserved.bbbbbbbb,undefined);
  const swept = w.session("other");
  assert.equal(swept.turns[open.turn].status,"interrupted");
  assert.ok(!swept.turns.aaaaaaaa);
  assert.deepEqual(w.calls,["/context/demo"]);
  w.reply.context = 200;
  await w.prompt();
  w.calls.length = 0;
  await w.run(["drain","--sweep-only"]);
  assert.equal(w.calls.length,0);
  await w.run(["drain"]);
  assert.ok(w.calls.includes("/usage/report"));
});

test("SessionStart は本人のキャッシュがあるときだけ接続を表示し HTTP 0 回", async t => {
  const w = await world(t);
  const start = () => w.run(["claude","SessionStart"]);
  assert.equal(await start(),"");
  assert.equal(w.calls.length,0);
  assert.match(await w.prompt(),/この発言の印/);
  w.calls.length = 0;
  assert.match(await start(),/Memory connected .*demo/);
  assert.equal(w.calls.length,0);
});

test("配布版は信頼・許可・会話の版・実行ファイルの変更を毎回読み直す", async t => {
  const w = await world(t);
  const change = async (file: string, value: string) => {
    const before = readFileSync(file);
    writeFileSync(file,value);
    assert.match(await w.prompt(),/summary-body/);
    writeFileSync(file,before);
  };
  await change(join(w.home,".claude.json"),"{}");
  await change(join(w.home,"history"),'{"version":"2.1.347"}');
  await change(join(w.home,"bin/isac"),"changed");
  w.json(join(w.home,".claude/settings.local.json"),{permissions:{allow:["Bash(test)"]}});
  assert.match(await w.prompt(),/summary-body/);
  rmSync(join(w.home,".claude/settings.local.json"));
  w.json(join(w.root,"trial-record.json"),{v:1,profiles:[{...w.profile,entry:"absolute"}]});
  w.env.PATH = "";
  assert.ok((await w.prompt()).includes("'"+join(w.home,"bin/isac")+"' memory"));
});

test("配布版の別の固定版・停止した経路では通信しない", async t => {
  const w = await world(t);
  writeFileSync(w.record("first"),readFileSync(w.record("first"),"utf8").replace(w.paths.versionHash,sha("other")));
  assert.equal(await w.prompt(),"");
  writeFileSync(join(w.root,"v1-control"),"off\n");
  assert.equal(await w.prompt("other"),"");
  assert.equal(w.calls.length,0);
});

import { execFileSync } from "node:child_process";
import { linkSync, statSync, symlinkSync, chmodSync } from "node:fs";
import { IsacError } from "../client/src/errors";
import { appendUsageLog } from "../adapters/claude/src/drain";

test("更新通知は手元の Git のみで未取得・先の版と祖先・同版を区別する", async t => {
  const w = await world(t);
  w.env.PATH = process.env.PATH;
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: w.home, env: { HOME: w.home, PATH: w.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8",
  }).trim();
  const source = join(w.home, ".source_dir");
  writeFileSync(source, w.home + "\n");
  const start = (rev: string) => {
    writeFileSync(join(w.home, ".version_cache"), rev + "\n");
    return w.run(["claude", "SessionStart"]);
  };
  git("init", "-q");
  assert.equal(await start("aabbccd"), "");
  const commit = () => {
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "empty", "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  const first = commit(), second = commit();
  assert.match(await start("aabbccd"), /^ISAC: Update available [^\n]*\n$/);
  assert.equal(await start(first), "");
  assert.equal(await start(second.slice(0, 9)), "");
  git("checkout", "-q", "--detach", first);
  assert.match(await start(second), /Update available/);
  assert.equal(await start("HEAD~1"), "");
  w.env.ISAC_SKIP_UPDATE_CHECK = "1";
  assert.equal(await start(second), "");
  delete w.env.ISAC_SKIP_UPDATE_CHECK;
  for (const bad of ["", ".", join(w.home, "bin")]) {
    writeFileSync(source, bad);
    assert.equal(await start(second), "");
  }
  assert.deepEqual(w.calls, []);
});

test("自己検査は HOME 不要で引数を限定し、通常時は相対 .isac を使わない", async t => {
  const w = await world(t);
  const check = (...args: string[]) => spawnSync(process.execPath, [join(w.dir,"hook.mjs"), "--self-test", ...args], {env:{}, cwd:w.home}).status;
  assert.equal(check(), 0);
  assert.equal(check("extra"), 1);
  symlinkSync(w.home, join(w.home, ".isac"));
  for (const value of ["", undefined]) {
    w.env.ISAC_GLOBAL_DIR = w.env.HOME = value;
    assert.throws(() => createHookIo({env:w.env,versionDir:w.dir,argv:[],stdin:Buffer.alloc(0)}));
    assert.equal(await w.prompt(), "");
    assert.equal(await w.run(["drain"]), "");
    assert.ok(!existsSync(w.paths.root));
  }
  assert.deepEqual(w.calls, []);
  writeFileSync(join(w.dir, "lock-holder.mjs"), "");
  assert.equal(check(), 1);
});

for (const fault of ["generation", "file", "link", "permission"]) test("writeSession INTERNAL " + fault, async t => {
  if (fault === "permission" && process.getuid?.() === 0) return t.skip();
  const w = await world(t);
  assert.match(await w.prompt(), /この発言の印/);
  const s = w.session();
  const pending = join(w.root, "pending");
  rmSync(pending, {recursive:true});
  if (fault === "generation") writeFileSync(join(w.root,"v1-control"), "on " + "a".repeat(32) + "\n");
  if (fault === "file") writeFileSync(pending, "");
  if (fault === "link") symlinkSync(w.home, pending);
  if (fault === "permission") mkdirSync(pending, {mode:0o000});
  try {
    assert.throws(() => writeSession(w.paths,s.sessionRef,s), e => e instanceof IsacError && e.code === "INTERNAL");
    assert.ok(!existsSync(join(w.home,"v1")));
    w.calls.length = 0;
    assert.equal(await w.prompt(), "");
    if (fault === "generation") assert.deepEqual(w.calls, []);
  } finally { if (fault === "permission") chmodSync(pending,0o700); }
});

for (const mode of ["summary", "index"]) test("経路の隔離後も前の印を外す " + mode, async t => {
  const w = await world(t);
  assert.match(await w.prompt(), /この発言の印/);
  const route = join(w.paths.routes, routeIndex("claude-code","first") + ".json");
  writeFileSync(route, "{");
  w.env.ISAC_CONTEXT_MODE = mode;
  w.calls.length = 0;
  const out = await w.prompt();
  assert.equal(w.session().latest, null);
  if (mode === "summary") assert.match(out, /summary-body/);
  else assert.equal(out, "");
  assert.deepEqual(w.calls, mode === "summary" ? ["/context/demo"] : []);
  assert.equal(await w.run(["claude","Stop"]), "");
});

test("診断と期限切れのログは固定項目だけを本人用に残し、リンクを辿らない", async t => {
  const w = await world(t);
  const io = createHookIo({versionDir:w.dir,env:w.env,stdin:Buffer.alloc(0),argv:[]});
  const logs = join(w.home,"logs");
  mkdirSync(logs,{mode:0o755});
  const diag = join(logs,"runtime-hook.log"), usage = join(logs,"runtime-usage.log");
  const at = new Date().toISOString();
  const log = () => {
    io.diag({op:"user_message",reason:"MASK_FAILED",count:1});
    io.diag({op:w.home,reason:w.env.MEMORY_SERVICE_URL!,count:1});
    appendUsageLog(w.home, JSON.stringify({at,reason:"expired",count:2,extra:w.home}));
  };
  log();
  for (const file of [logs,diag,usage]) assert.equal(statSync(file).mode & 0o777, file === logs ? 0o700 : 0o600);
  const d = JSON.parse(readFileSync(diag,"utf8"));
  assert.equal(new Date(d.at).toISOString(),d.at);
  assert.deepEqual(d,{at:d.at,op:"user_message",reason:"MASK_FAILED",count:1});
  assert.deepEqual(JSON.parse(readFileSync(usage,"utf8")),{at,reason:"expired",count:2});
  const target = join(w.home,"target");
  writeFileSync(target,"unchanged");
  rmSync(diag); rmSync(usage);
  symlinkSync(target,diag); linkSync(target,usage);
  log();
  assert.equal(readFileSync(target,"utf8"),"unchanged");
  rmSync(logs,{recursive:true});
  symlinkSync(w.home,logs);
  log();
  for (const name of ["runtime-hook.log","runtime-usage.log"]) assert.ok(!existsSync(join(w.home,name)));
});

test("配布版のマスク以外の改ざんも無出力・通信なし", async t => {
  const w = await world(t);
  writeFileSync(join(w.dir,"turn.mjs"),"");
  assert.equal(await w.prompt(),"");
  assert.deepEqual(w.calls,[]);
});

test("ヘッダー後に本文が終わらなくても配布版は5秒以内に終了", async t => {
  const w = await world(t);
  w.reply.hang = true;
  assert.equal(await w.prompt(),"");
  assert.deepEqual(w.calls,["/me"]);
});

test("配布版 Stop の find と none は別書式", async t => {
  const w = await world(t);
  assert.match(await w.prompt(),/この発言の印/);
  const block = JSON.parse(await w.run(["claude","Stop"]));
  assert.equal(block.decision,"block");
  assert.match(block.reason,/printf .*"op":"find"/);
  assert.match(block.reason,/<<'EOF'\n.*"op":"none"/);
});

for (const status of [401,403]) test("配布版 /me " + status + " では巡回しない", async t => {
  const w = await world(t);
  await w.prompt("other");
  const s = w.session("other");
  const open = s.turns[s.latest!];
  open.createdAt = open.updatedAt = new Date(Date.now()-2*86400000).toISOString();
  writeSession(w.paths,s.sessionRef,s);
  w.env.ISAC_MEMORY_API_KEY = "b";
  w.reply.me = status;
  w.calls.length = 0;
  assert.equal(await w.prompt(),"");
  await new Promise(r => setTimeout(r,500));
  assert.deepEqual(w.session("other"),s);
  assert.deepEqual(w.calls,["/me"]);
});

test("配布版は未知形式と起点不一致の経路を変更せず、通信せず診断する", async t => {
  const w = await world(t);
  await w.prompt();
  const route = join(w.paths.routes, routeIndex("claude-code","first") + ".json");
  const original = JSON.parse(readFileSync(route,"utf8"));
  for (const [reason, change] of [["UNKNOWN_FORMAT",{v:2}],["ORIGIN_MISMATCH",{originHash:sha("other")}]] as const) {
    w.json(route, {...original,...change});
    const before = readFileSync(route,"utf8");
    w.calls.length = 0;
    assert.equal(await w.prompt(),"");
    assert.deepEqual(w.calls,[]);
    assert.equal(readFileSync(route,"utf8"),before);
    const line = readFileSync(join(w.home,"logs/runtime-hook.log"),"utf8").trim().split("\n").at(-1)!;
    assert.equal(JSON.parse(line).reason,reason);
  }
});

test("配布版は上限を超えた編集を診断だけに残す", async t => {
  const w = await world(t);
  assert.equal(await w.run(["claude","PostToolUse"],"first","x".repeat(1048577)),"");
  const d = JSON.parse(readFileSync(join(w.home,"logs/runtime-hook.log"),"utf8"));
  assert.deepEqual(d,{at:d.at,op:"edit",reason:"INPUT_TOO_LARGE",count:1});
  assert.deepEqual(w.calls,[]);
});

test("仮の経路の保存に失敗したら本人確認も summary も呼ばない", async t => {
  if (process.getuid?.() === 0) return t.skip();
  const w = await world(t);
  w.env.ISAC_CONTEXT_MODE = "summary";
  mkdirSync(w.paths.routes,{recursive:true,mode:0o700});
  chmodSync(w.paths.routes,0o500);
  try {
    assert.equal(await w.prompt(),"");
    assert.deepEqual(w.calls,[]);
    assert.equal(await w.run(["claude","Stop"]),"");
  } finally { chmodSync(w.paths.routes,0o700); }
});

test("停止中の配布版は未確定・送信待ち・期限切れを変えず、復帰後も旧会話を再開しない", async t => {
  const w = await world(t);
  assert.match(await w.prompt(), /この発言の印/);
  const s = w.session();
  const open = s.turns[s.latest!];
  const past = new Date(Date.now() - 9 * 86400000).toISOString();
  for (const [turn, at] of [["aaaaaaaa", past], ["bbbbbbbb", open.createdAt]]) {
    s.turns[turn] = { ...open, turn, createdAt: at, updatedAt: at, finalizedAt: at,
      status: "reported", report: { use: [], skip: [], unread: "rest", at }, send: "queued" };
  }
  writeSession(w.paths, s.sessionRef, s);
  const snapshot = () => ["", ...readdirSync(w.root, { recursive: true, encoding: "utf8" }).sort()].map(name => {
    const file = join(w.root, name);
    const stat = statSync(file, { bigint: true });
    return [name, stat.mtimeNs, stat.isFile() ? readFileSync(file) : null];
  });
  const guard = join(w.home, "offline.cjs");
  writeFileSync(guard, 'require("node:net").Socket.prototype.connect = global.fetch = () => process.exit(99);');
  w.env.NODE_OPTIONS = "--require=" + guard;
  w.calls.length = 0;
  const control = join(w.root, "v1-control");
  writeFileSync(control, "off\n");
  const before = snapshot();
  assert.equal(await w.prompt(), "");
  assert.equal(await w.run(["claude", "SessionStart"]), "");
  assert.equal(await w.run(["claude", "Stop"]), "");
  assert.equal(await w.run(["claude", "PostToolUse"], "first", JSON.stringify({
    session_id: "first", tool_name: "Edit", tool_input: { file_path: join(w.home, "example.ts") },
  })), "");
  for (const args of [["drain"], ["drain", "--sweep-only"]]) assert.equal(await w.run(args), "");
  const runCli = () => spawnSync(process.execPath, [join(w.dir, "turn.mjs"), "--json", "--session", s.sessionRef], {
    cwd: w.home, env: w.env, input: JSON.stringify({ v: 1, op: "none", turn: open.turn }), encoding: "utf8", timeout: 5000,
  });
  const cli = runCli();
  assert.equal(cli.status, 2);
  assert.equal(JSON.parse(cli.stdout).error.code, "CONFIG");
  assert.deepEqual(snapshot(), before);
  writeFileSync(control, "on " + "e".repeat(32) + "\n");
  const restored = snapshot();
  assert.equal(await w.prompt(), "");
  assert.equal(await w.run(["claude", "Stop"]), "");
  const old = runCli();
  assert.equal(old.status, 2);
  assert.equal(JSON.parse(old.stdout).error.code, "CONFIG");
  assert.deepEqual(snapshot(), restored);
  assert.deepEqual(w.calls, []);
});
