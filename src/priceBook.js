import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';
import { ensurePrices, lookupPrice } from './litellm.js';
import { ensureFxRate } from './fx.js';
import { officialPrice, pricingModel } from './officialPricing.js';

/**
 * ccmr 费用折算：单价表 ~/.tokenmeter/pricing.json（用户可编辑覆盖）。
 * 种子值来源（2026-09-13 抓取官方定价页）：
 *   DeepSeek api-docs.deepseek.com/quick_start/pricing（美元，峰时价，谷时为其一半）
 *   Kimi platform.kimi.com/docs/pricing/chat（人民币）
 * 缺价按分项列入 unpriced，已知部分仍可折算。
 */
const PRICING_PATH = join(DATA_DIR, 'pricing.json');

const SEED = {
  // 汇率默认实时拉取；如需固定：设 usd_to_cny 数字并加 usd_to_cny_manual: true
  _note: '单价为每百万 token；DeepSeek 记峰时价，off_peak 为谷时折扣系数；编辑后即时生效',
  models: {
    'deepseek-v4.1-flash': { currency: 'USD', input_miss: 0.30, input_hit: 0.006, output: 1.20, off_peak: 0.5 },
    'deepseek-v4-flash': { currency: 'USD', input_miss: 0.30, input_hit: 0.006, output: 1.20, off_peak: 0.5 }, // 官方已路由至 V4.1 Flash 同价
    'deepseek-v4-pro':  { currency: 'USD', input_miss: 1.32,  input_hit: 0.044, output: 3.96, off_peak: 0.5 },
    'kimi-k2.6':        { currency: 'CNY', input_miss: 6.50,  input_hit: 1.10,  output: 27.0 },
    'kimi-k2.7-code':   { currency: 'CNY', input_miss: 6.50,  input_hit: 1.30,  output: 27.0 },
    'kimi-k3':          { currency: 'CNY', input_miss: 20.0,  input_hit: 2.00,  output: 100.0 },
  },
};

let cached = null;

export async function loadPricing() {
  try {
    const config = JSON.parse(await readFile(PRICING_PATH, 'utf8'));
    if (config && typeof config === 'object' && !Array.isArray(config)) cached = config;
  } catch (err) {
    // 编辑过程中可能暂时读不到完整 JSON。仅在文件不存在时创建，绝不覆盖用户文件。
    if (err.code === 'ENOENT') {
      await writeFile(PRICING_PATH, JSON.stringify(SEED, null, 2) + '\n', { mode: 0o600, flag: 'wx' }).catch(() => {});
      cached = SEED;
    }
  }
  return cached ?? SEED;
}

function toCny(amount, currency, rate) {
  if (!Number.isFinite(amount) || amount < 0) return null;
  return currency === 'USD' ? amount * rate : amount;
}

// 用户价格优先。旧三项配置允许从官方表补缓存写，显式零价始终有效。
export function priceOf(model, table, rate, now, tool, longContext, campaignDay) {
  const canonical = pricingModel(model, tool, now);
  const official = officialPrice(model, { tool, now, longContext, campaignDay });
  const custom = table[model] ?? table[canonical];
  const local = custom ?? official ?? SEED.models[canonical];
  const offPeak = local?.off_peak ?? SEED.models[canonical]?.off_peak ?? 1;
  if (local) {
    const localPrice = n => toCny(n, local.currency, rate);
    return {
      inCny: localPrice(local.input_miss),
      cacheCny: localPrice(local.input_hit),
      outCny: localPrice(local.output),
      cacheWCny: localPrice(local.input_write) ?? toCny(official?.input_write, official?.currency, rate),
      cacheW1hCny: localPrice(custom?.input_write_1h ?? custom?.input_write)
        ?? toCny(official?.input_write_1h, official?.currency, rate),
      offPeak,
    };
  }
  const p = lookupPrice(model, { longContext }) ?? lookupPrice(canonical, { longContext });
  if (!p) return null;
  const usd = n => toCny(n, 'USD', rate);
  return { inCny: usd(p.input), cacheCny: usd(p.cacheRead), outCny: usd(p.output),
    cacheWCny: usd(p.cacheWrite), cacheW1hCny: usd(p.cacheWrite1h), offPeak };
}

async function withTimeout(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms, fallback); })]);
  } finally { clearTimeout(timer); }
}

/** 费用卡和订阅 ROI 共用同一次汇率与牌价加载。慢请求可继续填充缓存，下一次刷新生效。 */
export async function preparePricing(pricing, rate = null) {
  pricing ??= await loadPricing();
  const [fx] = await Promise.all([
    rate == null ? withTimeout(ensureFxRate(pricing), 2500, { rate: pricing.usd_to_cny || 7.2, source: 'default' }) : { rate },
    withTimeout(ensurePrices().catch(() => {}), 1500),
  ]);
  return { pricing, fx };
}
