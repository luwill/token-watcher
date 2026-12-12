/** 官方 Standard/产品刊例价，最近核对 2026-12-11；单位：每百万 token。 */
export const PRICE_SOURCES = {
  openai: 'https://developers.openai.com/api/docs/pricing.md',
  glm: 'https://bigmodel.cn/pricing',
  minimax: 'https://platform.minimax.cn/docs/pricing/overview',
  google: 'https://ai.google.dev/gemini-api/docs/pricing',
  googleCloud: 'https://cloud.google.com/model-garden/pricing',
  anthropic: 'https://platform.claude.com/docs/en/about-claude/pricing',
  cursor: 'https://cursor.com/docs/models-and-pricing',
  xai: 'https://docs.x.ai/developers/pricing',
  kimi: 'https://platform.kimi.com/docs/pricing/chat',
  step: 'https://platform.stepfun.com/docs/zh/guides/pricing/details',
  qwen: 'https://help.aliyun.com/zh/model-studio/qwen4-max',
  conatus: 'https://www.qiniu.com/ai/free-models/conatus-2026',
  hy4Flash: 'https://cloud.tencent.com/tokenhub/hy4-flash',
  tencent: 'https://cloud.tencent.com/act/pro/tokenplan',
  opencode: 'https://opencode.ai/v2/docs/console/models/',
  openrouter: 'https://openrouter.ai/api/v1/models',
  union: 'https://openrouter.ai/stealth/union-alpha',
};

// gen_metadata 的请求模型与显示名。规划器和执行器各自只算该步用量。
// 部分旧 worker 只显示 Gemini Flash；按相同内部 ID 和官方 Hydrogen 执行器估算。
const ANTIGRAVITY_MODELS = new Map([
  ['gemini-3.8-flash-n', 'gemini-3.8-flash'],
  ['gemini-3.8-flash-tiered', 'gemini-3.8-flash'],
  ['gemini-4-argon-f', 'gemini-4-argon'],
  ['gemini-4-hydrogen-tiered', 'gemini-4-hydrogen'],
  ['gemini-flash-worker-agy', 'gemini-4-hydrogen'],
  ['gemini-pro-orchestrator', 'gemini-4-carbon'],
  ['gemini-pro-orchestrator-neon', 'gemini-4-neon'],
]);

/** 只按已验证的来源解析 API 等值；不修改历史模型名、去重键或用户配置。 */
export function pricingModel(model, tool, now = Date.now()) {
  if (tool === 'antigravity') return ANTIGRAVITY_MODELS.get(model) ?? model;
  // 百炼自 11 月 25 日 10:00 (UTC+8) 起将旧 ID 路由到正式版。按估值日重估，不还原历史积分。
  if (tool === 'ccmr' && model === 'qwen4-max-preview' && now >= Date.UTC(2026, 10, 25, 2)) return 'qwen4-max';
  if (tool === 'workbuddy' && model === 'hy4-flash-free') return 'hy4-flash';
  if (tool === 'kimi' && model === 'k3') return 'kimi-k3';
  if (tool === 'workbuddy' && model === 'kimi-k3-1') return 'kimi-k3'; // 官方配置名 Kimi-K3，不是 K3.1
  if (tool === 'workbuddy' && model === 'hy4-preview-f') return 'hy4-preview'; // targetModelId=hy4-preview
  if (tool === 'grok' && /^grok-4\.[67]-build$/.test(model)) return model.replace(/-build$/, '');
  return model;
}

const usd = (input, cached, output, source, write = 0) => ({
  currency: 'USD', input_miss: input, input_hit: cached, output, input_write: write, source,
});
const cny = (input, cached, output, source, write = 0) => ({
  currency: 'CNY', input_miss: input, input_hit: cached, output, input_write: write, source,
});

