#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGateway, fetchModelEndpoints, httpServer } from './gateway.mjs';
import { fingerprint, openHistory } from './history.mjs';
import { CAPABILITY_MODES, DEFAULT_MIN_CONTEXT_LENGTH, DEFAULT_TRUSTED_UNKNOWN, endpointModel } from './routing.mjs';
import { attachTelemetry, fetchPageTelemetry } from './telemetry.mjs';
import { renderDashboard, renderLocalStats, runPrelaunchUi } from './ui.mjs';

const PROVIDER = 'openrouter-cost-router';
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const COLD_START_SAMPLE = { input: 100_000, output: 1_000, reasoning: 300 };
const HELP = `Usage
  node cli.mjs codex [--no-ui] [Codex arguments]
  node cli.mjs preview [model]
  node cli.mjs stats [model]
  node cli.mjs serve [port]

Required environment variable
  OPENROUTER_API_KEY

Optional environment variables
  OPENROUTER_ROUTER_MODEL                 Initial model for the Codex launcher (default ${DEFAULT_MODEL})
  OPENROUTER_ROUTER_WINDOW                Recent requests sampled per model (default 40)
  OPENROUTER_ROUTER_MIN_CONTEXT           Minimum endpoint context length (default ${DEFAULT_MIN_CONTEXT_LENGTH})
  OPENROUTER_ROUTER_CAPABILITIES          Capability mode: full | standard | request (default full)
  OPENROUTER_ROUTER_ALLOW_TRUSTED_UNKNOWN Allow mega-cloud/first-party unknown quantization: 1 | 0 (default 1)
  OPENROUTER_ROUTER_TRUSTED_UNKNOWN       Comma-separated trusted provider slugs for unknown quantization
  OPENROUTER_ROUTER_EXCLUDE_MODERATED     Exclude endpoints requiring moderation: 1 | 0 (default 1)
  OPENROUTER_ROUTER_EXCLUDE_PROVISIONAL   Exclude provisional endpoints: 1 | 0 (default 1)
  OPENROUTER_ROUTER_EXCLUDE_FLEX          Exclude Flex tier endpoints unless requested: 1 | 0 (default 0)
  OPENROUTER_ROUTER_CACHE_MODE            Cache estimate mode: auto | local | platform (default auto)
  OPENROUTER_ROUTER_COLD_START_CACHE_RATE Expected future cache hit rate on cold start (default 0.95)
  OPENROUTER_ROUTER_USE_TELEMETRY         Fetch OpenRouter model page stats (with fallback): 1 | 0 (default 1)
  OPENROUTER_ROUTER_MAX_CACHE_READ        Maximum cache-read dollars per million tokens
  OPENROUTER_ROUTER_FALLBACK_RATIO        Maximum fallback estimate / best estimate (default 1.1)
  OPENROUTER_ROUTER_IGNORE                Comma-separated provider or endpoint slugs
  OPENROUTER_ROUTER_NO_UI                 Skip the pre-launch interactive UI: 1 | 0 (default 0)
  OPENROUTER_ROUTER_DB                    Path to the local usage database
`;

function numberEnv(name, fallback, valid) {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !valid(value)) throw new Error(`Invalid value for ${name}.`);
  return value;
}

function boolEnv(name, fallback) {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`Invalid boolean value for ${name}.`);
}

function enumEnv(name, allowed, fallback) {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (!allowed.includes(raw)) throw new Error(`Invalid value for ${name}. Expected one of: ${allowed.join(', ')}.`);
  return raw;
}

function listEnv(name, fallback = []) {
  const raw = process.env[name];
  if (!raw?.trim()) return fallback;
  return raw.split(',').map(value => value.trim()).filter(Boolean);
}

