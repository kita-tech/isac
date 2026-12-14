// isac init の Node 側の入口（packages/init/src/main.ts の run と、生成物 dist/init.mjs）。
// 一時ディレクトリの AGENTS.md だけを触る。本人の設定・HOME には触れない。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run, unifiedDiff, writeAtomic } from "../init/src/main";
import { computeBuildHash } from "../cli/src/buildhash";
import { renderBlock, MARK_START, MARK_END } from "../init/src/render";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ISAC = resolve(PKG, "..");
const INIT = join(PKG, "dist", "init.mjs");
const HASH = computeBuildHash(ISAC);

const TMP = mkdtempSync(join(tmpdir(), "isac-init-test-"));
after(() => {
  // readonly-dir で書けなくしたディレクトリも消せるように戻す
  spawnSync("chmod", ["-R", "u+w", TMP]);
  rmSync(TMP, { recursive: true, force: true });
});

type R = { code: number; stdout: string; stderr: string };
async function call(argv: string[], buildHash: string | null = HASH): Promise<R> {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {}, { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s), isacDir: ISAC, buildHash });
  return { code, stdout, stderr };
}
const dir = () => mkdtempSync(join(TMP, "root-"));
const tmpFiles = (d: string) => readdirSync(d).filter((n) => n.includes("isac-tmp"));

test("append → unchanged → remove（標準出力の 1 行目と差分、元のバイト列に戻る、モードを保つ）", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  writeFileSync(p, "# Team\n");
  chmodSync(p, 0o640);
  const r1 = await call(["agents-md", "--root", d]);
  assert.equal(r1.code, 0, r1.stderr);
  const lines = r1.stdout.split("\n");
  assert.equal(lines[0], `append ${p}`);
  assert.equal(lines[1], "--- a/AGENTS.md");
  assert.equal(lines[2], "+++ b/AGENTS.md");
  assert.match(lines[3], /^@@ -1,1 \+1,\d+ @@$/);
  assert.ok(lines.includes(`+${MARK_START}`) && lines.includes(`+${MARK_END}`));
  assert.equal(readFileSync(p, "utf8"), "# Team\n\n" + renderBlock("codex", "eol") + "\n");
  assert.equal(statSync(p).mode & 0o777, 0o640, "モードを保つ");
  assert.deepEqual(tmpFiles(d), []);

  const r2 = await call(["agents-md", "--root", d]);
  assert.deepEqual(r2, { code: 0, stdout: `unchanged ${p}\n`, stderr: "" });

  const r3 = await call(["agents-md", "--root", d, "--remove"]);
  assert.equal(r3.code, 0, r3.stderr);
  assert.equal(r3.stdout.split("\n")[0], `removed ${p}`);
  assert.ok(r3.stdout.includes(`-${MARK_START}`));
  assert.equal(readFileSync(p, "utf8"), "# Team\n");
  assert.equal(statSync(p).mode & 0o777, 0o640);

  const r4 = await call(["agents-md", "--root", d, "--remove"]);
  assert.deepEqual(r4, { code: 0, stdout: `absent ${p}\n`, stderr: "" });
});

test("create → --remove で sep:created の区画だけのファイルが消える", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  const r = await call(["agents-md", "--root", d]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split("\n").slice(0, 3).join("\n"), `create ${p}\n--- /dev/null\n+++ b/AGENTS.md`);
  assert.equal(readFileSync(p, "utf8"), renderBlock("codex", "created") + "\n");
  const rm = await call(["agents-md", "--root", d, "--remove"]);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(rm.stdout.split("\n").slice(0, 3).join("\n"), `removed ${p}\n--- a/AGENTS.md\n+++ /dev/null`);
  assert.equal(existsSync(p), false);
  assert.deepEqual(readdirSync(d), []);
  // ファイルが無いときの --remove は absent
  assert.deepEqual(await call(["agents-md", "--root", d, "--remove"]), { code: 0, stdout: `absent ${p}\n`, stderr: "" });
});

