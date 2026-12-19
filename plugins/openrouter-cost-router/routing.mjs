const PER_MILLION = 1_000_000;
// OpenRouter's session affinity window is a routing heuristic, not a cache TTL.
const SESSION_AFFINITY_MS = 60 * 60_000;
const TELEMETRY_PRIOR_SAMPLES = 5;
export const DEFAULT_MIN_CONTEXT_LENGTH = 272_000;
export const HIGH_PRECISION_FORMATS = ['fp8', 'mxfp8', 'fp16', 'bf16', 'fp32'];
export const DEFAULT_TRUSTED_UNKNOWN = [
  // Mega cloud platforms
  'google-vertex', 'google-ai-studio', 'amazon-bedrock', 'azure',
  'cloudflare', 'alibaba', 'baidu', 'nvidia',
  // First-party model authors
  'deepseek', 'openai', 'anthropic', 'meta', 'mistral', 'cohere',
  'x-ai', 'xiaomi', 'tencent', 'z-ai', 'minimax', 'moonshotai', 'upstage',
];
export const CAPABILITY_MODES = ['full', 'standard', 'request'];
const PRICE_FIELDS = [
  'prompt', 'completion', 'input_cache_read', 'input_cache_write', 'internal_reasoning', 'request', 'image',
];
const PRICE_OVERRIDE_KEYS = new Set([...PRICE_FIELDS, 'input_cache_write_1h', 'web_search', 'image_input', 'image_output',
  'audio', 'audio_input', 'audio_output', 'min_prompt_tokens', 'utc_start', 'utc_end', 'utc_days']);
const WEEKDAYS = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
];

export class RoutingError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.status = status;
  }
}

export function endpointModel(body) {
  const model = body?.model;
  if (typeof model !== 'string' || !/^[\w.-]+\/[\w.:-]+$/.test(model)
    || model.startsWith('openrouter/') || Array.isArray(body.models) && body.models.length) {
    throw new RoutingError('Select a single OpenRouter model by its catalog ID, such as deepseek/deepseek-v4.1-flash-1214.');
  }
  return model.replace(/(?::(?:floor|nitro|exacto))+$/, '');
}

function rate(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) {
    return undefined;
  }
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function responseUsage(response) {
  if (response?.status && !['completed', 'incomplete'].includes(response.status)) {
    return null;
  }
  const usage = response?.usage;
  const input = tokenCount(usage?.input_tokens);
  const output = tokenCount(usage?.output_tokens);
  if (input === undefined || output === undefined) return null;

  const inputDetails = usage.input_tokens_details;
  const promptDetails = usage.prompt_tokens_details;
  const cached = Math.min(input,
    tokenCount(inputDetails?.cached_tokens) ?? tokenCount(promptDetails?.cached_tokens) ?? 0);
  const writes = Math.min(
    input - cached,
    tokenCount(inputDetails?.cache_write_tokens)
      ?? tokenCount(inputDetails?.cache_creation_input_tokens)
      ?? tokenCount(promptDetails?.cache_write_tokens)
      ?? tokenCount(promptDetails?.cache_creation_input_tokens) ?? 0,
  );
  return {
    input, cached, writes, output,
    reasoning: Math.min(output, tokenCount(usage.output_tokens_details?.reasoning_tokens) ?? 0),
  };
}

function usageSamples(history, body, options) {
  const outputLimit = tokenCount(body.max_output_tokens) ?? Infinity;
  if (history.length) return history.map(row => {
    const output = Math.min(row.output, outputLimit);
    return { ...row, output, reasoning: Math.min(row.reasoning, output) };
  });
  const characters = JSON.stringify([body.input, body.instructions, body.tools]).length;
  const estimatedInput = Math.max(1, Math.ceil(characters / 4));
  const coldSample = options?.coldStartSample;
  if (coldSample && coldSample.input > 0 && coldSample.output > 0) {
    const output = Math.min(coldSample.output, outputLimit);
    return [{
      input: Math.max(estimatedInput, coldSample.input),
      cached: 0,
      writes: 0,
      output,
      reasoning: Math.min(coldSample.reasoning ?? 0, output),
    }];
  }
  return [{ input: estimatedInput, cached: 0, writes: 0,
    output: Math.min(512, outputLimit), reasoning: 0 }];
}

