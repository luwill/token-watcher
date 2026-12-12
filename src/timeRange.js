import { CACHE_DB } from './historyCache.js';

const registered = new WeakSet();

export function dayKey(ts) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (!Number.isFinite(d.getTime())) return null;
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地自然日分组。由 Node 转换毫秒时间戳，避免 SQLite 每一行都调用系统 localtime。
 * 按实际连接注册，设备视图和主库共享。保留普通 SQL 适配器的回退路径。 */
export function localDaySql(db) {
  const connection = db[CACHE_DB] || db;
  if (typeof connection.function !== 'function') return "date(ts/1000, 'unixepoch', 'localtime')";
  if (!registered.has(connection)) {
    // 同一连接顺序扫描，复用日期对象和最近的标签。逐行取本地年月日，不能假设每天固定 24 小时。
    const date = new Date(0);
    let last, label;
    connection.function('tw_local_day', { directOnly: true }, ts => {
      if (ts == null) return null;
      date.setTime(ts);
      const current = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
      if (current !== last) {
        last = current;
        label = dayKey(date);
      }
      return label;
    });
    registered.add(connection);
  }
  return 'tw_local_day(ts)';
}

/** 日期无效时返回空区间，防止 2 月 30 日被 JS 自动改成 3 月。 */
export function dayBounds(day) {
  const start = new Date(day + 'T00:00:00');
  if (dayKey(start) !== day) return [0, 0];
  const next = new Date(start);
  next.setDate(next.getDate() + 1);
  next.setHours(0, 0, 0, 0);
  return [start.getTime(), next.getTime()];
}

/** 本地自然日零点；按日历移动，跨夏令时也不多算或少算一天。 */
export function localDayStart(now = Date.now(), offset = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + offset);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 含今天的最近 N 个本地自然日；0 表示全部历史。 */
export function localRangeStart(days, now = Date.now()) {
  return days > 0 ? localDayStart(now, 1 - days) : 0;
}