test("symlink: AGENTS.md がシンボリックリンク → 終了 1、リンク先は同じ（追記・取り除きとも）", async () => {
  const d = dir();
  const target = join(d, "real.md");
  writeFileSync(target, "# Team\n");
  const p = join(d, "AGENTS.md");
  symlinkSync(target, p);
  for (const extra of [[], ["--remove"], ["--dry-run"]]) {
    const r = await call(["agents-md", "--root", d, ...extra]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr.split("\n")[0], `symlink ${p}`);
    assert.equal(readFileSync(target, "utf8"), "# Team\n");
    assert.ok(lstatSync(p).isSymbolicLink());
  }
  // リンク先が無い（壊れたリンク）でも断る
  const d2 = dir();
  symlinkSync(join(d2, "missing.md"), join(d2, "AGENTS.md"));
  const r2 = await call(["agents-md", "--root", d2]);
  assert.equal(r2.code, 1);
  assert.equal(r2.stderr.split("\n")[0], `symlink ${join(d2, "AGENTS.md")}`);
  assert.equal(existsSync(join(d2, "missing.md")), false);
});

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
test("readonly-dir: ディレクトリが書けない → 終了 1、一時ファイルが残らない、元のファイルが同じ", { skip: isRoot ? "root では chmod が効かない" : false }, async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  writeFileSync(p, "# Team\n");
  chmodSync(d, 0o555);
  try {
    for (const extra of [[], ["--remove"]]) {
      const before = readFileSync(p);
      const r = await call(["agents-md", "--root", d, ...extra]);
      if (extra.length === 0) {
        assert.equal(r.code, 1);
        assert.equal(r.stdout, "", "書けなかったときは標準出力に何も出さない");
        assert.equal(r.stderr.split("\n")[0], `write-failed ${p}`);
      }
      assert.deepEqual(readFileSync(p), before);
      assert.deepEqual(readdirSync(d), ["AGENTS.md"]);
    }
  } finally {
    chmodSync(d, 0o755);
  }
  // 区画だけのファイルを消せない（--remove）→ write-failed・ファイルは残る
  const d2 = dir();
  const p2 = join(d2, "AGENTS.md");
  writeFileSync(p2, renderBlock("codex", "created") + "\n");
  chmodSync(d2, 0o555);
  try {
    const r = await call(["agents-md", "--root", d2, "--remove"]);
    assert.equal(r.code, 1);
    assert.equal(r.stderr.split("\n")[0], `write-failed ${p2}`);
    assert.equal(readFileSync(p2, "utf8"), renderBlock("codex", "created") + "\n");
  } finally {
    chmodSync(d2, 0o755);
  }
});