function averageUsage(rows) {
  const totals = { input: 0, cached: 0, writes: 0, output: 0, reasoning: 0 };
  for (const row of rows) {
    for (const key of Object.keys(totals)) totals[key] += row[key];
  }
  for (const key of Object.keys(totals)) totals[key] /= rows.length;
  return totals;
}

function providerForecasts(samples, tag, ownSamples, telemetry, options, isColdStart) {
  const mode = options.cacheMode ?? 'auto';
  const platformHit = typeof telemetry?.cacheHitRate === 'number'
    && telemetry.cacheHitRate >= 0 && telemetry.cacheHitRate <= 1
    ? telemetry.cacheHitRate : null;
  const coldFallbackHit = typeof options.coldStartCacheRate === 'number'
    && options.coldStartCacheRate > 0 && options.coldStartCacheRate <= 1
    ? options.coldStartCacheRate : null;
  const own = ownSamples && averageUsage(ownSamples);
  const ownCount = ownSamples?.length ?? 0;

  return samples.map(sample => {
    if (mode === 'platform' && platformHit !== null) {
      const cached = sample.input * platformHit;
      const writes = Math.min(sample.writes, Math.max(0, sample.input - cached));
      return { ...sample, cached, writes };
    }
    if (isColdStart) {
      const futureHit = mode === 'local' ? coldFallbackHit : (platformHit ?? coldFallbackHit);
      if (futureHit !== null) {
        return { ...sample, cached: sample.input * futureHit, writes: 0 };
      }
      return sample;
    }
    if (mode === 'auto' && platformHit !== null) {
      if (own?.input > 0) {
        // Blend sparse local history (e.g. a single cold-start turn) with the
        // platform steady-state hit rate so one cold turn does not penalize a provider.
        const ownHit = own.cached / own.input;
        const blendedHit = (ownCount * ownHit + TELEMETRY_PRIOR_SAMPLES * platformHit)
          / (ownCount + TELEMETRY_PRIOR_SAMPLES);
        const cached = sample.input * blendedHit;
        const writes = Math.min(sample.input * own.writes / own.input, Math.max(0, sample.input - cached));
        return { ...sample, cached, writes };
      }
      const cached = sample.input * platformHit;
      const writes = Math.min(sample.writes, Math.max(0, sample.input - cached));
      return { ...sample, cached, writes };
    }
    if (own?.input > 0 && sample.endpoint !== tag) {
      const cached = sample.input * own.cached / own.input;
      const writes = sample.input * own.writes / own.input;
      return { ...sample, cached, writes };
    }
    return sample;
  });
}

function billableCacheUsage(sample, canCache, cold, writeRate, reusableWrites, implicitWarmInput) {
  if (!canCache) return { ...sample, cached: 0, writes: 0 };
  if (cold) {
    const rebuild = writeRate === undefined ? 0 : sample.cached;
    return { ...sample, cached: 0, writes: sample.writes + rebuild };
  }
  // A prefix just written on a read-free turn can be read on the next turn.
  const reused = Math.min(reusableWrites, sample.writes);
  if (reused > 0) {
    return { ...sample, cached: sample.cached + reused, writes: sample.writes - reused };
  }
  // Implicit-caching providers report cached=0 and writes=0 on Turn 1 even after
  // warming the prefix; keep that prefix warm for Turn 2 on the same endpoint.
  if (implicitWarmInput > 0 && sample.cached === 0 && sample.writes === 0) {
    return { ...sample, cached: Math.min(implicitWarmInput, sample.input), writes: 0 };
  }
  return sample;
}

export function providerMatches(rule, tag) {
  return typeof rule === 'string' && (tag === rule || tag.startsWith(`${rule}/`));
}

function allowedQuantizations(provider) {
  return HIGH_PRECISION_FORMATS.filter(format => provider?.quantizations == null || provider.quantizations.includes(format));
}