// 标准 API：新输入、命中、输出、默认缓存写。仅对明确列出的型号应用长上下文倍率。
const GPT_STANDARD = new Map([
  ['gpt-5.4', [2.5, 0.25, 15, 0]],
  ['gpt-5.5', [5, 0.5, 30, 0]],
  ['gpt-5.6-luna', [0.2, 0.02, 1.2, 0.25]],
  ['gpt-5.6-terra', [2, 0.2, 12, 2.5]],
  ['gpt-5.6-sol', [5, 0.5, 30, 6.25]],
  ['gpt-6-luna', [0.1, 0.01, 0.5, 0.125]],
  ['gpt-6-sol', [2, 0.2, 10, 2.5]],
  ['gpt-6-astra', [10, 1, 50, 12.5]],
  ['gpt-6.1-terra', [1, 0.05, 5, 1.25]],
  ['gpt-6.1-sol', [2, 0.1, 10, 2.5]],
  ['gpt-6.2-sol', [2, 0.1, 10, 2.5]],
  ['gpt-6.2-astra', [8, 0.4, 40, 10]],
]);

// 只有活动专用 ID 需要按实际调用日分组。与运行时区、面板估值日无关。
export const CAMPAIGN_DAY_SQL = `(CASE WHEN tool = 'ccmr' AND model = 'qiniu/conatus-free'
  THEN date(ts / 1000, 'unixepoch', '+8 hours') END)`;

