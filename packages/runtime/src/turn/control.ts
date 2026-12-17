import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ControlState = { kind: "on"; generation: string }
  | { kind: "stopped"; reason: "off" | "missing" | "invalid" | "unreadable" };

/** Bash と同じく、通常ファイルの改行付きの 1 行だけを認める。 */
export function readControl(globalDir: string): ControlState {
  const file = join(globalDir, "state/runtime/v1-control");
  try {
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