test("--dry-run: 中身と更新時刻が同じで、標準出力に差分（append・create・remove）", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  writeFileSync(p, "# Team\n");
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(p, old, old);
  const mtime = statSync(p).mtimeMs;
  const r = await call(["agents-md", "--root", d, "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split("\n")[0], `append ${p}`);
  assert.ok(r.stdout.includes(`+${MARK_START}`));
  assert.equal(readFileSync(p, "utf8"), "# Team\n");
  assert.equal(statSync(p).mtimeMs, mtime);
  assert.deepEqual(readdirSync(d), ["AGENTS.md"]);

  const d2 = dir();
  const r2 = await call(["agents-md", "--root", d2, "--dry-run"]);
  assert.equal(r2.stdout.split("\n")[0], `create ${join(d2, "AGENTS.md")}`);
  assert.deepEqual(readdirSync(d2), []);

  const d3 = dir();
  const p3 = join(d3, "AGENTS.md");
  writeFileSync(p3, renderBlock("codex", "created") + "\n");
  const r3 = await call(["agents-md", "--root", d3, "--dry-run", "--remove"]);
  assert.equal(r3.stdout.split("\n")[0], `removed ${p3}`);
  assert.equal(readFileSync(p3, "utf8"), renderBlock("codex", "created") + "\n");
});

test("web/AGENTS.md がある木で --root に親を渡しても web/AGENTS.md は同じ", async () => {
  const d = dir();
  mkdirSync(join(d, "web"));
  const child = join(d, "web", "AGENTS.md");
  const childText = "# Web\n" + renderBlock("codex", "eol").replace("## ISAC", "## 手で変えた ISAC") + "\n";
  writeFileSync(child, childText);
  for (const extra of [[], ["--remove"]]) {
    const r = await call(["agents-md", "--root", d, ...extra]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(child, "utf8"), childText);
  }
  assert.equal(existsSync(join(d, "AGENTS.md")), false, "--remove で created の区画のファイルが消える");
});

test("断る: hand-edited・partial-marker・multiple-blocks → 終了 1、標準エラーに理由とパス、ファイルは同じ", async () => {
  const block = renderBlock("codex", "eol");
  const cases: Array<[string, string]> = [
    ["hand-edited", "# T\n\n" + block.replace("## ISAC", "## isac") + "\n"],
    ["partial-marker", `# T\n${MARK_START}\n`],
    ["multiple-blocks", `# T\n\n${block}\n\n${block}\n`],
  ];
  for (const [reason, text] of cases) {
    for (const extra of [[], ["--remove"], ["--dry-run"]]) {
      const d = dir();
      const p = join(d, "AGENTS.md");
      writeFileSync(p, text);
      const r = await call(["agents-md", "--root", d, ...extra]);
      assert.equal(r.code, 1, `${reason} ${extra}`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr.split("\n")[0], `${reason} ${p}`);
      assert.equal(readFileSync(p, "utf8"), text);
      assert.deepEqual(readdirSync(d), ["AGENTS.md"]);
    }
  }
});

test("UTF-8 でない・ディレクトリの AGENTS.md → read-failed で終了 1、変えない", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  const bytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
  writeFileSync(p, bytes);
  const r = await call(["agents-md", "--root", d]);
  assert.equal(r.code, 1);
  assert.equal(r.stderr.split("\n")[0], `read-failed ${p}`);
  assert.deepEqual(readFileSync(p), bytes);
  const d2 = dir();
  mkdirSync(join(d2, "AGENTS.md"));
  const r2 = await call(["agents-md", "--root", d2]);
  assert.equal(r2.code, 1);
  assert.equal(r2.stderr.split("\n")[0], `read-failed ${join(d2, "AGENTS.md")}`);
});

test("CRLF の AGENTS.md: 追記 → 2 回目は unchanged → 取り除くと元のバイト列", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  const orig = Buffer.from("﻿# Team\r\n- 項目\r\n", "utf8");
  writeFileSync(p, orig);
  assert.equal((await call(["agents-md", "--root", d])).code, 0);
  const s = readFileSync(p, "utf8");
  assert.ok(!/[^\r]\n/.test(s));
  assert.equal((await call(["agents-md", "--root", d])).stdout, `unchanged ${p}\n`);
  assert.equal((await call(["agents-md", "--root", d, "--remove"])).code, 0);
  assert.deepEqual(readFileSync(p), orig);
});

test("引数の誤り → 終了 2（何も書かない）", async () => {
  const d = dir();
  for (const argv of [
    [],
    ["agents-md"],
    ["agents-md", "--root"],
    ["agents-md", "--root", ""],
    ["agents-md", "--root", d, "--root", d],
    ["agents-md", "--root", d, "--force"],
    ["other", "--root", d],
    ["agents-md", "--root", join(d, "missing")],
  ]) {
    const r = await call(argv);
    assert.equal(r.code, 2, JSON.stringify(argv));
    assert.equal(r.stdout, "");
    assert.notEqual(r.stderr, "");
  }
  assert.deepEqual(readdirSync(d), []);
});

test("生成物のハッシュがソースと合わない・埋まっていない → 終了 2、何も書かない", async () => {
  const d = dir();
  for (const h of ["0".repeat(64), null, ""]) {
    const r = await call(["agents-md", "--root", d], h);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /再ビルド/);
    assert.deepEqual(readdirSync(d), []);
  }
});

