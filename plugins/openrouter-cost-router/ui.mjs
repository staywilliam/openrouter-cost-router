import { createInterface } from 'node:readline/promises';
import { CAPABILITY_MODES, DEFAULT_MIN_CONTEXT_LENGTH, rankEndpoints } from './routing.mjs';

const REFERENCE_SAMPLE = {
  endpoint: '__reference__',
  input: 100_000,
  cached: 95_000,
  writes: 0,
  output: 1_000,
  reasoning: 300,
};

const CONTEXT_PRESETS = [272_000, 400_000, 1_000_000, 0];
const CACHE_MODES = ['auto', 'local', 'platform'];

const CAPABILITY_LABELS = {
  full: '完整能力 (tools+struct+req_tool)',
  standard: '工具+结构化 (tools+struct)',
  request: '宽松 (按请求校验)',
};

const CAPABILITY_SHORT = {
  full: '完整能力',
  standard: '工具+结构化',
  request: '按请求(宽松)',
};

const CACHE_MODE_LABELS = {
  auto: '稳态估价 (官网真实命中率，缺失时用默认缓存率)',
  local: '仅本地历史/基准',
  platform: '纯官网真实命中率',
};

function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += /[^\x00-\xff]/.test(ch) ? 2 : 1;
  return width;
}

function padEndDisplay(text, width) {
  const pad = width - displayWidth(text);
  return pad > 0 ? text + ' '.repeat(pad) : text;
}

function fmtContext(value) {
  if (!value || value <= 0) return '不限';
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(value % 1_048_576 === 0 ? 0 : 1)}M`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 2)}M`;
  return `${Math.round(value / 1_000)}K`;
}

function fmtTokens(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function fmtPerMillion(value, digits = 3) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  return value.toFixed(digits);
}

function fmtCostPer1kTurns(usd) {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return '-';
  return `$${(usd * 1_000).toFixed(2)}`;
}

function endpointFlags(candidate) {
  const tags = [];
  if (candidate.quantization === 'unknown') tags.push('大厂unknown');
  if (candidate.tier === 'flex') tags.push('Flex');
  else if (candidate.tier === 'priority' || candidate.tier === 'ultrafast') tags.push(candidate.tier);
  if (candidate.pricingPerMillion?.hasOverrides) tags.push('分时');
  if (!candidate.capabilities?.structuredOutputs) tags.push('无struct');
  if (!candidate.capabilities?.requiredToolChoice) tags.push('无req_tool');
  if (candidate.telemetry?.moderationRequired) tags.push('审核MOD');
  if (candidate.telemetry?.isProvisional) tags.push('临时PROV');
  return tags.length ? tags.join(',') : '-';
}

function averageHistory(history) {
  if (!history.length) return null;
  const totals = { input: 0, cached: 0, writes: 0, output: 0 };
  for (const row of history) {
    totals.input += row.input;
    totals.cached += row.cached;
    totals.writes += row.writes;
    totals.output += row.output;
  }
  const count = history.length;
  const input = totals.input / count;
  const cached = totals.cached / count;
  const output = totals.output / count;
  const hitRate = input > 0 ? cached / input : 0;
  return { count, input, cached, output, hitRate };
}

function rankDual(model, endpoints, history, options, now) {
  const effectiveHistory = history.length ? history : [REFERENCE_SAMPLE];
  const body = { model, tools: [{ type: 'function', name: 'preview' }] };
  const primary = rankEndpoints({ endpoints, body, history: effectiveHistory, options, now });
  const localMap = new Map(
    rankEndpoints({
      endpoints, body, history: effectiveHistory,
      options: { ...options, cacheMode: 'local' }, now,
    }).map(item => [`${item.tag}/${item.quantization}`, item]),
  );
  const platformMap = new Map(
    rankEndpoints({
      endpoints, body, history: effectiveHistory,
      options: { ...options, cacheMode: 'platform' }, now,
    }).map(item => [`${item.tag}/${item.quantization}`, item]),
  );
  return primary.map(item => {
    const key = `${item.tag}/${item.quantization}`;
    const local = localMap.get(key);
    const platform = platformMap.get(key);
    const hasPlatformHit = typeof item.telemetry?.cacheHitRate === 'number';
    return {
      ...item,
      localUsd: local?.estimatedUsd ?? item.estimatedUsd,
      platformUsd: hasPlatformHit ? (platform?.estimatedUsd ?? null) : null,
      platformHitRate: hasPlatformHit ? item.telemetry.cacheHitRate : null,
    };
  });
}

