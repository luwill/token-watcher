import { modelSpeed } from './speed.js';
import { defaultAlertsConfig, validateAlertsConfig, loadAlertsConfig, saveAlertsConfig, alertsView } from './alerts.js';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { extname, join, resolve, dirname, sep } from 'node:path';
import { WEB_DIR, ECHARTS_PATH, DB_PATH, isOffline, SOURCES } from './config.js';
import { learnWorkbuddyRates } from './rates.js';
import { loadPricing, computeCosts, computeRecon } from './pricing.js';
import { computeRoi } from './roi.js';
import { codexQuotaView } from './codexQuota.js';
import { claudeUsageView, ClaudeUsagePoller } from './claudeUsage.js';
import { zcodeQuotaView, ZcodeQuotaPoller } from './zcodeQuota.js';
import { CursorUsagePoller } from './cursorUsage.js';
import { ensurePrices, setOnChange as onPricesLoaded } from './litellm.js';
import { ensureFxRate, setOnChange as onFxLoaded } from './fx.js';
import { scheduleLeaderboardUpload, getLeaderboardState, fetchLeaderboard } from './leaderboard.js';
import { localDayStart, localRangeStart } from './timeRange.js';
import { cachedHistory } from './historyCache.js';
import { deviceDb, deviceOverview, parseDevice } from './devices.js';

const DB_DIRPATH = dirname(DB_PATH);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/** 0 表示全部；空值/非法值回落到 30 天，合法范围限制为整数天。 */
function parseRangeDays(value) {
  if (value === null || value.trim() === '') return 30;
  const days = Number(value);
  if (!Number.isFinite(days) || !Number.isInteger(days) || days < 0) return 30;
  return Math.min(3650, days);
}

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

/**
 * 数据源健康自检：
 * - error：本轮扫描有解析错误（格式漂移的最直接信号）
 * - stale：数据文件最近 30 分钟内在写入，但 30 分钟内没有解析出新事件（静默失败信号）
 * - empty：从未采集到事件
 * - ok：其余（含"只是没在用"——不误报）
 * doctor 命令复用同一份逻辑（导出），两处口径必须一致。
 */
