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
 * 同时兼容两代三表结构（任一代存在部分表但缺表时抛错交由 parse_errors 报警）：
 * - v1（OpenCode <2.5）：`session` / `message`（`$.role`、`$.modelID`）/ `part`（无 `time_updated`，按 rowid 水位）
 * - v2（OpenCode 2.5+）：`session_v2` / `session_message`（`type` 列、`$.model.id`）/
 *   `session_part`（`(message_id, ordinal)` 复合主键、带 `time_updated`，消息与工具行均"先插占位、完成后原地 UPDATE"）
 *
 * 口径：遵循项目统一的四项公式 `total = input + cache.read + cache.write + output`，
 * `reasoning_tokens` 仅作信息列记录，不重复计入 `total`。
 */
const field = (path) => `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`;
// SQLite json_extract 会把 JSON true/false 映射成 1/0，且超 MAX_SAFE_INTEGER 的 64 位整数在 node:sqlite
// 读成 JS number 时会直接抛 ERR_OUT_OF_RANGE 中断整表扫描；在 SQL 层将整数转 TEXT、布尔标非法后交 JS 校验。
const tokenField = (path) => `CASE
  WHEN NOT json_valid(data) OR json_type(data, '${path}') IS NULL OR json_type(data, '${path}') = 'null' THEN NULL
  WHEN json_type(data, '${path}') = 'integer' THEN CAST(json_extract(data, '${path}') AS TEXT)
  WHEN json_type(data, '${path}') IN ('real', 'text') THEN json_extract(data, '${path}')
  ELSE 'invalid'
END`;

const nonNegInt = (v) => {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : NaN;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const b = BigInt(v.trim());
    return b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : NaN;
  }
  return NaN;
};

const SCHEMAS = [
  {
    session: 'session',
    message: 'message',
    part: 'part',
    partMode: 'rowid',
    msgKey: 'msgUpdatedAt',
    partKey: 'partMaxRowid',
    sessSql: 'SELECT directory, NULL AS model_id FROM session WHERE id = ?',
    msgSelect: `SELECT id, session_id, time_created, time_updated,
      ${field('$.role')} AS role, ${field('$.modelID')} AS model_id,
      ${field('$.time.created')} AS created,
      CASE WHEN json_valid(data) THEN json_type(data, '$.tokens') END AS tokens_type,
      ${tokenField('$.tokens.input')} AS t_input, ${tokenField('$.tokens.output')} AS t_output,
      ${tokenField('$.tokens.reasoning')} AS t_reasoning,
      ${tokenField('$.tokens.cache.read')} AS t_cache_read, ${tokenField('$.tokens.cache.write')} AS t_cache_write
    FROM message`,
    partColumns: 'id, session_id, time_created',
    partSelect: `SELECT * FROM (
      SELECT id, session_id, time_created,
        ${field('$.type')} AS type, ${field('$.tool')} AS name,
        NULLIF(${field('$.callID')}, '') AS call_id, ${field('$.state.time.start')} AS started
      FROM part WHERE rowid > ? AND rowid <= ? ORDER BY rowid
    ) WHERE type = 'tool'`,
  },
  {
    session: 'session_v2',
    message: 'session_message',
    part: 'session_part',
    partMode: 'updated',
    msgKey: 'v2MsgUpdatedAt',
    partKey: 'v2PartUpdatedAt',
    sessSql: `SELECT directory,
      CASE WHEN json_valid(model) THEN json_extract(model, '$.id') END AS model_id
    FROM session_v2 WHERE id = ?`,
    msgSelect: `SELECT id, session_id, time_created, time_updated,
      COALESCE(type, ${field('$.role')}) AS role,
      COALESCE(${field('$.model.id')}, ${field('$.modelID')}) AS model_id,
      ${field('$.time.created')} AS created,
      CASE WHEN json_valid(data) THEN json_type(data, '$.tokens') END AS tokens_type,
      ${tokenField('$.tokens.input')} AS t_input, ${tokenField('$.tokens.output')} AS t_output,
      ${tokenField('$.tokens.reasoning')} AS t_reasoning,
      ${tokenField('$.tokens.cache.read')} AS t_cache_read, ${tokenField('$.tokens.cache.write')} AS t_cache_write
    FROM session_message`,
    // v2 工具行同样会先插占位、执行后原地 UPDATE 并推进 time_updated。
    // 时间戳直接使用不可变的 time_created 列，避免半成品首扫与终态重扫因 data 内字段后补而取到不同 ts；
    // 若首扫时尚无 call_id 先以 message_id:ordinal 入库，后续补齐 call_id 时由 insertToolCall 原地换键。
    partSelect: `SELECT (message_id || ':' || ordinal) AS id, session_id, time_created, time_updated,
      COALESCE(type, ${field('$.type')}) AS type,
      COALESCE(${field('$.name')}, ${field('$.tool')}) AS name,
      NULLIF(COALESCE(call_id, ${field('$.id')}, ${field('$.callID')}), '') AS call_id,
      time_created AS started
    FROM session_part`,
  },
];

