import { basename } from 'node:path';
import { normalizeModel } from '../models.js';
import { iterate, readSqlite, recentRows, rowidWindow } from './sqlite.js';

/**
 * 水位回看窗口。time_updated 是写入方提交前算好的时间戳，而同一个库可能有多个写入方
 * （并行子 agent、同时开的多个 OpenCode）：时间戳较小的行可能晚于较大的行提交。
 * 每轮往回多读一段，把这种乱序兜住；dedup 保证重读幂等。
 */
const UPDATED_LOOKBACK_MS = 60_000;

/**
 * OpenCode 采集器：直接读 `opencode.db`（只读，可与其 WAL 并发）。
 *
 * - `message` 表逐条 assistant 消息 = 一次 API 调用；用量在 `data` 这列 JSON 的 `tokens`
 *   （实测：session 表的 tokens_* 聚合列 == 各 message 之和，故 message 级不重不漏）。
 * - `part` 表 `data.type='tool'` 是工具调用。
 * - message 按 time_updated 水位增量，part 按 rowid 水位增量；dedup_key 兜底幂等
 *   （版本升级触发全量重扫时不会重复计数）。
 *
 * 口径：`tokens.total = input + output + cache.read + cache.write`，
 * 即 input 不含缓存、reasoning 已含在 output 内——与 Pi 相同，与库内公式同构。
 */
export async function collectOpencodeDb(store, { tool, path, state, version }) {
  const st = { msgUpdatedAt: 0, partMaxRowid: 0, ...(state ?? {}), _v: version };
  return readSqlite(path, state, db => {
    let inserted = 0;
    const sessDir = db.prepare('SELECT directory FROM session WHERE id = ?');

    /**
     * data 列只在 SQLite 里取字段，不整列读进 JS：part.data 里是完整的工具输出（读到的文件、
     * 命令输出），首次全量扫描时整表 .all() 会把几个 GB 的字符串一次性搬进堆里，
     * 直接 OOM（StatementSync.All → ColumnToValue）。坏 JSON 交给 json_valid 挡掉：
     * json_extract 遇到坏行会让整条查询报错，而旧逻辑只是跳过那一行。
     */
    const field = (path) => `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`;

    /**
     * message 不能按 rowid 增量：assistant 消息是"先插后改"——开始生成就插入一行（tokens 全 0），
     * 生成结束才原地 UPDATE 写入用量并刷新 time_updated。服务监听 -wal，生成过程中的写入
     * 就会触发扫描，扫描几乎总落在"已插入、未完成"的窗口里：0 用量被跳过、rowid 水位却越过了它，
     * 完成后的 UPDATE 再也读不到（实测 1.18.31 下漏掉八成消息）。按 time_updated 增量，
     * 被改过的行会重新进入视野；也顺带免疫了 rowid 复用问题。
     */
    const msgs = recentRows(db, st, {
      key: 'msgUpdatedAt', column: 'time_updated', lookback: UPDATED_LOOKBACK_MS, identity: m => m.id,
      select: `SELECT id, session_id, time_created, time_updated,
        ${field('$.role')} AS role, ${field('$.modelID')} AS model_id,
        ${field('$.time.created')} AS created,
        CASE WHEN json_valid(data) THEN json_type(data, '$.tokens') END AS tokens_type,
        ${field('$.tokens.input')} AS t_input, ${field('$.tokens.output')} AS t_output,
        ${field('$.tokens.reasoning')} AS t_reasoning,
        ${field('$.tokens.cache.read')} AS t_cache_read, ${field('$.tokens.cache.write')} AS t_cache_write
      FROM message`,
    });
    for (const m of msgs) {
      // user 消息没有 tokens：跳过，不能记成 0 用量的事件
      if (m.tokens_type !== 'object' || m.role !== 'assistant') continue;

      const ts = Number(m.created) || Number(m.time_created) || 0;
      if (!ts) continue;

      const input = m.t_input || 0;
      const cached = m.t_cache_read || 0;
      const cacheWrite = m.t_cache_write || 0;
      const output = m.t_output || 0;
      const total = input + cached + cacheWrite + output;
      if (total <= 0) continue;

      const dir = sessDir.get(m.session_id)?.directory;
      inserted += store.insertEvent({
        ts,
        tool,
        model: normalizeModel(m.model_id),
        session_id: m.session_id,
        project: dir ? basename(dir) : null,
        input_tokens: input,
        cached_input: cached,
        cache_write: cacheWrite,
        output_tokens: output,
        reasoning_tokens: m.t_reasoning || 0,
        total_tokens: total,
        dedup_key: `${tool}:${m.id}`,
      });
    }

    // part 会随 message 级联删除。只核对边界行的身份，避免读取大段工具输出。
    const partWindow = rowidWindow(db, st, 'partMaxRowid', 'part', 'id, session_id, time_created');
    const parts = iterate(db, `
      SELECT * FROM (
        SELECT id, session_id, time_created,
          ${field('$.type')} AS type, ${field('$.tool')} AS name,
          ${field('$.callID')} AS call_id, ${field('$.state.time.start')} AS started
        FROM part WHERE rowid > ? AND rowid <= ? ORDER BY rowid
      ) WHERE type = 'tool'`, partWindow.after, partWindow.top);
    for (const p of parts) {
      if (!p.name || typeof p.name !== 'string') continue;
      const ts = Number(p.started) || Number(p.time_created) || 0;
      if (!ts) continue;
      store.insertToolCall({
        ts, tool, name: p.name, session_id: p.session_id,
        dedup_key: `${tool}:tc:${p.call_id || p.id}`,
      });
    }
    return { inserted, state: st };
  });
}
