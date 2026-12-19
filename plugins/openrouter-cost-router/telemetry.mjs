const WEB_BASE = 'https://openrouter.ai/';

function parseJsonAt(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

function findEnclosingObjects(text, needle) {
  const results = [];
  let pos = 0;
  while ((pos = text.indexOf(needle, pos)) !== -1) {
    let start = pos;
    let depth = 0;
    while (start > 0) {
      start--;
      if (text[start] === '}') depth++;
      else if (text[start] === '{') {
        if (depth === 0) break;
        depth--;
      }
    }
    const obj = parseJsonAt(text, start);
    if (obj && typeof obj === 'object') results.push(obj);
    pos += needle.length;
  }
  return results;
}

function extractRscPayload(html) {
  const chunks = [];
  const pattern = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    try { chunks.push(JSON.parse(`"${match[1]}"`)); }
    catch { /* Skip malformed RSC chunk. */ }
  }
  return chunks.join('');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parsePageTelemetry(html) {
  if (typeof html !== 'string' || !html) return null;
  const payload = extractRscPayload(html);
  if (!payload) return null;

  let endpoints = [];
  let pos = 0;
  while ((pos = payload.indexOf('"endpoints":[', pos)) !== -1) {
    const arr = parseJsonAt(payload, pos + '"endpoints":'.length);
    if (Array.isArray(arr) && arr.length > endpoints.length) endpoints = arr;
    pos += 13;
  }

  const statsById = new Map();
  for (const obj of findEnclosingObjects(payload, '"p50_latency":')) {
    if (typeof obj.endpoint_id === 'string') statsById.set(obj.endpoint_id, obj);
  }

  const zdrById = new Map();
  for (const obj of findEnclosingObjects(payload, '"is_zdr":')) {
    if (typeof obj.id === 'string') zdrById.set(obj.id, obj);
  }

  const summaryById = new Map();
  const [pricingStats] = findEnclosingObjects(payload, '"weightedCacheHitRate":');
  if (Array.isArray(pricingStats?.providerSummaries)) {
    for (const summary of pricingStats.providerSummaries) {
      if (typeof summary?.endpointId === 'string') summaryById.set(summary.endpointId, summary);
    }
  }

  const byTag = new Map();
  for (const item of endpoints) {
    if (!item || typeof item !== 'object') continue;
    const tag = item.provider_slug || item.provider_permaslug;
    if (typeof tag !== 'string' || !tag) continue;
    const extra = zdrById.get(item.id) ?? {};
    const stats = extra.stats ?? statsById.get(item.id) ?? {};
    const summary = summaryById.get(item.id) ?? {};
    const hitRate = finiteNumber(summary.cacheHitRate);
    byTag.set(tag, {
      tag,
      cacheHitRate: hitRate != null && hitRate >= 0 && hitRate <= 1 ? hitRate : null,
      effectiveInputPrice: finiteNumber(summary.effectiveInputPrice),
      effectiveOutputPrice: finiteNumber(summary.effectiveOutputPrice),
      totalTokens: finiteNumber(summary.totalTokens),
      moderationRequired: Boolean(item.moderation_required),
      isProvisional: Boolean(item.is_provisional),
      isDeranked: Boolean(item.is_deranked),
      canAbort: item.can_abort !== false,
      isZdr: Boolean(extra.is_zdr),
      p50LatencyMs: finiteNumber(stats.p50_latency),
      p95LatencyMs: finiteNumber(stats.p95_latency),
      p50Throughput: finiteNumber(stats.p50_throughput),
      p95Throughput: finiteNumber(stats.p95_throughput),
    });
  }

  if (!byTag.size && !pricingStats) return null;
  return {
    weightedCacheHitRate: finiteNumber(pricingStats?.weightedCacheHitRate),
    weightedInputPrice: finiteNumber(pricingStats?.weightedInputPrice),
    weightedOutputPrice: finiteNumber(pricingStats?.weightedOutputPrice),
    byTag,
  };
}

export async function fetchPageTelemetry(model, { fetcher = fetch, timeoutMs = 8_000 } = {}) {
  try {
    const path = model.split('/').map(encodeURIComponent).join('/');
    const response = await fetcher(new URL(path, WEB_BASE), {
      headers: { accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const html = await response.text();
    return parsePageTelemetry(html);
  } catch {
    return null;
  }
}

export function attachTelemetry(endpoints, telemetry) {
  if (!telemetry?.byTag?.size) return endpoints;
  return endpoints.map(endpoint => {
    const extra = telemetry.byTag.get(endpoint.tag);
    return extra ? { ...endpoint, telemetry: extra } : endpoint;
  });
}
