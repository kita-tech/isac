// 編集の記録の組み立て（Phase 3D Task 5）。
// legacy との比較は、本物の .claude/hooks/post-edit.sh を、一時の HOME・ISAC_GLOBAL_DIR・プロジェクトと
// ループバックのスタブで別プロセスとして起こし、POST /store の本文を照らす（共有のサービス・本人の設定には触れない）。
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_METADATA_BYTES } from "../../memory-service/src/core/constants";
import { buildEditRecord, isExcludedFile, type EditStoreBody } from "../runtime/src/edit";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POST_EDIT = resolve(PKG, "..", ".claude", "hooks", "post-edit.sh");

const PROJECT = "demo";
const TEAM = "t1";
const EMAIL = "someone@example.invalid";
const KEY = "k-edit-SYNTH";

// 見出しの固定の部分（post-edit.sh の jq の $suf と同じ）
const SUFFIX = "」の編集の記録。このファイルの変更の経緯を追うときに要る";
/** 見出しが 80 コードポイントちょうどになるファイル名の長さ。 */
const ROOM = 80 - 1 - Array.from(SUFFIX).length;

// ---- 本物の post-edit.sh を通す ----

type Legacy = {
  /** パスごとに post-edit.sh を 1 回起こし、そのパスで届いた POST /store の本文（届かなければ空）を返す。 */
  run(paths: string[]): Promise<Array<Record<string, unknown>[]>>;
};

const sessionOf = (i: number): string => `sess-edit-${i}`;

async function legacy(t: TestContext): Promise<Legacy> {
  const dir = mkdtempSync(join(tmpdir(), "isac-edit-"));
  const home = join(dir, "home");
  const project = join(dir, "proj");
  mkdirSync(join(home, ".isac"), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), `[user]\n\temail = ${EMAIL}\n`);
  writeFileSync(join(project, ".isac.yaml"), `project_id: ${PROJECT}\nteam_id: ${TEAM}\n`);
  // 本物の docker・claude を起こさないように、呼ばれたことを記録するだけの偽物を PATH の先頭に置く
  const bin = join(dir, "bin");
  const calls = join(bin, "calls.log");
  mkdirSync(bin);
  for (const name of ["docker", "claude"]) {
    writeFileSync(join(bin, name), '#!/bin/sh\nprintf \'%s\\n\' "${0##*/} $*" >> "${0%/*}/calls.log"\n', { mode: 0o755 });
  }

  const stored: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const reply = (b: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(b));
      };
      if (req.method === "POST" && req.url === "/store") {
        stored.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        return reply({ id: "m1", created: true, revision: 1, warnings: [] });
      }
      reply({ status: "ok", exact_match: true });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  });
  // 親の環境は引き継がない（自動要約・ワーカー・接続先・鍵・プロキシの指定が混ざらないように）
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    LANG: "C.UTF-8",
    HOME: home,
    ISAC_GLOBAL_DIR: join(home, ".isac"),
    ISAC_BACKUP_DIR: join(dir, "backups"),
    GIT_CONFIG_NOSYSTEM: "1",
    MEMORY_SERVICE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ISAC_MEMORY_API_KEY: KEY,
  };

  const one = (path: string, session: string): Promise<void> =>
    new Promise((done, fail) => {
      const child = spawn("bash", [POST_EDIT], { env, cwd: project, stdio: ["pipe", "ignore", "ignore"], timeout: 30_000 });
      child.on("error", fail);
      child.on("close", (code) => (code === 0 ? done() : fail(new Error(`post-edit.sh exit ${code}: ${JSON.stringify(path)}`))));
      child.stdin.end(JSON.stringify({ session_id: session, tool_name: "Edit", tool_input: { file_path: path } }));
    });

  let started = 0;
  return {
    async run(paths) {
      const first = started;
      started += paths.length;
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < paths.length) {
          const i = next++;
          await one(paths[i], sessionOf(first + i));
        }
      };
      await Promise.all(Array.from({ length: 8 }, worker));
      assert.equal(existsSync(calls), false, "post-edit.sh は docker・claude を起こさない");
      return paths.map((_, i) => stored.filter((b) => b.session_id === sessionOf(first + i)));
    },
  };
}

function build(maskedPath: string, o: { sessionId?: string; user?: string; teamId?: string | null } = {}) {
  return buildEditRecord({
    maskedPath,
    projectId: PROJECT,
    sessionId: o.sessionId ?? "sess",
    user: o.user ?? EMAIL,
    teamId: o.teamId === undefined ? TEAM : o.teamId,
  });
}

