#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditUpstreamNetwork,
  checkCodexVersion,
  ensureUpstream,
  formatAuditReport,
  getUpstreamCommit,
  runCodexExec,
  runMobileUse,
  startCodexProxy,
  updateUpstream,
} from "../src/index.js";
import { checkToolVersion } from "../src/upstream.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, "..", "package.json");

function printHelp() {
  process.stdout.write(`mobile-use-llm-cli — Run unmodified minitap-ai/mobile-use with Codex CLI

Usage:
  mobile-use-llm-cli <command> [options] [-- <mobile-use args...>]

Commands:
  run        Start local Codex OpenAI proxy and run mobile-use (default)
  serve      Start only the local Codex OpenAI-compatible HTTP proxy
  update     Pull latest upstream minitap-ai/mobile-use (ff-only) and uv sync
  doctor     Verify codex, uv, adb, and live Codex CLI inference
  audit      Scan upstream minitap-ai/mobile-use for outbound network/telemetry calls

Options:
  --model <slug>              Codex model slug (default: codex config default)
  --reasoning-effort <level>  Override model_reasoning_effort (low/medium/high/xhigh/max)
  --codex-bin <path>          Path to codex binary (default: codex)
  --mobile-use-dir <dir>      Use an existing local mobile-use checkout (never modified)
  --host <ip>                 Proxy bind host (default: 127.0.0.1)
  --port <num>                Proxy port (default: 0 for auto)
  --timeout-ms <ms>           Per-call Codex timeout in ms (default: 180000)
  --passthrough-model         Forward client request body "model" instead of --model
  --enable-telemetry          Do not set MOBILE_USE_TELEMETRY_ENABLED=false
  --verbose                   Log proxy requests to stderr
  -h, --help                  Show this help message
  -v, --version               Show package version

Examples:
  mobile-use-llm-cli run --model combo/deepseek-v4.1-flash-auto -- "Open Settings"
  mobile-use-llm-cli serve --port 8787 --model combo/deepseek-v4.1-flash-auto
  mobile-use-llm-cli doctor --model combo/deepseek-v4.1-flash-auto
  mobile-use-llm-cli update
  mobile-use-llm-cli audit
`);
}

function parseArgs(argv) {
  const dashDashIdx = argv.indexOf("--");
  const rawOpts = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : argv;
  const passthrough = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : [];

  const commands = new Set(["run", "serve", "update", "doctor", "audit"]);
  let command = "run";
  let startIdx = 0;

  if (rawOpts.length > 0 && commands.has(rawOpts[0])) {
    command = rawOpts[0];
    startIdx = 1;
  }

  const opts = {
    model: undefined,
    reasoningEffort: undefined,
    codexBin: "codex",
    mobileUseDir: undefined,
    host: "127.0.0.1",
    port: 0,
    timeoutMs: 180000,
    passthroughModel: false,
    enableTelemetry: false,
    verbose: false,
    help: false,
    version: false,
  };
  const rest = [];

  for (let i = startIdx; i < rawOpts.length; i += 1) {
    const arg = rawOpts[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-v":
      case "--version":
        opts.version = true;
        break;
      case "--model":
        opts.model = rawOpts[++i];
        break;
      case "--reasoning-effort":
        opts.reasoningEffort = rawOpts[++i];
        break;
      case "--codex-bin":
        opts.codexBin = rawOpts[++i];
        break;
      case "--mobile-use-dir":
        opts.mobileUseDir = rawOpts[++i];
        break;
      case "--host":
        opts.host = rawOpts[++i];
        break;
      case "--port":
        opts.port = Number(rawOpts[++i]);
        break;
      case "--timeout-ms":
        opts.timeoutMs = Number(rawOpts[++i]);
        break;
      case "--passthrough-model":
        opts.passthroughModel = true;
        break;
      case "--enable-telemetry":
        opts.enableTelemetry = true;
        break;
      case "--verbose":
        opts.verbose = true;
        break;
      default:
        rest.push(arg);
        break;
    }
  }

  return { command, opts, mobileUseArgs: [...rest, ...passthrough] };
}

