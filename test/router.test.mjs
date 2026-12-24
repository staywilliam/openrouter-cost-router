import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DEFAULT_MODEL } from '../plugins/openrouter-cost-router/cli.mjs';
import { createGateway, httpServer } from '../plugins/openrouter-cost-router/gateway.mjs';
import { openHistory } from '../plugins/openrouter-cost-router/history.mjs';
import { pinnedProvider, rankEndpoints, responseUsage } from '../plugins/openrouter-cost-router/routing.mjs';
import { attachTelemetry, parsePageTelemetry } from '../plugins/openrouter-cost-router/telemetry.mjs';
import { renderDashboard, runPrelaunchUi } from '../plugins/openrouter-cost-router/ui.mjs';

const MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const KEY = 'openrouter-mock-api-key';
const BASE = 'http://127.0.0.1';
const AT = Date.UTC(2026, 10, 26, 9, 0);

function endpoint(tag, prompt, completion, cached, extra = {}) {
  return { tag, quantization: 'fp8', supported_parameters: ['tools'], pricing: {
    prompt: String(prompt / 1e6), completion: String(completion / 1e6),
    ...(cached === undefined ? {} : { input_cache_read: String(cached / 1e6) }),
  }, ...extra };
}

function local(path, body) {
  return new Request(BASE + path, {
    method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${KEY}` },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function usage(id, tier = 'default') {
  return { id, model: MODEL, status: 'completed', service_tier: tier,
    usage: { input_tokens: 100000, output_tokens: 100,
      input_tokens_details: { cached_tokens: 99000, cache_write_tokens: 500 },
      output_tokens_details: { reasoning_tokens: 15 } } };
}

const simple = [endpoint('tenstorrent', 0.03, 0.20, 0.001), endpoint('sail-research', 0.04, 0.10, 0.007)];

test('after a pause, another endpoint must rebuild the prefix even if its reads are cheaper', () => {
  const session = { endpoint: 'current', recordedAt: AT, input: 1000, cached: 800, writes: 50, output: 10, reasoning: 0 };
  const other = endpoint('other', 1, 1, 0.01);
  other.pricing.overrides = [{ min_prompt_tokens: 500, input_cache_write: '0.000002' }];
  const endpoints = [endpoint('current', 1, 1, 0.1), other];
  const rank = minutes => rankEndpoints({ endpoints, body: {}, history: [session], session, now: new Date(AT + minutes * 60_000) });
  const [stay, change] = rank(6);
  assert.equal(stay.tag, 'current');
  assert.equal(stay.forecast.cached, 800);
  assert.equal(change.forecast.cached, 0);
  assert.equal(change.forecast.writes, 850);
  assert.ok(Math.abs(change.estimatedUsd * 1e6 - 1860) < 1e-8);
  // Once the 60-minute session affinity window expires, all endpoints re-compete
  // on steady-state cached cost instead of collapsing to 0% cache.
  const expired = rank(60);
  assert.equal(expired[0].tag, 'other');
  assert.ok(expired.every(candidate => candidate.forecast.cached === 800));
});

test('a write-only first turn can warm the original endpoint for a continuation', () => {
  const continuation = { endpoint: 'same', recordedAt: AT, input: 1000, cached: 0, writes: 800, output: 10, reasoning: 0 };
  const same = endpoint('same', 1, 1, 0.1);
  same.pricing.input_cache_write = '0.000002';
  const config = { endpoints: [same], body: {}, history: [continuation], continuation };
  const [next] = rankEndpoints({ ...config, now: new Date(AT + 1000) });
  assert.equal(next.forecast.cached, 800);
  assert.equal(next.forecast.writes, 0);
  assert.ok(Math.abs(next.estimatedUsd * 1e6 - 290) < 1e-8);
  const [expired] = rankEndpoints({ ...config, now: new Date(AT + 61 * 60_000) });
  assert.equal(expired.forecast.cached, 0);
  assert.equal(expired.forecast.writes, 800);
});

test('cold-start cost ties prefer cheaper cache reads while a higher total still ranks last', async t => {
  const endpoints = [endpoint('alpha', 0.05, 0.30, 0.003), endpoint('bravo', 0.05, 0.30, 0.002),
    endpoint('cheapest-cache', 0.075, 0.30, 0.0015)];
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const gateway = createGateway({ apiKey: KEY, history, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints } });
    assert.deepEqual(JSON.parse(init.body).provider.only, ['bravo']);
    return Response.json(usage('gen-tie'));
  } });
  assert.equal((await gateway(local('/v1/responses', { model: MODEL, input: 'hello' }))).status, 200);
  const { lastDecision } = await (await gateway(local('/status'))).json();
  const [first, second, third] = lastDecision.lowestEstimates;
  assert.equal(lastDecision.samples, 0);
  assert.equal(first.estimatedUsd, second.estimatedUsd);
  assert.ok(second.estimatedUsd < third.estimatedUsd);
  assert.deepEqual([first.endpoint, second.endpoint, third.endpoint], ['bravo', 'alpha', 'cheapest-cache']);
});

test('recent input, output, cache hits and cache writes can each change the cheapest endpoint', () => {
  const endpoints = [
    endpoint('input', 0.25, 4, 4), endpoint('output', 4, 0.5, 4),
    endpoint('read', 4, 4, 0.125), endpoint('write', 4, 4, 4),
  ];
  for (const row of endpoints) row.pricing.input_cache_write = row.tag === 'write' ? '0.00000075' : '0.000004';
  const cases = [
    { input: 1000, output: 10, cached: 0, writes: 0, tag: 'input', microUsd: 290 },
    { input: 100, output: 1000, cached: 0, writes: 0, tag: 'output', microUsd: 900 },
    { input: 1000, output: 10, cached: 950, writes: 0, tag: 'read', microUsd: 358.75 },
    { input: 1000, output: 10, cached: 0, writes: 950, tag: 'write', microUsd: 952.5 },
  ];
  for (const { tag, microUsd, ...sample } of cases) {
    const [winner] = rankEndpoints({ endpoints, body: { model: MODEL }, history: [{ ...sample, reasoning: 0 }] });
    assert.equal(winner.tag, tag);
    assert.ok(Math.abs(winner.estimatedUsd * 1e6 - microUsd) < 1e-8);
  }
});

test('usage merges partial cache details per field and honors an explicit zero', () => {
  const counts = { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 60 },
    prompt_tokens_details: { cached_tokens: 12, cache_write_tokens: 35 } };
  assert.deepEqual(responseUsage({ usage: counts }), { input: 100, output: 10, cached: 60, writes: 35, reasoning: 0 });
  counts.input_tokens_details.cache_write_tokens = 0;
  assert.equal(responseUsage({ usage: counts }).writes, 0);
});

test('an explicit-only endpoint can use the historical cache rate when the request contains a breakpoint', () => {
  const endpoints = [endpoint('implicit', 1, 1, 0.4),
    endpoint('explicit-only', 2, 1, 0.01, { supports_implicit_caching: false })];
  const history = [{ input: 1000, output: 10, cached: 950, writes: 10, reasoning: 0 }];
  const rank = body => rankEndpoints({ endpoints, body, history });
  const [implicit, plain] = rank({ input: 'plain text', prompt_cache_key: 'session' });
  assert.equal(implicit.tag, 'implicit');
  assert.equal(plain.forecast.cached, 0);
  assert.equal(plain.forecast.writes, 0);
  const content = [{ type: 'input_text', text: 'prefix', cache_control: { type: 'ephemeral' } }];
  const [marked] = rank({ input: [{ role: 'user', content }] });
  assert.equal(marked.tag, 'explicit-only');
  assert.equal(marked.forecast.cached, 950);
});

test('mixed lengths are billed in their own price tiers and each sample respects the current output cap', () => {
  const tiered = endpoint('tiered', 1, 1, 0.1);
  tiered.pricing.overrides = [{ min_prompt_tokens: 1000, prompt: '0.000009' }];
  const flat = endpoint('flat', 3, 1, 0.1);
  const history = [
    { endpoint: 'tiered', input: 500, output: 10, cached: 500, writes: 0, reasoning: 5 },
    { endpoint: 'tiered', input: 1500, output: 90, cached: 0, writes: 0, reasoning: 70 },
  ];
  const ranked = rankEndpoints({ endpoints: [tiered, flat], history, body: { max_output_tokens: 50 } });
  assert.deepEqual(ranked.map(row => row.tag), ['flat', 'tiered']);
  for (const [i, expected] of [2305, 6805].entries()) {
    assert.ok(Math.abs(ranked[i].estimatedUsd * 1e6 - expected) < 1e-8);
    assert.equal(ranked[i].forecast.output, 30);
    assert.equal(ranked[i].forecast.reasoning, 27.5);
  }
});

test('only normally listed variants with the requested tools compete on published, already discounted prices', () => {
  const discounted = endpoint('promo', 0.075, 0.225, 0.015);
  discounted.pricing.discount = 0.75;
  const endpoints = [discounted, endpoint('regular', 0.05, 0.15), endpoint('regular', 8, 8, 8, { status: -5 }),
    endpoint('down', 0, 0, 0, { status: -5 }), endpoint('degraded', 0, 0, 0, { status: -2 }),
    endpoint('no-tools', 0, 0, 0, { status: 0, supported_parameters: [] })];
  const body = { tools: [{ type: 'function', name: 'read' }] };
  const history = [{ input: 1000, output: 100, cached: 0, writes: 0, reasoning: 0 }];
  const ranked = rankEndpoints({ endpoints, body, history });
  assert.deepEqual(ranked.map(row => row.tag), ['regular', 'promo']);
  assert.ok(Math.abs(ranked[1].estimatedUsd * 1e6 - 97.5) < 1e-8);
});

test('a cold-start route learns cache usage from an intact SSE stream and compares the next session', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const calls = [];
  let quoteReads = 0;
  let streamBytes;
  const gateway = createGateway({ apiKey: KEY, history, clock: () => AT, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) {
      quoteReads++;
      return Response.json({ data: { endpoints: simple } });
    }
    const parsed = JSON.parse(init.body);
    calls.push(parsed);
    const event = JSON.stringify({ type: 'response.completed', response: usage(`gen-${calls.length}`) });
    streamBytes = `event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"测试"}\r\n\r\nevent: response.completed\ndata: ${event}\n\n`;
    const buffer = new TextEncoder().encode(streamBytes);
    return new Response(new ReadableStream({ start(controller) {
      for (let offset = 0; offset < buffer.length; offset += 17) controller.enqueue(buffer.slice(offset, offset + 17));
      controller.close();
    } }), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request' } });
  } });

  const request = { model: MODEL, input: 'hello', stream: true, prompt_cache_key: 'session-a',
    tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }], store: false };
  const first = await gateway(local('/v1/responses', request));
  assert.equal(first.headers.get('x-request-id'), 'fixture-request');
  assert.equal(await first.text(), streamBytes);
  assert.deepEqual(calls[0].provider.only, ['sail-research']);
  assert.equal(calls[0].provider.allow_fallbacks, false);
  assert.deepEqual(calls[0].tools, request.tools);
  assert.equal(calls[0].store, false);
  assert.equal(history.recent(MODEL, 40, AT)[0].cached, 99000);
  assert.equal(history.recent(MODEL, 40, AT)[0].writes, 500);

  const warm = await gateway(local('/v1/responses', request));
  await warm.text();
  assert.deepEqual(calls[1].provider.only, ['sail-research']);
  const another = await gateway(local('/v1/responses', { ...request, prompt_cache_key: 'session-b' }));
  await another.text();
  assert.deepEqual(calls[2].provider.only, ['tenstorrent']);
  assert.equal(quoteReads, 1);
  const status = await (await gateway(local('/status'))).json();
  assert.equal(status.lastDecision.actualTokens.reasoning, 15);
  assert.equal(status.lastDecision.samples, 2);
});

test('cache cap considers quoted length tiers and the default price of a Flex endpoint', () => {
  const longTier = endpoint('tiered', 0.01, 0.01, 0.0005);
  longTier.pricing.overrides = [{ min_prompt_tokens: 1000000, input_cache_read: '0.000000002' }];
  const endpoints = [...simple, longTier, endpoint('missing-cache', 0.001, 0.001),
    endpoint('flex-company', 0.02, 0.02, 0.02),
    endpoint('flex-company/flex', 0.01, 0.01, 0.0005, { service_tier: 'flex' })];
  const ranked = rankEndpoints({ endpoints, body: { model: MODEL, input: 'test' }, history: [],
    options: { maxCacheRead: 0.001 }, now: new Date(AT) });
  assert.deepEqual(ranked.map(row => row.tag), ['tenstorrent']);
});

test('ranking uses current discounts and time-window overrides and preserves a budget and provider exclusions', () => {
  const standard = endpoint('regular', 0.10, 0.10, 0.01);
  const timed = endpoint('timed', 1, 1, 0.01, { discount: 0.5 });
  timed.pricing.overrides = [{ utc_start: 800, utc_end: 1000, prompt: '0.00000008', completion: '0.00000008' }];
  const endpoints = [standard, timed, endpoint('wafer', 0.001, 0.001, 0.0001)];
  const body = { model: MODEL, input: 'abc', provider: { ignore: ['wafer'], max_price: { prompt: 0.1 } } };
  const evaluate = now => rankEndpoints({ endpoints, body, history: [], now }).map(row => row.tag);
  assert.deepEqual(evaluate(new Date(AT)), ['timed', 'regular']);
  assert.deepEqual(evaluate(new Date(AT + 3 * 60 * 60 * 1000)), ['regular']);
});

test('pinning a base tag excludes its catalog siblings and retains request policies', () => {
  const endpoints = ['a', 'a/us', 'a/flex', 'b'].map(tag => ({ tag }));
  assert.deepEqual(pinnedProvider({ ignore: ['wafer'], zdr: true, sort: 'price' }, 'a', endpoints, 'fp16'), {
    only: ['a'], order: ['a'], ignore: ['wafer', 'a/us', 'a/flex'], quantizations: ['fp16'], zdr: true, allow_fallbacks: false,
  });
});

test('requests and retries pin the cheapest allowed precision even when tags are shared', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const endpoints = ['fp4', 'mxfp4', 'nvfp4', 'int4', 'unknown', null, undefined, 'unrecognized']
    .map(quantization => endpoint('shared', 0, 0, 0, { quantization }));
  endpoints.push(endpoint('shared', 0.1, 0.1), endpoint('shared', 0.2, 0.2, 0, { quantization: 'fp16' }));
  const attempts = [];
  const gateway = createGateway({ apiKey: KEY, history, options: { fallbackRatio: 3 }, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints } });
    const { provider } = JSON.parse(init.body);
    assert.deepEqual(provider.only, ['shared']);
    assert.equal(provider.allow_fallbacks, false);
    attempts.push(provider.quantizations);
    if (attempts.length === 1) return Response.json({}, { status: 429 });
    return Response.json(usage('gen-' + attempts.length));
  } });
  const request = { model: MODEL, input: 'hi' };
  assert.equal((await gateway(local('/v1/responses', request))).status, 200);
  assert.deepEqual(attempts, [['fp8'], ['fp16']]);
  const status = await (await gateway(local('/status'))).json();
  assert.equal(status.lastDecision.quantization, 'fp16');
  assert.equal(status.lastDecision.pricedEndpoints, 2);
  const onlyFp16 = { ...request, provider: { quantizations: ['fp16', 'fp4'] } };
  assert.equal((await gateway(local('/v1/responses', onlyFp16))).status, 200);
  assert.deepEqual(attempts[2], ['fp16']);
  const onlyFp4 = { ...request, provider: { quantizations: ['fp4', 'unknown'] } };
  assert.equal((await gateway(local('/v1/responses', onlyFp4))).status, 422);
  assert.equal(attempts.length, 3);
});

test('an old continuation pinned to a four-bit endpoint is rejected before inference', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  history.record({ model: MODEL, endpoint: 'old', response: 'gen-prev', recordedAt: AT, usage: responseUsage(usage('gen-prev')) });
  const endpoints = [endpoint('old', 0, 0, 0, { quantization: 'nvfp4' }), endpoint('new', 1, 1)];
  const gateway = createGateway({ apiKey: KEY, history, clock: () => AT, fetcher: async url => {
    assert.ok(url.pathname.endsWith('/endpoints'));
    return Response.json({ data: { endpoints } });
  } });
  const result = await gateway(local('/v1/responses', { model: MODEL, input: 'next', previous_response_id: 'gen-prev' }));
  assert.equal(result.status, 422);
  assert.match((await result.json()).error.message, /quantization/);
});

test('fallbacks are limited by the configured estimate ratio', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const endpoints = [endpoint('first', 0.01, 0.10), endpoint('second', 0.011, 0.11), endpoint('expensive', 1, 1)];
  const unavailableMessage = 'No allowed providers are available for the selected model. '
    + `Providers serving ${MODEL}: second, but your request's provider.only preference permits only: first.`;
  const attempts = [];
  const fetcher = async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints } });
    const selected = JSON.parse(init.body).provider.only[0];
    attempts.push(selected);
    if (selected === 'first') return Response.json({ error: { message: unavailableMessage } }, { status: 404 });
    return Response.json(usage('gen-fallback'));
  };

  const request = { model: MODEL, input: 'hi' };
  const strict = createGateway({ apiKey: KEY, history, fetcher, clock: () => AT });
  const failed = await strict(local('/v1/responses', request));
  assert.equal(failed.status, 404);
  assert.deepEqual(attempts, ['first']);
  const tolerant = createGateway({ apiKey: KEY, history, fetcher, clock: () => AT, options: { fallbackRatio: 1.2 } });
  assert.equal((await tolerant(local('/v1/responses', request))).status, 200);
  assert.deepEqual(attempts, ['first', 'first', 'second']);
});

