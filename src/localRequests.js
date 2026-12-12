import { createHash } from 'node:crypto';

// 只接受明确的响应 ID，不能把会话 ID、模型、时间或相近用量当作请求身份。
export function responseTrace(id) {
  if (typeof id !== 'string' || !/^resp_[a-zA-Z0-9_-]{8,256}$/.test(id)) return null;
  return 'local-codex:' + createHash('sha256').update(id).digest('hex');
}

const fields = ['input_tokens', 'cached_input', 'cache_write', 'output_tokens', 'reasoning_tokens', 'total_tokens'];
const sameUsage = (a, b) => fields.every(k => (a[k] ?? 0) === (b[k] ?? 0));

/** 已确认的 DSH 副本移出统计，保留规范化行供原生记录重新构建时恢复。 */
export function localRequests(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_local_response ON events(trace_id) WHERE trace_id GLOB 'local-codex:*';
    CREATE TABLE IF NOT EXISTS dsh_codex_pairs (
      dsh_key TEXT PRIMARY KEY, codex_key TEXT NOT NULL UNIQUE, dsh_json TEXT NOT NULL
    )`);
  const byTrace = db.prepare(`SELECT * FROM events WHERE trace_id GLOB 'local-codex:*' AND trace_id = ?
    AND +tool IN ('dsh', 'codex') LIMIT 3`);
  const byKey = db.prepare('SELECT * FROM events WHERE dedup_key = ?');
  const mark = db.prepare(`UPDATE events SET trace_id = ? WHERE dedup_key = ?
    AND (trace_id IS NULL OR trace_id = 'dsh:unverified')`);
  const archive = db.prepare('INSERT OR IGNORE INTO dsh_codex_pairs VALUES (?, ?, ?)');
  const drop = db.prepare("DELETE FROM events WHERE tool = 'dsh' AND dedup_key = ?");
  const previous = db.prepare('SELECT dsh_json FROM dsh_codex_pairs WHERE dsh_key = ?');
  const paired = key => {
    const saved = previous.get(key);
    return saved && JSON.parse(saved.dsh_json);
  };
  const range = db.prepare('SELECT * FROM dsh_codex_pairs WHERE codex_key >= ? AND codex_key < ?');
  const unlink = db.prepare('DELETE FROM dsh_codex_pairs WHERE dsh_key = ?');
  return {
    // 事务内同时检查存量与配对档案，防止重试沿用原键覆盖另一响应。
    pendingDsh(e) {
      let old = paired(e.dedup_key);
      if (e.trace_id?.startsWith('local-codex:')) {
        const trace = old?.trace_id ?? byKey.get(e.dedup_key)?.trace_id;
        if (trace?.startsWith('local-codex:') && trace !== e.trace_id) {
          e = { ...e, dedup_key: e.dedup_key + ':' + e.trace_id };
          old = paired(e.dedup_key);
        }
      }
      if (!old) return e;
      // 老快照可能只有早期的 chunk，重放时不重复入账。
      if (old.output_tokens >= e.output_tokens) return null;
      // 完整回复比早先已配对的流式片段更长。先解除旧关联，等原生侧也补齐再核对。
      unlink.run(e.dedup_key);
      return e;
    },

    match(e, key, device, added) {
      // 旧版本已入账的事件可以补证据，不能让缺失或冲突的证据覆盖已有 ID。
      if (!added) {
        const old = byKey.get(key);
        if (!old || old.tool !== e.tool || !sameUsage(old, e) ||
            (old.device !== 'unknown' && old.device !== device) ||
            (old.trace_id && old.trace_id !== 'dsh:unverified' && old.trace_id !== e.trace_id)) return 0;
        if (old.trace_id !== e.trace_id) mark.run(e.trace_id, key);
      }
      if (e.trace_id === 'dsh:unverified') return added;
      const rows = byTrace.all(e.trace_id);
      if (rows.length !== 2) return added;
      const current = rows.find(r => r.dedup_key === key);
      if (!current) return added;
      // 外层设备标记在 insertEvent 返回后执行。
      if (current.device === 'unknown') current.device = device;
      const native = rows.find(r => r.tool === 'codex');
      const wrapper = rows.find(r => r.tool === 'dsh');
      if (!native || !wrapper || native.device === 'unknown' || native.device !== wrapper.device ||
          !sameUsage(native, wrapper)) return added;
      if (!archive.run(wrapper.dedup_key, native.dedup_key, JSON.stringify(wrapper)).changes) return added;
      drop.run(wrapper.dedup_key);
      return 0;
    },

    // dropStaleCodexRows 只清当前 rollout。扫描事务回滚时档案和两边的行同时回滚。
    restore(stem, insert) {
      for (const saved of range.all('codex:file:' + stem + ':', 'codex:file:' + stem + ';')) {
        if (byKey.get(saved.codex_key)) continue;
        unlink.run(saved.dsh_key);
        if (!byKey.get(saved.dsh_key)) insert(JSON.parse(saved.dsh_json));
      }
    },
  };
}
