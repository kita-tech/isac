import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { controlAllows } from "./control";
import { writeFileAtomic, type StatePaths } from "./store";
import type { SessionState } from "./model";
import { routeIndex } from "./ids";

const hex = /^[a-f0-9]{64}$/;
const route = /^format=1\nroute=v1\norigin=([a-f0-9]{64})\nversion=([a-f0-9]{64})\ngeneration=(initial|[a-f0-9]{32})\n(?:ref=[a-f0-9]{64}\n)*$/;

function regular(path: string): string {
  if (!lstatSync(dirname(path)).isDirectory() || !lstatSync(path).isFile()) throw Error("invalid state");
  return readFileSync(path, "utf8");
}

/** 固定版・起点・世代が一致した経路だけを返す。 */
export function pinned(global: string, index: string, version: string, origin: string): string | null {
  if (!hex.test(index)) return null;
  try {
    const text = regular(join(global, "state/runtime/routes", index));
    const m = route.exec(text);
    return m && m[1] === origin && m[2] === version && controlAllows(global, m[3]) ? text : null;
  } catch { return null; }
}

/** 経路の鍵を持つ呼び出し元だけが使う。逆引きだけ残った場合も再試行できる。 */
export function addRouteRef(global: string, index: string, ref: string, expected?: { version: string; origin: string }): boolean {
  if (!hex.test(index) || !hex.test(ref)) return false;
  const root = join(global, "state/runtime");
  const record = join(root, "routes", index);
  const reverse = join(root, "refs", ref);
  try {
    const text = regular(record);
    const m = route.exec(text);
    if (!m || (expected && (expected.origin !== m[1] || expected.version !== m[2])) || !controlAllows(global, m[3])) return false;
    const value = "index=" + index + "\n";
    try {
      if (regular(reverse) !== value) return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
      writeFileAtomic(reverse, value);
    }
    const line = "ref=" + ref + "\n";
    if (!text.includes(line)) writeFileAtomic(record, text + line);
    return true;
  } catch { return false; }
}

export function belongsToVersion(p: StatePaths, s: SessionState, version: string): boolean {
  const index = routeIndex(s.binding.agent, s.httpSessionId);
  const global = join(p.root, "../../..");
  try {
    return hex.test(s.sessionRef) && regular(join(global, "state/runtime/refs", s.sessionRef)) === "index=" + index + "\n"
      && !!pinned(global, index, version, s.binding.originHash)?.includes("ref=" + s.sessionRef + "\n");
  } catch { return false; }
}

/** 残す目印は先に書く。消す場合だけ、セッションの保存後に呼ぶ処理を返す。 */
export function writePendingMarker(p: StatePaths, ref: string, s: SessionState, version: string): () => void {
  if (!hex.test(ref) || !hex.test(version)) throw Error("invalid marker");
  const file = join(dirname(p.root), "pending/v1", ref);
  for (const dir of [dirname(dirname(file)), dirname(file)]) {
    try {
      if (!lstatSync(dir).isDirectory()) throw Error("invalid pending directory");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const turns = Object.values(s.turns);
  const unsent = turns.filter(t => t.send === "queued").length;
  const open = turns.filter(t => t.status === "open" || (t.status === "exempt" && t.emptyReport)).length;
  if (open || unsent) {
    writeFileAtomic(file, `version=${version}\nupdated=${Math.floor(Date.now()/1000)}\nunsent=${unsent}\nopen=${open}\n`);
    return () => {};
  }
  return () => { try { unlinkSync(file); } catch { /* 残る側に倒す */ } };
}