function parseCodexCliArgs(args) {
  let noUi = boolEnv('OPENROUTER_ROUTER_NO_UI', false);
  let explicitModel = null;
  const forwarded = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--no-ui') {
      noUi = true;
      continue;
    }
    if ((arg === '-m' || arg === '--model') && i + 1 < args.length) {
      explicitModel = args[i + 1];
      forwarded.push(arg, args[++i]);
      continue;
    }
    if (arg.startsWith('--model=')) {
      explicitModel = arg.slice('--model='.length);
      forwarded.push(arg);
      continue;
    }
    forwarded.push(arg);
  }
  return { noUi, explicitModel, forwarded };
}

function codexArgs(url, args) {
  const settings = {
    model: process.env.OPENROUTER_ROUTER_MODEL || DEFAULT_MODEL,
    model_provider: PROVIDER,
    [`model_providers.${PROVIDER}.name`]: 'OpenRouter Cost Router',
    [`model_providers.${PROVIDER}.base_url`]: `${url}/v1`,
    [`model_providers.${PROVIDER}.model_catalog_url`]: `${url}/v1/models`,
    [`model_providers.${PROVIDER}.wire_api`]: 'responses',
    [`model_providers.${PROVIDER}.env_key`]: 'OPENROUTER_API_KEY',
    [`model_providers.${PROVIDER}.supports_websockets`]: false,
    'features.api_key_model_discovery': true,
  };
  return [...Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${JSON.stringify(value)}`]), ...args];
}

async function runCodex(url, args, apiKey) {
  const child = spawn('codex', codexArgs(url, args), {
    stdio: 'inherit', env: { ...process.env, OPENROUTER_API_KEY: apiKey },
  });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    const [code, signal] = await once(child, 'exit');
    return code ?? (signal === 'SIGINT' ? 130 : 1);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function waitForShutdown() {
  return new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

async function loadModelSnapshot({ apiKey, model, useTelemetry }) {
  const baseModel = endpointModel({ model });
  const [rawEndpoints, telemetry] = await Promise.all([
    fetchModelEndpoints({ apiKey, model: baseModel }),
    useTelemetry ? fetchPageTelemetry(baseModel) : Promise.resolve(null),
  ]);
  return {
    baseModel,
    endpoints: attachTelemetry(rawEndpoints, telemetry),
    telemetryLoaded: Boolean(telemetry?.byTag?.size),
  };
}

function loadOptions() {
  const extraTrusted = listEnv('OPENROUTER_ROUTER_TRUSTED_UNKNOWN', null);
  return {
    window: numberEnv('OPENROUTER_ROUTER_WINDOW', 40, value => Number.isSafeInteger(value) && value >= 1),
    minContextLength: numberEnv('OPENROUTER_ROUTER_MIN_CONTEXT', DEFAULT_MIN_CONTEXT_LENGTH, value => value >= 0),
    capabilities: enumEnv('OPENROUTER_ROUTER_CAPABILITIES', CAPABILITY_MODES, 'full'),
    allowTrustedUnknown: boolEnv('OPENROUTER_ROUTER_ALLOW_TRUSTED_UNKNOWN', true),
    trustedUnknown: extraTrusted ?? DEFAULT_TRUSTED_UNKNOWN,
    excludeModerated: boolEnv('OPENROUTER_ROUTER_EXCLUDE_MODERATED', true),
    excludeProvisional: boolEnv('OPENROUTER_ROUTER_EXCLUDE_PROVISIONAL', true),
    excludeFlex: boolEnv('OPENROUTER_ROUTER_EXCLUDE_FLEX', false),
    cacheMode: enumEnv('OPENROUTER_ROUTER_CACHE_MODE', ['auto', 'local', 'platform'], 'auto'),
    coldStartCacheRate: numberEnv('OPENROUTER_ROUTER_COLD_START_CACHE_RATE', 0.95, value => value >= 0 && value <= 1),
    coldStartSample: COLD_START_SAMPLE,
    useTelemetry: boolEnv('OPENROUTER_ROUTER_USE_TELEMETRY', true),
    maxCacheRead: numberEnv('OPENROUTER_ROUTER_MAX_CACHE_READ', undefined, value => value >= 0),
    fallbackRatio: numberEnv('OPENROUTER_ROUTER_FALLBACK_RATIO', 1.1, value => value >= 1),
    ignore: listEnv('OPENROUTER_ROUTER_IGNORE', []),
    only: [],
    onlyByModel: {},
  };
}

async function main([command = 'codex', ...args]) {
  if (command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (!['codex', 'serve', 'preview', 'stats'].includes(command)
    || command === 'serve' && args.length > 1
    || command === 'preview' && args.length > 1
    || command === 'stats' && args.length > 1) {
    throw new Error(HELP);
  }
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) throw new Error('Set OPENROUTER_API_KEY to your OpenRouter inference key before starting.');

  let options = loadOptions();
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const databasePath = resolve(process.env.OPENROUTER_ROUTER_DB || join(stateRoot, PROVIDER, 'usage.sqlite'));
  const history = openHistory(databasePath, fingerprint(apiKey));

  try {
    if (command === 'stats') {
      const targetModel = endpointModel({ model: args[0] || process.env.OPENROUTER_ROUTER_MODEL || DEFAULT_MODEL });
      console.log(renderLocalStats({ model: targetModel, stats: history.stats(targetModel) }));
      return;
    }

    if (command === 'preview') {
      const targetModel = args[0] || process.env.OPENROUTER_ROUTER_MODEL || DEFAULT_MODEL;
      const snapshot = await loadModelSnapshot({ apiKey, model: targetModel, useTelemetry: options.useTelemetry });
      const recent = history.recent(snapshot.baseModel, options.window, Date.now());
      const { text } = renderDashboard({
        model: snapshot.baseModel,
        endpoints: snapshot.endpoints,
        telemetryLoaded: snapshot.telemetryLoaded,
        history: recent,
        localStats: history.stats(snapshot.baseModel),
        options,
      });
      console.log(text);
      return;
    }

    let forwardedArgs = args;
    if (command === 'codex') {
      const parsed = parseCodexCliArgs(args);
      forwardedArgs = parsed.forwarded;
      const interactive = !parsed.noUi && process.stdin.isTTY && process.stdout.isTTY;
      if (interactive) {
        const targetModel = parsed.explicitModel || process.env.OPENROUTER_ROUTER_MODEL || DEFAULT_MODEL;
        console.error(`正在获取 ${targetModel} 的 OpenRouter 端点报价与官网缓存统计...`);
        try {
          const snapshot = await loadModelSnapshot({ apiKey, model: targetModel, useTelemetry: options.useTelemetry });
          const recent = history.recent(snapshot.baseModel, options.window, Date.now());
          const result = await runPrelaunchUi({
            model: snapshot.baseModel,
            endpoints: snapshot.endpoints,
            telemetryLoaded: snapshot.telemetryLoaded,
            history: recent,
            localStats: history.stats(snapshot.baseModel),
            initialOptions: options,
            reload: async () => {
              try {
                return await loadModelSnapshot({ apiKey, model: targetModel, useTelemetry: options.useTelemetry });
              } catch (error) {
                console.error(`刷新失败: ${error.message}`);
                return null;
              }
            },
          });
          if (result.cancelled) return;
          options = { ...options, ...result.options };
        } catch (error) {
          console.error(`无法加载启动前预览 (${error.message})，继续按当前配置启动 Codex。`);
        }
      }
    }

    const port = command === 'serve' ? Number(args[0] ?? 17863) : 0;
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port number.');
    const server = httpServer(createGateway({ apiKey, history, options }));
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      const url = `http://127.0.0.1:${server.address().port}`;
      console.error(`OpenRouter Cost Router listening on ${url}`);
      if (command === 'serve') await waitForShutdown();
      else process.exitCode = await runCodex(url, forwardedArgs, apiKey);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  } finally {
    history.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