function effectiveQuantization(endpoint, provider, options) {
  const formats = allowedQuantizations(provider);
  if (formats.includes(endpoint.quantization)) return endpoint.quantization;
  const allowTrustedUnknown = options.allowTrustedUnknown !== false
    && (provider?.quantizations == null || provider.quantizations.includes('unknown'));
  if (!allowTrustedUnknown) return null;
  if (endpoint.quantization !== 'unknown' && endpoint.quantization != null) return null;
  const trusted = options.trustedUnknown ?? DEFAULT_TRUSTED_UNKNOWN;
  return trusted.some(rule => providerMatches(rule, endpoint.tag)) ? 'unknown' : null;
}

function timeMatches(override, now) {
  if (Array.isArray(override.utc_days) && !override.utc_days.includes(WEEKDAYS[now.getUTCDay()])) {
    return false;
  }
  const { utc_start: start, utc_end: end } = override;
  if (start === undefined && end === undefined) return true;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  const clock = now.getUTCHours() * 100 + now.getUTCMinutes();
  return start < end ? clock >= start && clock < end : clock >= start || clock < end;
}

export function quoteEndpoint(endpoint, usage, now = new Date()) {
  const pricing = endpoint.pricing;
  if (!pricing || rate(pricing.prompt) === undefined || rate(pricing.completion) === undefined) {
    return null;
  }
  // The public catalog's unit prices already include pricing.discount. Only
  // apply a separate endpoint-level multiplier if that is the sole discount.
  const discount = pricing.discount == null ? rate(endpoint.discount) ?? 0 : 0;
  if (discount > 1) return null;
  const multiplier = 1 - discount;
  const rates = {};
  for (const key of PRICE_FIELDS) rates[key] = rate(pricing[key]);
  // The true prompt length is unknown until the provider tokenizes the request.
  // Check the cache ceiling against possible length tiers in the active time window.
  let highestCacheRead = rates.input_cache_read;
  for (const override of Array.isArray(pricing.overrides) ? pricing.overrides : []) {
    if (!override || !timeMatches(override, now)) continue;
    const cacheRead = rate(override.input_cache_read);
    if (cacheRead !== undefined && highestCacheRead !== undefined) {
      highestCacheRead = Math.max(highestCacheRead, cacheRead);
    }
    if (Object.keys(override).some(key => !PRICE_OVERRIDE_KEYS.has(key))
      || override.min_prompt_tokens !== undefined && !(usage.input > override.min_prompt_tokens)) {
      continue;
    }
    for (const key of PRICE_FIELDS) rates[key] = rate(override[key]) ?? rates[key];
  }
  for (const key of PRICE_FIELDS) {
    if (rates[key] !== undefined) rates[key] *= multiplier;
  }
  return { rates, highestCacheRead: highestCacheRead === undefined ? undefined : highestCacheRead * multiplier };
}

function estimatedCost(rates, usage, imageCount) {
  const fresh = Math.max(0, usage.input - usage.cached - usage.writes);
  const reasoning = rates.internal_reasoning > 0 ? usage.reasoning : 0;
  return fresh * rates.prompt
    + usage.cached * (rates.input_cache_read ?? rates.prompt)
    + usage.writes * (rates.input_cache_write ?? rates.prompt)
    + (usage.output - reasoning) * rates.completion
    + reasoning * (rates.internal_reasoning ?? 0)
    + (rates.request ?? 0)
    + imageCount * (rates.image ?? 0);
}

function inputRequirements(body) {
  const modalities = new Set(['text']);
  let images = 0;
  let cacheBreakpoint = Boolean(body.cache_control || body.tools?.some?.(tool => tool?.cache_control));
  const pending = Array.isArray(body.input) ? [...body.input] : [body.input];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    if (item.cache_control || item.prompt_cache_breakpoint) cacheBreakpoint = true;
    if (item.type === 'input_image') {
      modalities.add('image');
      images++;
    }
    if (item.type === 'input_file') modalities.add('file');
    if (item.type === 'input_audio') modalities.add('audio');
    if (Array.isArray(item.content)) pending.push(...item.content);
  }
  const formatType = body.text?.format?.type ?? body.response_format?.type;
  const structuredOutputs = Boolean(formatType && formatType !== 'text');
  const requiredToolChoice = body.tool_choice === 'required';
  return {
    modalities, images, cacheBreakpoint,
    tools: body.tools?.some?.(tool => tool?.type === 'function'),
    structuredOutputs,
    requiredToolChoice,
  };
}

