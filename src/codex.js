import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildToolEnvelopeSchema,
  canUseStrictOutputSchema,
  normalizeStrictSchema,
} from "./schema.js";

const MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const SCHEMA_ERROR_RE =
  /output[_ -]?schema|invalid_json_schema|json schema|additionalProperties|required|schema/i;

function decodeDataUrl(url) {
  const match = url.match(/^data:([^;,]+);base64,(.+)$/s);
  if (!match) return null;
  const mime = match[1].toLowerCase().trim();
  const ext = MIME_TO_EXT[mime] || "bin";
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  return { mime, ext, buffer };
}

export async function serializeMessages(messages, tempDir) {
  const imagePaths = [];
  const sections = [];

  for (const msg of messages || []) {
    const role = (msg.role || "user").toUpperCase();
    const textParts = [];

    if (typeof msg.content === "string") {
      if (msg.content.length > 0) textParts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") {
          textParts.push(part.text);
        } else if (part.type === "image_url") {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          if (typeof url === "string" && url.startsWith("data:")) {
            const decoded = decodeDataUrl(url);
            if (decoded && tempDir) {
              const index = imagePaths.length + 1;
              const imgPath = path.join(tempDir, `image-${index}.${decoded.ext}`);
              await writeFile(imgPath, decoded.buffer);
              imagePaths.push(imgPath);
              textParts.push(`[Attached image #${index}]`);
            } else {
              textParts.push("[Attached inline image omitted]");
            }
          } else if (typeof url === "string") {
            textParts.push(`[Image URL: ${url}]`);
          }
        }
      }
    }

    if (role === "TOOL") {
      const id = msg.tool_call_id || "unknown";
      const name = msg.name || "unknown";
      sections.push(`[TOOL_RESULT tool_call_id=${id} name=${name}]\n${textParts.join("\n")}`);
      continue;
    }

    let body = textParts.join("\n");
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const callsText = msg.tool_calls
        .map((call) => {
          const fn = call.function || {};
          return JSON.stringify({
            id: call.id,
            name: fn.name,
            arguments: fn.arguments,
          });
        })
        .join("\n");
      body = body ? `${body}\n[ASSISTANT_TOOL_CALLS]\n${callsText}` : `[ASSISTANT_TOOL_CALLS]\n${callsText}`;
    }

    sections.push(`[${role}]\n${body}`);
  }

  return {
    transcript: sections.join("\n\n"),
    imagePaths,
  };
}

function getForcedToolName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object") return null;
  if (toolChoice.type === "function" && typeof toolChoice.function?.name === "string") {
    return toolChoice.function.name;
  }
  if (typeof toolChoice.function?.name === "string") {
    return toolChoice.function.name;
  }
  return null;
}

export async function buildCompletionPlan(requestBody, tempDir) {
  const { transcript, imagePaths } = await serializeMessages(requestBody.messages, tempDir);
  const tools = Array.isArray(requestBody.tools) ? requestBody.tools : [];
  const toolChoice = requestBody.tool_choice;
  const responseFormat = requestBody.response_format;
  const forcedName = getForcedToolName(toolChoice);

  const preamble =
    "You are acting strictly as a stateless LLM API backend. " +
    "Do NOT run commands, inspect files, or use any built-in tools. " +
    "Base your answer solely on the conversation transcript and any attached images below.";

  if (forcedName) {
    const tool = tools.find((t) => t?.function?.name === forcedName);
    const params = tool?.function?.parameters;
    const desc = tool?.function?.description ? `\nDescription: ${tool.function.description}` : "";
    const strictOk = canUseStrictOutputSchema(params);
    const outputSchema = strictOk ? normalizeStrictSchema(params) : null;
    const schemaNote = params ? `\nJSON Schema:\n${JSON.stringify(params)}` : "";
    const prompt = [
      preamble,
      `Respond with ONLY a single valid JSON object representing the arguments for tool "${forcedName}". No markdown fences or extra prose.${desc}${schemaNote}`,
      "--- CONVERSATION TRANSCRIPT ---",
      transcript,
    ].join("\n\n");

    return {
      mode: "forced_tool",
      toolName: forcedName,
      prompt,
      imagePaths,
      outputSchema,
      toolNames: [forcedName],
    };
  }

  if (tools.length > 0 && toolChoice !== "none") {
    const toolCatalog = tools
      .map((t) => {
        const fn = t.function || {};
        return {
          name: fn.name,
          description: fn.description || "",
          parameters: fn.parameters || { type: "object", properties: {} },
        };
      })
      .filter((t) => typeof t.name === "string" && t.name.length > 0);
    const toolNames = toolCatalog.map((t) => t.name);
    const rules = [
      'Return ONLY a valid JSON object matching {"content": string|null, "tool_calls": [{"name": string, "arguments_json": string}]}.',
      'Each item\'s "arguments_json" MUST be a JSON-encoded string representing that tool\'s arguments object.',
      'Only call tools listed below. If no tool call is needed, set "tool_calls" to [] and put the reply in "content".',
    ];
    if (toolChoice === "required") {
      rules.push('You MUST emit at least one entry in "tool_calls".');
    }
    if (requestBody.parallel_tool_calls === false) {
      rules.push('Emit AT MOST one entry in "tool_calls".');
    }

    const prompt = [
      preamble,
      rules.join("\n"),
      `Available tools:\n${JSON.stringify(toolCatalog, null, 2)}`,
      "--- CONVERSATION TRANSCRIPT ---",
      transcript,
    ].join("\n\n");

    return {
      mode: "tools",
      prompt,
      imagePaths,
      outputSchema: buildToolEnvelopeSchema(toolNames),
      toolNames,
    };
  }

  if (responseFormat?.type === "json_schema" && responseFormat.json_schema?.schema) {
    const rawSchema = responseFormat.json_schema.schema;
    const outputSchema = canUseStrictOutputSchema(rawSchema) ? normalizeStrictSchema(rawSchema) : null;
    const prompt = [
      preamble,
      `Respond with ONLY a valid JSON object conforming to this schema (no markdown fences or extra prose):\n${JSON.stringify(rawSchema)}`,
      "--- CONVERSATION TRANSCRIPT ---",
      transcript,
    ].join("\n\n");

    return {
      mode: "json_schema",
      prompt,
      imagePaths,
      outputSchema,
      toolNames: [],
    };
  }

  if (responseFormat?.type === "json_object") {
    const prompt = [
      preamble,
      "Respond with ONLY a valid JSON object (no markdown fences or extra prose).",
      "--- CONVERSATION TRANSCRIPT ---",
      transcript,
    ].join("\n\n");

    return {
      mode: "json_object",
      prompt,
      imagePaths,
      outputSchema: null,
      toolNames: [],
    };
  }

  const prompt = [
    preamble,
    "Reply directly as the assistant to the conversation below.",
    "--- CONVERSATION TRANSCRIPT ---",
    transcript,
  ].join("\n\n");

  return {
    mode: "chat",
    prompt,
    imagePaths,
    outputSchema: null,
    toolNames: [],
  };
}

