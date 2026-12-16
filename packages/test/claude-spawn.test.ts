// 裏の起動（packages/adapters/claude/src/spawn.ts。Phase 3D Task 7）。起動の引数、切り離し、起動の失敗、
// 本物の memory-backup.py を偽の docker で流したときの 24 時間の境界と停止中の扱いを確かめる。
// すべて一時ディレクトリを HOME・ISAC_GLOBAL_DIR・ISAC_BACKUP_DIR にし、docker は記録するだけの偽物にする。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backgroundCommand, launchBackground, spawnDetached } from "../adapters/claude/src/spawn";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_PY = resolve(PKG, "..", ".claude", "hooks", "memory-backup.py");
/** 偽の python3 が呼ぶ本物の python3。 */
const PYTHON3 = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
/** 固定する現在の時刻（秒）。 */
const NOW = 1_900_000_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`待ちきれない: ${what}`);
    await sleep(5);
  }
}
const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l !== "") : []);

const dirs: string[] = [];
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "isac-spawn-")));
  dirs.push(d);
  return d;
}

test("background-command: usage・usage-sweep・backup の起動先と引数。引数はそのまま渡し、ほかの値を入れない", () => {
  const o = { execPath: "/opt/node dir/node", drainEntry: "/x y/drain.mjs", globalDir: "/g dir/.isac" };
  assert.deepEqual(backgroundCommand("usage", o), { file: "/opt/node dir/node", args: ["/x y/drain.mjs", "drain"] });
  assert.deepEqual(backgroundCommand("usage-sweep", o), { file: "/opt/node dir/node", args: ["/x y/drain.mjs", "drain", "--sweep-only"] });
  assert.deepEqual(backgroundCommand("backup", o), {
    file: "python3", args: ["/g dir/.isac/hooks/memory-backup.py", "--if-older-than-hours", "24", "--quiet"],
  });
});

test("spawn-detached-child: 子は自分のプロセスグループで、標準入出力は /dev/null、作業場所は cwd、環境は渡したもの", async () => {
  const dir = tmp();
  const out = join(dir, "child.json");
  const script = join(dir, "child.mjs");
  writeFileSync(script, `
    import { execFileSync } from "node:child_process";
    import { fstatSync, renameSync, statSync, writeFileSync } from "node:fs";
    // /proc は macOS に無いので、グループは ps、標準入出力の先は fstat で確かめる
    const pgrp = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
    const nul = statSync("/dev/null").rdev;
    writeFileSync(process.env.OUT + ".tmp", JSON.stringify({
      pid: process.pid, pgrp, cwd: process.cwd(), argv: process.argv.slice(2), mark: process.env.MARK ?? null,
      devNull: [0, 1, 2].map((n) => { const s = fstatSync(n); return s.isCharacterDevice() && s.rdev === nul; }),
    }));
    renameSync(process.env.OUT + ".tmp", process.env.OUT);
  `);
  spawnDetached({ file: process.execPath, args: [script, "drain"] }, { env: { PATH: process.env.PATH, OUT: out, MARK: "m-1" }, cwd: dir });
  await until(() => existsSync(out), "子の記録");
  const got = JSON.parse(readFileSync(out, "utf8")) as { pid: number; pgrp: number; cwd: string; argv: string[]; mark: string; devNull: boolean[] };
  assert.equal(got.pgrp, got.pid, "子がグループの先頭（detached）");
  assert.equal(got.cwd, dir);
  assert.deepEqual(got.argv, ["drain"]);
  assert.equal(got.mark, "m-1");
  assert.deepEqual(got.devNull, [true, true, true], "標準入出力は /dev/null");
});

test("spawn-detached-failure: 起動先が無い・作業場所が無い・不正な値でも、投げず、未処理の error も出さない", async () => {
  const dir = tmp();
  const env = { PATH: process.env.PATH };
  assert.doesNotThrow(() => spawnDetached({ file: join(dir, "no-such-binary"), args: [] }, { env, cwd: dir }));
  assert.doesNotThrow(() => spawnDetached({ file: process.execPath, args: ["-e", "0"] }, { env, cwd: join(dir, "no-such-dir") }));
  assert.doesNotThrow(() => spawnDetached({ file: "a\0b", args: [] }, { env, cwd: dir }));
  await sleep(200);   // error の知らせが届くまで待つ（受けていなければ試験の失敗になる）
});

// ---- 本物の memory-backup.py を偽の docker で流す ----

type BackupWorld = { env: NodeJS.ProcessEnv; gd: string; backups: string; pyLog: string; dockerLog: string };

/**
 * 写しの置き場を一時ディレクトリにし、最後の写しの古さを ageSec にする。PATH の先頭に偽の python3（呼び出しと終了を記録して
 * 本物を呼ぶ）と偽の docker（引数を記録し、inspect には「停止中」を返す）を置く。time.time は sitecustomize で固定する。
 */
