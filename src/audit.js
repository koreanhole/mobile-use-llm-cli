import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const URL_RE = /https?:\/\/[^\s"'`<>)\]},]+|wss?:\/\/[^\s"'`<>)\]},]+/g;
const TELEMETRY_RE = /\b(posthog|wandb|sentry_sdk|sentry|segment|mixpanel|amplitude)\b/i;
const HTTP_CLIENT_RE =
  /\b(httpx|requests|urllib\.request|urllib3|aiohttp|websockets|socket\.create_connection)\b/;

const CATEGORIES = [
  "telemetry",
  "llm_providers",
  "cloud_devices",
  "local_device_control",
  "other_external",
];

function classifyUrl(url, relFile) {
  const lowerUrl = url.toLowerCase();
  const lowerFile = relFile.toLowerCase();

  if (
    lowerUrl.includes("posthog") ||
    lowerUrl.includes("wandb") ||
    lowerUrl.includes("sentry") ||
    lowerFile.includes("telemetry") ||
    lowerFile.includes("wandb")
  ) {
    return "telemetry";
  }

  if (
    lowerUrl.includes("127.0.0.1") ||
    lowerUrl.includes("localhost") ||
    lowerUrl.includes("0.0.0.0") ||
    lowerUrl.includes("wda") ||
    lowerUrl.includes("appium") ||
    lowerFile.includes("wda_client") ||
    lowerFile.includes("ui_automator")
  ) {
    return "local_device_control";
  }

  if (
    lowerUrl.includes("openai.com") ||
    lowerUrl.includes("openrouter.ai") ||
    lowerUrl.includes("anthropic.com") ||
    lowerUrl.includes("x.ai") ||
    lowerUrl.includes("minimax.io") ||
    lowerUrl.includes("googleapis.com") ||
    lowerUrl.includes("azure.com") ||
    lowerFile.includes("services/llm.py")
  ) {
    return "llm_providers";
  }

  if (
    lowerUrl.includes("minitap.ai") ||
    lowerUrl.includes("browserstack.com") ||
    lowerUrl.includes("limrun") ||
    lowerFile.includes("cloud_device") ||
    lowerFile.includes("browserstack")
  ) {
    return "cloud_devices";
  }

  return "other_external";
}

function classifyLibrary(relFile, matchText) {
  const lowerFile = relFile.toLowerCase();
  if (TELEMETRY_RE.test(matchText) || lowerFile.includes("telemetry") || lowerFile.includes("wandb")) {
    return "telemetry";
  }
  if (lowerFile.includes("cloud_device") || lowerFile.includes("browserstack")) {
    return "cloud_devices";
  }
  if (
    lowerFile.includes("wda") ||
    lowerFile.includes("ui_automator") ||
    lowerFile.includes("ios_client") ||
    lowerFile.includes("adb_tunnel")
  ) {
    return "local_device_control";
  }
  if (lowerFile.includes("services/llm.py")) {
    return "llm_providers";
  }
  return "other_external";
}

async function collectPythonFiles(dir) {
  const results = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__pycache__" || entry.name === ".venv") continue;
      results.push(...(await collectPythonFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".py")) {
      results.push(full);
    }
  }
  return results;
}

export async function auditUpstreamNetwork(upstreamDir) {
  const scanRoot = path.join(upstreamDir, "minitap");
  const files = await collectPythonFiles(scanRoot);

  const grouped = Object.fromEntries(CATEGORIES.map((c) => [c, []]));
  const seen = new Set();

  for (const file of files) {
    const relFile = path.relative(upstreamDir, file).replace(/\\/g, "/");
    const content = await readFile(file, "utf8");
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) continue;

      const urls = line.match(URL_RE);
      if (urls) {
        for (const rawUrl of urls) {
          const url = rawUrl.replace(/[.,;:'"]+$/, "");
          const category = classifyUrl(url, relFile);
          const key = `${category}|url|${relFile}|${i + 1}|${url}`;
          if (!seen.has(key)) {
            seen.add(key);
            grouped[category].push({
              kind: "url",
              file: relFile,
              line: i + 1,
              value: url,
            });
          }
        }
      }

      const telemetryMatch = line.match(TELEMETRY_RE);
      if (telemetryMatch && (/^(import |from )/.test(trimmed) || trimmed.includes("Posthog(") || trimmed.includes("wandb.init"))) {
        const key = `telemetry|sdk|${relFile}|${i + 1}|${telemetryMatch[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          grouped.telemetry.push({
            kind: "sdk",
            file: relFile,
            line: i + 1,
            value: trimmed.slice(0, 140),
          });
        }
      }

      const httpMatch = line.match(HTTP_CLIENT_RE);
      if (httpMatch && (/^(import |from )/.test(trimmed) || /\b(get|post|put|delete|patch|request|connect)\s*\(/.test(trimmed))) {
        const category = classifyLibrary(relFile, httpMatch[1]);
        const key = `${category}|client|${relFile}|${i + 1}|${httpMatch[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          grouped[category].push({
            kind: "client",
            file: relFile,
            line: i + 1,
            value: trimmed.slice(0, 140),
          });
        }
      }
    }
  }

  return {
    upstreamDir,
    scannedFiles: files.length,
    categories: grouped,
    summary: Object.fromEntries(CATEGORIES.map((c) => [c, grouped[c].length])),
  };
}

export function formatAuditReport(report) {
  const lines = [
    `Network Audit for ${report.upstreamDir}`,
    `Scanned Python files: ${report.scannedFiles}`,
    "",
  ];

  for (const category of CATEGORIES) {
    const items = report.categories[category];
    lines.push(`## ${category} (${items.length})`);
    if (items.length === 0) {
      lines.push("  (none)");
    } else {
      for (const item of items) {
        lines.push(`  - [${item.kind}] ${item.file}:${item.line} -> ${item.value}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}
