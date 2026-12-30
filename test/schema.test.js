import assert from "node:assert/strict";
import test from "node:test";
import {
  buildToolEnvelopeSchema,
  canUseStrictOutputSchema,
  extractJsonText,
  normalizeStrictSchema,
} from "../src/schema.js";

test("canUseStrictOutputSchema rejects open-ended objects and accepts strict ones", () => {
  assert.equal(canUseStrictOutputSchema(null), false);
  assert.equal(
    canUseStrictOutputSchema({ type: "object" }),
    false,
  );
  assert.equal(
    canUseStrictOutputSchema({
      type: "object",
      properties: { meta: { type: "object" } },
    }),
    false,
  );
  assert.equal(
    canUseStrictOutputSchema({
      type: "object",
      properties: {
        meta: { type: "object", additionalProperties: false },
      },
    }),
    true,
  );
  assert.equal(
    canUseStrictOutputSchema({
      type: "object",
      $defs: {
        Subgoal: {
          type: "object",
          properties: { description: { type: "string" } },
        },
      },
      properties: {
        subgoals: { type: "array", items: { $ref: "#/$defs/Subgoal" } },
      },
    }),
    true,
  );
});

test("normalizeStrictSchema sets additionalProperties=false and full required recursively", () => {
  const input = {
    type: "object",
    $defs: {
      Subgoal: {
        type: "object",
        properties: {
          id: { type: "string" },
          reason: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["id"],
      },
    },
    properties: {
      subgoals: { type: "array", items: { $ref: "#/$defs/Subgoal" } },
      tags: { type: "array", items: { type: "string" } },
    },
    required: ["subgoals"],
  };

  const out = normalizeStrictSchema(input);
  assert.equal(out.additionalProperties, false);
  assert.deepEqual(out.required, ["subgoals", "tags"]);
  assert.equal(out.$defs.Subgoal.additionalProperties, false);
  assert.deepEqual(out.$defs.Subgoal.required, ["id", "reason"]);
  // Does not mutate original input or wrap non-nullable arrays with null.
  assert.equal(input.additionalProperties, undefined);
  assert.equal(out.properties.tags.type, "array");
});

test("buildToolEnvelopeSchema enumerates tool names strictly", () => {
  const schema = buildToolEnvelopeSchema(["tap", "swipe"]);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["content", "tool_calls"]);
  assert.deepEqual(schema.properties.tool_calls.items.properties.name.enum, ["tap", "swipe"]);
});

test("extractJsonText handles raw JSON, markdown fences, and surrounding prose", () => {
  assert.equal(extractJsonText('{"ok":true}'), '{"ok":true}');
  assert.equal(
    extractJsonText('```json\n{"a": 1, "b": "hi"}\n```'),
    '{"a": 1, "b": "hi"}',
  );
  assert.equal(
    extractJsonText('Here is the result: {"nested": {"x": [1, 2]}} Thanks!'),
    '{"nested": {"x": [1, 2]}}',
  );
  assert.throws(() => extractJsonText("not json at all"));
});
