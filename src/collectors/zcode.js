import { basename } from 'node:path';
import { normalizeModel } from '../models.js';
import { iterate, readSqlite, recordSqliteTool, rowidWindow } from './sqlite.js';

/**
 * ZCode 采集器：直接读 `~/.zcode/cli/db/db.sqlite` 的 model_usage 表（只读，可与其 WAL 并发）。
 *
 * - rowid 水位增量：model_usage 通常只追加，核对边界行再按水位读取，dedup_key = zcode:{id} 兜底幂等。
 * - 口径（实测 computed_total = input + output 推得）：input_tokens 含 cache_read（OpenAI 风格），
 *   入库时拆为 新输入/缓存命中；total = input + cache_write + output。
 */
export async function collectZcodeDb(store, { path, state, version }) {
  const st = { maxRowid: 0, toolMaxRowid: 0, ...state, _v: version };
  return readSqlite(path, state, db => {
    let inserted = 0;
    // 工具调用水位（tool_usage 表）
    const toolWindow = rowidWindow(db, st, 'toolMaxRowid', 'tool_usage', 'session_id, tool_name, started_at');
    const tools = iterate(db, `
      SELECT rowid AS rid, session_id, tool_name, started_at FROM tool_usage
      WHERE rowid > ? AND rowid <= ? ORDER BY rowid`, toolWindow.after, toolWindow.top);
    for (const t of tools) {
      if (!Number.isFinite(t.started_at) || !t.tool_name) continue;
      recordSqliteTool(store, 'zcode', t.rid, t.session_id, t.tool_name, t.started_at);
    }

    const sessDir = db.prepare('SELECT directory FROM session WHERE id = ?');
    const usage = rowidWindow(db, st, 'maxRowid', 'model_usage', 'id, session_id, started_at');
    const rows = iterate(db, `
      SELECT id, session_id, model_id, started_at,
             input_tokens, output_tokens, reasoning_tokens,
             cache_creation_input_tokens, cache_read_input_tokens
      FROM model_usage WHERE rowid > ? AND rowid <= ? ORDER BY rowid`, usage.after, usage.top);
    for (const r of rows) {
      if (!Number.isFinite(r.started_at)) continue;
      const inputRaw = r.input_tokens || 0;
      const cached = Math.min(r.cache_read_input_tokens || 0, inputRaw); // 防御：cached 不超 input
      const cacheWrite = r.cache_creation_input_tokens || 0;
      const output = r.output_tokens || 0;
      const total = inputRaw + cacheWrite + output;
      if (total <= 0) continue;
      const dir = sessDir.get(r.session_id)?.directory;
      inserted += store.insertEvent({
        ts: r.started_at,
        tool: 'zcode',
        model: normalizeModel(r.model_id),
        session_id: r.session_id,
        project: dir ? basename(dir) : null,
        input_tokens: inputRaw - cached,
        cached_input: cached,
        cache_write: cacheWrite,
        output_tokens: output,
        reasoning_tokens: r.reasoning_tokens || 0,
        total_tokens: total,
        dedup_key: `zcode:${r.id}`,
      });
    }
    return { inserted, state: st };
  });
}
