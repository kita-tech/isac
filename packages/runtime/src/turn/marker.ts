import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { IsacError } from "../../../client/src/errors";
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

/** 信頼起点の親はリンクでもよい。起点から下は既存の実ディレクトリだけを通す。 */
export function runtimeRootSafe(global: string): boolean {
  try {
    return isAbsolute(global) && ["", "state", "state/runtime"].every(part =>
      lstatSync(join(global, part).replace(/\/+$/, "") || "/").isDirectory());
  } catch { return false; }
}

/** セッションを隔離し得る読み取りの前は逆引きから、読めた後は中身からも版を確認する。 */
export function requireTurnVersion(p: StatePaths, ref: string, session?: SessionState): void {
  const version = p.versionHash;
  if (version === undefined) return;
  const global = join(p.root, "../../..");
  try {
    if (hex.test(ref) && runtimeRootSafe(global)) {
      if (session) {
        if (session.sessionRef === ref && belongsToVersion(p, session, version)) return;
      } else {
        const reverse = regular(join(global, "state/runtime/refs", ref));
        const index = /^index=([a-f0-9]{64})\n$/.exec(reverse)?.[1];
        if (index && readPinned(global, index, version)?.includes("ref=" + ref + "\n")) return;
      }
    }
  } catch { /* 欠落・読取不能も同じ CONFIG */ }
  throw new IsacError("CONFIG", "固定した経路か配布版を確認できません");
}

/** 巡回時は旧世代も対象。逆引き・全参照・存在する目印が同じ版を指す場合だけ返す。 */
export function drainVersion(global: string, ref: string): string | null {
  if (!runtimeRootSafe(global) || !hex.test(ref)) return null;
  const root = join(global, "state/runtime");
  try {
    const index = /^index=([a-f0-9]{64})\n$/.exec(regular(join(root, "refs", ref)))?.[1];
    if (!index) return null;
    const text = regular(join(root, "routes", index));
    const version = route.exec(text)?.[2];
    if (!version || !text.includes("ref=" + ref + "\n")) return null;
    const marker = join(root, "pending/v1", ref);
    for (const dir of [dirname(dirname(marker)), dirname(marker)]) {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (st && !st.isDirectory()) return null;
    }
    if (lstatSync(marker, { throwIfNoEntry: false })) {
      const match = /^version=([a-f0-9]{64})\nupdated=\d+\nunsent=\d+\nopen=\d+\n$/.exec(regular(marker));
      if (match?.[1] !== version) return null;
    }
    return version;
  } catch { return null; }
}

/** 固定版・起点・世代が一致した経路だけを返す。 */
export function pinned(global: string, index: string, version: string, origin: string): string | null {
  return readPinned(global, index, version, origin);
}

function readPinned(global: string, index: string, version: string, origin?: string, drainGeneration?: string): string | null {
  if (!hex.test(index)) return null;
  try {
    const text = regular(join(global, "state/runtime/routes", index));
    const m = route.exec(text);
    return m && (origin === undefined || m[1] === origin) && m[2] === version && controlAllows(global, drainGeneration ?? m[3]) ? text : null;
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
      && !!readPinned(global, index, version, s.binding.originHash, p.drainGeneration)?.includes("ref=" + s.sessionRef + "\n");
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