export function endpointCapabilities(endpoint) {
  const parameters = endpoint.supported_parameters;
  const tools = !Array.isArray(parameters) || parameters.includes('tools');
  const structuredOutputs = !Array.isArray(parameters)
    || parameters.includes('structured_outputs')
    || parameters.includes('response_format');
  const requiredToolChoice = endpoint.supports_tool_choice?.required !== false;
  return { tools, structuredOutputs, requiredToolChoice };
}

function servesRequest(endpoint, body, requirements, options) {
  const advertisedInputs = endpoint.input_modalities ?? endpoint.architecture?.input_modalities;
  if (Array.isArray(advertisedInputs)
    && [...requirements.modalities].some(modality => !advertisedInputs.includes(modality))) return false;

  const minContext = options.minContextLength ?? DEFAULT_MIN_CONTEXT_LENGTH;
  if (minContext > 0 && endpoint.context_length > 0 && endpoint.context_length < minContext) {
    return false;
  }

  const caps = endpointCapabilities(endpoint);
  const parameters = endpoint.supported_parameters;
  if (requirements.tools && !caps.tools) return false;
  if (requirements.structuredOutputs && !caps.structuredOutputs) return false;
  if (requirements.requiredToolChoice && !caps.requiredToolChoice) return false;

  const capMode = options.capabilities ?? 'request';
  if (capMode === 'standard' || capMode === 'full') {
    if (!caps.tools) return false;
    if (Array.isArray(parameters) && !parameters.includes('structured_outputs')) return false;
  }
  if (capMode === 'full' && !caps.requiredToolChoice) return false;

  if (options.excludeModerated && endpoint.telemetry?.moderationRequired) return false;
  if (options.excludeProvisional && endpoint.telemetry?.isProvisional) return false;
  if (options.excludeDeranked !== false && endpoint.telemetry?.isDeranked) return false;

  if (endpoint.max_completion_tokens > 0 && body.max_output_tokens > endpoint.max_completion_tokens) {
    return false;
  }
  const requested = body.service_tier;
  const tier = endpoint.service_tier;
  if (requested === 'default') return !tier || ['default', 'standard'].includes(tier);
  if (requested === 'flex') return tier === 'flex';
  if (requested === 'fast' || requested === 'priority') return tier === 'priority';
  if (requested === 'ultrafast') return tier === 'ultrafast';
  if (options.excludeFlex && tier === 'flex') return false;
  return true;
}

function withinRequestedBudget(rates, budget) {
  for (const key of ['prompt', 'completion', 'image', 'request']) {
    const limit = rate(budget?.[key]);
    const unit = ['prompt', 'completion'].includes(key) ? PER_MILLION : 1;
    if (limit !== undefined && (rates[key] ?? 0) * unit > limit + 1e-12) return false;
  }
  return true;
}

function withinCacheCeiling(endpoint, priced, endpoints, usage, now, ceiling) {
  if (ceiling === undefined) return true;
  const checks = [priced.highestCacheRead];
  // A flex endpoint can actually serve and bill at the corresponding standard tier.
  if (endpoint.service_tier === 'flex') {
    const standardTag = endpoint.tag.replace(/\/flex$/, '');
    const siblings = endpoints.filter(candidate => candidate.tag === standardTag
      && (!candidate.service_tier || ['default', 'standard'].includes(candidate.service_tier)));
    if (!siblings.length) return false;
    for (const sibling of siblings) checks.push(quoteEndpoint(sibling, usage, now)?.highestCacheRead);
  }
  return checks.every(value => value !== undefined && value * PER_MILLION <= ceiling + 1e-12);
}