export function computeHealth(db, scannerStats, now = Date.now()) {
  // 从注册表推导，不再另抄一份：手抄的清单在新增数据源时必漏，
  // 漏掉的源不会报错，只是从健康自检里静默消失——正是这类检查最不该有的失效方式。
  const tools = SOURCES.map(s => s.tool);
  // 各源事件数要数全部历史：今天 0 点前的部分走历史缓存（historyCache.js），只现数今天
  const countsSince = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(
    'SELECT tool, COUNT(*) n, MAX(ts) last_ts FROM events WHERE ts >= ? AND ts < ? GROUP BY tool').all(since, until);
  const evByTool = new Map();
  const todayStart = localDayStart(now);
  for (const r of [...cachedHistory(db, 'toolCounts', todayStart, (b) => countsSince(0, b)), ...countsSince(todayStart)]) {
    const m = evByTool.get(r.tool);
    if (m) { m.n += r.n; m.last_ts = Math.max(m.last_ts, r.last_ts); } else evByTool.set(r.tool, { ...r });
  }
  return tools.map(tool => {
    const ev = evByTool.get(tool) ?? { n: 0, last_ts: null };
    // 积分账本也算"有数据"（Qoder 等源本地只报积分不报 token——卡在积分卡上，健康不该误报"无数据"）
    const cr = db.prepare(
      'SELECT COUNT(*) n, MAX(ts) last_ts FROM credit_usage WHERE tool = ?').get(tool);
    const dataRows = ev.n + cr.n;
    const lastTs = Math.max(ev.last_ts ?? 0, cr.last_ts ?? 0) || null;
    const f = db.prepare(
      'SELECT COUNT(*) n, MAX(mtime_ms) max_mtime FROM files WHERE tool = ?').get(tool);
    const st = scannerStats[tool] || {};
    let status = 'ok';
    // 错误优先于"无数据"：上游改格式后首轮就解析失败的源正是"有文件、零事件"，
    // 报 empty 会让 doctor 放行这个最该报警的场景
    if ((st.parse_errors || 0) > 0) status = 'error';
    else if (!dataRows) status = 'empty';
    else if (f.max_mtime && lastTs &&
             f.max_mtime > now - 30 * 60_000 &&
             f.max_mtime - lastTs > 30 * 60_000) status = 'stale';
    // ccmr：网关用量日志补记了多少 transcript 没落盘、厂商照样计费的请求（健康条悬浮可见）
    const gateway = tool === 'ccmr' ? db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total_tokens), 0) t FROM events
      WHERE tool = 'ccmr' AND dedup_key >= 'ccmr-gateway:' AND dedup_key < 'ccmr-gateway;'`).get() : null;
    return {
      tool, status,
      ...(gateway ? { gateway_supplement: gateway } : {}),
      events: ev.n,
      last_event_ts: lastTs,
      files: f.n,
      last_file_mtime: f.max_mtime,
      parse_errors: st.parse_errors || 0,
      last_error: st.last_error || null,
      last_scan_ms: st.last_scan_ms || null,
    };
  });
}

export async function buildSummary(store, scannerStats, days, { balanceStatus = [], now = Date.now(), device = 'all' } = {}) {
  const db = deviceDb(store.db, device);
  const todayStart = localDayStart(now);
  const yStart = localDayStart(now, -1);
  const localKey = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const todayK = localKey(todayStart);
  const yesterdayK = localKey(yStart);

  // 按自然日对齐：近 N 天 = 今天 0 点往前 N-1 天，避免 21 点查 7 天返回 8 个日桶
  const rangeStart = localRangeStart(days, now);
  const devices = deviceOverview(store.db, rangeStart, { now });
  const allDeviceTotals = devices.reduce((t, d) => ({
    all_time_tokens: t.all_time_tokens + d.total,
    range_tokens: t.range_tokens + d.range_tokens,
    range_events: t.range_events + d.range_events,
  }), { all_time_tokens: 0, range_tokens: 0, range_events: 0 });

  // 全表按本地日聚合：全量总数、峰值日、活跃日集合都从这一份推出。
  // 面板每次推送都会重取 summary：今天 0 点前的部分走历史缓存，只现查今天（historyCache.js）。
  const dayRowsSince = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT date(ts/1000, 'unixepoch', 'localtime') d, SUM(total_tokens) total, COUNT(*) n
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
  // `+session_id`：不加时 SQLite 为 DISTINCT 选 idx_events_session，把全部历史的会话索引扫一遍
  const todaySessions = db.prepare(
    'SELECT COUNT(DISTINCT +session_id) n FROM events WHERE ts >= ?').get(todayStart);

  // 按天分组以本地日为键，今天 0 点正好是组边界：历史段与今天段不会落在同一组，直接拼接
  const dayToolRows = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT date(ts/1000, 'unixepoch', 'localtime') d, tool, SUM(total_tokens) total
    FROM events WHERE ts >= ? AND ts < ? GROUP BY d, tool ORDER BY d`).all(since, until);
  const dayRows = [
    ...cachedHistory(db, `dayTool:${rangeStart}`, todayStart, (b) => dayToolRows(rangeStart, b)),
    ...dayToolRows(Math.max(rangeStart, todayStart)),
  ];
  const modelRows = db.prepare(`
    SELECT model, SUM(total_tokens) total, COUNT(*) n FROM events
    WHERE ts >= ? GROUP BY model ORDER BY total DESC LIMIT 10`).all(rangeStart);
  const toolRows = db.prepare(`
    SELECT tool, SUM(total_tokens) total, COUNT(*) n FROM events
    WHERE ts >= ? GROUP BY tool ORDER BY total DESC`).all(rangeStart);
  const recent = db.prepare(`
    SELECT ts, tool, model, project, device, input_tokens, cached_input, output_tokens, total_tokens
    FROM events ORDER BY ts DESC, id DESC LIMIT 15`).all();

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
  const costs = await computeCosts(db, days, { now });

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
      claude5h: computeClaude5h(store.db), // Account window spans devices.
      claude_usage: claudeUsageView(store), // 官方窗口（有凭证时）；null → 前端回落 5h 推算
      zcode: zcodeQuotaView(store), // GLM Coding Plan 积分窗口（5h/月度）+ MCP 调用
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
    roi: await computeRoi(store.db, { rate: costs.usd_to_cny }),
    recon: computeRecon(store.db, store, await loadPricing(), { rate: costs.usd_to_cny }),
    recent,
  };
  // 告警是账户级结论：今日 tokens 始终按全部设备求值，网页切单设备时与菜单栏（全部设备）一致
  const allToday = device === 'all' ? summary.totals.today_tokens
    : store.db.prepare('SELECT SUM(total_tokens) total FROM events WHERE ts >= ?').get(todayStart).total || 0;
  summary.alerts = alertsView({ ...summary, totals: { ...summary.totals, today_tokens: allToday } }, await loadAlertsConfig());
  return summary;
}