test("生成物 dist/init.mjs: 子プロセスで append し終了 0、引数の誤りは終了 2", () => {
  const d = dir();
  writeFileSync(join(d, "AGENTS.md"), "# Team\n");
  const env = { PATH: process.env.PATH, HOME: d, LANG: "C.UTF-8" };
  const r = spawnSync(process.execPath, [INIT, "agents-md", "--root", d], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n")[0], `append ${join(d, "AGENTS.md")}`);
  assert.equal(readFileSync(join(d, "AGENTS.md"), "utf8"), "# Team\n\n" + renderBlock("codex", "eol") + "\n");
  const bad = spawnSync(process.execPath, [INIT, "agents-md"], { encoding: "utf8", env });
  assert.equal(bad.status, 2);
});

test("unifiedDiff: 改行の無い最後の行に印を付け、\\r は表示しない", () => {
  assert.equal(
    unifiedDiff("AGENTS.md", "a\r\nb", "a\r\nb\r\nc\r\n"),
    "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1,2 +1,3 @@\n a\n-b\n\\ No newline at end of file\n+b\n+c\n",
  );
});

test("writeAtomic: rename が失敗 → false、一時ファイルを消し、元のファイルは同じ", () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  writeFileSync(p, "# Team\n");
  let seen = "";
  const ok = writeAtomic(p, "new\n", 0o644, {
    rename: (from) => {
      seen = from;
      assert.equal(readFileSync(from, "utf8"), "new\n", "一時ファイルに書いてから rename する");
      throw new Error("rename failed");
    },
  });
  assert.equal(ok, false);
  assert.equal(seen, join(d, `AGENTS.md.isac-tmp-${process.pid}`));
  assert.equal(readFileSync(p, "utf8"), "# Team\n");
  assert.deepEqual(readdirSync(d), ["AGENTS.md"]);
  // 同じ名前の一時ファイルが既にある → 上書きせずに false、その一時ファイルは消さない
  writeFileSync(seen, "other");
  assert.equal(writeAtomic(p, "new\n", null), false);
  assert.equal(readFileSync(seen, "utf8"), "other");
  assert.equal(readFileSync(p, "utf8"), "# Team\n");
});

test("writeAtomic: 一時ファイルを作った後の書き込みが失敗（途中まで書いた）→ false、一時ファイルを消す", () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  writeFileSync(p, "# Team\n");
  let renamed = false;
  const ok = writeAtomic(p, "new content\n", null, {
    write: (fd, data) => {
      writeSync(fd, data, 0, 3);
      throw Object.assign(new Error("EFBIG"), { code: "EFBIG" });
    },
    rename: () => { renamed = true; },
  });
  assert.equal(ok, false);
  assert.equal(renamed, false);
  assert.equal(readFileSync(p, "utf8"), "# Team\n");
  assert.deepEqual(readdirSync(d), ["AGENTS.md"]);
});

test("writeAtomic: 新しいファイルを作れる・既存のファイルの中身を置き換える", () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  assert.equal(writeAtomic(p, "a\n", null), true);
  assert.equal(readFileSync(p, "utf8"), "a\n");
  assert.equal(writeAtomic(p, "b\n", 0o600), true);
  assert.equal(readFileSync(p, "utf8"), "b\n");
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(d), ["AGENTS.md"]);
});

test("hardlink: AGENTS.md のリンクの数が 2 以上 → 終了 1、どちらの名前も同じ（追記・取り除き・dry-run）", async () => {
  const d = dir();
  const p = join(d, "AGENTS.md");
  const other = join(d, "other.md");
  const text = "# Team\n\n" + renderBlock("codex", "eol") + "\n";
  writeFileSync(p, text);
  linkSync(p, other);
  for (const extra of [[], ["--remove"], ["--dry-run"]]) {
    const r = await call(["agents-md", "--root", d, ...extra]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr.split("\n")[0], `hardlink ${p}`);
    assert.equal(readFileSync(p, "utf8"), text);
    assert.equal(statSync(p).nlink, 2);
    assert.equal(statSync(p).ino, statSync(other).ino);
  }
  assert.deepEqual(readdirSync(d).sort(), ["AGENTS.md", "other.md"]);
});

