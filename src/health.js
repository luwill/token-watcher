import { SOURCES } from './config.js';
import { localDayStart } from './timeRange.js';
import { cachedHistory } from './historyCache.js';

/**
 * 数据源健康自检：
 * - error：本轮扫描有解析错误（格式漂移的最直接信号）
 * - stale：数据文件最近 30 分钟内在写入，但 30 分钟内没有解析出新事件（静默失败信号）
 * - unavailable：本轮读取失败。missing：所有文件根都未发现，可能尚未安装或未挂载
 * - empty：从未采集到事件
 * - ok：其余（含"只是没在用"——不误报）
 * doctor 命令复用同一份逻辑（导出），两处口径必须一致。
 */
export function computeHealth(db, scannerStats, now = Date.now()) {
  // 从注册表推导，不再另抄一份：手抄的清单在新增数据源时必漏，
  // 漏掉的源不会报错，只是从健康自检里静默消失——正是这类检查最不该有的失效方式。
  const tools = SOURCES.map(s => s.tool);
  // 各源事件数要数全部历史：今天 0 点前的部分走历史缓存（historyCache.js），只现数今天
  // 网关补记也随历史失效。单独按工具查询会在每次刷新时重新扫描该工具或设备的全部记录。
  const gatewayRow = "tool = 'ccmr' AND dedup_key >= 'ccmr-gateway:' AND dedup_key < 'ccmr-gateway;'";
  const countsSince = (since, until = Number.MAX_SAFE_INTEGER) => db.prepare(`
    SELECT tool, COUNT(*) n, MAX(ts) last_ts,
      COUNT(*) FILTER (WHERE ${gatewayRow}) gateway_n,
      COALESCE(SUM(total_tokens) FILTER (WHERE ${gatewayRow}), 0) gateway_tokens,
      SUM(CASE WHEN tool = 'antigravity' AND usage_quality IN (1, 2) THEN total_tokens ELSE 0 END) estimated_tokens
    FROM events WHERE ts >= ? AND ts < ? GROUP BY tool`).all(since, until);
  const evByTool = new Map();
  const todayStart = localDayStart(now);
  for (const r of [...cachedHistory(db, 'toolCounts', todayStart, (b) => countsSince(0, b)), ...countsSince(todayStart)]) {
    const m = evByTool.get(r.tool);
    if (m) {
      m.n += r.n;
      m.gateway_n += r.gateway_n;
      m.gateway_tokens += r.gateway_tokens;
      m.estimated_tokens += r.estimated_tokens;
      m.last_ts = Math.max(m.last_ts, r.last_ts);
    } else evByTool.set(r.tool, { ...r });
  }
  return tools.map(tool => {
    const ev = evByTool.get(tool) ?? { n: 0, last_ts: null };
    // 积分账本也算"有数据"（Qoder 等源本地只报积分不报 token——卡在积分卡上，健康不该误报"无数据"）
    const cr = db.prepare(
      'SELECT COUNT(*) n, MAX(ts) last_ts FROM credit_usage WHERE tool = ?').get(tool);
    const dataRows = ev.n + cr.n;
    const lastTs = Math.max(ev.last_ts ?? 0, cr.last_ts ?? 0) || null;
    // T3 shares one SQLite file across drivers. Its mtime can change while Cursor is idle.
    // Preserve the physical mtime for diagnostics and use Cursor activity only for stale.
    const shared = tool === 'cursor' && SOURCES.find(s => s.tool === tool)?.t3Root;
    const f = shared ? db.prepare(`SELECT COUNT(*) n, MAX(mtime_ms) max_mtime,
      MAX(CASE WHEN path = ? THEN
        CASE WHEN json_valid(state_json) THEN json_extract(state_json, '$.lastCursorTurnMs') END
        ELSE mtime_ms END) activity FROM files WHERE tool = ?`).get(shared, tool)
      : db.prepare('SELECT COUNT(*) n, MAX(mtime_ms) max_mtime FROM files WHERE tool = ?').get(tool);
    const activity = shared ? f.activity : f.max_mtime;
    const st = scannerStats[tool] || {};
    let status = 'ok';
    // 错误优先于"无数据"：上游改格式后首轮就解析失败的源正是"有文件、零事件"，
    // 报 empty 会让 doctor 放行这个最该报警的场景
    if ((st.parse_errors || 0) > 0) status = 'error';
    else if (st.read_errors > 0) status = 'unavailable';
    else if (st.roots_missing > 0 && !st.roots_found) status = 'missing';
    else if (!dataRows) status = 'empty';
    else if (activity && lastTs &&
             activity > now - 30 * 60_000 &&
             activity - lastTs > 30 * 60_000) status = 'stale';
    // ccmr：网关用量日志补记了多少 transcript 没落盘、厂商照样计费的请求（健康条悬浮可见）
    const gateway = tool === 'ccmr' ? { n: ev.gateway_n || 0, t: ev.gateway_tokens || 0 } : null;
    return {
      tool, status,
      ...(gateway ? { gateway_supplement: gateway } : {}),
      ...(ev.estimated_tokens ? { estimated_tokens: ev.estimated_tokens } : {}),
      events: ev.n,
      last_event_ts: lastTs,
      files: f.n,
      last_file_mtime: f.max_mtime,
      parse_errors: st.parse_errors || 0,
      read_errors: st.read_errors || 0,
      roots_found: st.roots_found ?? null,
      roots_missing: st.roots_missing ?? null,
      last_error: st.last_error || null,
      last_scan_ms: st.last_scan_ms || null,
    };
  });
}
