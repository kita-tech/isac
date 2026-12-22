import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addRouteRef, pinned } from "../runtime/src/turn/marker";

test("固定経路の追記は冪等。停止、他版、逆引きの競合、経路の書き込み失敗は拒む", t => {
  const home = mkdtempSync(join(tmpdir(), "isac-refs-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const base = join(home, "state/runtime");
  const routes = join(base, "routes");
  mkdirSync(routes, { recursive: true });
  const [index, ref, other, version, origin] = ["1","2","3","4","5"].map(c => c.repeat(64));
  const record = join(routes, index);
  const control = join(base, "v1-control");
  const initial = `format=1\nroute=v1\norigin=${origin}\nversion=${version}\ngeneration=initial\n`;
  writeFileSync(record, initial);
  writeFileSync(control, "off\n");
  assert.equal(addRouteRef(home, index, ref), false);
  assert.ok(!existsSync(join(base, "refs")));
  writeFileSync(control, "on initial\n");
  assert.equal(pinned(home, index, other, origin), null);
  assert.equal(addRouteRef(home, index, ref), true);
  assert.equal(addRouteRef(home, index, ref), true);
  const reverse = join(base, "refs", ref);
  assert.equal(statSync(reverse).mode & 0o777, 0o600);
  assert.equal(statSync(record).mode & 0o777, 0o600);
  assert.equal(readFileSync(reverse, "utf8"), "index=" + index + "\n");
  writeFileSync(reverse, "index=" + other + "\n");
  assert.equal(addRouteRef(home, index, ref), false);
  if (process.getuid?.() !== 0) {
    chmodSync(routes, 0o500);
    try { assert.equal(addRouteRef(home, index, other), false); }
    finally { chmodSync(routes, 0o700); }
    assert.equal(readFileSync(join(base, "refs", other), "utf8"), "index=" + index + "\n");
  }
  assert.equal(readFileSync(record, "utf8"), initial + "ref=" + ref + "\n");
});
