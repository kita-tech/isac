import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeBuildHash, buildHashFiles } from "../cli/src/buildhash";

const OPS = "docs/superpowers/specs/2026-12-14-agent-runtime/examples/operations.json";
const FILES = [
  ".claude/hooks/sensitive-patterns.json",
  "packages/adapters/claude/entry/hook.mjs",
  "packages/package-lock.json",
  "packages/package.json",
  "packages/scripts/build.mjs",
  "packages/tsconfig.json",
  "memory-service/src/core/constants.ts",
  "memory-service/src/core/py.ts",
  "memory-service/src/core/text_match.ts",
  OPS,
  "docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/request.schema.json",
  "packages/client/src/a.ts",
  "packages/runtime/src/a.ts",
  "packages/cli/src/a.ts",
  "packages/init/src/x.ts",
  "packages/adapters/claude/src/input.ts",
  "packages/mcp-server/src/a.ts",
  "templates/agents/memory-common.md",
];

function tree(): string {
  const d = mkdtempSync(join(tmpdir(), "isac-bh-"));
  for (const f of FILES) {
    mkdirSync(join(d, f, ".."), { recursive: true });
    writeFileSync(join(d, f), "x");
  }
  return d;
}

test("対象のファイルを 1 バイト変えるとハッシュが変わる", () => {
  const d = tree();
  try {
    const base = computeBuildHash(d);
    assert.ok(base);
    for (const f of FILES) {
      appendFileSync(join(d, f), "y");
      const h = computeBuildHash(d);
      assert.ok(h && h !== base, f);
      writeFileSync(join(d, f), "x");
      assert.equal(computeBuildHash(d), base, `${f} を戻すと元の値`);
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("templates/agents の .txt と下の階層の .md", () => {
  const d = tree();
  try {
    const base = computeBuildHash(d);
    writeFileSync(join(d, "templates/agents/note.txt"), "z");
    assert.equal(computeBuildHash(d), base);
    assert.ok(!buildHashFiles(d).includes("templates/agents/note.txt"));
    mkdirSync(join(d, "templates/agents/sub"));
    writeFileSync(join(d, "templates/agents/sub/n.md"), "z");
    assert.ok(buildHashFiles(d).includes("templates/agents/sub/n.md"));
    assert.notEqual(computeBuildHash(d), base);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("init/src の .md と templates/agents の .ts は対象外", () => {
  const d = tree();
  try {
    const base = computeBuildHash(d);
    writeFileSync(join(d, "packages/init/src/n.md"), "z");
    writeFileSync(join(d, "templates/agents/n.ts"), "z");
    assert.equal(computeBuildHash(d), base);
    writeFileSync(join(d, "packages/init/src/n.md"), "zz");
    assert.equal(computeBuildHash(d), base);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("対象のディレクトリの中の node_modules は、どの階層でも対象外", () => {
  const d = tree();
  try {
    const base = computeBuildHash(d);
    const files = buildHashFiles(d);
    for (const f of ["packages/mcp-server/src/node_modules/extra/index.ts", "packages/cli/src/sub/node_modules/extra/index.ts",
      "packages/adapters/claude/entry/node_modules/extra/index.mjs"]) {
      mkdirSync(join(d, f, ".."), { recursive: true });
      writeFileSync(join(d, f), "z");
      assert.deepEqual(buildHashFiles(d), files, f);
      assert.equal(computeBuildHash(d), base, f);
    }
    // 名前が似ているだけのソースは対象
    for (const f of ["packages/mcp-server/src/node_modules.ts", "packages/mcp-server/src/node_modules_x/a.ts"]) {
      mkdirSync(join(d, f, ".."), { recursive: true });
      writeFileSync(join(d, f), "z");
      assert.ok(buildHashFiles(d).includes(f), f);
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("対象が欠けていれば null", () => {
  const d = tree();
  try {
    rmSync(join(d, OPS));
    assert.equal(computeBuildHash(d), null);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("buildhash-adapters: packages/adapters/claude/src の .ts が対象に入る", () => {
  const d = tree();
  try {
    assert.ok(buildHashFiles(d).includes("packages/adapters/claude/src/input.ts"));
    const base = computeBuildHash(d);
    assert.ok(base);
    appendFileSync(join(d, "packages/adapters/claude/src/input.ts"), "y");
    assert.notEqual(computeBuildHash(d), base);
    // .ts 以外は対象外
    writeFileSync(join(d, "packages/adapters/claude/src/input.ts"), "x");
    writeFileSync(join(d, "packages/adapters/claude/src/n.md"), "z");
    assert.equal(computeBuildHash(d), base);
    // ディレクトリが無ければ null
    rmSync(join(d, "packages/adapters"), { recursive: true });
    assert.equal(computeBuildHash(d), null);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
