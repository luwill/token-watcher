import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// 打开成功后，首次读取 schema 或 WAL 仍可能报忙。只返回固定错误码，
// 不把 SQLite 的原始消息或源路径带入面板。损坏/表结构异常交给解析错误处理。
const READ_ERRORS = new Map([
  [3, 'SQLITE_PERM'], [5, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'], [8, 'SQLITE_READONLY'],
  [10, 'SQLITE_IOERR'], [14, 'SQLITE_CANTOPEN'], [15, 'SQLITE_PROTOCOL'], [23, 'SQLITE_AUTH'],
]);

export function readSqlite(path, previous, collect) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('BEGIN');
    const result = collect(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // SQLite 扩展错误码的低 8 位是主码。
    const reason = READ_ERRORS.get(err.errcode & 0xff);
    if (!reason && db) throw err;
    return { inserted: 0, state: previous, skip: true, reason: reason ?? 'SQLITE_CANTOPEN' };
  } finally { db?.close(); }
}

function digest(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 20);
}

// 两台机器上的自增号可能相同；镜像同一条调用时其会话、时间、工具名也相同。
// 保留原来的行号以区分同毫秒内完全相同的多次调用，不把本机路径写入键。
export function recordSqliteTool(store, tool, id, session, name, ts) {
  const legacyKey = `${tool}:tc:${id}`;
  const key = `${legacyKey}:${digest([session, ts, name])}`;
  store.insertToolCall({ ts, tool, name, session_id: session, dedup_key: key }, legacyKey);
}

// Node 22.13 的 iterator 仅持有原生指针，读完前必须保留语句强引用。
export function iterate(db, sql, ...params) {
  const statement = db.prepare(sql);
  const rows = statement.iterate(...params);
  Object.defineProperty(rows, 'statementRef', { value: statement });
  return rows;
}

// 同一个只读事务中核对上次边界与本次上界。仅比较 MAX(rowid) 会漏掉
// 两次扫描间删尾再插入、复用旧行号的记录。表名和投影均为采集器内固定 SQL。
export function rowidWindow(db, state, key, table, columns) {
  const select = `SELECT rowid AS rid, ${columns} FROM ${table}`;
  const last = db.prepare(select + ' ORDER BY rowid DESC LIMIT 1').get();
  const top = last?.rid ?? 0;
  const prev = state[key], anchor = key + 'Anchor';
  const signature = last && digest(last);
  let after = 0;
  if (prev > 0 && prev <= top && state[anchor]) {
    const old = prev === top ? last : db.prepare(select + ' WHERE rowid = ?').get(prev);
    if (old && state[anchor] === (prev === top ? signature : digest(old))) after = prev;
  }
  state[key] = top;
  state[anchor] = signature;
  return { after, top };
}

// 时间水位保留原有乱序回看窗。若窗口内连上次最新的记录都不见了，
// 可能换过整份快照或清过表，再补读窗口之前的部分，并按新表实际最大时间设水位。
export function* recentRows(db, state, { key, column, lookback, identity, select }) {
  const anchor = key + 'Anchor', previous = state[key];
  const since = state[anchor] ? Math.max(0, previous - lookback) : 0;
  let found = since === 0, latest;
  const read = function* (condition, ...params) {
    for (const row of iterate(db, `${select} WHERE ${condition} ORDER BY ${column}`, ...params)) {
      const ts = Number(row[column]) || 0;
      if (!found && ts >= previous && digest(identity(row)) === state[anchor]) found = true;
      if (!latest || ts > Number(latest[column])) latest = row;
      yield row;
    }
  };
  yield* read(column + ' > ?', since);
  if (!found) yield* read(`${column} > 0 AND ${column} <= ?`, since);
  state[key] = Number(latest?.[column]) || 0;
  state[anchor] = latest && digest(identity(latest));
}