function built(maskedPath: string, o: Parameters<typeof build>[1] = {}): EditStoreBody {
  const r = build(maskedPath, o);
  assert.ok("ok" in r, `${JSON.stringify(maskedPath)}: ${JSON.stringify(r)}`);
  return r.ok;
}

// ---- 比べる一覧 ----

/** legacy のタグが空でない拡張子・名前。 */
const TAGGED_FILES = [
  ..."py js ts tsx jsx vue go rs rb java kt kts swift php sql css scss sass less html htm md yaml yml json sh"
    .split(" ")
    .map((e) => `a.${e}`),
  "Dockerfile",
  "dockerfile",
  "app.Dockerfile",
  "py", // 拡張子なしは名前全体が拡張子扱い
];
/** legacy が tags:[] を送る種類と、v1 が足すタグ。増減すれば落ちる。 */
const EMPTY_TAG_FILES: Record<string, string[]> = {
  "a.c": ["c"],
  "a.h": ["c"],
  "a.cpp": ["cpp"],
  "a.hpp": ["cpp"],
  "a.cc": ["cpp"],
  "a.cxx": ["cpp"],
  README: ["file-edit"],
  Makefile: ["file-edit"],
  "b.other": ["file-edit"],
  "a.PY": ["file-edit"],
  "a.": ["file-edit"],
  ".bashrc": ["file-edit"],
};

/** post-edit.sh の分類の case の各行（先の行が勝つ）。 */
const DIR_ROWS: Array<[string, string]> = [
  ...["test", "tests", "spec", "__tests__"].map((d): [string, string] => [d, "test"]),
  ...["doc", "docs", "documentation"].map((d): [string, string] => [d, "docs"]),
  ...["component", "components", "ui", "view", "views", "pages"].map((d): [string, string] => [d, "ui"]),
  ...["api", "routes", "endpoint", "handlers"].map((d): [string, string] => [d, "api"]),
  ...["infra", "deploy", "ci", "cd", ".github"].map((d): [string, string] => [d, "infra"]),
  ...["db", "database", "migration", "models", "schema"].map((d): [string, string] => [d, "database"]),
  ...["auth", "security", "permission"].map((d): [string, string] => [d, "security"]),
  // 2 行に当たるもの
  ["test/docs", "test"],
  ["docs/ui", "docs"],
  ["ui/api", "ui"],
  ["api/infra", "api"],
  ["ci/db", "infra"],
  ["db/auth", "database"],
  // どの行にも当たらない
  ["src", "other"],
];

test("edit-legacy-parity: 拡張子と分類の一覧で、POST /store の本文が post-edit.sh と一致する（空のタグだけが意図した差）", async (t) => {
  const paths = [
    ...[...TAGGED_FILES, ...Object.keys(EMPTY_TAG_FILES)].map((f) => `/x/w/${f}`),
    // 拡張子の分類は、ディレクトリで決まらなかったときだけ当たる
    ...[...TAGGED_FILES, ...Object.keys(EMPTY_TAG_FILES)].map((f) => `/x/test/${f}`),
    ...DIR_ROWS.map(([d]) => `/x/${d}/a.js`),
    "/x/w/test_docs_api.js", // 分類はディレクトリだけを見る
    "/a.py",
    "/x//w//a.py",
  ];
  const bodies = await (await legacy(t)).run(paths);
  const emptyTagged = new Set<string>();
  paths.forEach((path, i) => {
    assert.equal(bodies[i].length, 1, `${path}: post-edit.sh の保存は 1 回`);
    const old = bodies[i][0];
    const now = built(path, { sessionId: old.session_id as string });
    const name = path.slice(path.lastIndexOf("/") + 1);
    if ((old.tags as string[]).length === 0) {
      emptyTagged.add(name);
      const { tags: oldTags, ...restOld } = old;
      const { tags: newTags, ...restNew } = now;
      assert.deepEqual(restNew, restOld, path);
      assert.deepEqual(newTags, EMPTY_TAG_FILES[name], path);
    } else {
      assert.deepEqual(now, old, path);
    }
  });
  assert.deepEqual([...emptyTagged].sort(), Object.keys(EMPTY_TAG_FILES).sort(), "tags が空になる種類");

  // 分類の表そのもの（legacy と一緒にずれても気づけるように）
  for (const [d, category] of DIR_ROWS) assert.equal(built(`/x/${d}/a.js`).category, category, d);
});

