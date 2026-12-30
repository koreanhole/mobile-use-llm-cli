import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const UPSTREAM_REPO_URL = "https://github.com/minitap-ai/mobile-use.git";

export function getDefaultUpstreamDir() {
  const xdgCache = process.env.XDG_CACHE_HOME;
  const cacheRoot = xdgCache ? path.resolve(xdgCache) : path.join(os.homedir(), ".cache");
  return path.join(cacheRoot, "mobile-use-llm-cli", "mobile-use");
}

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function runCommand(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
      cwd: options.cwd,
      env: options.env || process.env,
    });

    let stdout = "";
    let stderr = "";
    if (options.capture) {
      child.stdout.on("data", (c) => {
        stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
      });
    }

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      } else {
        const msg = options.capture
          ? stderr.trim() || stdout.trim() || `${cmd} exited with code ${code}`
          : `${cmd} exited with code ${code}`;
        reject(new Error(msg));
      }
    });
  });
}

export async function getUpstreamCommit(upstreamDir) {
  try {
    const res = await runCommand("git", ["-C", upstreamDir, "rev-parse", "HEAD"], {
      capture: true,
    });
    return res.stdout;
  } catch {
    return null;
  }
}

export async function getUpstreamDirtyStatus(upstreamDir) {
  const res = await runCommand("git", ["-C", upstreamDir, "status", "--porcelain"], {
    capture: true,
  });
  return res.stdout;
}

export async function ensureUpstream({ mobileUseDir } = {}) {
  const upstreamDir = mobileUseDir ? path.resolve(mobileUseDir) : getDefaultUpstreamDir();
  const isCustomDir = Boolean(mobileUseDir);

  if (isCustomDir) {
    if (!(await exists(path.join(upstreamDir, "pyproject.toml")))) {
      throw new Error(`No pyproject.toml found in --mobile-use-dir: ${upstreamDir}`);
    }
    return upstreamDir;
  }

  if (!(await exists(path.join(upstreamDir, ".git")))) {
    process.stderr.write(`[mobile-use-llm-cli] Cloning untouched ${UPSTREAM_REPO_URL} -> ${upstreamDir}\n`);
    await runCommand("git", ["clone", "--depth", "1", UPSTREAM_REPO_URL, upstreamDir]);
  }

  if (!(await exists(path.join(upstreamDir, ".venv")))) {
    process.stderr.write(`[mobile-use-llm-cli] Syncing Python environment with uv...\n`);
    await runCommand("uv", ["sync", "--directory", upstreamDir]);
  }

  return upstreamDir;
}

export async function updateUpstream({ mobileUseDir } = {}) {
  const upstreamDir = mobileUseDir ? path.resolve(mobileUseDir) : getDefaultUpstreamDir();

  if (!(await exists(path.join(upstreamDir, ".git")))) {
    await ensureUpstream({ mobileUseDir });
    const commit = await getUpstreamCommit(upstreamDir);
    return { upstreamDir, commit, output: "Cloned fresh upstream copy." };
  }

  const dirty = await getUpstreamDirtyStatus(upstreamDir);
  if (dirty) {
    throw new Error(
      `Upstream directory has local modifications; refusing to pull:\n${dirty}`,
    );
  }

  const pull = await runCommand("git", ["-C", upstreamDir, "pull", "--ff-only"], {
    capture: true,
  });
  await runCommand("uv", ["sync", "--directory", upstreamDir]);
  const commit = await getUpstreamCommit(upstreamDir);
  return { upstreamDir, commit, output: pull.stdout || "Already up to date." };
}

export function runMobileUse({
  upstreamDir,
  baseUrl,
  mobileUseArgs = [],
  enableTelemetry = false,
}) {
  const env = {
    ...process.env,
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: "codex-cli-local",
  };

  if (!enableTelemetry && env.MOBILE_USE_TELEMETRY_ENABLED === undefined) {
    env.MOBILE_USE_TELEMETRY_ENABLED = "false";
  }

  const args = ["run", "--directory", upstreamDir, "mobile-use", ...mobileUseArgs];

  return new Promise((resolve, reject) => {
    const child = spawn("uv", args, {
      stdio: "inherit",
      env,
    });

    const forwardSigint = () => child.kill("SIGINT");
    const forwardSigterm = () => child.kill("SIGTERM");
    process.on("SIGINT", forwardSigint);
    process.on("SIGTERM", forwardSigterm);

    const cleanup = () => {
      process.removeListener("SIGINT", forwardSigint);
      process.removeListener("SIGTERM", forwardSigterm);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code, signal) => {
      cleanup();
      if (signal) resolve(128);
      else resolve(code ?? 0);
    });
  });
}

export async function checkToolVersion(bin, args = ["--version"]) {
  const res = await runCommand(bin, args, { capture: true });
  return res.stdout || res.stderr;
}
