import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buildCompletionPlan, runCodexExec } from "./codex.js";
import { extractJsonText } from "./schema.js";

const MAX_BODY_BYTES = 50 * 1024 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function makeCallId() {
  return `call_${crypto.randomBytes(12).toString("hex")}`;
}

function normalizeArgumentsString(value) {
  if (typeof value === "string") {
    const extracted = extractJsonText(value);
    return JSON.stringify(JSON.parse(extracted));
  }
  if (value && typeof value === "object") {
    return JSON.stringify(value);
  }
  return "{}";
}

function buildAssistantResponse(plan, rawText) {
  if (plan.mode === "forced_tool") {
    const argsJson = normalizeArgumentsString(rawText);
    return {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: makeCallId(),
            type: "function",
            function: {
              name: plan.toolName,
              arguments: argsJson,
            },
          },
        ],
      },
      finishReason: "tool_calls",
    };
  }

  if (plan.mode === "tools") {
    const envelope = JSON.parse(extractJsonText(rawText));
    const allowed = new Set(plan.toolNames);
    const rawCalls = Array.isArray(envelope.tool_calls) ? envelope.tool_calls : [];
    const toolCalls = [];

    for (const call of rawCalls) {
      if (!call || typeof call !== "object") continue;
      if (typeof call.name !== "string" || (allowed.size > 0 && !allowed.has(call.name))) {
        continue;
      }
      const rawArgs =
        call.arguments_json !== undefined ? call.arguments_json : call.arguments;
      toolCalls.push({
        id: makeCallId(),
        type: "function",
        function: {
          name: call.name,
          arguments: normalizeArgumentsString(rawArgs),
        },
      });
    }

    if (toolCalls.length > 0) {
      return {
        message: {
          role: "assistant",
          content: typeof envelope.content === "string" ? envelope.content : null,
          tool_calls: toolCalls,
        },
        finishReason: "tool_calls",
      };
    }

    return {
      message: {
        role: "assistant",
        content: typeof envelope.content === "string" ? envelope.content : "",
      },
      finishReason: "stop",
    };
  }

  if (plan.mode === "json_schema" || plan.mode === "json_object") {
    return {
      message: {
        role: "assistant",
        content: extractJsonText(rawText),
      },
      finishReason: "stop",
    };
  }

  return {
    message: {
      role: "assistant",
      content: rawText,
    },
    finishReason: "stop",
  };
}

function writeSseChunk(res, data) {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function writeStreamingCompletion(res, { id, created, model, message, finishReason, usage, includeUsage }) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const delta = { role: "assistant" };
  if (message.content !== null && message.content !== undefined) {
    delta.content = message.content;
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    delta.tool_calls = message.tool_calls.map((tc, index) => ({
      index,
      id: tc.id,
      type: "function",
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments,
      },
    }));
  }

  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  });

  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });

  if (includeUsage) {
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage,
    });
  }

  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startCodexProxy(options = {}) {
  const {
    host = "127.0.0.1",
    port = 0,
    model = undefined,
    passthroughModel = false,
    codexBin = "codex",
    reasoningEffort = undefined,
    extraArgs = [],
    timeoutMs = 180000,
    verbose = false,
    codexRunner = runCodexExec,
  } = options;

  const log = (...args) => {
    if (verbose) process.stderr.write(`[codex-proxy] ${args.join(" ")}\n`);
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${host}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          provider: "codex-cli",
          model: model ?? null,
        });
        return;
      }

      if (req.method === "GET" && pathname === "/v1/models") {
        const now = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          object: "list",
          data: [
            {
              id: model || "codex-default",
              object: "model",
              created: now,
              owned_by: "codex-cli",
            },
          ],
        });
        return;
      }

      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        const body = await readJsonBody(req);
        const effectiveModel =
          model && !passthroughModel ? model : body.model || model;
        const tempDir = await mkdtemp(path.join(os.tmpdir(), "mobile-use-img-"));
        const abortController = new AbortController();
        res.on("close", () => {
          if (!res.writableEnded) abortController.abort();
        });

        let plan;
        let codexResult;
        const startedAt = Date.now();
        try {
          plan = await buildCompletionPlan(body, tempDir);
          log(
            `POST /v1/chat/completions mode=${plan.mode} model=${effectiveModel || "default"} images=${plan.imagePaths.length} stream=${Boolean(body.stream)}`,
          );

          codexResult = await codexRunner({
            codexBin,
            model: effectiveModel,
            reasoningEffort,
            extraArgs,
            prompt: plan.prompt,
            imagePaths: plan.imagePaths,
            outputSchema: plan.outputSchema,
            timeoutMs,
            signal: abortController.signal,
          });
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }

        const { message, finishReason } = buildAssistantResponse(plan, codexResult.text);
        const id = `chatcmpl_${crypto.randomBytes(12).toString("hex")}`;
        const created = Math.floor(Date.now() / 1000);
        const usage = codexResult.usage || {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        };

        log(
          `200 mode=${plan.mode} finish=${finishReason} elapsed=${Date.now() - startedAt}ms tokens=${usage.total_tokens}`,
        );

        if (body.stream === true) {
          writeStreamingCompletion(res, {
            id,
            created,
            model: effectiveModel || "codex-default",
            message,
            finishReason,
            usage,
            includeUsage: Boolean(body.stream_options?.include_usage),
          });
          return;
        }

        sendJson(res, 200, {
          id,
          object: "chat.completion",
          created,
          model: effectiveModel || "codex-default",
          choices: [
            {
              index: 0,
              message,
              finish_reason: finishReason,
            },
          ],
          usage,
        });
        return;
      }

      sendJson(res, 404, {
        error: {
          message: `Not found: ${req.method} ${pathname}`,
          type: "invalid_request_error",
        },
      });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      log(`ERROR ${status}: ${err?.message || err}`);
      if (!res.headersSent) {
        sendJson(res, status, {
          error: {
            message: err?.message || String(err),
            type: status >= 500 ? "server_error" : "invalid_request_error",
          },
        });
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}/v1`;

  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
