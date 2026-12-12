import { SOURCES } from './config.js';
import { localDayStart, localRangeStart, localDaySql } from './timeRange.js';
import { cachedHistory } from './historyCache.js';
import { CAMPAIGN_DAY_SQL, LONG_CONTEXT_SQL } from './officialPricing.js';
import { priceOf, preparePricing } from './priceBook.js';

export { loadPricing, preparePricing } from './priceBook.js';

// DeepSeek 中国法定节假日全天谷价，周末即使调休也不进入峰段。
// 国务院办公厅年度放假通知；每项为北京时间的首日和连续天数。
const holidays = [
  ['2026-01-01', 3], ['2026-02-15', 9], ['2026-04-04', 3], ['2026-05-01', 5],
  ['2026-06-19', 3], ['2026-09-25', 3], ['2026-10-01', 7],
  ['2027-01-01', 3], ['2027-02-05', 9], ['2027-04-03', 3], ['2027-05-01', 5],
  ['2027-06-09', 1], ['2027-09-15', 1], ['2027-10-01', 7],
].flatMap(([start, days]) => Array.from({ length: days }, (_, i) => Date.parse(start) / 86400000 + i));

// 两段峰时为 UTC 01–04、06–10，均与北京时间同一日。
export const PEAK_SQL = `(
  CAST(strftime('%w', ts / 1000, 'unixepoch') AS INTEGER) BETWEEN 1 AND 5
  AND (CAST(strftime('%H', ts / 1000, 'unixepoch') AS INTEGER) BETWEEN 1 AND 3
    OR CAST(strftime('%H', ts / 1000, 'unixepoch') AS INTEGER) BETWEEN 6 AND 9)
  AND CAST(ts / 86400000 AS INTEGER) NOT IN (${holidays.join(',')})
)`;

// 分档和缺失分项都须逐条判断，先汇总再判断会被同组另一条记录抵消。
function costRows(db, since, until = Number.MAX_SAFE_INTEGER, byDay = false) {
  const day = byDay ? `${localDaySql(db)} d,` : '';
  return db.prepare(`
    SELECT ${day} tool, model, ${PEAK_SQL} AS peak, ${LONG_CONTEXT_SQL} AS long_context,
           ${CAMPAIGN_DAY_SQL} AS campaign_day,
           SUM(input_tokens) fi, SUM(cached_input) ci, SUM(cache_write) cw,
           SUM(cache_write_1h) wh, SUM(output_tokens) oi,
           SUM(MAX(0, total_tokens - input_tokens - cached_input - cache_write - output_tokens)) unallocated
    FROM events WHERE ts >= ? AND ts < ?
    GROUP BY ${byDay ? 'd,' : ''} tool, model, peak, long_context, campaign_day ${byDay ? 'ORDER BY d' : ''}`).all(since, until);
}

function priceRow(r, { rate, table, now }) {
  const p = priceOf(r.model, table, rate, now, r.tool, !!r.long_context, r.campaign_day);
  let cost = 0, tokens = 0, missing = r.unallocated;
  const parts = [[r.fi, p?.inCny], [r.ci, p?.cacheCny], [r.cw - r.wh, p?.cacheWCny],
    [r.wh, p?.cacheW1hCny], [r.oi, p?.outCny]];
  for (const [count, unit] of parts) {
    if (!count) continue;
    if (unit == null) missing += count;
    else {
      tokens += count;
      cost += count / 1e6 * unit;
    }
  }
  return { cost: cost * (r.peak ? 1 : p?.offPeak ?? 1), tokens, missing };
}

/** 窗口费用聚合（供费用卡与订阅 ROI 共用：同一 priceOf 链路与峰谷判定） */
export function aggregateCosts(db, since, opts = {}) {
  return priceCostRows(costRows(db, since, opts.until), opts);
}

/**
 * 累计、近七天与本月的历史分组行按窗口缓存，只现查今天的部分。
 * 两段同组的行先合并再计价，结果与直接 aggregateCosts(db, since) 逐项一致。
 */
export function aggregateWindowCosts(db, since, opts) {
  const boundary = localDayStart(opts.now);
  if (since >= boundary || opts.until != null) return aggregateCosts(db, since, opts);
  const history = cachedHistory(db, `costRows:${since}`, boundary, b => costRows(db, since, b));
  const merged = new Map();
  for (const r of [...history, ...costRows(db, boundary)]) {
    const k = JSON.stringify([r.tool, r.model, r.peak, r.long_context, r.campaign_day]);
    const m = merged.get(k);
    if (!m) merged.set(k, { ...r });
    else {
      for (const field of ['fi', 'ci', 'cw', 'wh', 'oi', 'unallocated']) m[field] += r[field];
    }
  }
  // 按 GROUP BY 的键序排：同额并列的排序、unpriced 列表顺序都与单条查询一致
  const cmp = (a, b) => (a === b ? 0 : a == null ? -1 : b == null ? 1 : a < b ? -1 : 1);
  const rows = [...merged.values()].sort((a, b) => cmp(a.tool, b.tool) || cmp(a.model, b.model)
    || cmp(a.peak, b.peak) || cmp(a.long_context, b.long_context) || cmp(a.campaign_day, b.campaign_day));
  return priceCostRows(rows, opts);
}