test('no cache-price match returns a local error without an inference request', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const upstream = [];
  const gateway = createGateway({ apiKey: KEY, history, options: { maxCacheRead: 0.0005 }, fetcher: async url => {
    upstream.push(url.pathname);
    return Response.json({ data: { endpoints: simple } });
  } });
  const response = await gateway(local('/v1/responses', { model: MODEL, input: 'hi' }));
  assert.equal(response.status, 422);
  assert.deepEqual(upstream, [`/api/v1/models/${MODEL}/endpoints`]);
});

test('a :floor model uses base-model prices and pins a known Responses continuation', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  history.record({ model: MODEL, endpoint: 'sail-research', response: 'gen-prev',
    recordedAt: AT, usage: responseUsage(usage('gen-prev')) });
  const gateway = createGateway({ apiKey: KEY, history, clock: () => AT, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) {
      assert.equal(url.pathname, `/api/v1/models/${MODEL}/endpoints`);
      return Response.json({ data: { endpoints: simple } });
    }
    const body = JSON.parse(init.body);
    assert.equal(body.model, `${MODEL}:floor`);
    assert.equal(body.previous_response_id, 'gen-prev');
    assert.deepEqual(body.provider.only, ['sail-research']);
    return Response.json(usage('gen-next'));
  } });
  const response = await gateway(local('/v1/responses', { model: `${MODEL}:floor`, input: 'next', previous_response_id: 'gen-prev' }));
  assert.equal(response.status, 200);
});

