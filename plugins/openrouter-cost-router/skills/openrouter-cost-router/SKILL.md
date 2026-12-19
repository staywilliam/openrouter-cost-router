---
name: openrouter-cost-router
description: Launch or troubleshoot the bundled OpenRouter gateway for Codex when the user wants to select an inference supplier using recent input, output, and prompt-cache token usage.
---

# OpenRouter Cost Router

Resolve [cli.mjs](../../cli.mjs) relative to this installed skill. The launcher starts the gateway on loopback and launches a new Codex process with a temporary custom provider. In an interactive terminal, use `node /absolute/path/to/cli.mjs codex` to review the pre-launch provider comparison dashboard (default model `deepseek/deepseek-v4.1-flash-1214`, optionally pass `-m <model>` or `--no-ui` to skip the UI). Run `node /absolute/path/to/cli.mjs preview [model]` for a live price/cache comparison or `node /absolute/path/to/cli.mjs stats [model]` for 30-day local endpoint stats. The gateway reads `OPENROUTER_API_KEY` from the environment.

For a separately running Codex client, start `node /absolute/path/to/cli.mjs serve 17863`. Set the custom provider's `base_url` to `http://127.0.0.1:17863/v1` and its `model_catalog_url` to `http://127.0.0.1:17863/v1/models`. Use `wire_api = "responses"`, `env_key = "OPENROUTER_API_KEY"`, and `supports_websockets = false`.

- Use `GET /health` to confirm the server is running. Send the configured Bearer key to `GET /status` to see the last selected endpoint, estimated cost, usage sample count, and recorded token counts.
- Key routing env vars: `OPENROUTER_ROUTER_MIN_CONTEXT` (default `272000`), `OPENROUTER_ROUTER_CAPABILITIES` (`full` | `standard` | `request`), `OPENROUTER_ROUTER_ALLOW_TRUSTED_UNKNOWN` (`1`/`0`), `OPENROUTER_ROUTER_EXCLUDE_MODERATED` (`1`/`0`), `OPENROUTER_ROUTER_EXCLUDE_PROVISIONAL` (`1`/`0`), `OPENROUTER_ROUTER_EXCLUDE_FLEX` (`1`/`0`), `OPENROUTER_ROUTER_CACHE_MODE` (`auto` | `local` | `platform`), `OPENROUTER_ROUTER_MAX_CACHE_READ`, `OPENROUTER_ROUTER_IGNORE`, and `OPENROUTER_ROUTER_FALLBACK_RATIO`.
- Use a concrete OpenRouter model ID for pricing. If a preset, model router, or unknown continuation is rejected, start a new session with its underlying model ID. Review the gateway decision and the OpenRouter Logs entry when diagnosing an unexpected bill.