function parseJsonlOutput(stdout) {
  let lastAgentMessage = "";
  let usage = {
    input_tokens: 0,
    output_tokens: 0,
  };

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed);
      if (event.type === "item.completed" && event.item?.type === "agent_message") {
        if (typeof event.item.text === "string") {
          lastAgentMessage = event.item.text;
        }
      } else if (event.type === "turn.completed" && event.usage) {
        usage = event.usage;
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }

  const promptTokens = Number(usage.input_tokens || 0);
  const completionTokens = Number(usage.output_tokens || 0);
  return {
    lastAgentMessage,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function execCodexOnce({
  codexBin,
  model,
  reasoningEffort,
  extraArgs,
  prompt,
  imagePaths,
  schemaFile,
  outFile,
  timeoutMs,
  signal,
}) {
  const args = [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "-s",
    "read-only",
    "--json",
    "-o",
    outFile,
    "-c",
    "mcp_servers={}",
    "-c",
    'web_search="disabled"',
    "-c",
    "features.shell_tool=false",
    "-c",
    "features.unified_exec=false",
    "-c",
    "features.memories=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.plugins=false",
  ];

  if (model) {
    args.push("-m", model);
  }
  if (reasoningEffort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  }
  if (schemaFile) {
    args.push("--output-schema", schemaFile);
  }
  for (const imgPath of imagePaths || []) {
    args.push("-i", imgPath);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs);
  }
  args.push("-");

  return new Promise((resolve, reject) => {
    const child = spawn(codexBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      finish(new Error("codex exec aborted"));
    };

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`codex exec timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      finish(err);
    });
    child.on("close", (code) => {
      finish(null, { code, stdout, stderr });
    });

    child.stdin.on("error", () => {
      // Child may exit before stdin finishes; close handler reports the exit code.
    });
    child.stdin.end(prompt, "utf8");
  });
}

export async function runCodexExec({
  codexBin = "codex",
  model,
  reasoningEffort,
  extraArgs = [],
  prompt,
  imagePaths = [],
  outputSchema = null,
  timeoutMs = 180000,
  signal,
}) {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "mobile-use-codex-"));
  try {
    const outFile = path.join(workDir, "last-message.txt");
    let schemaFile = null;
    if (outputSchema) {
      schemaFile = path.join(workDir, "output-schema.json");
      await writeFile(schemaFile, JSON.stringify(outputSchema), "utf8");
    }

    let result = await execCodexOnce({
      codexBin,
      model,
      reasoningEffort,
      extraArgs,
      prompt,
      imagePaths,
      schemaFile,
      outFile,
      timeoutMs,
      signal,
    });

    if (result.code !== 0 && schemaFile && SCHEMA_ERROR_RE.test(`${result.stderr}\n${result.stdout}`)) {
      result = await execCodexOnce({
        codexBin,
        model,
        reasoningEffort,
        extraArgs,
        prompt,
        imagePaths,
        schemaFile: null,
        outFile,
        timeoutMs,
        signal,
      });
    }

    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || "").trim().slice(0, 800);
      throw new Error(`codex exec failed (exit ${result.code}): ${detail}`);
    }

    const parsed = parseJsonlOutput(result.stdout);
    let text = "";
    try {
      text = (await readFile(outFile, "utf8")).trim();
    } catch {
      text = "";
    }
    if (!text) {
      text = parsed.lastAgentMessage;
    }

    return { text, usage: parsed.usage };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export function checkCodexVersion(codexBin = "codex") {
  return new Promise((resolve, reject) => {
    const child = spawn(codexBin, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `codex --version exited with code ${code}`));
    });
  });
}
