import { sep, resolve } from 'node:path';
import { DATA_DIR, SOURCES, EXTRA_ROOTS } from './config.js';
import { CACHE_DB, CACHE_SCOPE, CACHE_LOCAL_DB, cachedHistory } from './historyCache.js';
import { localDayStart } from './timeRange.js';

export const DEVICE_IDS = ['local', 'vps', 'windows', 'unknown'];
export const DEVICE_LABELS = { local: process.platform === 'darwin' ? 'Mac' : '本机',
  vps: 'VPS', windows: 'Windows', unknown: '未归属' };
export function parseDevice(value = 'all') {
  return value === 'all' || DEVICE_IDS.includes(value) ? value : null;
}
function inside(path, root) { return path === root || path.startsWith(root + sep); }
export function sourceDevice(path, { dataDir = DATA_DIR, sources = SOURCES, extraRoots = EXTRA_ROOTS } = {}) {
  const file = resolve(path);
  for (const [folder, device] of [['windows-usage', 'windows'], ['vps', 'vps']]) {
    if (inside(file, resolve(dataDir, 'remote', folder))) return device;
  }
  if (Object.values(extraRoots).flat().some(root => inside(file, resolve(root)))) return 'unknown';
  return sources.some(s => (s.t3Root && inside(file, resolve(s.t3Root))) ||
    (s.usageLog && inside(file, resolve(s.usageLog))) ||
    (s.roots || []).some(root => inside(file, resolve(root)))) ? 'local' : 'unknown';
}

const localDatabases = new WeakMap();
const usageTables = ['events', 'tool_calls', 'files'];

/** Local display queries opt in to these views. Unqualified queries from uploaders still read main. */
export function attachLocalUsage(db, path, localDb) {
  db.prepare('ATTACH DATABASE ? AS local_usage').run(path);
  try {
    for (const table of usageTables) {
      // Existing main databases can have extra columns or different migration order.
      const cols = db.prepare(`PRAGMA local_usage.table_info(${table})`).all()
        .map(c => '"' + c.name.replaceAll('"', '""') + '"').join(', ');
      db.exec(`CREATE TEMP VIEW display_${table} AS
        SELECT ${cols} FROM main.${table} UNION ALL SELECT ${cols} FROM local_usage.${table}`);
    }
    localDatabases.set(db, localDb);
  } catch (err) {
    for (const table of usageTables) db.exec(`DROP VIEW IF EXISTS temp.display_${table}`);
    db.exec('DETACH DATABASE local_usage');
    throw err;
  }
}

/** Read-only query scope. CTEs shadow only usage tables; account settings/quota remain global. */
export function deviceDb(db, device = 'all') {
  if (parseDevice(device) === null) throw new Error('Invalid device');
  const local = localDatabases.get(db);
  if (device === 'all' && !local) return db;
  const filter = device === 'all' ? '' : ` WHERE device = '${device}'`;
  const ctes = [...usageTables, 'credit_usage'].map(table => {
    const source = local && table !== 'credit_usage' ? 'temp.display_' + table : 'main.' + table;
    return `${table} AS (SELECT * FROM ${source}${filter})`;
  }).join(', ');
  return { [CACHE_DB]: db, [CACHE_SCOPE]: device, [CACHE_LOCAL_DB]: local, prepare(sql) {
    if (!/^\s*SELECT\b/i.test(sql)) throw new Error('Device scope only supports SELECT');
    return db.prepare(`WITH ${ctes} ${sql}`);
  } };
}

/** 在每个库内沿时间索引倒序读 15 条。直接对合并视图排序会扫描两边的全部事件。 */
export function recentEvents(db) {
  const fields = 'ts, tool, model, project, device, input_tokens, cached_input, cache_write, output_tokens, total_tokens';
  if (!db[CACHE_LOCAL_DB]) return db.prepare(`SELECT ${fields} FROM events ORDER BY ts DESC, id DESC LIMIT 15`).all();
  const device = db[CACHE_SCOPE];
  const filter = device === 'all' ? '' : 'WHERE device = ?';
  const top = schema => `SELECT id, ${fields} FROM ${schema}.events ${filter} ORDER BY ts DESC, id DESC LIMIT 15`;
  return db[CACHE_DB].prepare(`SELECT ${fields} FROM (
    SELECT * FROM (${top('main')}) UNION ALL SELECT * FROM (${top('local_usage')})
  ) ORDER BY ts DESC, id DESC LIMIT 15`).all(...(filter ? [device, device] : []));
}

export function deviceOverview(db, since, { now = Date.now() } = {}) {
  const boundary = localDayStart(now);
  const query = (start, end) => db.prepare(`SELECT device, COUNT(*) events, SUM(total_tokens) total,
    SUM(CASE WHEN ts >= ? THEN total_tokens ELSE 0 END) range_tokens,
    SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) range_events
    FROM events WHERE ts >= ? AND ts < ? GROUP BY device`).all(since, since, start, end);
  const totals = new Map();
  for (const row of [...cachedHistory(db, `devices:${since}`, boundary, b => query(0, b)),
    ...query(boundary, Number.MAX_SAFE_INTEGER)]) {
    const sum = totals.get(row.device) || { events: 0, total: 0, range_tokens: 0, range_events: 0 };
    for (const field of ['events', 'total', 'range_tokens', 'range_events']) sum[field] += row[field] || 0;
    totals.set(row.device, sum);
  }
  return DEVICE_IDS.map(id => ({ id, label: DEVICE_LABELS[id], events: 0, total: 0,
    range_tokens: 0, range_events: 0, ...totals.get(id) }));
}