function endpointUptime(endpoint) {
  if (typeof endpoint.uptime_last_1d === 'number' && Number.isFinite(endpoint.uptime_last_1d)) {
    return endpoint.uptime_last_1d;
  }
  if (typeof endpoint.uptime_last_30m === 'number' && Number.isFinite(endpoint.uptime_last_30m)) {
    return endpoint.uptime_last_30m;
  }
  return null;
}

function endpointThroughput(endpoint) {
  const apiP50 = endpoint.throughput_last_30m?.p50;
  if (typeof apiP50 === 'number' && Number.isFinite(apiP50)) return apiP50;
  const pageP50 = endpoint.telemetry?.p50Throughput;
  if (typeof pageP50 === 'number' && Number.isFinite(pageP50)) return pageP50;
  return null;
}

function effectiveQuote(endpoint, endpoints, usage, now, shedFlexTags) {
  if (endpoint.service_tier === 'flex' && shedFlexTags?.has(endpoint.tag)) {
    const standardTag = endpoint.tag.replace(/\/flex$/, '');
    const siblings = endpoints.filter(candidate => candidate.tag === standardTag
      && (!candidate.service_tier || ['default', 'standard'].includes(candidate.service_tier)));
    if (!siblings.length) return null;
    const quotes = siblings.map(sibling => quoteEndpoint(sibling, usage, now)).filter(Boolean);
    if (!quotes.length) return null;
    return quotes.reduce((highest, current) => (
      current.rates.prompt > highest.rates.prompt ? current : highest
    ));
  }
  return quoteEndpoint(endpoint, usage, now);
}