export async function serveFile(res, path, type, { statImpl = stat } = {}) {
  const s = await statImpl(path).catch(() => null);
  if (!s || !s.isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, {
    'content-type': type || MIME[extname(path)] || 'application/octet-stream',
    'content-length': s.size,
    'cache-control': 'no-cache',
  });
  // stat 与 open 之间文件可能被换掉（npm update -g 覆盖安装树）：pipe 不转发源端错误，
  // 不接住的话响应永远不结束，浏览器请求一直挂着
  createReadStream(path).on('error', () => res.destroy()).pipe(res);
}

function db_safe(store) { return store.db; }

/** 榜单远端结果缓存（url|period → {at, data}）：面板每分钟轮询，远端一小时才变一次 */
const boardCache = new Map();
async function cachedBoard(state, period) {
  const key = `${state.url}|${period}|${state.enabled ? state.id : ''}`;
  const hit = boardCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const data = await fetchLeaderboard({
    url: state.url,
    id: state.enabled ? state.id : null, // 未参与时不发匿名 ID，最小暴露
    period,
  });
  boardCache.set(key, { at: Date.now(), data });
  return data;
}

/** Host 头是否指向本机（端口无关）；缺失 Host 的裸 HTTP/1.0 请求按本机放行 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '']);
function isLocalHost(host) {
  const h = String(host ?? '').toLowerCase().trim();
  // IPv6 字面量形如 [::1]:8787；IPv4/域名形如 127.0.0.1:8787
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d+$/, '');
  return LOCAL_HOSTS.has(name);
}

/**
 * 路由统一错误处理。
 * createServer 的 handler 是 async：任何冒泡出去的异常都是未处理 rejection，
 * Node 默认直接退出进程——一次 SQLITE_BUSY 就能让常驻面板整个消失。
 * 错误详情只进本地日志（可能含本地路径），响应体只给一句通用说明。
 */
/**
 * /api/session/:sid 的 ID 段 → 会话 ID，坏输入返回 null（调用方回 400）。
 * 会话 ID 原样来自上游：uuid、rollout-<时间>-<uuid>、anty-/session_ 前缀，也有文件名 stem 与
 * dsh 目录名——可含 `.`、`:`、空格等任意文件名字符，所以不用字符白名单，只拒空、超长与控制字符。
 * 查询走参数绑定，ID 不进 SQL 文本；残缺的百分号编码会让 decodeURIComponent 抛错，也按 400 处理。
 */
export function parseSessionId(segment) {
  let sid;
  try { sid = decodeURIComponent(segment); } catch { return null; }
  return /^[^\u0000-\u001f\u007f]{1,256}$/u.test(sid) ? sid : null;
}

