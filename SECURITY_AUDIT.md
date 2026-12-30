# Upstream Network & Telemetry Audit

- **Audited Repository**: `https://github.com/minitap-ai/mobile-use`
- **Audited Commit**: `fa502eed9efc5c50962d1a71a192828a1c65da80`
- **Python Files Scanned**: 135 files under `minitap/`
- **Date**: 2026-12-30

## Verdict

When running local Android/iOS automation via `mobile-use-llm-cli` (which sets `OPENAI_BASE_URL=http://127.0.0.1:<port>/v1` and `MOBILE_USE_TELEMETRY_ENABLED=false` by default):

- **No unauthorized external upload requests are sent** outside LLM inference routed through the user's local Codex CLI.
- All telemetry and cloud upload paths discovered in `minitap-ai/mobile-use` are either disabled by environment variable or strictly opt-in behind explicit cloud device/benchmark configuration.

## Complete Findings

| Category | Location | Endpoint / Library | Trigger Condition | Status with `mobile-use-llm-cli` |
| --- | --- | --- | --- | --- |
| Telemetry | `minitap/mobile_use/services/telemetry.py` | PostHog (`https://eu.i.posthog.com`) | Enabled via consent prompt, `~/.minitap/telemetry.json`, or `MOBILE_USE_TELEMETRY_ENABLED=true` | **Disabled by default** (`MOBILE_USE_TELEMETRY_ENABLED=false` skips `Posthog(...)` initialization and all `capture()` calls; verified `telemetry.is_enabled == False`) |
| Telemetry (Benchmark) | `minitap/mobile_use/observability/wandb_provider.py` | Weights & Biases (`wandb.init`) | Only when task name contains `__wandb_<run_id>` (and `wandb` package is installed; not in default deps) | **Inactive** in normal CLI runs |
| Cloud Upload | `minitap/mobile_use/sdk/agent.py:443-465` | `AsyncLimrun` + `httpx.AsyncClient.put(signed_upload_url)` | Only when explicitly uploading an iOS app zip to Minitap cloud devices | **Inactive** in local device mode |
| Cloud Devices | `minitap/mobile_use/clients/cloud_device_factory.py`, `cloud_device_client.py`, `config.py` | `https://platform.minitap.ai/api/v1`, WebSocket | Only with `--device-type cloud` / explicit cloud device config | **Inactive** in local device mode |
| Cloud Devices | `minitap/mobile_use/clients/browserstack_client.py` | `https://hub-cloud.browserstack.com/wd/hub` | Only when explicitly configured via `for_browserstack(...)` | **Inactive** in local device mode |
| LLM Providers | `minitap/mobile_use/services/llm.py` | `openrouter.ai`, `api.x.ai`, `api.minimax.io`, OpenAI, Anthropic, Google, Azure | Selected provider in LLM config | **Redirected to loopback** (`http://127.0.0.1:<port>/v1` -> local `codex exec`) |
| Local Control | `wda_client.py`, `wda_lifecycle.py`, `ios_client_config.py`, `adb_tunnel.py`, `main.py` | `http://localhost:8100`, `http://localhost:8101`, local ADB WebSocket tunnel | Local device/simulator control | **Loopback only** |
| Utility / Docs / Tests | `utils/requests_utils.py`, `utils/video.py`, `idb_client.py`, `exceptions.py`, `test_outputter.py` | Helper `requests.Session` wrapper, doc URLs (`ffmpeg.org`, `fbidb.io`, `developer.android.com`), test fixture `http://superwebsite.fr` | Not invoked for outbound uploads during normal execution | **No outbound traffic** |

## Running the Audit Yourself

```bash
mobile-use-llm-cli audit
```