test("edit-tags-nonempty: legacy がタグを付けない種類にも必ず 1 つ以上を付ける", () => {
  for (const [file, tags] of Object.entries(EMPTY_TAG_FILES)) assert.deepEqual(built(`/x/w/${file}`).tags, tags, file);
  for (const file of [...TAGGED_FILES, ...Object.keys(EMPTY_TAG_FILES)]) {
    for (const d of ["w", "test"]) assert.ok(built(`/x/${d}/${file}`).tags.length >= 1, `${d}/${file}`);
  }
  // Object のプロトタイプにある名前を拡張子にしても、表の引き当てを誤らない
  for (const file of ["constructor", "a.toString", "a.__proto__", "a.hasOwnProperty"]) {
    const r = built(`/x/w/${file}`);
    assert.deepEqual(r.tags, ["file-edit"], file);
    assert.equal(r.content, `ファイル編集: ${file}`, file);
    assert.equal(r.category, "other", file);
  }
  // 表の配列を呼び出し側が書き換えても、次の結果に残らない
  built("/x/w/a.py").tags.push("x");
  assert.deepEqual(built("/x/w/a.py").tags, ["python"]);
});

test("edit-name-corpus: 特殊な文字の名前と見出しの 80 コードポイントが post-edit.sh と一致する", async (t) => {
  const exact = "😀".repeat(ROOM - 3) + ".py";
  const over = "あ" + exact;
  const names = [
    "a b.py",
    "q'uote.py",
    'd"q.py',
    "{br}.py",
    "back\\slash.py",
    "$(x) `y`.py",
    "nl\nx.py",
    "tab\tx.py",
    "del\u007fx.py",
    "nel\u0085x.py",
    "ls\u2028x.py",
    "ps\u2029x.py",
    "絵文字😀.py",
    "x.p\ny",
    exact,
    over,
  ];
  const paths = [...names.map((n) => `/x/w/${n}`), "/x/dir with space\nand{}'\"/a.py"];
  const run = await legacy(t);
  const bodies = await run.run(paths);
  paths.forEach((path, i) => {
    assert.equal(bodies[i].length, 1, `${JSON.stringify(path)}: 保存は 1 回`);
    const old = bodies[i][0];
    const now = built(path, { sessionId: old.session_id as string });
    if ((old.tags as string[]).length === 0) {
      assert.deepEqual({ ...now, tags: [] }, old, JSON.stringify(path));
      assert.deepEqual(now.tags, ["file-edit"], JSON.stringify(path));
    } else assert.deepEqual(now, old, JSON.stringify(path));
    assert.ok(Array.from(now.headline).length <= 80, path);
    assert.doesNotMatch(now.headline, /[\u0000-\u001f\u007f\u0085\u2028\u2029]/, JSON.stringify(path));
  });

  assert.equal(Array.from(built(`/x/w/${exact}`).headline).length, 80);
  assert.equal(built(`/x/w/${exact}`).headline, `「${exact}${SUFFIX}`);
  const cut = built(`/x/w/${over}`).headline;
  assert.equal(Array.from(cut).length, 80);
  assert.equal(cut, `「…${Array.from(over).slice(-(ROOM - 1)).join("")}${SUFFIX}`);

  // 意図した差: 末尾の改行は、legacy では $(…) が落とす。v1 は元の名前のまま扱う（拡張子にも改行が残る）
  const [[old]] = await run.run(["/x/w/a.py\n"]);
  const now = built("/x/w/a.py\n", { sessionId: old.session_id as string });
  assert.equal((old.metadata as { filename: string }).filename, "a.py");
  assert.equal(now.metadata.filename, "a.py\n");
  assert.equal(now.metadata.file, "/x/w/a.py\n");
  assert.equal(now.metadata.extension, "py\n");
  assert.equal(now.content, "ファイル編集: a.py\n");
  assert.equal(now.headline, `「a.py ${SUFFIX}`);
  assert.deepEqual(now.tags, ["file-edit"]);
});

const EXCLUDED = [
  ".env",
  ".env.local",
  ".env.",
  "a.pem",
  ".pem",
  "a.key",
  "credentials.json",
  "secrets.yaml",
  "my-secret.txt",
  "secret",
  "aws_credential_x",
  "a\n.pem",
  "a.pem\n",
  ".env\n",
];
const NOT_EXCLUDED = [".environment", ".envrc", "x.env", "key.ts", "monkey", "a.pem.txt", "a.PEM", "Secrets.yaml", "a.keys"];

