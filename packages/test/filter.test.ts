import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { maskText } from "../runtime/src/filter";
import { IsacError } from "../client/src/errors";

const REAL = resolve(process.cwd(), "../.claude/hooks/sensitive-filter.sh");
const dir = mkdtempSync(join(tmpdir(), "isac-filter-"));
function fake(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\ncat >/dev/null\n${body}\n`);
  return p;
}
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof IsacError);
    assert.ok(!/abc|secret/.test(e.message), "message must not leak text");
    return e.code;
  }
  return "OK";
}
const o = (filterPath: string, timeoutMs = 5000) => ({ filterPath, timeoutMs });

test("real filter masks password", async () => {
  const r = await maskText("x password=secret123 y", o(REAL, 20000));
  assert.ok(!r.includes("secret123"));
  assert.ok(r.includes("[MASKED:password]"));
});

test("real filter keeps trailing newlines and plain text", async () => {
  assert.equal(await maskText("abc\n\n", o(REAL, 20000)), "abc\n\n");
  assert.equal(await maskText("abc", o(REAL, 20000)), "abc");
});

test("text goes via stdin, not argv (leading dash and 10k text)", async () => {
  const t = "-n " + "a".repeat(9000);
  assert.equal(await maskText(t, o(REAL, 20000)), t);
});

const bad: Array<[string, string]> = [
  ["exit1", "exit 1"],
  ["notjson", "echo not json"],
  ["maskerr", `echo '{"filtered":"x","masking_error":true}'`],
  ["noflag", `echo '{"filtered":"x"}'`],
  ["strflag", `echo '{"filtered":"x","masking_error":"false"}'`],
  ["nullfiltered", `echo '{"filtered":null,"masking_error":false}'`],
  ["empty", `echo '{"filtered":"","masking_error":false}'`],
  ["blank", `echo '{"filtered":"  ","masking_error":false}'`],
  ["array", `echo '[]'`],
];
for (const [n, body] of bad) {
  test(`fake filter ${n} -> FILTER_FAILED`, async () => {
    assert.equal(await code(maskText("abc", o(fake(n + ".sh", body)))), "FILTER_FAILED");
  });
}

test("good fake filter passes", async () => {
  const p = fake("ok.sh", `echo '{"filtered":"y","masking_error":false}'`);
  assert.equal(await maskText("abc", o(p)), "y");
});

test("timeout kills child -> FILTER_FAILED", async () => {
  const p = fake("slow.sh", "sleep 5");
  const t0 = Date.now();
  assert.equal(await code(maskText("abc", o(p, 200))), "FILTER_FAILED");
  assert.ok(Date.now() - t0 < 3000);
});

test("missing filter file -> FILTER_FAILED", async () => {
  assert.equal(await code(maskText("abc", o(join(dir, "nope.sh")))), "FILTER_FAILED");
});

test("empty / whitespace input does not crash", async () => {
  const p = fake("ws.sh", `echo '{"filtered":"","masking_error":false}'`);
  assert.equal(await maskText("", o(p)), "");
  assert.equal(await maskText("  ", o(p)), "");
});

function minimalPath(name: string, tools: string[]): string {
  const bin = join(dir, name);
  execFileSync("mkdir", ["-p", bin]);
  for (const t of tools) {
    const w = execFileSync("bash", ["-c", `command -v ${t}`]).toString().trim();
    symlinkSync(w, join(bin, t));
  }
  return bin;
}
const BASE_TOOLS = ["bash", "cat", "perl", "env", "sh"];

test("filter-missing-jq: control (with jq) succeeds, without jq -> FILTER_FAILED", async () => {
  const withJq = minimalPath("with-jq", [...BASE_TOOLS, "jq"]);
  const noJq = minimalPath("no-jq", BASE_TOOLS);
  const ok = await maskText("password=secret123", {
    ...o(REAL, 20000),
    env: { PATH: withJq, HOME: dir },
  });
  assert.ok(!ok.includes("secret123"));
  assert.ok(ok.includes("[MASKED:password]"));
  assert.equal(
    await code(maskText("password=secret123", { ...o(REAL, 20000), env: { PATH: noJq, HOME: dir } })),
    "FILTER_FAILED",
  );
});