function priceCostRows(rows, { rate = 7.2, table = {}, now = Date.now() } = {}) {
  const byModel = new Map(), byTool = new Map(), byToolModel = new Map(), unpriced = new Set();
  const unpricedByToolModel = new Map();
  let total = 0, missingTokens = 0;
  for (const r of rows) {
    const { cost: c, tokens, missing } = priceRow(r, { rate, table, now });
    if (missing > 0) {
      missingTokens += missing;
      unpriced.add(r.model);
      const key = JSON.stringify([r.tool, r.model]);
      const gap = unpricedByToolModel.get(key) ?? { tool: r.tool, model: r.model, tokens: 0 };
      gap.tokens += missing;
      unpricedByToolModel.set(key, gap);
    }
    if (!tokens) continue;
    total += c;
    const m = byModel.get(r.model) || { model: r.model, cost_cny: 0, tokens: 0 };
    m.cost_cny += c; m.tokens += tokens; byModel.set(r.model, m);
    const t = byTool.get(r.tool) || { tool: r.tool, cost_cny: 0 };
    t.cost_cny += c; byTool.set(r.tool, t);
    // 订阅 ROI 的模型过滤维度：GLM 与 MiniMax 共用 ZCode 这类"一个工具多个套餐"的场景
    const k = r.tool + '|' + r.model;
    const g = byToolModel.get(k) || { tool: r.tool, model: r.model, cost_cny: 0 };
    g.cost_cny += c; byToolModel.set(k, g);
  }
  return {
    cny: total,
    by_model: [...byModel.values()].sort((a, b) => b.cost_cny - a.cost_cny),
    by_tool: [...byTool.values()].sort((a, b) => b.cost_cny - a.cost_cny),
    by_tool_model: [...byToolModel.values()],
    unpriced: [...unpriced],
    unpriced_tokens: missingTokens,
    unpriced_by_tool_model: [...unpricedByToolModel.values()],
  };
}

export async function computeCosts(db, days = 30, { now = Date.now(), pricing } = {}) {
  return summarizeCosts(db, days, { now, ...await preparePricing(pricing) });
}

export function summarizeCosts(db, days, { now, pricing, fx }) {
  const rate = fx.rate;
  const table = pricing.models || {};
  const agg = (since) => aggregateWindowCosts(db, since, { rate, table, now });

  const all = agg(0);
  const today = agg(localDayStart(now));
  const last7 = agg(localRangeStart(7, now));

  // 按天 × 模型成本（供"按天花费"堆叠柱形图）
  const rangeStart = localRangeStart(days, now);
  // 本地日是组键之一，今天 0 点是组边界：历史段走缓存，与今天段直接拼接
  const dayCostRows = (since, until) => costRows(db, since, until, true);
  const boundary = localDayStart(now);
  const dayRows = [
    ...cachedHistory(db, `dayCost:${rangeStart}`, boundary, (b) => dayCostRows(rangeStart, b)),
    ...dayCostRows(Math.max(rangeStart, boundary)),
  ];
  const byDayMap = new Map();
  for (const r of dayRows) {
    const { cost: c, tokens, missing } = priceRow(r, { rate, table, now });
    if (!tokens && !missing) continue;
    if (!byDayMap.has(r.d)) byDayMap.set(r.d, { day: r.d, models: {}, total: 0, unpriced_tokens: 0 });
    const e = byDayMap.get(r.d);
    e.unpriced_tokens += missing;
    if (!tokens) continue;
    e.models[r.model] = (e.models[r.model] || 0) + c;
    e.total += c;
  }
  return {
    by_day: [...byDayMap.values()],
    today_cny: today.cny,
    last7d_cny: last7.cny,
    all_cny: all.cny,
    by_model: all.by_model,
    by_tool: all.by_tool,
    today_by_tool: today.by_tool,
    unpriced: all.unpriced,
    unpriced_tokens: all.unpriced_tokens,
    unpriced_by_tool_model: all.unpriced_by_tool_model,
    today_unpriced_tokens: today.unpriced_tokens,
    last7d_unpriced_tokens: last7.unpriced_tokens,
    last7d_priced: last7.by_model.length > 0,
    usd_to_cny: rate,
    fx_source: fx.source,
    fx_ts: fx.ts,
  };
}

/** 余额对账只覆盖两个实际采样点之间的变动，沿用费用卡的同一套分项和阶梯价格。 */
export function computeRecon(db, store, pricing, { hours = 24, rate = 7.2, now = Date.now() } = {}) {
  const since = now - hours * 3_600_000;
  const tools = new Set(SOURCES.filter(x => x.apiBilled).map(x => x.tool));
  const providers = new Set(['deepseek', 'kimi', 'glm']);
  const samples = db.prepare(`SELECT ts, balance FROM balance_history
    WHERE provider = ? AND ts >= ? AND ts <= ? ORDER BY ts, rowid`);
  return store.getBalances().map(b => {
    const result = { provider: b.provider, id: b.id, balance: b.balance, delta: null, spend: null, hours };
    const rows = samples.all(b.id, since, now);
    const first = rows[0], last = rows.at(-1);
    if (!first || first.ts === last.ts) return result;
    result.delta = last.balance - first.balance;
    result.observed_hours = (last.ts - first.ts) / 3_600_000;
    if (!providers.has(b.id) || !tools.size) return result;
    // 首次读取余额时已有的事件不再计入；末次采样之后的用量留给下一轮。
    // 完整 OpenRouter ID 归聚合商钱包，不能按直连厂商前缀匹配。
    const events = costRows(db, first.ts + 1, last.ts + 1).filter(r =>
      tools.has(r.tool) && (r.model === b.id || r.model?.startsWith(b.id + '-')));
    const costs = priceCostRows(events, { rate, table: pricing?.models || {}, now });
    result.spend = costs.cny;
    result.unpriced_tokens = costs.unpriced_tokens;
    return result;
  });
}
