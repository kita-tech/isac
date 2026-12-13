import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  MEMORY_SCENES,
  MEMORY_CATEGORIES,
  MEMORY_TYPES,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  MAX_CONTENT_LENGTH,
  MAX_HEADLINE_LENGTH,
  CONTEXT_MAX_QUERY_LENGTH,
  FIND_MAX_EXTRA,
  FIND_DEFAULT_EXTRA,
  MAX_ID_LENGTH,
} from "../../memory-service/src/core/constants";
import { SCENES, CATEGORIES, SAVE_TYPES, LIMITS } from "../runtime/src/limits";

// テストは dist-test/ にまとめられて動く。packages/ の 2 つ上がリポジトリのルート。
const DIR = new URL("../../docs/superpowers/specs/2026-12-14-agent-runtime/interfaces/", import.meta.url);
function load(name: string): any {
  return JSON.parse(readFileSync(fileURLToPath(new URL(name, DIR)), "utf8"));
}
const req = load("request.schema.json");
const res = load("response.schema.json");

function idMax(schema: any): number {
  const m = /\{1,(\d+)\}/.exec(schema.$defs.id.pattern);
  assert.ok(m, "id.pattern に {1,N} が無い");
  return Number(m[1]);
}

test("request.schema の列挙・上限が constants.ts と一致する", () => {
  assert.deepStrictEqual(req.$defs.scene.enum, [...MEMORY_SCENES]);
  assert.deepStrictEqual(req.$defs.category.enum, [...MEMORY_CATEGORIES]);
  assert.strictEqual(req.$defs.tag.maxLength, MAX_TAG_LENGTH);
  assert.strictEqual(req.$defs.save.properties.tags.maxItems, MAX_TAGS);
  assert.strictEqual(req.$defs.save.properties.content.maxLength, MAX_CONTENT_LENGTH);
  assert.strictEqual(req.$defs.save.properties.headline.maxLength, MAX_HEADLINE_LENGTH);
  assert.strictEqual(req.$defs.find.properties.query.maxLength, CONTEXT_MAX_QUERY_LENGTH);
  assert.strictEqual(req.$defs.find.properties.extra.maximum, FIND_MAX_EXTRA);
  assert.strictEqual(req.$defs.find.properties.extra.default, FIND_DEFAULT_EXTRA);
  assert.strictEqual(idMax(req), MAX_ID_LENGTH);
  assert.strictEqual(req.$defs.find.properties.scenes.maxItems, MEMORY_SCENES.length);
  assert.strictEqual(req.$defs.save.properties.scenes.maxItems, MEMORY_SCENES.length);
  for (const t of req.$defs.save.properties.type.enum) {
    assert.ok((MEMORY_TYPES as readonly string[]).includes(t), `type ${t} が MEMORY_TYPES に無い`);
  }
});

test("response.schema の列挙・上限が constants.ts と一致する", () => {
  assert.deepStrictEqual(res.$defs.scene.enum, [...MEMORY_SCENES]);
  assert.strictEqual(idMax(res), MAX_ID_LENGTH);
  assert.strictEqual(res.$defs.hit.properties.scenes.maxItems, MEMORY_SCENES.length);
  for (const t of res.$defs.read.properties.type.enum) {
    assert.ok((MEMORY_TYPES as readonly string[]).includes(t), `type ${t} が MEMORY_TYPES に無い`);
  }
});

test("limits.ts の値が constants.ts と一致する", () => {
  assert.deepStrictEqual([...SCENES], [...MEMORY_SCENES]);
  assert.deepStrictEqual([...CATEGORIES], [...MEMORY_CATEGORIES]);
  assert.deepStrictEqual([...SAVE_TYPES], req.$defs.save.properties.type.enum);
  assert.strictEqual(LIMITS.content, MAX_CONTENT_LENGTH);
  assert.strictEqual(LIMITS.headline, MAX_HEADLINE_LENGTH);
  assert.strictEqual(LIMITS.tag, MAX_TAG_LENGTH);
  assert.strictEqual(LIMITS.tags, MAX_TAGS);
  assert.strictEqual(LIMITS.query, CONTEXT_MAX_QUERY_LENGTH);
  assert.strictEqual(LIMITS.extraMax, FIND_MAX_EXTRA);
  assert.strictEqual(LIMITS.extraDefault, FIND_DEFAULT_EXTRA);
  assert.strictEqual(LIMITS.id, MAX_ID_LENGTH);
  assert.strictEqual(LIMITS.findTotal, 100);
  assert.strictEqual(LIMITS.stdinBytes, 1_048_576);
  assert.strictEqual(LIMITS.timeoutMs, 10_000);
});