function backupWorld(ageSec: number): BackupWorld {
  const dir = tmp();
  const bin = join(dir, "bin");
  const gd = join(dir, "global");
  const backups = join(dir, "backups");
  const py = join(dir, "py");
  for (const d of [bin, join(gd, "hooks"), backups, py, join(dir, "home")]) mkdirSync(d, { recursive: true });
  copyFileSync(BACKUP_PY, join(gd, "hooks", "memory-backup.py"));
  const pyLog = join(dir, "python.log");
  const dockerLog = join(dir, "docker.log");
  writeFileSync(join(bin, "python3"), `#!/bin/sh\necho "start $*" >> "${pyLog}"\n"${PYTHON3}" "$@"\necho "end $?" >> "${pyLog}"\n`);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$1" >> "${dockerLog}"\necho false\n`);
  for (const f of ["python3", "docker"]) chmodSync(join(bin, f), 0o700);
  writeFileSync(join(py, "sitecustomize.py"), "import os, time\n_t = os.environ.get('ISAC_TEST_NOW')\nif _t:\n    time.time = lambda: float(_t)\n");
  const file = join(backups, "memory-20260101-000000.db.gz");
  writeFileSync(file, "synthetic");
  utimesSync(file, NOW - ageSec, NOW - ageSec);
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`, HOME: join(dir, "home"), LANG: "C.UTF-8",
    ISAC_GLOBAL_DIR: gd, ISAC_BACKUP_DIR: backups, PYTHONPATH: py, ISAC_TEST_NOW: String(NOW),
  };
  return { env, gd, backups, pyLog, dockerLog };
}

/** backgroundCommand("backup") をそのまま起動し、偽の python3 が終了を書くまで待つ。 */
async function runBackup(w: BackupWorld): Promise<void> {
  const cmd = backgroundCommand("backup", { execPath: process.execPath, drainEntry: "unused", globalDir: w.gd });
  spawnDetached(cmd, { env: w.env, cwd: w.gd });
  await until(() => lines(w.pyLog).some((l) => l.startsWith("end ")), "python の終了");
}
const pyStarts = (w: BackupWorld) => lines(w.pyLog).filter((l) => l.startsWith("start "));

test("backup-age: 86,399 秒なら Python 1 回・docker 0 回。ちょうど 86,400 秒なら Python 1 回・docker inspect 1 回", async () => {
  for (const [age, docker] of [[86_399, []], [86_400, ["inspect"]]] as const) {
    const w = backupWorld(age);
    await runBackup(w);
    assert.deepEqual(pyStarts(w), [`start ${join(w.gd, "hooks", "memory-backup.py")} --if-older-than-hours 24 --quiet`], `${age}`);
    assert.deepEqual(lines(w.pyLog).filter((l) => l.startsWith("end ")), ["end 0"], `${age}`);
    assert.deepEqual(lines(w.dockerLog), docker, `${age} 秒`);
  }
});

test("backup-stopped: 24 時間以上で docker inspect が停止中なら、後の呼び出しは無く、写しは増えず、ログに 1 行", async () => {
  const w = backupWorld(100_000);
  await runBackup(w);
  assert.deepEqual(lines(w.dockerLog), ["inspect"]);
  assert.deepEqual(readdirSync(w.backups), ["memory-20260101-000000.db.gz"]);
  const log = lines(join(w.gd, "logs", "memory-backup.log"));
  assert.equal(log.length, 1, log.join("\n"));
  assert.ok(log[0].includes("動いていない"), log[0]);
});

test("spawn-relative-global: 相対指定の globalDir は親の作業場所で絶対にし、引数・作業場所・子の ISAC_GLOBAL_DIR に同じ値を渡す", async () => {
  const w = backupWorld(100_000);
  const before = process.cwd();
  process.chdir(dirname(w.gd));
  try {
    launchBackground("backup", {
      execPath: process.execPath, drainEntry: "unused", globalDir: "global", env: { ...w.env, ISAC_GLOBAL_DIR: "global" },
    });
  } finally {
    process.chdir(before);
  }
  await until(() => lines(w.pyLog).some((l) => l.startsWith("end ")), "python の終了");
  assert.deepEqual(pyStarts(w), [`start ${join(w.gd, "hooks", "memory-backup.py")} --if-older-than-hours 24 --quiet`]);
  assert.deepEqual(lines(w.pyLog).filter((l) => l.startsWith("end ")), ["end 0"]);
  assert.deepEqual(lines(w.dockerLog), ["inspect"]);
  // 子が環境の ISAC_GLOBAL_DIR から決めるログの場所も、親と同じ
  assert.equal(lines(join(w.gd, "logs", "memory-backup.log")).length, 1);
  assert.ok(!existsSync(join(w.gd, "global")), "二重の global/global を作らない");
});
