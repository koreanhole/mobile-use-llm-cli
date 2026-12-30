import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { auditUpstreamNetwork, formatAuditReport } from "../src/audit.js";

test("auditUpstreamNetwork classifies telemetry, llm, cloud, local, and external URLs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "audit-test-"));
  try {
    await mkdir(path.join(dir, "minitap", "services"), { recursive: true });
    await writeFile(
      path.join(dir, "minitap", "services", "telemetry.py"),
      'from posthog import Posthog\nHOST = "https://eu.i.posthog.com"\n',
    );
    await writeFile(
      path.join(dir, "minitap", "services", "llm.py"),
      'OPENAI = "https://openrouter.ai/api/v1"\n',
    );
    await writeFile(
      path.join(dir, "minitap", "services", "cloud_device.py"),
      'import httpx\nCLOUD = "https://api.browserstack.com/app"\n',
    );
    await writeFile(
      path.join(dir, "minitap", "services", "wda_client.py"),
      'LOCAL = "http://127.0.0.1:8100"\n',
    );
    await writeFile(
      path.join(dir, "minitap", "services", "misc.py"),
      'OTHER = "https://example.org/upload"\n',
    );

    const report = await auditUpstreamNetwork(dir);
    assert.equal(report.scannedFiles, 5);
    assert.ok(report.summary.telemetry >= 2);
    assert.equal(report.summary.llm_providers, 1);
    assert.ok(report.summary.cloud_devices >= 1);
    assert.equal(report.summary.local_device_control, 1);
    assert.equal(report.summary.other_external, 1);

    const text = formatAuditReport(report);
    assert.ok(text.includes("https://eu.i.posthog.com"));
    assert.ok(text.includes("https://example.org/upload"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
