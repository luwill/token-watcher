import { loadAlertsConfig, alertsView } from './alerts.js';
import { isOffline } from './config.js';
import { preparePricing, summarizeCosts, computeRecon } from './pricing.js';
import { loadSubscriptions, summarizeRoi } from './roi.js';
import { codexQuotaView } from './codexQuota.js';
import { claudeUsageView } from './claudeUsage.js';
import { zcodeQuotaView } from './zcodeQuota.js';
import { dayKey, localDayStart, localRangeStart, localDaySql } from './timeRange.js';
import { cachedHistory } from './historyCache.js';
import { deviceDb, deviceOverview, recentEvents } from './devices.js';
import { computeHealth } from './health.js';

/** 连续使用天数：从今天（或昨天）往前数有用量的连续自然日 */
function computeStreak(daySet, todayKey, yesterdayKey) {
  let streak = 0;
  let cursor = daySet.has(todayKey) ? todayKey : yesterdayKey;
  if (!daySet.has(cursor)) return 0;
  const d = new Date();
  const [y, m, day] = cursor.split('-').map(Number);
  d.setFullYear(y, m - 1, day);
  while (daySet.has(cursor)) {
    streak++;
    d.setDate(d.getDate() - 1);
    const p = d.getMonth() + 1, q = d.getDate();
    cursor = `${d.getFullYear()}-${String(p).padStart(2, '0')}-${String(q).padStart(2, '0')}`;
  }
  return streak;
}

/**
 * Claude 订阅 5h 窗口推算（ccusage session-blocks 法）：
 * 会话内事件按 5h 滚动窗分块（块内首事件为块起点），当前窗口 = 与 now 重叠的所有块用量之和。
 * 只算订阅制的 claude-code；ccmr 走 API 计费，无窗口概念。
 */
function computeClaude5h(db, now = Date.now()) {
  const rows = db.prepare(`
    SELECT session_id, ts, total_tokens FROM events
    WHERE tool = 'claude-code' AND ts >= ? ORDER BY session_id, ts`).all(now - 36 * 3_600_000);
  const H5 = 5 * 3_600_000;
  let blockStart = null, curSession = null;
  let tokens = 0, calls = 0, start = null;
  for (const r of rows) {
    if (r.session_id !== curSession || r.ts - blockStart >= H5) {
      curSession = r.session_id;
      blockStart = r.ts;
    }
    if (blockStart <= now && now < blockStart + H5) {
      if (start === null || blockStart < start) start = blockStart;
      tokens += r.total_tokens;
      calls++;
    }
  }
  return start === null
    ? { active: false, window_tokens: tokens, window_calls: calls, window_start: null, window_ends_at: null }
    : { active: true, window_tokens: tokens, window_calls: calls, window_start: start, window_ends_at: start + H5 };
}

export async function buildSummary(store, scannerStats, days, { balanceStatus = [], now = Date.now(), device = 'all' } = {}) {
  // 先结束所有异步等待，再同步读取。扫描器和轮询器共用连接，不能跨 await 持有事务。
  const [prices, subs, alerts] = await Promise.all([preparePricing(), loadSubscriptions(), loadAlertsConfig()]);
  const read = () => readSummary(store, scannerStats, days, { balanceStatus, now, device, ...prices, subs, alerts });
  const main = store.db.prepare('PRAGMA main.data_version');
  const local = store.localUsage && store.db.prepare('PRAGMA local_usage.data_version');
  const version = main.get().data_version;
  const localVersion = local?.get().data_version;
  const result = read();
  if (main.get().data_version === version && local?.get().data_version === localVersion) return result;

  // 另一个连接提交了写入。只在冲突时重读一次，读事务固定快照并让历史缓存自动旁路。
  // SAVEPOINT 也兼容调用方已开启事务的情况。
  store.db.exec('SAVEPOINT summary_read');
  try { return read(); }
  finally { store.db.exec('RELEASE summary_read'); }
}

// 把今日并进历史分组后再截取 Top 10，否则两段中都排在第十一位的模型可能永远上不了榜。
function totalsBy(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const value = row[key];
    const item = groups.get(value) ?? { [key]: value, total: 0, n: 0 };
    item.total += row.total;
    item.n += row.n;
    groups.set(value, item);
  }
  return [...groups.values()].sort((a, b) => b.total - a.total ||
    ((a[key] ?? '') < (b[key] ?? '') ? 1 : (a[key] ?? '') > (b[key] ?? '') ? -1 : 0));
}

