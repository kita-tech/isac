// 発言の世代と表示のリセットの記録（Phase 3F Task 1）。<root>/boundaries/<routeIndex>-<originHash>.json。
// Hook の入口が、起点の実体パスが分かった直後（設定の解決より前）に書く。経路やセッションが使えない発言でも世代が進むので、
// 使えるように戻った後の Stop が古い印で止めない。更新だけを起点別の専用の鍵で直列化する。別の起点は別のファイルなので、互いに失効させない。
// 持つのは乱数の値と日時だけで、本文・接続先・本人は持たない。
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { IsacError } from "../../../client/src/errors";
import { withBoundaryLock } from "./lock";
import { readRegular, writeFileAtomic, type StatePaths } from "./store";

/** promptGen は発言の世代（印に残し、Stop が今の値と比べる）。resetGen は最後の表示のリセットの値（無ければ null）。 */
export type BoundaryRecord = { v: 1; promptGen: string; resetGen: string | null; at: string };
export type BoundaryKind = "user_message" | "startup" | "clear" | "compact";

type Read = { kind: "ok"; value: BoundaryRecord } | { kind: "absent" | "corrupt" | "unusable" | "unknown-format" };

const SAFE_ID = /^[0-9A-Za-z_-]{1,200}$/;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const newGen = (): string => randomBytes(16).toString("hex");

function fileOf(p: StatePaths, routeIndex: string, originHash: string): string {
  if (!SAFE_ID.test(routeIndex) || !SAFE_ID.test(originHash)) throw new IsacError("INTERNAL", "状態の識別子が不正です");
  return join(p.root, "boundaries", `${routeIndex}-${originHash}.json`);
}

/** 読むだけ（通常ファイルだけを、リンクをたどらずに読む）。版が 1 でないものは、壊れたものと分ける。 */
function read(file: string): Read {
  const r = readRegular(file);
  if (r.kind !== "ok") return r;
  try {
    const v: unknown = JSON.parse(r.text);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return { kind: "corrupt" };
    const o = v as Record<string, unknown>;
    // 版の見分けは store.ts と同じ（1 でない数だけが新しい形式。版が無い・数でないものは壊れた記録）
    if (typeof o.v !== "number") return { kind: "corrupt" };
    if (o.v !== 1) return { kind: "unknown-format" };
    const ok = nonEmpty(o.promptGen) && (o.resetGen === null || nonEmpty(o.resetGen)) && typeof o.at === "string";
    return ok ? { kind: "ok", value: o as unknown as BoundaryRecord } : { kind: "corrupt" };
  } catch {
    return { kind: "corrupt" };
  }
}

/** 新しい版の境界は書き込み失敗と区別し、処理を見送る。 */
export function boundaryHasUnknownFormat(p: StatePaths, routeIndex: string, originHash: string): boolean {
  const file = fileOf(p, routeIndex, originHash);
  return read(file).kind === "unknown-format" || read(`${file}.prev`).kind === "unknown-format";
}

/**
 * 今の呼び出しの記録を書いて返す。書けなければ null（例外は投げない）。
 * 前の記録の resetGen を引き継ぎ、前の記録を <名前>.prev に退避してから、新しい記録を一時ファイルから置き換える。
 * 書き込みだけが失敗しても、本体は無くなるので前の promptGen は使われない。退避もできなければ前の記録が残る（D15 の限界）。
 * user_message は新しい promptGen。startup・clear は新しい promptGen と resetGen。compact は発言の途中で起こるので
 * promptGen を保ち（前の記録が無ければ、どの印にも当たらない新しい値）、resetGen だけを新しくする。
 * 本体か退避が未知の形式（版が 1 でない）なら、移動も上書きもせず null。
 */
export function recordBoundary(
  p: StatePaths, routeIndex: string, originHash: string, kind: BoundaryKind, now: number,
): BoundaryRecord | null {
  try {
    const file = fileOf(p, routeIndex, originHash);
    return withBoundaryLock(p, `${routeIndex}-${originHash}`, () => {
      const prevFile = `${file}.prev`;
      const main = read(file);
      const prev = read(prevFile);
      if (main.kind === "unknown-format" || prev.kind === "unknown-format") return null;
      if (main.kind === "unusable" || prev.kind === "unusable") return null;
      const before = main.kind === "ok" ? main.value : prev.kind === "ok" ? prev.value : null;
      const next: BoundaryRecord = {
        v: 1,
        promptGen: kind === "compact" && main.kind === "ok" ? main.value.promptGen : newGen(),
        resetGen: kind === "user_message" ? before?.resetGen ?? null : newGen(),
        at: new Date(now).toISOString(),
      };
      if (main.kind === "ok") {
        // 退避できなくても書き込みは試す（書ければ前の記録は置き換わる）
        try { renameSync(file, prevFile); } catch { /* 置き場が書けないなど */ }
      }
      writeFileAtomic(file, JSON.stringify(next));
      return next;
    });
  } catch {
    return null;
  }
}

/**
 * 今の記録を読む（何も書かない。例外は投げない）。本体が無ければ退避した記録の resetGen だけを返し、promptGen は null。
 * 記録が無い・読めない・壊れている・未知の形式なら promptGen は null（その Stop は止めない）。
 */
export function readBoundary(
  p: StatePaths, routeIndex: string, originHash: string,
): { promptGen: string | null; resetGen: string | null } {
  const none = { promptGen: null, resetGen: null };
  try {
    const file = fileOf(p, routeIndex, originHash);
    const main = read(file);
    const prev = read(`${file}.prev`);
    if (prev.kind === "unknown-format") return none;
    if (main.kind === "ok") return { promptGen: main.value.promptGen, resetGen: main.value.resetGen };
    if (main.kind !== "absent" && main.kind !== "corrupt") return none;
    return { promptGen: null, resetGen: prev.kind === "ok" ? prev.value.resetGen : null };
  } catch {
    return none;
  }
}