test("edit-excluded: 除外するファイル名が post-edit.sh と同じ", async (t) => {
  for (const name of EXCLUDED) assert.equal(isExcludedFile(name), true, JSON.stringify(name));
  for (const name of NOT_EXCLUDED) assert.equal(isExcludedFile(name), false, JSON.stringify(name));
  const names = [...EXCLUDED, ...NOT_EXCLUDED];
  const bodies = await (await legacy(t)).run(names.map((n) => `/x/w/${n}`));
  names.forEach((name, i) => assert.equal(bodies[i].length, EXCLUDED.includes(name) ? 0 : 1, JSON.stringify(name)));
});

test("edit-mask-all-fields: どの項目もマスク後のパスから作り、元の値が本文の JSON に残らない", () => {
  // 区切りをまたぐ検出対象も見るため、この試験だけの形を使う（SYNTH-SECRET の後は - か /）
  const mask = (s: string): string => s.replace(/SYNTH-SECRET[-/][0-9a-f]{8}/g, "[MASKED:test]");
  const S = "SYNTH-SECRET-0badc0de";
  const cases: Array<[string, { filename: string; extension: string; directory: string }]> = [
    [`/x/${S}/a.py`, { filename: "a.py", extension: "py", directory: "/x/[MASKED:test]" }],
    [`/x/w/${S}.py`, { filename: "[MASKED:test].py", extension: "py", directory: "/x/w" }],
    [`/x/w/a.${S}`, { filename: "a.[MASKED:test]", extension: "[MASKED:test]", directory: "/x/w" }],
    ["/x/SYNTH-SECRET/0badc0de.py", { filename: "[MASKED:test].py", extension: "py", directory: "/x" }],
  ];
  for (const [path, want] of cases) {
    const masked = mask(path);
    assert.notEqual(masked, path, path);
    const body = built(masked);
    const json = JSON.stringify(body);
    for (const leaked of ["SYNTH-SECRET", "0badc0de"]) assert.ok(!json.includes(leaked), `${path}: ${json}`);
    assert.equal(body.metadata.file, masked);
    assert.equal(body.metadata.filename, want.filename, path);
    assert.equal(body.metadata.extension, want.extension, path);
    assert.equal(body.metadata.directory, want.directory, path);
    assert.ok(body.content.includes(want.filename), path);
    assert.ok(body.headline.includes(want.filename), path);
  }
});

test("edit-mask-path-invalid: 空・相対・ファイル名なし・対になっていないサロゲートは invalid-path", () => {
  for (const path of ["", "a.py", "relative/a.py", "[MASKED:test]", "./a.py", "/", "//", "/a/", "/x/w/\ud800.py", "/x/w/a\udc00", "/x/\udc00/a.py", "/x/w/\udc00\ud800.py"]) {
    assert.deepEqual(build(path), { skip: "invalid-path" }, JSON.stringify(path));
  }
  // 対になったサロゲート（絵文字）は通る
  assert.equal(built("/x/😀/😀.py").metadata.filename, "😀.py");
});

test("edit-record: 固定の項目と、所属が無いときの team_id", () => {
  assert.deepEqual(built("/x/w/a.py", { sessionId: "s-1", user: "u1", teamId: null }), {
    content: "Python: a.py を編集",
    headline: `「a.py${SUFFIX}`,
    type: "work",
    importance: 0.3,
    scope: "project",
    scope_id: PROJECT,
    category: "backend",
    tags: ["python"],
    scenes: ["build"],
    source: "hook:post-edit",
    session_id: "s-1",
    metadata: { file: "/x/w/a.py", filename: "a.py", extension: "py", directory: "/x/w", action: "edit", user: "u1", team_id: "" },
  });
});

test("edit-metadata-limit: metadata は JSON の 2,048 バイトちょうどまで送り、2,049 は metadata-limit", () => {
  const path = `/x/${"あ".repeat(200)}/${"い".repeat(40)}.py`;
  const size = (user: string): number => Buffer.byteLength(JSON.stringify(built(path, { user }).metadata), "utf8");
  // user を 1 文字伸ばすと 1 バイト増える
  const userAt = (bytes: number): string => "u".repeat(bytes - size("u") + 1);

  const max = userAt(2048);
  const fit = built(path, { user: max });
  assert.equal(Buffer.byteLength(JSON.stringify(fit.metadata), "utf8"), 2048);
  assert.ok(JSON.stringify(fit.metadata).length < 1500, "文字数ではなくバイト数で数える場面になっている");
  assert.equal(MAX_METADATA_BYTES, 2048, "サーバーの上限と同じ値で確かめている");

  assert.deepEqual(build(path, { user: max + "u" }), { skip: "metadata-limit" });
});
