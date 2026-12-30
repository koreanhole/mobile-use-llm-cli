# @koreanhole/mobile-use-llm-cli

Run the unmodified upstream [`minitap-ai/mobile-use`](https://github.com/minitap-ai/mobile-use) project using **Codex CLI** (`codex exec`) — with **zero edits** to the upstream repository, so future upstream updates work cleanly with `git pull --ff-only`.

## How It Works

`minitap-ai/mobile-use` natively defaults every agent (`planner`, `orchestrator`, `contextor`, `cortex`, `executor`, `hopper`, `outputter`) to `provider: "openai"` and reads `OPENAI_BASE_URL` / `OPENAI_API_KEY`.

`mobile-use-llm-cli`:
1. Starts a local loopback (`127.0.0.1`) OpenAI-compatible `/v1/chat/completions` proxy backed by `codex exec`.
2. Translates OpenAI chat messages, inline base64 screenshots (`-i`), `response_format` (`json_schema` / `json_object` via `--output-schema`), `tools` / `tool_choice` (including forced tool calls used by LangChain `with_structured_output`), and SSE streaming (`stream: true`).
3. Disables Codex side-effect tools (`mcp_servers={}`, `web_search="disabled"`, `shell_tool=false`, `unified_exec=false`, `memories=false`, `apps=false`, `plugins=false`) and runs each call ephemerally in `read-only` sandbox mode.
4. Sets `MOBILE_USE_TELEMETRY_ENABLED=false` by default so upstream PostHog telemetry is disabled unless explicitly opted in.
5. Keeps upstream `minitap-ai/mobile-use` completely untouched under `~/.cache/mobile-use-llm-cli/mobile-use` (or any checkout passed via `--mobile-use-dir`).

## Requirements

- Node.js >= 20
- [`codex`](https://github.com/openai/codex) CLI installed and authenticated
- [`uv`](https://docs.astral.sh/uv/) (used to manage upstream `minitap-ai/mobile-use`'s Python venv)
- `git`
- `adb` (Android) or `idb`/WDA (iOS) with a healthy device/emulator

## Usage

```bash
# Install globally or run with npx
npm install -g @koreanhole/mobile-use-llm-cli

# Verify codex, uv, adb, and live Codex CLI inference
mobile-use-llm-cli doctor --model combo/deepseek-v4.1-flash-auto

# Run mobile-use with Codex CLI (default subcommand is `run`)
mobile-use-llm-cli run --model combo/deepseek-v4.1-flash-auto --reasoning-effort low --verbose -- "Open the Settings app"

# Use your own existing checkout without modifying it
mobile-use-llm-cli run --mobile-use-dir /path/to/mobile-use --model combo/deepseek-v4.1-flash-auto -- "Open the Settings app"

# Update upstream mobile-use cleanly (verifies clean git tree, ff-only pull, uv sync)
mobile-use-llm-cli update

# Run only the local OpenAI-compatible proxy
mobile-use-llm-cli serve --port 8787 --model combo/deepseek-v4.1-flash-auto

# Audit upstream outbound network & telemetry endpoints
mobile-use-llm-cli audit
```

## Security & Privacy

See [SECURITY_AUDIT.md](./SECURITY_AUDIT.md) for the full outbound network and telemetry audit of `minitap-ai/mobile-use`.

## Options

| Flag | Description |
| --- | --- |
| `--model <slug>` | Codex model slug (overrides client request `model` unless `--passthrough-model` is set) |
| `--reasoning-effort <level>` | Override `model_reasoning_effort` (`low`/`medium`/`high`/`xhigh`/`max`) |
| `--codex-bin <path>` | Path to `codex` binary (default: `codex`) |
| `--mobile-use-dir <dir>` | Existing local `mobile-use` checkout (never modified) |
| `--host <ip>` | Bind host for local proxy (default: `127.0.0.1`) |
| `--port <num>` | Bind port (`0` for ephemeral free port) |
| `--timeout-ms <ms>` | Per-call Codex execution timeout (default: `180000`) |
| `--passthrough-model` | Forward client request body `model` instead of overriding with `--model` |
| `--enable-telemetry` | Do not force `MOBILE_USE_TELEMETRY_ENABLED=false` |
| `--verbose` | Log proxy requests and latency to stderr |

## Development

```bash
npm test
```

## License

MIT
