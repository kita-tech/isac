import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type ControlState = { kind: "on"; generation: string }
  | { kind: "stopped"; reason: "off" | "missing" | "invalid" | "unreadable" };

/** Bash と同じく、通常ファイルの改行付きの 1 行だけを認める。 */
export function readControl(globalDir: string): ControlState {
  if (!isAbsolute(globalDir)) return { kind: "stopped", reason: "invalid" };
  const file = join(globalDir, "state/runtime/v1-control");
  try {
    for (const dir of ["", "state", "state/runtime"]) {
      if (!lstatSync(join(globalDir, dir).replace(/\/+$/, "") || "/").isDirectory()) {
        return { kind: "stopped", reason: "invalid" };
      }
    }
    if (!lstatSync(file).isFile()) return { kind: "stopped", reason: "invalid" };
    const text = readFileSync(file, "utf8");
    const match = /^on (initial|[a-f0-9]{32})\n$/.exec(text);
    return match ? { kind: "on", generation: match[1] }
      : { kind: "stopped", reason: text === "off\n" ? "off" : "invalid" };
  } catch (e) {
    return { kind: "stopped", reason: (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
}

export function controlAllows(globalDir: string, generation: string): boolean {
  const state = readControl(globalDir);
  return state.kind === "on" && state.generation === generation;
}

/** 配布版は開始時の世代を固定する。版を持たない単体の呼び出しは制御の対象外。 */
export function controlCheck(env: NodeJS.ProcessEnv, version?: string): (() => boolean) & { generation?: string } {
  if (!version) return () => true;
  const dir = env.ISAC_GLOBAL_DIR || (env.HOME && join(env.HOME, ".isac"));
  if (!dir || !isAbsolute(dir)) return () => false;
  const initial = readControl(dir);
  if (initial.kind !== "on") return () => false;
  return Object.assign(() => controlAllows(dir, initial.generation), { generation: initial.generation });
}

/** クライアントの内部で待ちが入っても、実際の通信の直前で止める。 */
export function controlledFetch(send: typeof fetch, allowed: () => boolean): typeof fetch {
  return (input, init) => {
    if (!allowed()) throw Error("v1 stopped");
    return send(input, init);
  };
}