export function rankEndpoints({ endpoints, body, history, session, continuation, options = {}, now = new Date() }) {
  const samples = usageSamples(history, body, options);
  const samplesByEndpoint = Map.groupBy(history, sample => sample.endpoint);
  const requirements = inputRequirements(body);
  const provider = body.provider ?? {};
  const excluded = [...(provider.ignore ?? []), ...(options.ignore ?? [])];
  const modelKey = typeof body?.model === 'string' ? body.model.replace(/(?::(?:floor|nitro|exacto))+$/, '') : null;
  const scopedOnly = modelKey && options.onlyByModel?.[modelKey]?.length ? options.onlyByModel[modelKey] : null;
  const allowed = provider.only?.length ? provider.only : (scopedOnly ?? options.only ?? []);
  const fixedOrder = provider.allow_fallbacks === false ? provider.order ?? [] : [];
  const shedFlexTags = options.shedFlexTags instanceof Set ? options.shedFlexTags
    : (Array.isArray(options.shedFlexTags) ? new Set(options.shedFlexTags) : null);
  const previous = continuation ?? session;
  const active = previous && now.getTime() - previous.recordedAt < SESSION_AFFINITY_MS;
  const candidates = [];

  const available = [];
  for (const endpoint of endpoints) {
    if (endpoint.status != null && endpoint.status !== 0) continue;
    const quantization = effectiveQuantization(endpoint, provider, options);
    if (!quantization) continue;
    available.push({ endpoint, quantization });
  }

  const groups = Map.groupBy(available, item => `${item.endpoint.tag}/${item.quantization}`);
  for (const variants of groups.values()) {
    const { endpoint: first, quantization } = variants[0];
    const tag = first.tag;
    if (!tag || excluded.some(rule => providerMatches(rule, tag))) continue;
    if (allowed.length && !allowed.some(rule => providerMatches(rule, tag))) continue;
    if (fixedOrder.length && !fixedOrder.some(rule => providerMatches(rule, tag))) continue;
    if (continuation && continuation.endpoint !== tag) continue;

    const sameEndpoint = previous?.endpoint === tag;
    const cold = previous && !(active && sameEndpoint);
    const reusableWrites = active && sameEndpoint && previous.cached === 0 ? previous.writes : 0;
    const ownSamples = samplesByEndpoint.get(tag) ?? (sameEndpoint ? [previous] : undefined);
    // Rows sharing both tag and precision cannot be pinned separately.
    const pricedVariants = variants.map(({ endpoint }) => {
      if (!servesRequest(endpoint, body, requirements, options)) return null;
      const canCache = endpoint.supports_implicit_caching !== false || requirements.cacheBreakpoint;
      const implicitWarmInput = active && sameEndpoint && previous.cached === 0 && previous.writes === 0
        && canCache && endpoint.supports_implicit_caching !== false
        ? previous.input : 0;
      const forecasts = providerForecasts(samples, tag, ownSamples, endpoint.telemetry, options, !history.length);
      const billable = [];
      let totalUsd = 0;
      let totalCacheRate = 0;
      let sampleRates = null;
      // A tariff can change at a prompt-length threshold. Price the individual
      // requests before averaging, so short and long prompts pay their own rates.
      for (const sample of forecasts) {
        const priced = effectiveQuote(endpoint, endpoints, sample, now, shedFlexTags);
        if (!priced || !withinRequestedBudget(priced.rates, provider.max_price)
          || !withinCacheCeiling(endpoint, priced, endpoints, sample, now, options.maxCacheRead)) return null;
        if (!sampleRates) sampleRates = priced.rates;
        const usage = billableCacheUsage(
          sample, canCache, cold, priced.rates.input_cache_write, reusableWrites, implicitWarmInput,
        );
        billable.push(usage);
        totalUsd += estimatedCost(priced.rates, usage, requirements.images);
        totalCacheRate += priced.rates.input_cache_read ?? priced.rates.prompt;
      }
      return {
        tag, quantization, tier: endpoint.service_tier ?? null, forecast: averageUsage(billable),
        cacheReadPerMillion: totalCacheRate / billable.length * PER_MILLION,
        estimatedUsd: totalUsd / billable.length,
        uptime1d: endpointUptime(endpoint),
        throughputP50: endpointThroughput(endpoint),
        contextLength: endpoint.context_length ?? null,
        capabilities: endpointCapabilities(endpoint),
        pricingPerMillion: {
          prompt: sampleRates.prompt * PER_MILLION,
          completion: sampleRates.completion * PER_MILLION,
          cacheRead: (sampleRates.input_cache_read ?? sampleRates.prompt) * PER_MILLION,
          cacheWrite: sampleRates.input_cache_write == null ? null : sampleRates.input_cache_write * PER_MILLION,
          hasOverrides: Array.isArray(endpoint.pricing?.overrides) && endpoint.pricing.overrides.length > 0,
        },
        telemetry: endpoint.telemetry ?? null,
      };
    });
    if (pricedVariants.some(candidate => candidate === null)) continue;
    candidates.push(pricedVariants.reduce((highest, candidate) => (
      candidate.estimatedUsd > highest.estimatedUsd ? candidate : highest
    )));
  }

  candidates.sort((a, b) => a.estimatedUsd - b.estimatedUsd
    || a.cacheReadPerMillion - b.cacheReadPerMillion
    || (b.uptime1d ?? 100) - (a.uptime1d ?? 100)
    || (b.throughputP50 ?? 0) - (a.throughputP50 ?? 0)
    || a.tag.localeCompare(b.tag));
  return candidates;
}

export function pinnedProvider(original, selectedTag, endpoints, quantization) {
  const siblings = endpoints.map(endpoint => endpoint.tag).filter(
    tag => tag && tag !== selectedTag && providerMatches(selectedTag, tag),
  );
  let formats;
  if (quantization === 'unknown') {
    formats = original?.quantizations == null || original.quantizations.includes('unknown')
      ? ['unknown'] : [];
  } else {
    formats = allowedQuantizations(original).filter(format => quantization === undefined || quantization === format);
  }
  if (!formats.length) throw new RoutingError('No permitted endpoint quantization matches this request.');
  const selection = {
    ...original,
    only: [selectedTag],
    order: [selectedTag],
    quantizations: formats,
    ignore: [...new Set([...(original?.ignore ?? []), ...siblings])],
    allow_fallbacks: false,
  };
  delete selection.sort;
  return selection;
}
