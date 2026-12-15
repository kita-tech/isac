// v1 の要求と応答の型。形の正は docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/*.schema.json。
import type { CATEGORIES, SCENES } from "./limits";
import type { ErrorCode } from "../../client/src/errors";

export type Scene = (typeof SCENES)[number];
export type Category = (typeof CATEGORIES)[number];

export type FindInput = { scenes: Scene[]; query: string; extra: number };
export type ReadInput = { id: string };
export type SaveInput = {
  type: "knowledge" | "work";
  content: string;
  headline: string;
  category: Category;
  tags: string[];
  scenes: Scene[];
};

export type V1Request =
  | { v: 1; op: "find"; input: FindInput }
  | { v: 1; op: "read"; input: ReadInput }
  | { v: 1; op: "save"; input: SaveInput };

/** 印（turn）。小文字 16 進 8 桁。 */
export type ReportInput = { turn: string; use: string[]; skip: string[]; unread: "rest" | string[] };
export type NoneInput = { turn: string };

/** ターン付き（--session あり）の要求。save は受け付けない。 */
export type TurnRequest =
  | { v: 1; op: "find"; input: FindInput & { turn: string } }
  | { v: 1; op: "read"; input: ReadInput & { turn: string } }
  | { v: 1; op: "report"; input: ReportInput }
  | { v: 1; op: "none"; input: NoneInput };

export type Hit = { id: string; headline: string; review_flag: string | null; scenes: Scene[] };

export type V1Response =
  | {
      v: 1;
      ok: true;
      op: "find";
      // seen_count・report_required はターン付きの find の成功時だけ
      data: { scene: Hit[]; extra: Hit[]; truncated: boolean; seen_count?: number; report_required?: boolean };
    }
  | {
      v: 1;
      ok: true;
      op: "read";
      data: {
        id: string;
        type: "work" | "knowledge" | "decision" | "todo";
        content: string;
        headline: string | null;
        revision: number;
        review_flag: string | null;
        deprecated: boolean;
      };
    }
  | { v: 1; ok: true; op: "save"; data: { id: string; created: true; revision: number; warnings: string[] } }
  | { v: 1; ok: true; op: "report"; data: { turn: string; recorded: true } }
  | { v: 1; ok: true; op: "none"; data: { turn: string; recorded: boolean; report_required: boolean } }
  | {
      v: 1;
      ok: false;
      // reason は排他の時間切れだけ。report_required はターン付きの find の検索失敗だけ
      error: { code: ErrorCode; reason?: "LOCK_TIMEOUT"; message: string; retryable: boolean; report_required?: boolean };
    };
