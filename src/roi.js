import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR, SOURCES } from './config.js';
import { preparePricing, aggregateWindowCosts } from './pricing.js';

/**
 * 订阅 ROI：本月"API 等值成本" vs "订阅实付"。
 *
 * 配置 ~/.tokenmeter/subscriptions.json（用户手填，不猜价）：
 *   { "monthly": { "claude-code": { "name": "Claude Max", "price_usd": 200 },
 *                  "kimi":        { "name": "Kimi 会员",  "price_cny": 49 } } }
 * 键为工具 id（注册表 tool 名）；price_cny / price_usd 二选一。
 *
 * - API 等值走与费用卡同一条链路（pricing.json > LiteLLM×汇率 + 峰谷），按本地自然月聚合；
 * - 积分制工具（Qoder 等 credit_usage 有账的）：本地不报 token、无牌价可折——如实显示
 *   本月积分消耗，不硬造"API 等值"比值（ratio = null）；
 * - 未配置时不显示 ROI，但若订阅制工具本月已有花费，返回 hint 供前端引导配置；
 * - 比值 ≥1 表示"按 API 价折算，订阅是划算的"；注意这是假设性口径（订阅有速率限制、
 *   API 有折扣价，两者并非等价物），前端标注清楚。
 */
const SUBS_PATH = join(DATA_DIR, 'subscriptions.json');

export async function loadSubscriptions(path = SUBS_PATH) {
  try {
    const j = JSON.parse(await readFile(path, 'utf8'));
    return j && typeof j.monthly === 'object' ? j : null;
  } catch { return null; } // 未配置是正常态
}

const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 1e4) / 1e4; // 小额 API 等值（月费零头的订阅早期）r2 会抹成 0

export async function computeRoi(db, { rate = null, now = Date.now(), pricing } = {}) {
  // CLI 单独调用时也要加载 LiteLLM 索引，避免非本地牌价模型漏算。
  const [subs, prices] = await Promise.all([loadSubscriptions(), preparePricing(pricing, rate)]);
  return summarizeRoi(db, { now, pricing: prices.pricing, rate: prices.fx.rate, subs });
}

export function summarizeRoi(db, { rate, now, pricing, subs }) {
  const monthStart = new Date(now);
  monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const from = monthStart.getTime();

  const month = aggregateWindowCosts(db, from, { rate, table: pricing.models || {}, now });
  const byTool = new Map(month.by_tool.map(t => [t.tool, t.cost_cny]));
  const creditsByTool = new Map();
  for (const r of db.prepare(
    'SELECT tool, SUM(amount) t FROM credit_usage WHERE ts >= ? GROUP BY tool').all(from)) {
    creditsByTool.set(r.tool, r.t);
  }

  if (!subs || !Object.keys(subs.monthly).length) {
    // 引导态：订阅制工具本月已有花费但未配置月费
    const subTools = SOURCES.filter(s => s.subscription).map(s => s.tool);
    const spend = month.by_tool.filter(t => subTools.includes(t.tool)).reduce((a, t) => a + t.cost_cny, 0);
    return { configured: false, month_start: from, usd_to_cny: rate,
      hint: spend > 0 ? { sub_tools_api_cny: r2(spend) } : null, entries: [] };
  }

  const entries = [];
  for (const [key, cfg] of Object.entries(subs.monthly)) {
    if (!cfg || typeof cfg === 'string') continue; // _note 等说明字段
    // 工具取条目内的 tool 字段（同一工具可有多条订阅，如 zcode 的 GLM 与 MiniMax），
    // 未填时回落外层键（老格式：键即工具 id）
    const tool = typeof cfg.tool === 'string' && cfg.tool ? cfg.tool : key;
    const src = SOURCES.find(s => s.tool === tool);
    // models 过滤（可选）："一个工具、多个套餐"的场景——GLM 与 MiniMax 的用量都落在
    // zcode 下，用模型前缀把两份订阅分开；无过滤则按整工具聚合
    const prefix = typeof cfg.models === 'string' && cfg.models ? cfg.models.toLowerCase() : null;
    let api = 0;
    if (prefix) {
      for (const g of month.by_tool_model) {
        if (g.tool === tool && (g.model || '').toLowerCase().startsWith(prefix)) api += g.cost_cny;
      }
    } else {
      api = byTool.get(tool) ?? 0;
    }
    // 有用量却查不到牌价的 token：全缺价时比值未知（不是 ×0），部分缺价时比值只是下限
    const unpricedTokens = month.unpriced_by_tool_model
      .filter(g => g.tool === tool && (!prefix || (g.model || '').toLowerCase().startsWith(prefix)))
      .reduce((a, g) => a + g.tokens, 0);
    const credits = prefix ? null : (creditsByTool.get(tool) ?? null);
    // 积分制工具本来就没有牌价可折（比值按设计为 null），不算"缺价"
    const priceMissing = credits != null || unpricedTokens <= 0 ? null : api > 0 ? 'partial' : 'all';
    // 月费未填：条目仍显示（api 等值 + "月费未填"），不吞掉——填上价 ROI 即出
    const paid = cfg.price_cny ?? (cfg.price_usd != null ? cfg.price_usd * rate : null);
    entries.push({
      tool,
      models: prefix,
      name: cfg.name || src?.label || tool,
      api_cny: r4(api),          // 本月 API 等值（无牌价可折时为 0）
      credits,                   // 本月积分消耗（积分制工具且未用模型过滤时）
      paid_cny: paid == null ? null : r2(paid),
      // 比值只在有月费、token 计价且非积分制时有意义；全缺价时未知
      ratio: paid == null || credits != null || priceMissing === 'all' ? null : (api > 0 ? api / paid : 0),
      price_missing: priceMissing, // null | 'partial'（比值偏低） | 'all'（比值未知）
      unpriced_tokens: unpricedTokens,
    });
  }
  entries.sort((a, b) => (b.api_cny + (b.credits ?? 0)) - (a.api_cny + (a.credits ?? 0)));
  // 文件在但没有任何条目（键都不合法）：回落引导态（显示 hint），不沉默
  if (!entries.length) {
    const subTools = SOURCES.filter(x => x.subscription).map(x => x.tool);
    const spend = month.by_tool.filter(t => subTools.includes(t.tool)).reduce((a, t) => a + t.cost_cny, 0);
    return { configured: false, month_start: from, usd_to_cny: rate,
      hint: spend > 0 ? { sub_tools_api_cny: r2(spend) } : null, entries: [] };
  }
  return { configured: true, month_start: from, usd_to_cny: rate, entries };
}