export function renderLocalStats({ model, stats = [] }) {
  const lines = [];
  lines.push(`--- 本机近 30 天实测端点表现 (${model}) ---`);
  if (!stats.length) {
    lines.push(' (暂无本机历史记录)');
    return lines.join('\n');
  }
  const header = ` ${padEndDisplay('端点', 28)} | ${padEndDisplay('请求数', 6)} | ${padEndDisplay('均值输入', 8)} | ${padEndDisplay('实测命中率', 10)} | ${padEndDisplay('均值输出', 8)}`;
  lines.push(header);
  lines.push(' ' + '-'.repeat(displayWidth(header) - 1));
  for (const row of stats.slice(0, 10)) {
    const name = row.endpoint.slice(0, 28).padEnd(28);
    const reqs = String(row.requests).padStart(6);
    const avgIn = fmtTokens(row.avgInput).padStart(8);
    const hit = `${(row.cacheHitRate * 100).toFixed(1)}%`.padStart(10);
    const avgOut = fmtTokens(row.avgOutput).padStart(8);
    lines.push(` ${name} | ${reqs} | ${avgIn} | ${hit} | ${avgOut}`);
  }
  return lines.join('\n');
}

export function renderDashboard({
  model, endpoints, telemetryLoaded, history = [], localStats = [], options = {}, now = new Date(),
}) {
  const lines = [];
  const minCtx = options.minContextLength ?? DEFAULT_MIN_CONTEXT_LENGTH;
  const capMode = options.capabilities ?? 'full';
  const cacheMode = options.cacheMode ?? 'auto';
  const avg = averageHistory(history);
  const pinnedForModel = options.onlyByModel?.[model]?.length ? options.onlyByModel[model] : (options.only ?? []);

  lines.push('========================================================================================');
  lines.push(` OpenRouter Cost Router 启动前配置 | 模型: ${model}`);
  lines.push('========================================================================================');
  if (avg) {
    lines.push(
      ` 本地样本: 最近 ${avg.count} 条 (均值 输入 ${fmtTokens(avg.input)} | 缓存命中 ${(avg.hitRate * 100).toFixed(1)}% | 输出 ${fmtTokens(avg.output)})`,
    );
  } else {
    lines.push(' 本地样本: 暂无记录 (下方“本地/基准估算”与冷启动选路均按典型 Codex 单轮 100K 输入 / 95% 缓存 / 1K 输出计算)');
  }
  lines.push(
    ` 官网统计: ${telemetryLoaded ? `已加载 (共 ${endpoints.length} 个公开端点，含官网实测缓存命中率/审核/临时状态)` : `未加载 (仅使用官方 API 报价，共 ${endpoints.length} 个端点)`}`,
  );
  lines.push('');
  lines.push(' 当前筛选条件:');
  lines.push(`   [a] 能力档位 : ${CAPABILITY_LABELS[capMode] ?? capMode}`);
  lines.push(`   [c] 上下文   : >= ${fmtContext(minCtx)} (${minCtx > 0 ? minCtx.toLocaleString('en-US') : '不限'})`);
  lines.push(`   [p] 精度策略 : ${options.allowTrustedUnknown !== false ? 'FP8+ 及原厂/超大云 unknown (排除4-bit及第三方算力商unknown)' : '仅显式 FP8+ (排除所有unknown及4-bit)'}`);
  lines.push(`   [m] 避坑过滤 : 排除审核(MOD)=开/关 => MOD:${options.excludeModerated ? '排除' : '允许'} | PROV:${options.excludeProvisional ? '排除' : '允许'} | [f] Flex:${options.excludeFlex ? '排除' : '允许(回退自动冷却15m)'}`);
  lines.push(`   [e] 估价模式 : ${CACHE_MODE_LABELS[cacheMode] ?? cacheMode}`);
  lines.push(`   [i] 忽略名单 : ${options.ignore?.length ? options.ignore.join(', ') : '(无)'}`);
  lines.push(`   [k] 端点锁定 : ${pinnedForModel.length ? `${pinnedForModel.join(', ')} (仅对当前模型生效)` : '自动路由 (按估算花费动态选路)'}`);

  lines.push('');
  lines.push('--- 不同能力档位的最便宜端点对比 (估算花费单位: $/千轮) ---');
  const compareHeader = ` ${padEndDisplay('能力档位', 14)} | ${padEndDisplay('最便宜端点 (精度)', 30)} | ${padEndDisplay('标价 入/出/缓 ($/M)', 22)} | ${padEndDisplay('本地估算', 8)} | ${padEndDisplay('官网命中 -> 估算', 19)} | ${padEndDisplay('可用率', 6)} | 标记`;
  lines.push(compareHeader);
  lines.push(' ' + '-'.repeat(displayWidth(compareHeader) - 1));
  for (const mode of CAPABILITY_MODES) {
    const modeRanked = rankDual(
      model, endpoints, history, { ...options, capabilities: mode, only: [], onlyByModel: {} }, now,
    );
    const best = modeRanked[0];
    const label = padEndDisplay(CAPABILITY_SHORT[mode] ?? mode, 14);
    const marker = mode === capMode ? '*' : ' ';
    if (!best) {
      lines.push(`${marker}${label} | (当前筛选条件下无可用端点)`);
      continue;
    }
    const name = `${best.tag} (${best.quantization})`.slice(0, 30).padEnd(30);
    const price = `${fmtPerMillion(best.pricingPerMillion.prompt)}/${fmtPerMillion(best.pricingPerMillion.completion)}/${fmtPerMillion(best.pricingPerMillion.cacheRead, 4)}`.padEnd(22);
    const localCost = fmtCostPer1kTurns(best.localUsd).padStart(8);
    const platCol = best.platformHitRate != null
      ? `${(best.platformHitRate * 100).toFixed(1)}% -> ${fmtCostPer1kTurns(best.platformUsd)}`.padEnd(19)
      : '-'.padEnd(19);
    const up = best.uptime1d != null ? `${best.uptime1d.toFixed(1)}%`.padStart(6) : '     -';
    lines.push(`${marker}${label} | ${name} | ${price} | ${localCost} | ${platCol} | ${up} | ${endpointFlags(best)}`);
  }

  const ranked = rankDual(model, endpoints, history, options, now);
  lines.push('');
  lines.push(`--- 当前筛选条件 Top ${Math.min(8, ranked.length)} 候选端点 (共 ${ranked.length} 个符合条件) ---`);
  if (!ranked.length) {
    lines.push(' (无符合条件的端点：可按 [p] 放开大厂unknown、[c] 调低上下文、[a] 放宽能力或 [k] 解除锁定)');
  } else {
    const listHeader = ` # | ${padEndDisplay('端点 (精度)', 30)} | ${padEndDisplay('上下文', 6)} | ${padEndDisplay('标价 入/出/缓 ($/M)', 22)} | ${padEndDisplay('本地估算', 8)} | ${padEndDisplay('官网命中 -> 估算', 19)} | ${padEndDisplay('可用率', 6)} | 标记`;
    lines.push(listHeader);
    lines.push(' ' + '-'.repeat(displayWidth(listHeader) - 1));
    ranked.slice(0, 8).forEach((item, index) => {
      const name = `${item.tag} (${item.quantization})`.slice(0, 30).padEnd(30);
      const ctx = fmtContext(item.contextLength).padStart(6);
      const price = `${fmtPerMillion(item.pricingPerMillion.prompt)}/${fmtPerMillion(item.pricingPerMillion.completion)}/${fmtPerMillion(item.pricingPerMillion.cacheRead, 4)}`.padEnd(22);
      const localCost = fmtCostPer1kTurns(item.localUsd).padStart(8);
      const platCol = item.platformHitRate != null
        ? `${(item.platformHitRate * 100).toFixed(1)}% -> ${fmtCostPer1kTurns(item.platformUsd)}`.padEnd(19)
        : '-'.padEnd(19);
      const up = item.uptime1d != null ? `${item.uptime1d.toFixed(1)}%`.padStart(6) : '     -';
      lines.push(` ${index + 1} | ${name} | ${ctx} | ${price} | ${localCost} | ${platCol} | ${up} | ${endpointFlags(item)}`);
    });
  }

  if (localStats.length) {
    lines.push('');
    lines.push(renderLocalStats({ model, stats: localStats }));
  }

  lines.push('');
  lines.push(' 操作: [Enter/s] 启动 Codex | [1-8] 锁定对应端点 | [k] 恢复自动 | [a] 能力 | [c] 上下文 | [p] 精度 | [m] 审核/临时 | [f] Flex | [e] 估价 | [i 名单] 忽略 | [r] 刷新 | [q] 退出');
  return { text: lines.join('\n'), ranked };
}