async function cmdRun(opts, mobileUseArgs) {
  const upstreamDir = await ensureUpstream({ mobileUseDir: opts.mobileUseDir });
  const proxy = await startCodexProxy({
    host: opts.host,
    port: opts.port,
    model: opts.model,
    passthroughModel: opts.passthroughModel,
    codexBin: opts.codexBin,
    reasoningEffort: opts.reasoningEffort,
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
  });

  process.stderr.write(
    `[mobile-use-llm-cli] Codex proxy ready at ${proxy.baseUrl} (model=${opts.model || "config-default"}, telemetry=${opts.enableTelemetry ? "upstream-default" : "disabled"})\n`,
  );

  try {
    const code = await runMobileUse({
      upstreamDir,
      baseUrl: proxy.baseUrl,
      mobileUseArgs,
      enableTelemetry: opts.enableTelemetry,
    });
    process.exitCode = code;
  } finally {
    await proxy.close();
  }
}

async function cmdServe(opts) {
  const proxy = await startCodexProxy({
    host: opts.host,
    port: opts.port,
    model: opts.model,
    passthroughModel: opts.passthroughModel,
    codexBin: opts.codexBin,
    reasoningEffort: opts.reasoningEffort,
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
  });

  process.stdout.write(
    `Codex OpenAI-compatible proxy listening on ${proxy.baseUrl}\n` +
      `Set OPENAI_BASE_URL=${proxy.baseUrl} OPENAI_API_KEY=codex-cli-local MOBILE_USE_TELEMETRY_ENABLED=false\n`,
  );

  await new Promise((resolve) => {
    const stop = () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });

  await proxy.close();
}

async function cmdUpdate(opts) {
  const result = await updateUpstream({ mobileUseDir: opts.mobileUseDir });
  process.stdout.write(
    `Updated ${result.upstreamDir}\nCommit: ${result.commit || "unknown"}\n${result.output}\n`,
  );
}

async function cmdDoctor(opts) {
  const codexVer = await checkCodexVersion(opts.codexBin);
  process.stdout.write(`[OK] codex: ${codexVer}\n`);

  const uvVer = await checkToolVersion("uv", ["--version"]);
  process.stdout.write(`[OK] uv: ${uvVer}\n`);

  try {
    const adbOut = await checkToolVersion("adb", ["devices"]);
    process.stdout.write(`[OK] adb devices:\n${adbOut}\n`);
  } catch (err) {
    process.stdout.write(`[WARN] adb: ${err.message}\n`);
  }

  process.stdout.write(
    `[..] Running live codex exec ping (model=${opts.model || "config-default"})...\n`,
  );
  const ping = await runCodexExec({
    codexBin: opts.codexBin,
    model: opts.model,
    reasoningEffort: opts.reasoningEffort || "low",
    prompt: 'Reply with ONLY the JSON object {"ok": true} and nothing else.',
    outputSchema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
    timeoutMs: Math.min(opts.timeoutMs, 60000),
  });
  process.stdout.write(`[OK] live ping response: ${ping.text} (tokens=${ping.usage.total_tokens})\n`);
}

async function cmdAudit(opts) {
  const upstreamDir = await ensureUpstream({ mobileUseDir: opts.mobileUseDir });
  const commit = await getUpstreamCommit(upstreamDir);
  const report = await auditUpstreamNetwork(upstreamDir);
  process.stdout.write(`Upstream commit: ${commit || "unknown"}\n`);
  process.stdout.write(`${formatAuditReport(report)}\n`);
}

async function main() {
  const { command, opts, mobileUseArgs } = parseArgs(process.argv.slice(2));

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    const pkg = JSON.parse(await readFile(PKG_PATH, "utf8"));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }

  switch (command) {
    case "run":
      await cmdRun(opts, mobileUseArgs);
      break;
    case "serve":
      await cmdServe(opts);
      break;
    case "update":
      await cmdUpdate(opts);
      break;
    case "doctor":
      await cmdDoctor(opts);
      break;
    case "audit":
      await cmdAudit(opts);
      break;
  }
}

main().catch((err) => {
  process.stderr.write(`[mobile-use-llm-cli] ERROR: ${err?.message || err}\n`);
  process.exitCode = 1;
});