function readSummary(store, scannerStats, days, { balanceStatus, now, device, pricing, fx, subs, alerts }) {
  const db = deviceDb(store.db, device);
  const todayStart = localDayStart(now);
  const yStart = localDayStart(now, -1);
  const todayK = dayKey(todayStart);
  const yesterdayK = dayKey(yStart);

  // 按自然日对齐：近 N 天 = 今天 0 点往前 N-1 天，避免 21 点查 7 天返回 8 个日桶
  const rangeStart = localRangeStart(days, now);
  const allDevicesDb = deviceDb(store.db);
  const devices = deviceOverview(allDevicesDb, rangeStart, { now });
  const allDeviceTotals = devices.reduce((t, d) => ({
    all_time_tokens: t.all_time_tokens + d.total,
    range_tokens: t.range_tokens + d.range_tokens,
    range_events: t.range_events + d.range_events,
  }), { all_time_tokens: 0, range_tokens: 0, range_events: 0 });

  // 全表按本地日聚合：全量总数、峰值日、活跃日集合都从这一份推出。
  // 面板每次推送都会重取 summary：今天 0 点前的部分走历史缓存，只现查今天（historyCache.js）。
  const dayRowsSince = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT ${localDaySql(db)} d, SUM(total_tokens) total, COUNT(*) n
    FROM events WHERE ts >= ? AND ts < ? GROUP BY d ORDER BY d`).all(since, until);
  const dayMerged = new Map();
  for (const r of [...cachedHistory(db, 'dayAll', todayStart, (b) => dayRowsSince(0, b)), ...dayRowsSince(todayStart)]) {
    const m = dayMerged.get(r.d);
    if (m) { m.total += r.total; m.n += r.n; } else dayMerged.set(r.d, { ...r });
  }
  const dayAll = [...dayMerged.values()].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  const allTime = dayAll.reduce((a, r) => ({ n: a.n + r.n, total: a.total + r.total }), { n: 0, total: 0 });
  const peak = { peak: dayAll.reduce((m, r) => Math.max(m, r.total), 0) };
  const dayAllRows = dayAll.map(r => ({ d: r.d, total: r.total }));
  const today = db.prepare('SELECT SUM(total_tokens) total FROM events WHERE ts >= ?').get(todayStart);
  const last7 = db.prepare('SELECT SUM(total_tokens) total FROM events WHERE ts >= ?').get(localRangeStart(7, now));
  // 与钻取和 CLI 一致，按工具区分同名会话；账户级聚合没有会话身份。
  const todaySessions = db.prepare(`SELECT COUNT(*) n FROM (
    SELECT DISTINCT tool, session_id FROM events WHERE ts >= ? AND session_id IS NOT NULL AND session_id <> ''
  )`).get(todayStart);

  // 按天分组以本地日为键，今天 0 点正好是组边界：历史段与今天段不会落在同一组，直接拼接
  const dayToolRows = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT ${localDaySql(db)} d, tool, SUM(total_tokens) total, COUNT(*) n
    FROM events WHERE ts >= ? AND ts < ? GROUP BY d, tool ORDER BY d`).all(since, until);
  const dayRows = [
    ...cachedHistory(db, `dayTool:${rangeStart}`, todayStart, (b) => dayToolRows(rangeStart, b)),
    ...dayToolRows(Math.max(rangeStart, todayStart)),
  ];
  const models = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT model, SUM(total_tokens) total, COUNT(*) n FROM events
    WHERE ts >= ? AND ts < ? GROUP BY model`).all(since, until);
  const modelRows = totalsBy([
    ...cachedHistory(db, `models:${rangeStart}`, todayStart, b => models(rangeStart, b)),
    ...models(Math.max(rangeStart, todayStart)),
  ], 'model').slice(0, 10);
  const toolRows = totalsBy(dayRows, 'tool');
  const recent = recentEvents(db);

  const daySet = new Set(dayAll.map(r => r.d));

  // byDay → [{day, tools: {tool: total}, total}]
  const byDayMap = new Map();
  for (const r of dayRows) {
    if (!byDayMap.has(r.d)) byDayMap.set(r.d, { day: r.d, tools: {}, total: 0 });
    const e = byDayMap.get(r.d);
    e.tools[r.tool] = (e.tools[r.tool] || 0) + r.total;
    e.total += r.total;
  }

  // 先算费用：对账要复用同一份汇率，两张卡才不会各说各话
  const costs = summarizeCosts(db, days, { now, pricing, fx });

  const summary = {
    generated_at: now,
    range_days: days,
    device,
    devices,
    all_device_totals: allDeviceTotals,
    offline: isOffline(),
    totals: {
      all_time_tokens: allTime.total || 0,
      all_time_events: allTime.n || 0,
      today_tokens: today.total || 0,
      last7d_tokens: last7.total || 0,
      peak_day_tokens: peak.peak || 0,
      today_active_sessions: todaySessions.n || 0,
      streak_days: computeStreak(daySet, todayK, yesterdayK),
      active_days: daySet.size,
    },
    by_day: [...byDayMap.values()],
    by_day_all: dayAllRows,
    by_model: modelRows,
    by_tool: toolRows,
    quota: {
      codex: codexQuotaView(store.getQuota('codex')),
      claude5h: computeClaude5h(store.db, now), // Account window spans devices.
      claude_usage: claudeUsageView(store), // 官方窗口（有凭证时）；null → 前端回落 5h 推算
      zcode: zcodeQuotaView(store), // GLM Coding Plan 积分窗口（5h/每周）+ MCP 调用
    },
    balances: store.getBalances(),
    credits: store.creditSummary(), // 以积分为计费单位的源（Qoder 等）：今日/累计
    wb_rates: store.getRates(),
    health: computeHealth(db, scannerStats || {}, now),
    balance_status: balanceStatus,
    live: { grok: (() => {
      const q = store.getQuota('grok:live');
      if (!q || Date.now() - q.ts > 10 * 60_000) return null; // 10 分钟无写入视为已结束
      return { ...q.data, ts: q.ts };
    })() },
    costs,
    roi: summarizeRoi(allDevicesDb, { rate: costs.usd_to_cny, now, pricing, subs }),
    recon: computeRecon(allDevicesDb, store, pricing, { rate: costs.usd_to_cny, now }),
    recent,
  };
  // 告警是账户级结论：今日 tokens 始终按全部设备求值，网页切单设备时与菜单栏（全部设备）一致
  const allToday = device === 'all' ? summary.totals.today_tokens
    : allDevicesDb.prepare('SELECT SUM(total_tokens) total FROM events WHERE ts >= ?').get(todayStart).total || 0;
  summary.alerts = alertsView({ ...summary, totals: { ...summary.totals, today_tokens: allToday } }, alerts);
  return summary;
}
