import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCodexExec } from "../src/codex.js";
import { startCodexProxy } from "../src/proxy.js";

const RED_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function withProxy(options, fn) {
  const proxy = await startCodexProxy(options);
  try {
    await fn(proxy);
  } finally {
    await proxy.close();
  }
}

test("GET /health and GET /v1/models return expected payloads", async () => {
  await withProxy({ model: "combo/deepseek-v4.1-flash-auto", codexRunner: async () => ({ text: "", usage: {} }) }, async (proxy) => {
    const health = await fetch(`http://${proxy.host}:${proxy.port}/health`).then((r) => r.json());
    assert.deepEqual(health, {
      status: "ok",
      provider: "codex-cli",
      model: "combo/deepseek-v4.1-flash-auto",
    });

    const models = await fetch(`${proxy.baseUrl}/models`).then((r) => r.json());
    assert.equal(models.object, "list");
    assert.equal(models.data[0].id, "combo/deepseek-v4.1-flash-auto");
  });
});

test("POST /v1/chat/completions handles chat, model override, and passthrough", async () => {
  const seenModels = [];
  const runner = async (args) => {
    seenModels.push(args.model);
    return {
      text: "hello from codex",
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    };
  };

  await withProxy({ model: "override-model", codexRunner: runner }, async (proxy) => {
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-nano",
        messages: [{ role: "user", content: "hi" }],
      }),
    }).then((r) => r.json());

    assert.equal(res.choices[0].message.content, "hello from codex");
    assert.equal(res.choices[0].finish_reason, "stop");
    assert.equal(res.model, "override-model");
    assert.equal(res.usage.total_tokens, 14);
  });

  await withProxy({ model: "fallback-model", passthroughModel: true, codexRunner: runner }, async (proxy) => {
    await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "client-chosen-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
  });

  assert.deepEqual(seenModels, ["override-model", "client-chosen-model"]);
});

test("POST /v1/chat/completions supports json_schema and forced tool call", async () => {
  const captured = [];
  const runner = async (args) => {
    captured.push(args);
    if (captured.length === 1) {
      return {
        text: '```json\n{"subgoals":[{"description":"Open Settings"}]}\n```',
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      };
    }
    return {
      text: '{"should_relaunch_app":false,"reasoning":"Already open"}',
      usage: { prompt_tokens: 6, completion_tokens: 6, total_tokens: 12 },
    };
  };

  await withProxy({ model: "combo/deepseek-v4.1-flash-auto", codexRunner: runner }, async (proxy) => {
    const schemaRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-nano",
        messages: [{ role: "user", content: "plan" }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "PlannerOutput",
            schema: {
              type: "object",
              properties: {
                subgoals: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { description: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      }),
    }).then((r) => r.json());

    assert.equal(schemaRes.choices[0].message.content, '{"subgoals":[{"description":"Open Settings"}]}');
    assert.equal(captured[0].outputSchema.additionalProperties, false);

    const toolRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-nano",
        messages: [{ role: "user", content: "check" }],
        tools: [
          {
            type: "function",
            function: {
              name: "ContextorOutput",
              parameters: {
                type: "object",
                properties: {
                  should_relaunch_app: { type: "boolean" },
                  reasoning: { type: "string" },
                },
                required: ["should_relaunch_app", "reasoning"],
              },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "ContextorOutput" } },
      }),
    }).then((r) => r.json());

    assert.equal(toolRes.choices[0].finish_reason, "tool_calls");
    assert.equal(toolRes.choices[0].message.content, null);
    assert.equal(toolRes.choices[0].message.tool_calls[0].function.name, "ContextorOutput");
    assert.deepEqual(
      JSON.parse(toolRes.choices[0].message.tool_calls[0].function.arguments),
      { should_relaunch_app: false, reasoning: "Already open" },
    );
  });
});

test("POST /v1/chat/completions supports multi-tool calls, streaming SSE, and image extraction + cleanup", async () => {
  let seenImagePath = null;
  const runner = async (args) => {
    if (args.imagePaths.length === 1) {
      seenImagePath = args.imagePaths[0];
      await access(seenImagePath);
    }
    return {
      text: JSON.stringify({
        content: null,
        tool_calls: [
          { name: "tap", arguments_json: '{"x":100,"y":200}' },
          { name: "wait_for_delay", arguments_json: '{"seconds":1}' },
          { name: "not_allowed_tool", arguments_json: "{}" },
        ],
      }),
      usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
    };
  };

  await withProxy({ model: "combo/deepseek-v4.1-flash-auto", codexRunner: runner }, async (proxy) => {
    const raw = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-nano",
        stream: true,
        stream_options: { include_usage: true },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Tap here" },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${RED_PIXEL_PNG_B64}` },
              },
            ],
          },
        ],
        tools: [
          { type: "function", function: { name: "tap", parameters: { type: "object", properties: {} } } },
          { type: "function", function: { name: "wait_for_delay", parameters: { type: "object", properties: {} } } },
        ],
      }),
    }).then((r) => r.text());

    assert.ok(seenImagePath, "Expected decoded image file to be passed to codexRunner");
    await assert.rejects(() => access(seenImagePath));

    const events = raw
      .split("\n\n")
      .map((b) => b.trim())
      .filter((b) => b.startsWith("data:"))
      .map((b) => b.slice(5).trim());

    assert.equal(events.at(-1), "[DONE]");
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    assert.equal(chunks[0].choices[0].delta.tool_calls.length, 2);
    assert.equal(chunks[0].choices[0].delta.tool_calls[0].function.name, "tap");
    assert.equal(chunks[0].choices[0].delta.tool_calls[1].index, 1);
    assert.equal(chunks[1].choices[0].finish_reason, "tool_calls");
    assert.equal(chunks[2].usage.total_tokens, 35);
  });
});

test("POST /v1/chat/completions streams plain content SSE", async () => {
  const runner = async () => ({
    text: "streamed reply",
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });

  await withProxy({ model: "m", codexRunner: runner }, async (proxy) => {
    const raw = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        stream: true,
        messages: [{ role: "user", content: "say hi" }],
      }),
    }).then((r) => r.text());

    assert.ok(raw.includes('"content":"streamed reply"'));
    assert.ok(raw.includes('"finish_reason":"stop"'));
    assert.ok(raw.includes("data: [DONE]"));
  });
});

test("runCodexExec retries once without --output-schema on schema rejection", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "fake-codex-"));
  try {
    const countFile = path.join(tmpDir, "count.txt");
    const fakeCodex = path.join(tmpDir, "codex");
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let count = 0;
try { count = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")); } catch {}
count += 1;
fs.writeFileSync(${JSON.stringify(countFile)}, String(count));
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
if (args.includes("--output-schema")) {
  process.stderr.write("invalid_json_schema: bad schema\\n");
  process.exit(1);
}
if (outFile) fs.writeFileSync(outFile, '{"ok":true}');
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } }));
`,
      { mode: 0o755 },
    );

    const res = await runCodexExec({
      codexBin: fakeCodex,
      model: "fake-model",
      prompt: "return ok",
      outputSchema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false,
      },
      timeoutMs: 10000,
    });

    assert.equal(res.text, '{"ok":true}');
    assert.deepEqual(res.usage, {
      prompt_tokens: 7,
      completion_tokens: 3,
      total_tokens: 10,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