test('catalog keeps the Codex query parameter and masks the gateway from unauthenticated calls', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const catalog = { models: [{ slug: MODEL, display_name: 'DeepSeek V4.1 Flash' }] };
  let calls = 0;
  const gateway = createGateway({ apiKey: KEY, history, fetcher: async (url, init) => {
    calls++;
    assert.equal(url.href, 'https://openrouter.ai/api/v1/models?client_version=0.172.0');
    assert.equal(init.headers.get('authorization'), `Bearer ${KEY}`);
    return Response.json(catalog);
  } });
  const anonymous = await gateway(new Request(BASE + '/v1/models'));
  assert.equal(anonymous.status, 401);
  assert.equal(calls, 0);
  const response = await gateway(local('/v1/models?client_version=0.172.0'));
  assert.deepEqual(await response.json(), catalog);
});

test('recent history survives restart and deduplicates completed responses per API key', t => {
  const dir = mkdtempSync(join(tmpdir(), 'openrouter-router-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'usage.sqlite');
  const row = { model: MODEL, endpoint: 'tenstorrent', session: 'local-session',
    response: 'gen-1', recordedAt: Date.now(), usage: responseUsage(usage('gen-1')) };
  const history = openHistory(database, 'one');
  history.record(row);
  history.record(row);
  history.close();
  const reopened = openHistory(database, 'one');
  assert.equal(reopened.recent(MODEL, 40, Date.now()).length, 1);
  assert.equal(reopened.session(MODEL, 'local-session').endpoint, 'tenstorrent');
  assert.equal(reopened.response(MODEL, 'gen-1').output, 100);
  reopened.close();
  const second = openHistory(database, 'two');
  assert.deepEqual(second.recent(MODEL, 40, Date.now()), []);
  second.close();
});

test('real HTTP loopback delivers SSE data before the completed response',
  { skip: !process.env.OPENROUTER_TEST_LOOPBACK, timeout: 5000 }, async t => {
  const history = openHistory(':memory:', 'fixture');
  const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"test"}\n\n';
  const completion = 'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: usage('gen-loopback') }) + '\n\n';
  const encoder = new TextEncoder();
  let finish;
  const gateway = createGateway({ apiKey: KEY, history, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints: simple } });
    assert.deepEqual(JSON.parse(init.body).provider.only, ['sail-research']);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(delta));
      finish = () => { controller.enqueue(encoder.encode(completion)); controller.close(); };
    } }), { headers: { 'content-type': 'text/event-stream' } });
  } });
  const server = httpServer(gateway);
  t.after(() => { server.close(); server.closeAllConnections(); history.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = await fetch(`${BASE}:${server.address().port}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: 'hello', stream: true }),
  });
  assert.equal(response.status, 200);
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let received = '';
  while (received.length < delta.length) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    received += decoder.decode(value, { stream: true });
  }
  assert.equal(received, delta);
  finish();
  for (let result = await reader.read(); !result.done; result = await reader.read()) {
    received += decoder.decode(result.value, { stream: true });
  }
  assert.equal(received + decoder.decode(), delta + completion);
});

test('default launcher model points to DeepSeek V4.1 Flash 1214', () => {
  assert.equal(DEFAULT_MODEL, 'deepseek/deepseek-v4.1-flash-1214');
});

test('precision policy excludes fp6/int8 and untrusted unknown, but allows trusted big-company unknown', async t => {
  const endpoints = [
    endpoint('small-fp6', 0.01, 0.01, 0.001, { quantization: 'fp6' }),
    endpoint('small-int8', 0.01, 0.01, 0.001, { quantization: 'int8' }),
    endpoint('small-unknown', 0.01, 0.01, 0.001, { quantization: 'unknown' }),
    endpoint('cloudflare', 0.05, 0.20, 0.001, { quantization: 'unknown', context_length: 1_048_576 }),
    endpoint('meta', 0.06, 0.20, 0.002, { quantization: 'unknown', context_length: 1_048_576 }),
    endpoint('deepinfra/fp8', 0.09, 0.29, 0.003, { quantization: 'fp8', context_length: 1_048_576 }),
  ];
  const withTrusted = rankEndpoints({ endpoints, body: { model: MODEL, input: 'hi' }, history: [] });
  assert.deepEqual(withTrusted.map(r => r.tag), ['cloudflare', 'meta', 'deepinfra/fp8']);
  assert.equal(withTrusted[0].quantization, 'unknown');
  assert.deepEqual(pinnedProvider({}, 'cloudflare', endpoints, 'unknown').quantizations, ['unknown']);

  const strictOnly = rankEndpoints({
    endpoints, body: { model: MODEL, input: 'hi' }, history: [],
    options: { allowTrustedUnknown: false },
  });
  assert.deepEqual(strictOnly.map(r => r.tag), ['deepinfra/fp8']);

  // Gateway pins unknown cleanly for trusted big-company providers
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  let sentProvider;
  const gateway = createGateway({ apiKey: KEY, history, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints } });
    sentProvider = JSON.parse(init.body).provider;
    return Response.json(usage('gen-trusted'));
  } });
  assert.equal((await gateway(local('/v1/responses', { model: MODEL, input: 'hello' }))).status, 200);
  assert.deepEqual(sentProvider.only, ['cloudflare']);
  assert.deepEqual(sentProvider.quantizations, ['unknown']);
});

test('context threshold defaults to 272_000 and capability modes filter incomplete endpoints', () => {
  const endpoints = [
    endpoint('short-ctx', 0.01, 0.01, 0.001, { context_length: 262_144, supported_parameters: ['tools', 'structured_outputs'] }),
    endpoint('tenstorrent/fp8', 0.05, 0.25, 0.002, {
      context_length: 1_048_576, supported_parameters: ['tools'], supports_tool_choice: { required: false },
    }),
    endpoint('no-req-tool', 0.06, 0.25, 0.002, {
      context_length: 272_000, supported_parameters: ['tools', 'structured_outputs'], supports_tool_choice: { required: false },
    }),
    endpoint('complete-ep', 0.08, 0.25, 0.002, {
      context_length: 1_048_576, supported_parameters: ['tools', 'structured_outputs'], supports_tool_choice: { required: true },
    }),
  ];
  const full = rankEndpoints({ endpoints, body: {}, history: [], options: { capabilities: 'full' } });
  assert.deepEqual(full.map(r => r.tag), ['complete-ep']);
  const standard = rankEndpoints({ endpoints, body: {}, history: [], options: { capabilities: 'standard' } });
  assert.deepEqual(standard.map(r => r.tag), ['no-req-tool', 'complete-ep']);
  const requestMode = rankEndpoints({
    endpoints,
    body: { text: { format: { type: 'json_schema' } }, tool_choice: 'required' },
    history: [],
    options: { capabilities: 'request' },
  });
  assert.deepEqual(requestMode.map(r => r.tag), ['complete-ep']);
});

test('sorting prefers cost, then cache read rate, then uptime, then throughput', () => {
  const endpoints = [
    endpoint('low-up-fast', 0.05, 0.20, 0.002, { uptime_last_1d: 98.0, throughput_last_30m: { p50: 300 } }),
    endpoint('high-up-slow', 0.05, 0.20, 0.002, { uptime_last_1d: 100.0, throughput_last_30m: { p50: 80 } }),
    endpoint('high-up-fast', 0.05, 0.20, 0.002, { uptime_last_1d: 100.0, throughput_last_30m: { p50: 150 } }),
    endpoint('cheaper-cache', 0.05, 0.20, 0.001, { uptime_last_1d: 95.0, throughput_last_30m: { p50: 40 } }),
  ];
  const ranked = rankEndpoints({ endpoints, body: { input: 'hello' }, history: [] });
  assert.deepEqual(ranked.map(r => r.tag), ['cheaper-cache', 'high-up-fast', 'high-up-slow', 'low-up-fast']);
});

test('implicit caching first turn warms the same endpoint while still allowing cheaper rebuild switch', () => {
  const session = { endpoint: 'current', recordedAt: AT, input: 100_000, cached: 0, writes: 0, output: 100, reasoning: 0 };
  const current = endpoint('current', 0.10, 0.30, 0.002);
  const slightlyCheaper = endpoint('slightly-cheaper', 0.09, 0.29, 0.002);
  const dramaticallyCheaper = endpoint('super-cheap', 0.001, 0.001, 0.0001);

  const stay = rankEndpoints({
    endpoints: [current, slightlyCheaper], body: {}, history: [session], session, now: new Date(AT + 60_000),
  });
  assert.equal(stay[0].tag, 'current');
  assert.equal(stay[0].forecast.cached, 100_000);

  const canSwitch = rankEndpoints({
    endpoints: [current, dramaticallyCheaper], body: {}, history: [session], session, now: new Date(AT + 60_000),
  });
  assert.equal(canSwitch[0].tag, 'super-cheap');
});

test('page telemetry parser extracts cacheHitRate and filters moderated/provisional endpoints with fallback', () => {
  const rscObj = JSON.stringify({
    endpoints: [
      { id: 'ep-1', provider_slug: 'cohere/fp8', moderation_required: true, is_provisional: false, is_deranked: false, can_abort: true },
      { id: 'ep-2', provider_slug: 'deepinfra/fp8', moderation_required: false, is_provisional: false, is_deranked: false, can_abort: true },
      { id: 'ep-3', provider_slug: 'siliconflow/fp8', moderation_required: false, is_provisional: true, is_deranked: false, can_abort: false },
    ],
    pricingStats: {
      weightedCacheHitRate: 0.94,
      weightedInputPrice: 0.01,
      weightedOutputPrice: 0.30,
      providerSummaries: [
        { endpointId: 'ep-1', cacheHitRate: 0.85, effectiveInputPrice: 0.009, effectiveOutputPrice: 0.27, totalTokens: 1e11 },
        { endpointId: 'ep-2', cacheHitRate: 0.97, effectiveInputPrice: 0.005, effectiveOutputPrice: 0.29, totalTokens: 5e11 },
        { endpointId: 'ep-3', cacheHitRate: 0.92, effectiveInputPrice: 0.014, effectiveOutputPrice: 0.60, totalTokens: 1e9 },
      ],
    },
  });
  const html = `<script>self.__next_f.push([1,${JSON.stringify(rscObj)}])</script>`;
  const telemetry = parsePageTelemetry(html);
  assert.equal(telemetry.byTag.size, 3);
  assert.equal(telemetry.byTag.get('cohere/fp8').moderationRequired, true);
  assert.equal(telemetry.byTag.get('deepinfra/fp8').cacheHitRate, 0.97);
  assert.equal(parsePageTelemetry('<html>broken</html>'), null);

  const raw = [
    endpoint('cohere/fp8', 0.045, 0.27, 0.0025),
    endpoint('deepinfra/fp8', 0.098, 0.294, 0.0029),
    endpoint('siliconflow/fp8', 0.075, 0.30, 0.0015),
  ];
  const enriched = attachTelemetry(raw, telemetry);
  const history = [{ endpoint: 'other', input: 100_000, cached: 95_000, writes: 0, output: 1_000, reasoning: 0 }];

  // With platform cache hit rate in auto mode and MOD/PROV filtering disabled:
  // deepinfra (97% hit) beats cohere (85% hit) despite higher list price!
  const rankedAuto = rankEndpoints({ endpoints: enriched, body: {}, history, options: { cacheMode: 'auto' } });
  assert.equal(rankedAuto[0].tag, 'deepinfra/fp8');

  // With excludeModerated + excludeProvisional enabled, only deepinfra survives
  const filtered = rankEndpoints({
    endpoints: enriched, body: {}, history,
    options: { excludeModerated: true, excludeProvisional: true },
  });
  assert.deepEqual(filtered.map(r => r.tag), ['deepinfra/fp8']);
});

test('pre-launch UI renders capability comparison and applies interactive toggles and endpoint pin', async () => {
  const endpoints = [
    endpoint('tenstorrent/fp8', 0.05, 0.25, 0.002, {
      context_length: 1_048_576, supported_parameters: ['tools'], supports_tool_choice: { required: false }, uptime_last_1d: 100,
    }),
    endpoint('deepinfra/fp8', 0.098, 0.294, 0.0029, {
      context_length: 1_048_576, supported_parameters: ['tools', 'structured_outputs'], supports_tool_choice: { required: true },
      uptime_last_1d: 100, telemetry: { cacheHitRate: 0.962, moderationRequired: false, isProvisional: false },
    }),
  ];
  const preview = renderDashboard({
    model: MODEL, endpoints, telemetryLoaded: true, history: [],
    options: { capabilities: 'full', minContextLength: 272_000 },
  });
  assert.match(preview.text, /不同能力档位的最便宜端点对比/);
  assert.match(preview.text, /tenstorrent\/fp8/);
  assert.match(preview.text, /deepinfra\/fp8/);
  assert.match(preview.text, /96\.2%/);

  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', chunk => { written += chunk.toString(); });
  // Toggle capabilities full -> standard -> request, pin #1 (tenstorrent/fp8), then press Enter to launch
  input.end('a\na\n1\n\n');
  const result = await runPrelaunchUi({
    model: MODEL, endpoints, telemetryLoaded: true, history: [],
    initialOptions: { capabilities: 'full', minContextLength: 272_000 },
    input, output,
  });
  assert.equal(result.cancelled, false);
  assert.equal(result.options.capabilities, 'request');
  assert.deepEqual(result.options.only, []);
  assert.deepEqual(result.options.onlyByModel, { [MODEL]: ['tenstorrent/fp8'] });
  assert.match(written, /已锁定端点: tenstorrent\/fp8/);

  // Scoped pin only applies to the previewed model, not when switching models in Codex
  const otherModel = rankEndpoints({
    endpoints: [endpoint('deepinfra/fp8', 0.09, 0.29, 0.003)],
    body: { model: 'xiaomi/mimo-v2.6-pro', input: 'hi' },
    history: [],
    options: result.options,
  });
  assert.deepEqual(otherModel.map(r => r.tag), ['deepinfra/fp8']);
});

test('cold start evaluates future cache hits with steady-state sample and a single cold turn does not flip the next session', () => {
  const endpoints = [
    endpoint('cloudflare', 0.075, 0.30, 0.0001, {
      quantization: 'unknown', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.96, moderationRequired: false, isProvisional: false },
    }),
    endpoint('expensive-cache', 0.020, 0.30, 0.015, {
      quantization: 'fp8', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.96, moderationRequired: false, isProvisional: false },
    }),
    endpoint('cheap-out-expensive-in', 0.120, 0.20, 0.0040, {
      quantization: 'fp8', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.94, moderationRequired: false, isProvisional: false },
    }),
    // Third-party inference cloud marked unknown is now excluded by mega-cloud-only whitelist
    endpoint('fireworks/spot/flex', 0.0375, 0.30, 0.0000, {
      quantization: 'unknown', context_length: 1_048_576,
    }),
  ];
  // Cold start (empty history, short "hi"): steady-state 100K/1K sample keeps cloudflare #1
  const cold = rankEndpoints({
    endpoints, body: { model: MODEL, input: 'hi' }, history: [],
    options: { coldStartCacheRate: 0.95, coldStartSample: { input: 100_000, output: 1_000, reasoning: 300 } },
  });
  assert.equal(cold[0].tag, 'cloudflare');
  assert.ok(!cold.some(c => c.tag === 'fireworks/spot/flex'));
  assert.ok(cold[0].forecast.cached > 90_000);

  // After 1 cold Turn-1 sample (51.8% hit), a second new session still keeps cloudflare
  const firstTurn = [{ endpoint: 'cloudflare', input: 8102, cached: 4196, writes: 0, output: 36, reasoning: 24 }];
  const nextSession = rankEndpoints({
    endpoints, body: { model: MODEL, input: 'summary' }, history: firstTurn,
    options: { coldStartCacheRate: 0.95, coldStartSample: { input: 100_000, output: 1_000, reasoning: 300 } },
  });
  assert.equal(nextSession[0].tag, 'cloudflare');
});

test('expired sessions (>60m) and cold Turn-1 samples do not fall back to expensive-cache providers', () => {
  const endpoints = [
    endpoint('particle-ai/us', 0.0575, 0.45, 0.00492, {
      quantization: 'fp8', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.948, moderationRequired: false, isProvisional: false },
    }),
    endpoint('morph/fp8', 0.069, 0.265, 0.0020, {
      quantization: 'fp8', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.953, moderationRequired: false, isProvisional: false },
    }),
    endpoint('stepfun/fp8', 0.075, 0.30, 0.0015, {
      quantization: 'fp8', context_length: 1_048_576,
      telemetry: { cacheHitRate: 0.966, moderationRequired: false, isProvisional: false },
    }),
  ];
  const oldSession = {
    endpoint: 'morph/fp8', recordedAt: AT, input: 11_553, cached: 0, writes: 0, output: 10, reasoning: 0,
  };
  // 17 hours later on the same session: must evaluate steady-state cached cost,
  // not 0%-cache raw input price (particle-ai/us), and must not penalize morph/fp8 for 1 cold turn.
  const ranked = rankEndpoints({
    endpoints,
    body: { model: MODEL, input: 'hi' },
    history: [oldSession],
    session: oldSession,
    options: { coldStartCacheRate: 0.95 },
    now: new Date(AT + 17 * 60 * 60_000),
  });
  assert.equal(ranked[0].tag, 'stepfun/fp8');
  assert.equal(ranked[1].tag, 'morph/fp8');
  assert.equal(ranked[2].tag, 'particle-ai/us');

  // Even if telemetry scrape fails completely, coldStartCacheRate (95%) keeps all endpoints
  // on the same steady-state footing instead of dropping back to 0% cache.
  const noTelemetry = endpoints.map(({ telemetry, ...rest }) => rest);
  const rankedFallback = rankEndpoints({
    endpoints: noTelemetry,
    body: { model: MODEL, input: 'hi' },
    history: [oldSession],
    session: oldSession,
    options: { coldStartCacheRate: 0.95 },
    now: new Date(AT + 17 * 60 * 60_000),
  });
  assert.notEqual(rankedFallback[0].tag, 'particle-ai/us');
  assert.ok(rankedFallback[0].forecast.cached > 10_000);
});

test('flex shedding triggers a 15-minute cooldown priced at the standard sibling tier and history.stats summarizes endpoints', async t => {
  const history = openHistory(':memory:', 'fixture');
  t.after(() => history.close());
  const endpoints = [
    endpoint('deepinfra/fp8/flex', 0.078, 0.235, 0.002, { service_tier: 'flex', context_length: 1_048_576 }),
    endpoint('deepinfra/fp8', 0.120, 0.360, 0.005, { context_length: 1_048_576 }),
    endpoint('stepfun/fp8', 0.090, 0.280, 0.0025, { context_length: 1_048_576 }),
  ];
  let now = AT;
  const picked = [];
  const gateway = createGateway({ apiKey: KEY, history, clock: () => now, fetcher: async (url, init) => {
    if (url.pathname.endsWith('/endpoints')) return Response.json({ data: { endpoints } });
    const tag = JSON.parse(init.body).provider.only[0];
    picked.push(tag);
    // First call to flex sheds to default tier!
    const tier = tag === 'deepinfra/fp8/flex' && picked.length === 1 ? 'default' : 'flex';
    return Response.json(usage(`gen-${picked.length}`, tier));
  } });

  assert.equal((await gateway(local('/v1/responses', { model: MODEL, input: 'turn 1', prompt_cache_key: 's1' }))).status, 200);
  assert.equal(picked[0], 'deepinfra/fp8/flex');
  const statusAfterShed = await (await gateway(local('/status'))).json();
  assert.equal(statusAfterShed.activeFlexCooldowns.length, 1);

  // New session within 15m prices deepinfra/fp8/flex as standard deepinfra/fp8, so stepfun/fp8 wins!
  now += 5 * 60_000;
  assert.equal((await gateway(local('/v1/responses', { model: MODEL, input: 'turn 2', prompt_cache_key: 's2' }))).status, 200);
  assert.equal(picked[1], 'stepfun/fp8');

  // After 15m cooldown expires, deepinfra/fp8/flex is eligible at flex pricing again
  now += 15 * 60_000;
  assert.equal((await gateway(local('/v1/responses', { model: MODEL, input: 'turn 3', prompt_cache_key: 's3' }))).status, 200);
  assert.equal(picked[2], 'deepinfra/fp8/flex');

  const stats = history.stats(MODEL, now);
  assert.equal(stats.length, 3);
  assert.ok(stats.every(row => row.requests === 1 && row.cacheHitRate > 0.9));
});