export function withErrors(handler, log = () => {}) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      log(`request failed ${req?.url ?? '?'}: ${err?.message ?? err}`);
      if (res.headersSent) res.end();
      else json(res, 500, { error: 'request failed, see server log' });
    }
  };
}

/** 每日备份（VACUUM INTO 快照，保留最近 7 份） */
function scheduleBackup(store, log = () => {}) {
  const run = () => {
    const dir = join(DB_DIRPATH, 'backups');
    try {
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 10);
      const target = join(dir, `token-watcher-${stamp}.db`);
      try {
        store.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
      } catch (e) {
        if (!/already exists|已存在/i.test(e.message)) throw e;
      }
      // 只留最近 7 份
      const files = readdirSync(dir).filter(f => f.endsWith('.db')).sort();
      for (const f of files.slice(0, -7)) rmSync(join(dir, f));
      log(`backup ok: ${stamp}`);
    } catch (e) { log(`backup failed: ${e.message}`); }
  };
  setTimeout(run, 30_000).unref?.();
  setInterval(run, 24 * 3600_000).unref?.();
}

export function startServer({ store, scanner, balancePoller, claudePoller, cursorPoller, zcodePoller, port, log = () => {} }) {
  const clients = new Set();
  const notify = () => { for (const res of clients) res.write(`data: {"type":"update"}\n\n`); };
  // 后台任务（轮询器、监听、定时器）只在 listen 成功后启动：端口被占时调用方会换端口重试，
  // 提前启动的话每次失败都多留一份——重复打官方接口、榜单同一小时重复上报撞 429
  const startLifecycle = () => {
    scanner.on('update', notify);
    // 新事件可能带来新的 credit 轮次 → 重跑费率自学习再通知前端
    scanner.on('update', () => {
      try { learnWorkbuddyRates(store); } catch (e) { log(`rates: ${e.message}`); }
    });
    if (balancePoller) {
      balancePoller.onChange = notify;
      balancePoller.start();
    }
    if (claudePoller) {
      claudePoller.onChange = notify;
      claudePoller.start();
    } else {
      // 兜底：直接调用方（测试/自定义 server）没传 poller 时不至于完全没有官方配额
      claudePoller = new ClaudeUsagePoller(store, { log });
      claudePoller.onChange = notify;
      claudePoller.start();
    }
    if (cursorPoller) {
      cursorPoller.onChange = notify;
      cursorPoller.start();
    } else {
      cursorPoller = new CursorUsagePoller(store, { log });
      cursorPoller.onChange = notify;
      cursorPoller.start();
    }
    if (zcodePoller) {
      zcodePoller.onChange = notify;
      zcodePoller.start();
    } else {
      zcodePoller = new ZcodeQuotaPoller(store, { log });
      zcodePoller.onChange = notify;
      zcodePoller.start();
    }
    scheduleBackup(store, log);
    scheduleLeaderboardUpload(store, { log }); // 榜单上报（默认关闭时每次 tick 直接跳过）
    onPricesLoaded(notify);                          // 价格加载/刷新后推送前端
    onFxLoaded(notify);                              // 汇率加载/刷新后推送前端
    ensurePrices().catch(() => {});
    ensureFxRate({}).catch(() => {});
    // 离线模式没有可刷新的远端来源，不排这个定时任务
    if (isOffline()) log('离线模式：跳过汇率 / LiteLLM 牌价 / 余额的全部外网请求');
    else setInterval(() => ensurePrices({ force: true }).catch(() => {}), 24 * 3600_000).unref?.();
    try { learnWorkbuddyRates(store); } catch { /* 首次静默 */ }
  };

  const server = createServer(withErrors(async (req, res) => {
    // DNS rebinding 防护：只绑 127.0.0.1 挡不住恶意页面把自家域名解析到本机再来读面板。
    // 浏览器会如实带上它请求的主机名，本机访问只会是 127.0.0.1 / localhost / ::1。
    if (!isLocalHost(req.headers.host)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('forbidden host');
    }
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const device = parseDevice(url.searchParams.get('device') ?? 'all');
    const usageRoute = ['/api/summary', '/api/sessions', '/api/tool-activity', '/api/speed', '/api/export.csv'].includes(p)
      || p.startsWith('/api/session/');
    if (usageRoute && device === null) return json(res, 400, { error: 'invalid device' });

    if (p === '/api/alerts/config') {
      if (!['GET', 'PUT'].includes(req.method)) {
        res.setHeader('allow', 'GET, PUT');
        return json(res, 405, { error: 'method not allowed' });
      }
      if (req.method === 'GET') return json(res, 200, { ...await loadAlertsConfig(), defaults: defaultAlertsConfig() });
      if (req.headers.origin !== undefined) {
        let origin;
        try { origin = new URL(req.headers.origin); } catch { /* 非 URL 来源拒绝 */ }
        if (!origin || !['http:', 'https:'].includes(origin.protocol)
          || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
          || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
          return json(res, 403, { error: 'forbidden origin' });
        }
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json(res, 400, { error: 'Content-Type 必须为 application/json', details: [] });
      }
      // 逐块限流；不销毁 socket，确保客户端能收到 413。
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024) {
          json(res, 413, { error: '请求体不可超过 64KB' });
          return;
        }
        chunks.push(chunk);
      }
      let config;
      try { config = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return json(res, 400, { error: 'JSON 格式错误', details: ['请求体必须是有效 JSON'] }); }
      const details = validateAlertsConfig(config);
      if (details.length) return json(res, 400, { error: '告警配置校验失败', details });
      await saveAlertsConfig(config);
      notify();
      return json(res, 200, { config, defaults: defaultAlertsConfig(), config_error: null });
    }
    if (p === '/api/summary') {
      const days = parseRangeDays(url.searchParams.get('days'));
      try {
        return json(res, 200, await buildSummary(store, scanner.stats, days, {
          balanceStatus: balancePoller?.status?.() ?? [],
          device,
        }));
      } catch (err) {
        log(`summary error: ${err.message}`); // 详情仅进本地日志；错误消息可能含本地路径，不外发
        return json(res, 500, { error: 'summary failed, see server log' });
      }
    }
    if (p === '/api/sessions') {
      const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('day') || '')
        ? url.searchParams.get('day')
        : new Date().toLocaleDateString('sv-SE'); // 本地今天 YYYY-MM-DD
      const tool = url.searchParams.get('tool') || '';
      const rows = deviceDb(db_safe(store), device).prepare(`
        SELECT session_id, tool, MIN(ts) first_ts, MAX(ts) last_ts, COUNT(*) calls,
               SUM(total_tokens) total, MAX(total_tokens) peak, MAX(project) project,
               GROUP_CONCAT(DISTINCT model) models
        FROM events WHERE date(ts/1000, 'unixepoch', 'localtime') = ? ${tool ? 'AND tool = ?' : ''}
        GROUP BY tool, session_id ORDER BY total DESC LIMIT 60`)
        .all(...(tool ? [day, tool] : [day]));
      return json(res, 200, { day, device, sessions: rows });
    }
    if (p.startsWith('/api/session/')) {
      const sid = parseSessionId(p.slice('/api/session/'.length));
      if (sid === null) return json(res, 400, { error: 'bad id' });
      // 列表按 (tool, session_id) 分组，钻取也按这一对取；不带 tool 时保持旧行为（全部工具）
      const tool = url.searchParams.get('tool') || '';
      const rows = deviceDb(db_safe(store), device).prepare(`
        SELECT ts, model, input_tokens, cached_input, cache_write, output_tokens, total_tokens
        FROM events WHERE session_id = ? ${tool ? 'AND tool = ?' : ''} ORDER BY ts LIMIT 5000`)
        .all(...(tool ? [sid, tool] : [sid]));
      return json(res, 200, { session_id: sid, tool: tool || null, device, events: rows });
    }
    if (p === '/api/speed') {
      const days = parseRangeDays(url.searchParams.get('days'));
      const rows = deviceDb(db_safe(store), device).prepare(`
        SELECT model, tool, output_tokens, duration_ms FROM events
        WHERE ts >= ? AND duration_ms IS NOT NULL AND model IS NOT NULL`).all(localRangeStart(days));
      return json(res, 200, { days, device, models: modelSpeed(rows) });
    }
    if (p === '/api/tool-activity') {
      const days = parseRangeDays(url.searchParams.get('days'));
      const since = localRangeStart(days);
      const rows = deviceDb(db_safe(store), device).prepare(`
        SELECT name, tool, COUNT(*) n FROM tool_calls WHERE ts >= ?
        GROUP BY name, tool ORDER BY n DESC LIMIT 60`).all(since);
      const merged = new Map();
      for (const r of rows) {
        if (!merged.has(r.name)) merged.set(r.name, { name: r.name, n: 0, tools: {} });
        const m = merged.get(r.name);
        m.n += r.n;
        m.tools[r.tool] = (m.tools[r.tool] || 0) + r.n;
      }
      return json(res, 200, { days, device, tools: [...merged.values()].sort((a, b) => b.n - a.n).slice(0, 14) });
    }
    if (p === '/api/export.csv') {
      const days = parseRangeDays(url.searchParams.get('days'));
      const since = localRangeStart(days);
      const rows = deviceDb(db_safe(store), device).prepare(`
        SELECT date(ts/1000, 'unixepoch', 'localtime') d, tool,
               SUM(input_tokens) input, SUM(cached_input) cached, SUM(cache_write) cache_write,
               SUM(output_tokens) output, SUM(total_tokens) total, COUNT(*) calls
        FROM events WHERE ts >= ? GROUP BY d, tool ORDER BY d`).all(since);
      const esc = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
      const csv = 'day,tool,input,cached_input,cache_write,output,total,calls\n' +
        rows.map(r => [r.d, r.tool, r.input, r.cached, r.cache_write, r.output, r.total, r.calls].map(esc).join(',')).join('\n') + '\n';
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="token-watcher-${device === 'all' ? '' : device + '-'}${days || 'all'}d.csv"`,
      });
      return res.end(csv);
    }
    if (p === '/api/leaderboard') {
      const requestedPeriod = url.searchParams.get('period');
      const period = ['week', 'month'].includes(requestedPeriod) ? requestedPeriod : 'day';
      const st = getLeaderboardState(store);
      let board = null, error = null;
      if (isOffline()) error = '离线模式：跳过榜单服务请求';
      else {
        try { board = await cachedBoard(st, period); }
        catch (err) { error = String(err?.message ?? err).slice(0, 120); } // 榜单挂了不影响面板其余部分
      }
      return json(res, 200, {
        period,
        participating: {
          enabled: st.enabled,
          name: st.name,
          last_push_ms: st.last_push_ms,
          last_error: st.last_error,
        },
        board,
        error,
      });
    }
    if (p === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (p === '/vendor/echarts.min.js') return serveFile(res, ECHARTS_PATH, MIME['.js']);
    if (p === '/') return serveFile(res, join(WEB_DIR, 'index.html'));
    // 静态资源：限制在 web 目录内
    const webRoot = resolve(WEB_DIR);
    const safe = resolve(webRoot, '.' + p);
    if (safe.startsWith(webRoot + sep)) return serveFile(res, safe);
    res.writeHead(404); res.end();
  }, log));

  return new Promise((resolve, reject) => {
    const onEarlyError = (err) => reject(err); // 端口被占等 listen 错误：交给调用方决定递增端口还是报错退出
    server.once('error', onEarlyError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onEarlyError);
      startLifecycle();
      // listen 成功后的运行期错误不能再 reject（promise 已完成），也别变成 unhandled
      server.on('error', (err) => log(`server error: ${err?.message ?? err}`));
      log(`listening on http://127.0.0.1:${port}`);
      resolve(server);
    });
  });
}