export async function collectOpencodeDb(store, { tool, path, state, version }) {
  const st = { msgUpdatedAt: 0, partMaxRowid: 0, ...(state ?? {}), _v: version };
  return readSqlite(path, state, db => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
    const countPresent = (s) => [s.session, s.message, s.part].filter(t => tables.has(t)).length;
    // Some dual-write builds keep tools in v1 part and inline v2 content.
    // Read both sets of messages by id, without advancing a missing part cursor.
    const dual = countPresent(SCHEMAS[0]) === 3 && tables.has('session_v2') &&
      tables.has('session_message') && !tables.has('session_part');
    for (const s of SCHEMAS) {
      const n = countPresent(s);
      if (dual && s.part === 'session_part') continue;
      if (n > 0 && n < 3) throw new Error(`incomplete OpenCode schema (${s.session})`);
    }
    const active = dual ? SCHEMAS : SCHEMAS.filter(s => countPresent(s) === 3);
    if (!active.length) throw new Error('missing OpenCode session/message/part tables');

    let inserted = 0;
    for (const schema of active) {
      st[schema.msgKey] ??= 0;
      st[schema.partKey] ??= 0;
      const sessInfo = db.prepare(schema.sessSql);

      /**
       * data 列只在 SQLite 里取字段，不整列读进 JS：part.data 里是完整的工具输出（读到的文件、
       * 命令输出），首次全量扫描时整表 .all() 会把几个 GB 的字符串一次性搬进堆里，
       * 直接 OOM（StatementSync.All → ColumnToValue）。坏 JSON 交给 json_valid 挡掉。
       */
      const msgs = recentRows(db, st, {
        key: schema.msgKey, column: 'time_updated', lookback: UPDATED_LOOKBACK_MS, identity: m => m.id,
        select: schema.msgSelect,
      });
      for (const m of msgs) {
        if (m.tokens_type !== 'object' || m.role !== 'assistant') continue;

        const ts = Number(m.created) || Number(m.time_created) || 0;
        if (!ts) continue;

        const input = nonNegInt(m.t_input);
        const cached = nonNegInt(m.t_cache_read);
        const cacheWrite = nonNegInt(m.t_cache_write);
        const output = nonNegInt(m.t_output);
        const reasoning = nonNegInt(m.t_reasoning);
        if (![input, cached, cacheWrite, output, reasoning].every(Number.isSafeInteger)) continue;
        const total = input + cached + cacheWrite + output;
        if (!Number.isSafeInteger(total) || total <= 0) continue;

        const sess = sessInfo.get(m.session_id);
        const dir = sess?.directory;
        inserted += store.insertEvent({
          ts,
          tool,
          model: normalizeModel(m.model_id || sess?.model_id),
          session_id: m.session_id,
          project: dir ? basename(dir) : null,
          input_tokens: input,
          cached_input: cached,
          cache_write: cacheWrite,
          output_tokens: output,
          reasoning_tokens: reasoning,
          total_tokens: total,
          dedup_key: `${tool}:${m.id}`,
        });
      }

      if (!tables.has(schema.part)) continue;
      if (schema.partMode === 'rowid') {
        // v1 part 无 time_updated，沿用 rowid 边界核对以识别删尾复用。
        const partWindow = rowidWindow(db, st, schema.partKey, schema.part, schema.partColumns);
        const parts = iterate(db, schema.partSelect, partWindow.after, partWindow.top);
        for (const p of parts) {
          if (!p.name || typeof p.name !== 'string') continue;
          const ts = Number(p.started) || Number(p.time_created) || 0;
          if (!ts) continue;
          const fallbackKey = `${tool}:tc:${p.id}`;
          const dedupKey = p.call_id ? `${tool}:tc:${p.call_id}` : fallbackKey;
          store.insertToolCall(
            { ts, tool, name: p.name, session_id: p.session_id, dedup_key: dedupKey },
            dedupKey !== fallbackKey ? fallbackKey : undefined,
          );
        }
      } else {
        // v2 session_part 带 time_updated，按时间水位回看覆盖原地补写，并对占位键支持原地转正。
        const parts = recentRows(db, st, {
          key: schema.partKey, column: 'time_updated', lookback: UPDATED_LOOKBACK_MS, identity: p => p.id,
          select: schema.partSelect,
        });
        for (const p of parts) {
          if (p.type !== 'tool' || !p.name || typeof p.name !== 'string') continue;
          const ts = Number(p.started) || Number(p.time_created) || 0;
          if (!ts) continue;
          const fallbackKey = `${tool}:tc:${p.id}`;
          const dedupKey = p.call_id ? `${tool}:tc:${p.call_id}` : fallbackKey;
          store.insertToolCall(
            { ts, tool, name: p.name, session_id: p.session_id, dedup_key: dedupKey },
            dedupKey !== fallbackKey ? fallbackKey : undefined,
          );
        }
      }
    }
    return { inserted, state: st };
  });
}