function nextInCycle(list, current) {
  const index = list.indexOf(current);
  return list[(index + 1) % list.length];
}

export async function runPrelaunchUi({
  model, endpoints, telemetryLoaded, history = [], localStats = [], initialOptions = {},
  reload, input = process.stdin, output = process.stdout, now = () => new Date(),
}) {
  let currentEndpoints = endpoints;
  let currentTelemetryLoaded = telemetryLoaded;
  let options = {
    minContextLength: DEFAULT_MIN_CONTEXT_LENGTH,
    allowTrustedUnknown: true,
    capabilities: 'full',
    excludeModerated: true,
    excludeProvisional: true,
    excludeFlex: false,
    cacheMode: 'auto',
    ignore: [],
    only: [],
    onlyByModel: {},
    ...initialOptions,
  };

  const rl = createInterface({ input, output });
  const iterator = rl[Symbol.asyncIterator]();
  const ask = async prompt => {
    output.write(prompt);
    const next = await iterator.next();
    return next.done ? null : next.value;
  };
  try {
    while (true) {
      const { text, ranked } = renderDashboard({
        model, endpoints: currentEndpoints, telemetryLoaded: currentTelemetryLoaded,
        history, localStats, options, now: now(),
      });
      output.write(`\n${text}\n`);
      const rawAnswer = await ask('\n请选择操作 (直接回车启动 Codex): ');
      if (rawAnswer === null) return { cancelled: true, options };
      const answer = rawAnswer.trim();

      if (answer === '' || answer.toLowerCase() === 's') {
        return { cancelled: false, options };
      }
      const lower = answer.toLowerCase();
      if (lower === 'q' || lower === 'quit' || lower === 'exit') {
        return { cancelled: true, options };
      }
      if (/^[1-8]$/.test(lower)) {
        const picked = ranked[Number(lower) - 1];
        if (picked) {
          options = {
            ...options,
            only: [],
            onlyByModel: { ...(options.onlyByModel ?? {}), [model]: [picked.tag] },
          };
          output.write(`已锁定端点: ${picked.tag} (${picked.quantization}) [仅对 ${model} 生效]，按 Enter 立即启动或按 k 恢复自动。\n`);
        }
        continue;
      }
      if (lower === 'k') {
        const nextByModel = { ...(options.onlyByModel ?? {}) };
        delete nextByModel[model];
        options = { ...options, only: [], onlyByModel: nextByModel };
        continue;
      }
      if (lower === 'a') {
        options = { ...options, capabilities: nextInCycle(CAPABILITY_MODES, options.capabilities) };
        continue;
      }
      if (lower === 'c' || lower.startsWith('c ')) {
        const arg = answer.slice(1).trim();
        if (!arg) {
          options = { ...options, minContextLength: nextInCycle(CONTEXT_PRESETS, options.minContextLength) };
        } else {
          const match = arg.replace(/_/g, '').match(/^(\d+(?:\.\d+)?)([km])?$/i);
          const unit = match?.[2]?.toLowerCase();
          const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1;
          const parsed = match ? Number(match[1]) * multiplier : NaN;
          if (Number.isFinite(parsed) && parsed >= 0) {
            options = { ...options, minContextLength: Math.floor(parsed) };
          } else {
            output.write('无效上下文数值，示例: c 272000、c 272k、c 1m 或 c 0\n');
          }
        }
        continue;
      }
      if (lower === 'p') {
        options = { ...options, allowTrustedUnknown: !options.allowTrustedUnknown };
        continue;
      }
      if (lower === 'm') {
        // Cycle: both on -> only provisional off -> both off -> both on
        if (options.excludeModerated && options.excludeProvisional) {
          options = { ...options, excludeModerated: false, excludeProvisional: true };
        } else if (!options.excludeModerated && options.excludeProvisional) {
          options = { ...options, excludeModerated: false, excludeProvisional: false };
        } else {
          options = { ...options, excludeModerated: true, excludeProvisional: true };
        }
        continue;
      }
      if (lower === 'f') {
        options = { ...options, excludeFlex: !options.excludeFlex };
        continue;
      }
      if (lower === 'e') {
        options = { ...options, cacheMode: nextInCycle(CACHE_MODES, options.cacheMode) };
        continue;
      }
      if (lower === 'i' || lower.startsWith('i ')) {
        let raw = answer.slice(1).trim();
        if (!raw) {
          const line = await ask('输入要忽略的供应商 slug (逗号分隔，输入 - 清空): ');
          if (line === null) return { cancelled: true, options };
          raw = line.trim();
        }
        if (raw === '-') options = { ...options, ignore: [] };
        else if (raw) {
          const tags = raw.split(',').map(v => v.trim()).filter(Boolean);
          options = { ...options, ignore: [...new Set([...options.ignore, ...tags])] };
        }
        continue;
      }
      if (lower === 'r' && reload) {
        output.write('正在刷新 OpenRouter 报价与官网统计...\n');
        const refreshed = await reload();
        if (refreshed) {
          currentEndpoints = refreshed.endpoints;
          currentTelemetryLoaded = refreshed.telemetryLoaded;
        }
        continue;
      }
      output.write(`未识别指令 "${answer}"，直接回车可启动 Codex，或输入 q 退出。\n`);
    }
  } finally {
    rl.close();
  }
}
