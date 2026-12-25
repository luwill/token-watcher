import { modelSpeed } from './speed.js';
import { defaultAlertsConfig, validateAlertsConfig, loadAlertsConfig, saveAlertsConfig } from './alerts.js';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { extname, join, resolve, dirname, sep } from 'node:path';
import { WEB_DIR, ECHARTS_PATH, DB_PATH, isOffline } from './config.js';
import { learnWorkbuddyRates } from './rates.js';
import { buildSummary } from './summary.js';
import { ClaudeUsagePoller } from './claudeUsage.js';
import { loadQuotaPolling, saveQuotaPolling, validateQuotaPolling } from './quotaPolling.js';
import { ZcodeQuotaPoller } from './zcodeQuota.js';
import { CursorUsagePoller } from './cursorUsage.js';
import { ensurePrices, setOnChange as onPricesLoaded } from './litellm.js';
import { ensureFxRate, setOnChange as onFxLoaded } from './fx.js';
import { scheduleLeaderboardUpload, getLeaderboardState, fetchLeaderboard } from './leaderboard.js';
import { localRangeStart, localDaySql } from './timeRange.js';
import { buildSessions } from './sessions.js';
import { deviceDb, parseDevice } from './devices.js';

// 保留旧的模块入口。查询与诊断可脱离 HTTP 服务单独使用。
export { buildSummary };
export { computeHealth } from './health.js';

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
  let quotaPolling;
  const notify = () => { for (const res of clients) res.write(`data: {"type":"update"}\n\n`); };
  // 后台任务（轮询器、监听、定时器）只在 listen 成功后启动：端口被占时调用方会换端口重试，
  // 提前启动的话每次失败都多留一份——重复打官方接口、榜单同一小时重复上报撞 429
  const startLifecycle = () => {
    scanner.on('update', notify);
    scanner.on('health', notify);
    // 新事件可能带来新的 credit 轮次 → 重跑费率自学习再通知前端
    scanner.on('update', () => {
      try { learnWorkbuddyRates(store); } catch (e) { log(`rates: ${e.message}`); }
    });
    if (balancePoller) {
      balancePoller.onChange = notify;
      balancePoller.start();
    }
    claudePoller ??= new ClaudeUsagePoller(store, { log });
    cursorPoller ??= new CursorUsagePoller(store, { log });
    zcodePoller ??= new ZcodeQuotaPoller(store, { log });
    // 先读本机开关，再决定是否启动首次查询。GET 返回实际生效的配置。
    quotaPolling = loadQuotaPolling();
    claudePoller.onChange = notify;
    if (quotaPolling.config['claude-code']) claudePoller.start();
    else claudePoller.stop?.();
    server.once('close', () => claudePoller.stop?.());
    for (const poller of [cursorPoller, zcodePoller]) {
      poller.onChange = notify;
      poller.start();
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

    if (p === '/api/quota-polling' || p === '/api/alerts/config') {
      if (!['GET', 'PUT'].includes(req.method)) {
        res.setHeader('allow', 'GET, PUT');
        return json(res, 405, { error: 'method not allowed' });
      }
      if (req.method === 'GET') {
        if (p === '/api/quota-polling') return json(res, 200, quotaPolling);
        return json(res, 200, { ...await loadAlertsConfig(), defaults: defaultAlertsConfig() });
      }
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
      if (p === '/api/quota-polling') {
        const details = validateQuotaPolling(config);
        if (details.length) return json(res, 400, { error: '额度查询配置校验失败', details });
        // 保存失败保留原状态。同一事件循环中完成写入和切换，避免并发保存乱序。
        saveQuotaPolling(config);
        if (config['claude-code'] !== quotaPolling.config['claude-code']) {
          if (config['claude-code']) claudePoller.start();
          else claudePoller.stop?.();
        }
        quotaPolling = { config, config_error: null };
        notify();
        return json(res, 200, quotaPolling);
      }
      const details = validateAlertsConfig(config);
      if (details.length) return json(res, 400, { error: '告警配置校验失败', details });
      await saveAlertsConfig(config);
      notify();
      return json(res, 200, { config, defaults: defaultAlertsConfig(), config_error: null });
    }
    if (p === '/api/summary') {
      const days = parseRangeDays(url.searchParams.get('days'));
      try {
        const summary = await buildSummary(store, scanner.stats, days, {
          balanceStatus: balancePoller?.status?.() ?? [],
          device,
        });
        // 关闭时不再展示缓存的官方快照，保留本地日志推算的 5 小时窗口。
        if (!quotaPolling.config['claude-code']) summary.quota.claude_usage = null;
        // 账号轮询和日志解析独立。错误详情可能含响应内容或配置，不转发到面板。
        for (const [tool, poller] of [['claude-code', claudePoller], ['cursor', cursorPoller], ['zcode', zcodePoller]]) {
          const h = summary.health.find(row => row.tool === tool);
          if (h && poller?.status?.()?.error) h.poll_error = tool === 'cursor' ? '用量刷新失败' : '配额刷新失败';
        }
        return json(res, 200, summary);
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
      const rows = buildSessions(deviceDb(store.db, device), { day, tool, limit: 60 });
      return json(res, 200, { day, device, sessions: rows });
    }
    if (p.startsWith('/api/session/')) {
      const sid = parseSessionId(p.slice('/api/session/'.length));
      if (sid === null) return json(res, 400, { error: 'bad id' });
      // 列表按 (tool, session_id) 分组，钻取也按这一对取；不带 tool 时保持旧行为（全部工具）
      const tool = url.searchParams.get('tool') || '';
      const rows = deviceDb(store.db, device).prepare(`
        SELECT ts, model, input_tokens, cached_input, cache_write, output_tokens, total_tokens
        FROM events WHERE session_id = ? ${tool ? 'AND tool = ?' : ''} ORDER BY ts LIMIT 5000`)
        .all(...(tool ? [sid, tool] : [sid]));
      return json(res, 200, { session_id: sid, tool: tool || null, device, events: rows });
    }
    if (p === '/api/speed') {
      const days = parseRangeDays(url.searchParams.get('days'));
      const rows = deviceDb(store.db, device).prepare(`
        SELECT model, tool, output_tokens, duration_ms FROM events
        WHERE ts >= ? AND duration_ms IS NOT NULL AND model IS NOT NULL`).all(localRangeStart(days));
      return json(res, 200, { days, device, models: modelSpeed(rows) });
    }
    if (p === '/api/tool-activity') {
      const days = parseRangeDays(url.searchParams.get('days'));
      const since = localRangeStart(days);
      const rows = deviceDb(store.db, device).prepare(`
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
      const rows = deviceDb(store.db, device).prepare(`
        SELECT ${localDaySql(store.db)} d, tool,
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