test("project-id: <root>/.isac.yaml の project_id を出す（無ければ空・行が無ければ終了 1・不正なら CONFIG で終了 2）", async () => {
  const d = dir();
  // ファイルが無い → 空・終了 0
  assert.deepEqual(await call(["project-id", "--root", d]), { code: 0, stdout: "", stderr: "" });
  const y = join(d, ".isac.yaml");
  writeFileSync(y, '# team setting\nproject_id: "demo"\nteam_id: t\n');
  assert.deepEqual(await call(["project-id", "--root", d]), { code: 0, stdout: "demo\n", stderr: "" });
  writeFileSync(y, "project_id: demo\r\n");
  assert.deepEqual(await call(["project-id", "--root", d]), { code: 0, stdout: "demo\n", stderr: "" });
  // 行が無い → 終了 1
  writeFileSync(y, "team_id: t\n");
  const miss = await call(["project-id", "--root", d]);
  assert.equal(miss.code, 1);
  assert.equal(miss.stdout, "");
  assert.equal(miss.stderr.split("\n")[0], `missing-project-id ${y}`);
  assert.match(miss.stderr, /project_id/);
  // 行末コメント・不正な値 → CONFIG・終了 2
  for (const body of ["project_id: demo # c\n", "project_id: -demo\n", "project_id:\n"]) {
    writeFileSync(y, body);
    const r = await call(["project-id", "--root", d]);
    assert.equal(r.code, 2, body);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr.split("\n")[0], `CONFIG ${y}`);
  }
  // 中身はどれも変えない
  assert.equal(readFileSync(y, "utf8"), "project_id:\n");
});

test("project-id: 親のディレクトリの .isac.yaml は見ない", async () => {
  const d = dir();
  writeFileSync(join(d, ".isac.yaml"), "project_id: parent\n");
  const child = join(d, "child");
  mkdirSync(child);
  assert.deepEqual(await call(["project-id", "--root", child]), { code: 0, stdout: "", stderr: "" });
});

test("project-id: リンク切れ・ディレクトリの .isac.yaml → CONFIG・終了 2。普通のファイルへのリンクは読む", async () => {
  const d1 = dir();
  symlinkSync(join(d1, "missing.yaml"), join(d1, ".isac.yaml"));
  const r1 = await call(["project-id", "--root", d1]);
  assert.equal(r1.code, 2);
  assert.equal(r1.stderr.split("\n")[0], `CONFIG ${join(d1, ".isac.yaml")}`);
  const d2 = dir();
  mkdirSync(join(d2, ".isac.yaml"));
  assert.equal((await call(["project-id", "--root", d2])).code, 2);
  const d3 = dir();
  writeFileSync(join(d3, "real.yaml"), "project_id: linked\n");
  symlinkSync(join(d3, "real.yaml"), join(d3, ".isac.yaml"));
  assert.deepEqual(await call(["project-id", "--root", d3]), { code: 0, stdout: "linked\n", stderr: "" });
});

test("project-id: 引数の誤り → 終了 2", async () => {
  const d = dir();
  for (const argv of [
    ["project-id"],
    ["project-id", "--root"],
    ["project-id", "--root", ""],
    ["project-id", "--root", d, "--root", d],
    ["project-id", "--root", d, "--dry-run"],
    ["project-id", "--root", join(d, "missing")],
  ]) {
    const r = await call(argv);
    assert.equal(r.code, 2, JSON.stringify(argv));
    assert.equal(r.stdout, "");
  }
});

test("生成物 dist/init.mjs: project-id を子プロセスで呼べる", () => {
  const d = dir();
  writeFileSync(join(d, ".isac.yaml"), "project_id: 'demo'\n");
  const env = { PATH: process.env.PATH, HOME: d, LANG: "C.UTF-8" };
  const r = spawnSync(process.execPath, [INIT, "project-id", "--root", d], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "demo\n");
});

test("project-id --check: 書く行を共通の読み方で読み戻して同じ ID なら終了 0、違えば終了 1", async () => {
  for (const ok of ["demo", "a".repeat(64), "my_proj.v2", "日本語"]) {
    assert.deepEqual(await call(["project-id", "--check", ok]), { code: 0, stdout: "", stderr: "" }, ok);
  }
  for (const bad of ["", "a b", "a b", "a\tb", 'a"b', "a'b", "a\nb", "-a", "a.", "a/b", "a".repeat(65), "x # c", "　x"]) {
    const r = await call(["project-id", "--check", bad]);
    assert.equal(r.code, 1, JSON.stringify(bad));
    assert.equal(r.stdout, "");
    assert.equal(r.stderr.split("\n")[0], "invalid-project-id");
  }
  for (const argv of [["project-id", "--check"], ["project-id", "--check", "a", "--check", "b"], ["project-id", "--check", "a", "--root", TMP]]) {
    assert.equal((await call(argv)).code, 2, JSON.stringify(argv));
  }
});
