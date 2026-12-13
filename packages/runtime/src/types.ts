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

export type Hit = { id: string; headline: string; review_flag: string | null; scenes: Scene[] };

export type V1Response =
  | { v: 1; ok: true; op: "find"; data: { scene: Hit[]; extra: Hit[]; truncated: boolean } }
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
  | { v: 1; ok: false; error: { code: ErrorCode; message: string; retryable: boolean } };