export function officialPrice(model, { tool, now = Date.now(), longContext = false, campaignDay } = {}) {
  const id = pricingModel(model, tool, now);
  if (tool === 'ccmr' && id === 'qiniu/conatus-free' && campaignDay >= '2026-10-24' && campaignDay < '2027-01-01') {
    // 七牛活动只允许免费额度，耗尽直接拒绝，不转付费。
    return cny(0, 0, 0, PRICE_SOURCES.conatus);
  }
  if (GPT_STANDARD.has(id)) {
    const [input, cached, output, write] = GPT_STANDARD.get(id);
    const factor = longContext ? 2 : 1;
    return usd(input * factor, cached * factor, output * (longContext ? 1.5 : 1), PRICE_SOURCES.openai, write * factor);
  }
  if (['ccmr', 'zcode', 'workbuddy'].includes(tool)) {
    if (id === 'glm-5.3' || id === 'glm-5.4') return cny(8, 2, 28, PRICE_SOURCES.glm);
    if (id === 'glm-5.3-flash') return cny(0.8, 0.23, 2.8, PRICE_SOURCES.glm);
    if (id === 'minimax-m4') return cny(5, 0.3, 20, PRICE_SOURCES.minimax);
    if (id === 'minimax-m3') return longContext ? cny(4.2, 0.84, 16.8, PRICE_SOURCES.minimax)
      : cny(2.1, 0.42, 8.4, PRICE_SOURCES.minimax);
  }
  if (tool === 'cursor' && id === 'grok-4.5') return usd(2, 0.5, 6, PRICE_SOURCES.cursor);
  if (tool === 'cursor' && id === 'gemini-3.1-pro') return usd(2, 0.2, 12, PRICE_SOURCES.cursor);
  if (tool === 'antigravity') {
    const writeActive = now >= Date.UTC(2027, 0, 12);
    if (id === 'gemini-4-hydrogen') return usd(1.5, 0.075, 7.5, PRICE_SOURCES.googleCloud, writeActive ? 1.875 : null);
    if (id === 'gemini-4-neon') return usd(3, 0.15, 15, PRICE_SOURCES.googleCloud, writeActive ? 3.75 : null);
    if (id === 'gemini-4-carbon') return now < Date.UTC(2026, 11, 1)
      ? usd(2, 0.10, 10, PRICE_SOURCES.googleCloud, null) : usd(4, 0.20, 20, PRICE_SOURCES.googleCloud, null);
  }
  if (id === 'gemini-4-argon') {
    return now < Date.UTC(2026, 11, 1) ? usd(2, 0.10, 10, PRICE_SOURCES.google)
      : usd(4, 0.20, 20, PRICE_SOURCES.google);
  }
  if (id === 'gemini-3.8-flash') {
    return now < Date.UTC(2027, 0, 1) ? usd(0.75, 0.075, 3.75, PRICE_SOURCES.google)
      : usd(1.50, 0.15, 7.50, PRICE_SOURCES.google);
  }
  if (id === 'claude-opus-5-5') return { ...usd(4, 0.20, 20, PRICE_SOURCES.anthropic, 5), input_write_1h: 8 };
  if (id === 'claude-haiku-5-5') {
    return longContext ? { ...usd(0.5, 0.05, 2.5, PRICE_SOURCES.anthropic, 0.625), input_write_1h: 1 }
      : { ...usd(0.1, 0.01, 0.5, PRICE_SOURCES.anthropic, 0.125), input_write_1h: 0.2 };
  }
  // Cursor MAX 是 API+20%，不是 Anthropic fast mode。
  if (tool === 'cursor' && id === 'claude-opus-5-5-max') return usd(4.8, 0.24, 24, PRICE_SOURCES.cursor, 6);
  if (id === 'grok-4.7' || id === 'grok-4.6') {
    return longContext ? usd(4, 1, 12, PRICE_SOURCES.xai) : usd(2, 0.5, 6, PRICE_SOURCES.xai);
  }
  if (id === 'grok-4.5') return longContext ? usd(4, 0.6, 12, PRICE_SOURCES.xai) : usd(2, 0.3, 6, PRICE_SOURCES.xai);
  if ((tool === 'cursor' || tool === 'grok') && (id === 'grok-4.7-high-fast' || id === 'grok-4.7-fast')) {
    return longContext ? usd(6, 1.5, 18, PRICE_SOURCES.xai) : usd(4, 1, 12, PRICE_SOURCES.xai);
  }
  if (id === 'kimi-k3') return { ...cny(20, 2, 100, PRICE_SOURCES.kimi, 20), input_write_1h: 40 };
  // 百炼华北2：0–1M 输入单档，思考/非思考同价；缓存命中 0.5、5min 显式缓存写 12.5。
  if (id === 'qwen4-max') return cny(10, 0.5, 30, PRICE_SOURCES.qwen, 12.5);
  // WorkBuddy 的赠送积分与腾讯云按量 API 刊例分开。
  if (tool === 'workbuddy' && id === 'hy4-flash') return cny(0.50, 0.02, 2, PRICE_SOURCES.hy4Flash, null);
  if (id === 'hy4-preview') return cny(6, 0.3, 18, PRICE_SOURCES.tencent);
  if (id === 'step-5-preview' || id === 'step-5') {
    // 旧账户 0.35 的资格不可从 token 推断，使用现行公开 0.70，资格价可手动覆盖。
    return cny(7, now < Date.UTC(2026, 9, 13, 16, 30) ? 0.35 : 0.70, 20, PRICE_SOURCES.step);
  }
  if (tool === 'opencode' && id === 'mimo-v2.5-free') return usd(0, 0, 0, PRICE_SOURCES.opencode);
  // 该已退役的免费 stealth ID 保留原免费口径，不套用新 Pareto 付费模型价格。
  if (tool === 'opencode' && id === 'stealth/union-alpha') return usd(0, 0, 0, PRICE_SOURCES.union);
  // 完整 OpenRouter ID 的实时目录参考价；不套用 DeepSeek 直连的峰谷价。
  if (id === 'deepseek/deepseek-v4-flash-0731') return usd(0.06, 0.015, 0.18, PRICE_SOURCES.openrouter);
  return null;
}

// 按请求判断，不能将聚合记录的多次输入视为一次超长请求。
const prompt = '(input_tokens + cached_input + cache_write)';
export const LONG_CONTEXT_SQL = `(CASE
  WHEN tool IN ('cursor', 'grok', 'hermes') THEN 0
  WHEN model LIKE 'gpt-%' OR model LIKE '%/gpt-%' THEN ${prompt} > 272000
  WHEN model = 'claude-haiku-5-5' THEN ${prompt} > 100000
  WHEN model = 'minimax-m3' THEN ${prompt} > 512000
  WHEN model LIKE 'grok-%' THEN ${prompt} >= 200000
  ELSE 0 END)`;
