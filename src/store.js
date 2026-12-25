import { openUsageDatabase } from './storeSchema.js';
import { canonicalCodexKey } from './codexKeys.js';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { installDeviceTracking } from './deviceTracking.js';
import { attachLocalUsage, deviceDb, DEVICE_IDS } from './devices.js';
import { COLLECTOR_WRITES } from './collectorWrites.js';
import { localRequests } from './localRequests.js';
import { localDayStart } from './timeRange.js';

/**
 * 补记事件键的尾段是网关日志的条目 id（crypto.randomUUID()）。message id 本身可含 ':'，
 * 光比前缀会串到同前缀的别的消息，靠这一段把范围钉死在恰好一条上。
 */
const CCMR_ENTRY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const STAGED_WRITES = Object.keys(COLLECTOR_WRITES);

const HERMES_TOKEN_FIELDS = ['input_tokens', 'cached_input', 'cache_write', 'output_tokens', 'reasoning_tokens'];

export class Store {
  constructor(dbPath, { localUsagePath = dbPath === ':memory:'
    ? `file:tw-${randomUUID()}?mode=memory&cache=shared`
    : join(dirname(dbPath), basename(dbPath, '.db') + '.local.db') } = {}) {
    this.localUsagePath = localUsagePath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openUsageDatabase(dbPath);
    this._insertEvent = this.db.prepare(`
      INSERT OR IGNORE INTO events
        (ts, tool, model, session_id, project,
         input_tokens, cached_input, cache_write, output_tokens, reasoning_tokens, total_tokens, dedup_key, trace_id, cache_write_1h)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this._repairKimiSession = this.db.prepare(`UPDATE events SET session_id = ?, project = COALESCE(?, project)
      WHERE dedup_key = ? AND tool = 'kimi' AND session_id = 'agents'`);
    this._repairCodexV6 = this.db.prepare(`UPDATE events SET input_tokens = ?, total_tokens = ?
      WHERE dedup_key = ? AND tool = 'codex' AND trace_id IS NULL AND ts = ? AND session_id = ?
        AND input_tokens = ? AND cached_input = ? AND cache_write = ? AND output_tokens = ?
        AND reasoning_tokens = ? AND total_tokens = ?`);
    // 去重命中时的补登：同一次 API 响应可能被拆成多行写入（Claude Code transcript 按
    // content block 分行），input/cached 每行重复，只有终结块带真实 output_tokens，
    // 先到的行是 0。ccmr 网关还不写 requestId，四个 block 会塌成同一个 dedup_key，
    // 纯"先到者胜"会把输出永久钉死在 0（实测丢掉 94.5% 的输出量）。
    // 用量更大的后来者补齐该行；无冲突时行为与从前完全一致。
    this._supersedeEvent = this.db.prepare(`
      UPDATE events SET
        input_tokens = ?, cached_input = ?, cache_write = ?,
        output_tokens = ?, reasoning_tokens = ?, total_tokens = ?
      WHERE dedup_key = ? AND output_tokens < ?`);
    this._deleteLegacyDshEvent = this.db.prepare("DELETE FROM events WHERE tool = 'dsh' AND dedup_key = ?");
    this._doubaoByKey = this.db.prepare('SELECT * FROM events WHERE dedup_key = ?');
    this._getClaudeEvent = this.db.prepare("SELECT * FROM events WHERE tool = 'claude-code' AND dedup_key = ?");
    this._getClaudeAliases = this.db.prepare(`SELECT * FROM events
      WHERE dedup_key >= ? AND dedup_key < ?`);
    this._deleteClaudeAlias = this.db.prepare("DELETE FROM events WHERE id = ? AND tool = 'claude-code'");
    this._updateClaudeEvent = this.db.prepare(`UPDATE events SET
      ts = ?, model = ?, session_id = ?, project = ?, input_tokens = ?, cached_input = ?,
      cache_write = ?, output_tokens = ?, reasoning_tokens = ?, total_tokens = ?, usage_quality = ?, cache_write_1h = ?
      WHERE dedup_key = ? AND tool = 'claude-code'`);
    // The fixed-length aggregate key also matches the first (including legacy) bucket.
    // ':' starts its daily suffixes; ';' is the exclusive upper bound in the unique key index.
    this._hermesBuckets = this.db.prepare(`SELECT dedup_key, ts, model, project,
      input_tokens, cached_input, cache_write, output_tokens, reasoning_tokens
      FROM events WHERE dedup_key >= ? AND dedup_key < ? AND +tool = 'hermes'
      ORDER BY ts DESC`);
    this._updateHermesEvent = this.db.prepare(`UPDATE events SET
      ts = ?, model = ?, session_id = ?, project = ?, input_tokens = ?, cached_input = ?,
      cache_write = ?, output_tokens = ?, reasoning_tokens = ?, total_tokens = ?
      WHERE dedup_key = ? AND tool = 'hermes'`);
    this._insertToolCall = this.db.prepare(`
      INSERT OR IGNORE INTO tool_calls (ts, tool, name, session_id, dedup_key)
      VALUES (?, ?, ?, ?, ?)`);
    this._insertCredit = this.db.prepare(
      'INSERT OR IGNORE INTO credit_usage (ts, tool, amount, dedup_key) VALUES (?, ?, ?, ?)');
    // ccmr 网关日志对账（collectors/ccmrUsage.js）：按 message.id 定位 transcript 事件与补记事件。
    // ';' 是 ':' 的下一个字符。+tool 避免 SQLite 每条消息都按工具扫描整段历史。
    this._ccmrKeyRange = this.db.prepare(`SELECT * FROM events
      WHERE +tool = 'ccmr' AND dedup_key >= ? AND dedup_key < ?`);
    this._ccmrByKey = this.db.prepare("SELECT * FROM events WHERE tool = 'ccmr' AND dedup_key = ?");
    this._updateCcmr = this.db.prepare(`UPDATE events SET input_tokens = ?, cached_input = ?,
      cache_write = ?, cache_write_1h = ?, output_tokens = ?, reasoning_tokens = ?, total_tokens = ?
      WHERE id = ? AND tool = 'ccmr'`);
    this._deleteEventById = this.db.prepare('DELETE FROM events WHERE id = ?');
    this._updateAntigravity = this.db.prepare(`
      UPDATE events SET
        model = COALESCE(?, model), input_tokens = ?, cached_input = ?, cache_write = 0,
        output_tokens = ?, reasoning_tokens = ?, total_tokens = ?, usage_quality = ?
      WHERE dedup_key = ? AND tool = 'antigravity'
        AND (usage_quality < ? OR (usage_quality = ?
          AND (? = 3 OR (? = 2 AND output_tokens <= ?) OR (? = 1 AND total_tokens <= ?))))`);
    this._getFile = this.db.prepare('SELECT * FROM files WHERE path = ?');
    this._upsertFile = this.db.prepare(`
      INSERT INTO files (path, tool, session_id, size, mtime_ms, offset, state_json, last_scan_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        session_id = excluded.session_id, size = excluded.size, mtime_ms = excluded.mtime_ms,
        offset = excluded.offset, state_json = excluded.state_json, last_scan_ms = excluded.last_scan_ms`);
    this._upsertQuota = this.db.prepare(`
      INSERT INTO quota (tool, ts, data) VALUES (?, ?, ?)
      ON CONFLICT(tool) DO UPDATE SET ts = excluded.ts, data = excluded.data
      WHERE excluded.ts > quota.ts`); // 只接受更新的快照，扫描顺序无关
    this._noteDuration = this.db.prepare(
      'UPDATE events SET duration_ms = ? WHERE dedup_key = ? AND (duration_ms IS NULL OR duration_ms < ?)');
    installDeviceTracking(this);
    this._localRequests = localRequests(this.db);
    this._toolByKey = this.db.prepare('SELECT tool, session_id, name, ts, device FROM tool_calls WHERE dedup_key = ?');
    this._rekeyTool = this.db.prepare('UPDATE tool_calls SET dedup_key = ? WHERE dedup_key = ?');
    this._removeOldTool = this.db.prepare('DELETE FROM tool_calls WHERE dedup_key = ?');
    this._insertToolAlias = this.db.prepare(
      'INSERT OR IGNORE INTO tool_call_aliases (legacy_key, dedup_key) VALUES (?, ?)');
    this._repointToolAliases = this.db.prepare(
      'UPDATE OR IGNORE tool_call_aliases SET dedup_key = ? WHERE dedup_key = ?');
    this._removeToolAliases = this.db.prepare('DELETE FROM tool_call_aliases WHERE dedup_key = ?');
    this._formalToolsByAlias = this.db.prepare(`
      SELECT t.dedup_key, t.tool, t.session_id, t.name, t.ts, t.device
      FROM tool_call_aliases a
      JOIN tool_calls t ON t.dedup_key = a.dedup_key
      WHERE a.legacy_key = ?`);
    this._tagToolDevice = this.db.prepare(
      "UPDATE tool_calls SET device = ? WHERE dedup_key = ? AND device = 'unknown'");
    // device 列由上面的设备迁移创建。
    this._upgradeDoubao = this.db.prepare(`UPDATE events SET dedup_key = ?, device = ?,
      model = COALESCE(model, ?), project = COALESCE(project, ?) WHERE id = ?`);
    if (localUsagePath && existsSync(localUsagePath)) this.openLocalUsage();
  }

  openLocalUsage() {
    if (this.localUsage) return this.localUsage;
    if (!this.localUsagePath.startsWith('file:')) closeSync(openSync(this.localUsagePath, 'a', 0o600));
    const local = new Store(this.localUsagePath, { localUsagePath: null });
    try {
      attachLocalUsage(this.db, this.localUsagePath, local.db);
    } catch (err) { local.close(); throw err; }
    this.localUsage = local;
    return local;
  }

  // Cursor CSV lacks turn ids. Only retire a local aggregate when billing rows
  // match its model, time window and all four token buckets. Recheck on replay.
  upsertT3Cursor(e, start) {
    this._cursorBilled ??= this.db.prepare(`SELECT SUM(input_tokens) input_tokens,
      SUM(cached_input) cached_input, SUM(cache_write) cache_write, SUM(output_tokens) output_tokens
      FROM events WHERE tool = 'cursor' AND model = ? AND ts BETWEEN ? AND ?
      AND dedup_key GLOB 'cursor:*'`);
    const billed = this._cursorBilled.get(e.model, Math.floor(start / 1000) * 1000, e.ts);
    if (['input_tokens', 'cached_input', 'cache_write', 'output_tokens'].every(k => billed[k] === e[k])) {
      this.db.prepare("DELETE FROM events WHERE tool = 'cursor' AND dedup_key = ? AND dedup_key GLOB 't3:cursor:*'")
        .run(e.dedup_key);
      return 0;
    }
    return this.insertEvent(e);
  }

  insertEvent(e, codexV6 = null) {
    const dedupKey = e.tool === 'codex' ? canonicalCodexKey(e.dedup_key) : e.dedup_key;
    const r = this._insertEvent.run(
      e.ts, e.tool, e.model ?? null, e.session_id ?? null, e.project ?? null,
      e.input_tokens || 0, e.cached_input || 0, e.cache_write || 0,
      e.output_tokens || 0, e.reasoning_tokens || 0, e.total_tokens || 0, dedupKey,
      e.trace_id ?? null, e.cache_write_1h || 0
    );
    const checkPair = (e.tool === 'codex' || e.tool === 'dsh') && e.trace_id;
    if (r.changes) return checkPair ? this._localRequests.match(e, dedupKey, this._deviceContext, 1) : 1;
    if (e.tool === 'ccmr') {
      this._mergeCcmrUsage(this._ccmrByKey.get(dedupKey), e);
      return 0;
    }
    if (e.tool === 'kimi' && e.session_id && e.session_id !== 'agents') {
      this._repairKimiSession.run(e.session_id, e.project ?? null, dedupKey);
    }
    // 在回放事务内再次核对旧分项。保留旧行的设备、耗时和其他已补齐信息。
    if (e.tool === 'codex' && codexV6) {
      this._repairCodexV6.run(e.input_tokens, e.total_tokens, dedupKey, e.ts, e.session_id, codexV6.input,
        e.cached_input, e.cache_write, e.output_tokens, e.reasoning_tokens, codexV6.total);
    }
    // 已存在同 key 的行：若这条携带更多输出，说明先到的是同一次响应的前置分片，补齐它
    this._supersedeEvent.run(
      e.input_tokens || 0, e.cached_input || 0, e.cache_write || 0,
      e.output_tokens || 0, e.reasoning_tokens || 0, e.total_tokens || 0,
      dedupKey, e.output_tokens || 0
    );
    if (checkPair) return this._localRequests.match(e, dedupKey, this._deviceContext, 0);
    return 0; // 事件数不变，只是把已有行补全
  }

  // 输入三项必须来自同一个快照。逐项取最大值会把后来拆出的缓存再算一次。
  _mergeCcmrUsage(row, incoming) {
    if (!row) return;
    const prompt = e => (e.input_tokens || 0) + (e.cached_input || 0) + (e.cache_write || 0);
    const oldSize = prompt(row), newSize = prompt(incoming);
    const best = newSize > oldSize || (newSize === oldSize && incoming.input_tokens < row.input_tokens)
      ? incoming : row;
    const hour = row.cache_write === incoming.cache_write
      ? Math.max(row.cache_write_1h, incoming.cache_write_1h || 0) : best.cache_write_1h || 0;
    const output = Math.max(row.output_tokens, incoming.output_tokens || 0);
    const reasoning = Math.max(row.reasoning_tokens, incoming.reasoning_tokens || 0);
    if (best === row && output === row.output_tokens && reasoning === row.reasoning_tokens && hour === row.cache_write_1h) return;
    this._updateCcmr.run(best.input_tokens || 0, best.cached_input || 0, best.cache_write || 0, hour,
      output, reasoning, prompt(best) + output, row.id);
  }

  _ccmrTranscripts(messageId) {
    const prefix = `ccmr:${messageId}:`;
    return this._ccmrKeyRange.all(prefix, `ccmr:${messageId};`)
      .filter(row => !row.dedup_key.slice(prefix.length).includes(':'));
  }

  insertCcmrGatewayEvent(e, messageId) {
    const rows = messageId ? this._ccmrTranscripts(messageId) : [];
    if (!rows.length) return this.insertEvent(e);
    const matches = rows.length === 1 ? rows : rows.filter(row => row.session_id === e.session_id);
    if (matches.length === 1) this._mergeCcmrUsage(matches[0], e);
    return 0;
  }

  /**
   * transcript 里迟到的响应入库后，撤掉网关日志先一步为同一条消息补记的事件（collectors/ccmrUsage.js）。
   * 只撤早于这条 transcript 事件入库的补记：更晚的补记属于同 message.id 的另一次请求，不是它。
   * 返回撤掉的事件数。
   */
  reclaimCcmrGatewayEvents(messageId) {
    const persisted = this._ccmrTranscripts(messageId);
    if (!persisted.length) return 0;
    const first = Math.min(...persisted.map(row => row.id));
    const gateway = `ccmr-gateway:${messageId}:`;
    const stale = this._ccmrKeyRange.all(gateway, `ccmr-gateway:${messageId};`)
      .filter(row => row.dedup_key.startsWith(gateway) &&
        CCMR_ENTRY_ID.test(row.dedup_key.slice(gateway.length)) && row.id < first);
    for (const row of stale) {
      this.insertCcmrGatewayEvent(row, messageId);
      this._deleteEventById.run(row.id);
    }
    return stale.length;
  }

  /** ccmr 网关日志补记的事件数与 token（doctor / 健康信息用） */
  ccmrGatewaySupplement() {
    return this.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total_tokens), 0) t FROM events
      WHERE tool = 'ccmr' AND dedup_key >= 'ccmr-gateway:' AND dedup_key < 'ccmr-gateway;'`).get();
  }

  /**
   * DSH 从日志行键迁移到请求键。只删除这次原始快照中实际找到的旧键；不能清空整
   * 个会话，新旧文件各自可能有独有请求，源文件消失的历史也不能凭猜测删除。
   * Scanner 的文件事务保证新行、旧键删除与游标一起提交或一起回滚。
   */
  insertDshEvent(e, legacyKeys) {
    const pending = this._localRequests.pendingDsh(e);
    const inserted = pending ? this.insertEvent(pending) : 0;
    for (const key of legacyKeys) {
      if (key !== e.dedup_key) this._deleteLegacyDshEvent.run(key);
    }
    return inserted;
  }

  /**
   * One official message can occur in CLI, Cowork transcript, audit and mirrors.
   * Only migrate old keys for the message actually observed in this scan. Keep
   * missing-source history; the Scanner commits migration and cursor atomically.
   */
  upsertClaudeEvent(e, messageId) {
    if (e.tool !== 'claude-code' || ![1, 2].includes(e.usage_quality) ||
        !messageId || e.dedup_key !== `claude-code:message:${messageId}`) throw new Error('invalid Claude event');
    const current = this._getClaudeEvent.get(e.dedup_key);
    const prefix = `claude-code:${messageId}:`;
    const aliases = this._getClaudeAliases.all(prefix, `claude-code:${messageId};`)
      .filter(row => row.tool === 'claude-code' && !row.dedup_key.startsWith('claude-code:message:'));
    let best = e;
    for (const old of [current, ...aliases].filter(Boolean)) {
      const candidate = { ...old, usage_quality: old.usage_quality || 2 };
      if (candidate.usage_quality > best.usage_quality ||
          (candidate.usage_quality === best.usage_quality &&
            (candidate.output_tokens > best.output_tokens ||
              (candidate.output_tokens === best.output_tokens && candidate.total_tokens >= best.total_tokens)))) best = candidate;
    }
    // Enrich missing metadata without changing the chosen usage or source priority.
    const fields = ['ts', 'model', 'session_id', 'project', 'input_tokens', 'cached_input',
      'cache_write', 'output_tokens', 'reasoning_tokens', 'total_tokens', 'usage_quality', 'cache_write_1h'];
    const chosen = { ...best, model: best.model ?? e.model ?? null,
      project: best.project ?? e.project ?? null, session_id: best.session_id ?? e.session_id ?? null };
    chosen.cache_write_1h = Math.max(0, ...[e, current, ...aliases]
      .filter(r => r && r.cache_write === chosen.cache_write).map(r => r.cache_write_1h || 0));
    if (!current) this._insertEvent.run(
      chosen.ts, e.tool, chosen.model, chosen.session_id, chosen.project,
      chosen.input_tokens || 0, chosen.cached_input || 0, chosen.cache_write || 0,
      chosen.output_tokens || 0, chosen.reasoning_tokens || 0, chosen.total_tokens || 0,
      e.dedup_key, best.trace_id ?? null, chosen.cache_write_1h);
    if (!current || fields.some(k => (current[k] ?? null) !== (chosen[k] ?? null))) {
      this._updateClaudeEvent.run(...fields.map(k => chosen[k] ?? null), e.dedup_key);
    }
    for (const row of aliases) this._deleteClaudeAlias.run(row.id);
    return current || aliases.length ? 0 : 1;
  }

  saveRates(model, fresh, cache, out, turns) {
    this.db.prepare(`
      INSERT INTO rates (model, fresh_rate, cache_rate, out_rate, turns, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(model) DO UPDATE SET
        fresh_rate = excluded.fresh_rate, cache_rate = excluded.cache_rate,
        out_rate = excluded.out_rate, turns = excluded.turns, updated_at = excluded.updated_at`)
      .run(model, fresh, cache, out, turns, Date.now());
  }

  getRates() {
    return this.db.prepare('SELECT * FROM rates ORDER BY model').all();
  }

  getBalances() {
    return this.db.prepare("SELECT tool, ts, data FROM quota WHERE tool LIKE 'balance:%' ORDER BY tool").all()
      .map(r => { const d = JSON.parse(r.data); return { ...d, ts: r.ts, id: r.tool.slice(8) }; });
  }

  getFile(path) { return this._getFile.get(path); }
  saveFile(rec) {
    this._upsertFile.run(
      rec.path, rec.tool, rec.session_id ?? null, rec.size, rec.mtime_ms,
      rec.offset, rec.state_json ?? null, Date.now());
  }
  saveQuota(tool, ts, data) {
    this._upsertQuota.run(tool, ts, JSON.stringify(data));
    if (tool.startsWith('balance:')) {
      this.db.prepare('INSERT INTO balance_history (ts, provider, balance) VALUES (?, ?, ?)')
        .run(ts, tool.slice(8), data.balance ?? 0);
    }
  }
  getQuota(tool) {
    const row = this.db.prepare('SELECT ts, data FROM quota WHERE tool = ?').get(tool);
    return row ? { ts: row.ts, data: JSON.parse(row.data) } : null;
  }

  // 仅供 ZCode 轮询器使用。两种证据按各自时间戳前进，直接与写入时的行比较，
  // 防止网络等待期间另一轮已写入的 MCP 或积分被旧结果覆盖。
  saveZcodeQuota(ts, plan, mcp) {
    if (plan) {
      const result = this.db.prepare(`
        INSERT INTO quota (tool, ts, data) VALUES ('zcode-plan', ?, ?)
        ON CONFLICT(tool) DO UPDATE SET ts = excluded.ts,
          data = CASE WHEN json_extract(quota.data, '$.mcp.ts') >= ?
            THEN json_set(excluded.data, '$.mcp', json_extract(quota.data, '$.mcp'))
            ELSE excluded.data END
        WHERE excluded.ts > quota.ts`).run(ts, JSON.stringify({ ...plan, mcp }), mcp?.ts ?? 0);
      if (result.changes) return true;
    }
    // 积分失败或已被更新的快照抢先写入时，仍可独立补入更新的本地日志。
    if (!mcp) return false;
    return this.db.prepare(`
      UPDATE quota SET data = json_set(data, '$.mcp', json(?))
      WHERE tool = 'zcode-plan' AND COALESCE(json_extract(data, '$.mcp.ts'), 0) < ?
    `).run(JSON.stringify(mcp), mcp.ts).changes > 0;
  }

  /** 真 usage 即使小于旧估算也须覆盖；旧日志/晚到 metadata 永远不能覆盖实数。 */
  upsertAntigravityEvent(e) {
    if (e.tool !== 'antigravity' || ![1, 2, 3].includes(e.usage_quality)) throw new Error('invalid Antigravity event');
    const n = this._insertEvent.run(
      e.ts, e.tool, e.model ?? null, e.session_id ?? null, e.project ?? null,
      e.input_tokens, e.cached_input, 0, e.output_tokens, e.reasoning_tokens,
      e.total_tokens, e.dedup_key, null, 0,
    ).changes;
    this._updateAntigravity.run(
      e.model ?? null, e.input_tokens, e.cached_input, e.output_tokens, e.reasoning_tokens,
      e.total_tokens, e.usage_quality, e.dedup_key,
      e.usage_quality, e.usage_quality, e.usage_quality,
      e.usage_quality, e.output_tokens, e.usage_quality, e.total_tokens,
    );
    return n;
  }

  /** Attribute newly observed Hermes usage to the local day of the source snapshot. */
  upsertHermesEvent(e) {
    if (e.tool !== 'hermes') throw new Error('invalid Hermes event');
    const buckets = this._hermesBuckets.all(e.dedup_key, e.dedup_key + ';');
    const latest = buckets[0];
    if (latest && latest.ts > e.ts) return 0; // an older scan can finish replaying later

    const dayStart = localDayStart(e.ts);
    const today = latest && latest.ts >= dayStart ? latest : null;
    const earlier = today ? buckets.slice(1) : buckets;
    const daily = { ...e };
    for (const field of HERMES_TOKEN_FIELDS) {
      const booked = earlier.reduce((sum, bucket) => sum + bucket[field], 0);
      // last_seen is rounded to milliseconds; equal timestamps may replay out of order.
      const floor = today?.ts === e.ts ? today[field] : 0;
      daily[field] = Math.max(floor, (e[field] ?? 0) - booked);
    }
    daily.total_tokens = daily.input_tokens + daily.cached_input + daily.cache_write + daily.output_tokens;

    if (!today) {
      if (!daily.total_tokens && !daily.reasoning_tokens) return 0;
      if (latest) daily.dedup_key = e.dedup_key + ':' + dayStart;
      return this.insertEvent(daily); // tags the actual daily key with the source device
    }
    if (today.ts === e.ts && today.model === e.model && today.project === e.project &&
        HERMES_TOKEN_FIELDS.every(field => today[field] === daily[field])) return 0;
    this._updateHermesEvent.run(
      e.ts, e.model ?? null, e.session_id ?? null, e.project ?? null, daily.input_tokens, daily.cached_input,
      daily.cache_write, daily.output_tokens, daily.reasoning_tokens, daily.total_tokens, today.dedup_key,
    );
    return 0;
  }

  /**
   * 采集器专用的写入代理：写操作先按顺序记下，解析（含异步读文件、解压）结束后由扫描器
   * 在一个同步事务里 replay()。事务因此从不跨 await——同一连接上的轮询器 / 设置写入
   * 不会被卷进采集事务、被它的回滚一起撤销；写锁也只在回放那一刻持有，不挡并发的 CLI。
   * 读操作照常直通。回放严格按记录顺序，同一文件内"先插后补"的语义不变。
   * 代理上的写方法恒返回 0；真实新增数由 replay() 返回。采集器不得绕过代理直接写 store.db。
   */
  stageWrites({ device = 'local' } = {}) {
    if (!DEVICE_IDS.includes(device)) throw new Error('Invalid source device');
    const ops = [];
    let changed = false;
    const staged = Object.create(this);
    for (const name of STAGED_WRITES) {
      staged[name] = (...args) => { ops.push([name, args]); return 0; };
    }
    const replay = () => {
      let inserted = 0;
      const before = this.db.prepare('SELECT total_changes() n').get().n;
      const previous = this._deviceContext;
      this._deviceContext = device;
      try {
        for (const [name, args] of ops) {
          const r = this[name](...args);
          if (COLLECTOR_WRITES[name].countEvent) inserted += r;
        }
      } finally {
        this._deviceContext = previous;
      }
      changed = this.db.prepare('SELECT total_changes() n').get().n > before;
      return inserted;
    };
    return { store: staged, replay, get changed() { return changed; } };
  }

  /**
   * 给已入库的事件补记请求耗时。只增不减：Claude Code 一次响应按 content block 分多行落盘，
   * 每行都会报一次「到此为止的耗时」，最后一块（最大值）才是整次请求的耗时。
   */
  noteDuration(tool, dedupKey, ms) {
    if (!Number.isSafeInteger(ms) || ms <= 0) return 0;
    const key = tool === 'codex' ? canonicalCodexKey(dedupKey) : dedupKey;
    return this._noteDuration.run(ms, key, ms).changes;
  }

  insertToolCall(e, legacyKey) {
    const key = e.tool === 'codex' ? canonicalCodexKey(e.dedup_key) : e.dedup_key;
    const matches = row => row && row.tool === e.tool && row.session_id === (e.session_id ?? null) &&
      row.name === e.name && row.ts === e.ts;
    const tagIfUnknown = (targetKey, row) => {
      if (this._deviceContext && this._deviceContext !== 'unknown' && (!row || row.device === 'unknown')) {
        this._tagToolDevice.run(this._deviceContext, targetKey);
      }
    };
    const recordAlias = (fromKey, toKey) => {
      this._repointToolAliases.run(toKey, fromKey);
      this._removeToolAliases.run(fromKey);
      this._insertToolAlias.run(fromKey, toKey);
    };
    // 旧版只按库内编号去重，或 OpenCode 工具行先以占位键入库、后补 call_id。
    // 只有同一工具、同一会话、同名、同时间戳能核对上的行才原地换键或登记占位别名，使去重与扫描顺序无关。
    const canRekey = legacyKey && legacyKey.startsWith(e.tool + ':tc:') && (
      ((e.tool === 'zcode' || e.tool === 'hermes') && key.startsWith(legacyKey + ':')) ||
      (e.tool === 'opencode' && key.startsWith('opencode:tc:') && key !== legacyKey)
    );
    if (canRekey) {
      const old = this._toolByKey.get(legacyKey);
      if (matches(old)) {
        const current = this._toolByKey.get(key);
        if (!current) {
          this._rekeyTool.run(key, legacyKey);
          recordAlias(legacyKey, key);
          tagIfUnknown(key, old);
        } else if (matches(current)) {
          // 两代键同存时保留已知来源，设备冲突则保留证据。扫描器与游标一起提交。
          if (old.device === 'unknown' || old.device === current.device) {
            this._removeOldTool.run(legacyKey);
            recordAlias(legacyKey, key);
            tagIfUnknown(key, current);
          } else if (current.device === 'unknown') {
            this._removeOldTool.run(key);
            this._rekeyTool.run(key, legacyKey);
            recordAlias(legacyKey, key);
            tagIfUnknown(key, old);
          }
        }
        return 0;
      }
      const changes = this._insertToolCall.run(e.ts, e.tool, e.name, e.session_id ?? null, key).changes;
      if (changes) {
        this._insertToolAlias.run(legacyKey, key);
        tagIfUnknown(key, null);
      } else {
        const existing = this._toolByKey.get(key);
        if (matches(existing)) {
          this._insertToolAlias.run(legacyKey, key);
          tagIfUnknown(key, existing);
        }
      }
      return changes;
    }
    if (key.startsWith(e.tool + ':tc:')) {
      const formal = this._formalToolsByAlias.all(key).find(matches);
      if (formal) {
        tagIfUnknown(formal.dedup_key, formal);
        return 0;
      }
    }
    const changes = this._insertToolCall.run(e.ts, e.tool, e.name, e.session_id ?? null, key).changes;
    if (changes) tagIfUnknown(key, null);
    else {
      const existing = this._toolByKey.get(key);
      if (matches(existing)) tagIfUnknown(key, existing);
    }
    return changes;
  }

  /**
   * 整文件重扫前，清掉这个 Codex rollout 按旧规则入库的事件与工具调用。
   * 事件键是文件内序号，采集规则一变序号就错位：旧行既对不上也盖不掉，只能整文件重建。
   *
   * 同名文件可能同时躺在几个目录里（归档搬移、第三方工具复制）。只要其中一份已被
   * 当前版本采集过，库里就是当前规则的行：这时不清，让后来的副本靠去重键并进去，
   * 否则一份只抄了前半截的旧副本会冲掉原文件的后半截。
   * 只按键的区间删（':' 的下一个字符是 ';'），文件名只是前缀相同的不会被波及。
   */
  dropStaleCodexRows(stem, path, version) {
    const siblings = this.db.prepare(
      "SELECT state_json FROM files WHERE tool = 'codex' AND session_id = ? AND path <> ?").all(stem, path);
    const current = siblings.some((f) => {
      try {
        const v = JSON.parse(f.state_json)?._v;
        return v === version || (version === 8 && (v === 6 || v === 7)); // v6、v7 均按请求迁移
      } catch { return false; }
    });
    if (current) return false;
    // `+tool` 让 SQLite 走 dedup_key 唯一索引做区间删：写成 tool = 'codex' 时它会选
    // idx_events_tool_ts，每个新文件都把全部 Codex 事件扫一遍（5000 文件首扫 114s → 10s）。
    for (const [table, prefix] of [['events', 'codex:file:'], ['tool_calls', 'codex:tc:file:']]) {
      this.db.prepare(`DELETE FROM ${table} WHERE +tool = 'codex' AND dedup_key >= ? AND dedup_key < ?`)
        .run(`${prefix}${stem}:`, `${prefix}${stem};`);
    }
    this._localRequests.restore(stem, e => {
      const previous = this._deviceContext;
      this._deviceContext = e.device;
      try { this.insertEvent(e); } finally { this._deviceContext = previous; }
    });
    return true;
  }

  /**
   * v1 只存每条回复的一个阶段。仅迁移能用本次记录核对的阶段，不能因另一份
   * 文件出现而丢掉已经被上游压实的历史。ID 含冒号时不能无歧义地反推旧键。
   */
  insertDoubaoEvent(e) {
    const key = /^((doubao|doubaowork):[^:]+:[^:]+):[0-9a-f]{16}$/.exec(e.dedup_key);
    if (!key || key[2] !== e.tool) return this.insertEvent(e);
    const old = this._doubaoByKey.get(key[1]);
    if (!old) return this.insertEvent(e);
    const current = this._doubaoByKey.get(e.dedup_key);
    const devices = new Set([old.device, current?.device, this._deviceContext].filter(d => d && d !== 'unknown'));
    const matches = row => row.tool === e.tool && row.session_id === e.session_id && row.ts === e.ts &&
      row.input_tokens === e.input_tokens && row.total_tokens === e.total_tokens &&
      !row.cached_input && !row.cache_write && !row.output_tokens && !row.reasoning_tokens;
    const conflict = k => new Set([old[k], current?.[k], e[k]].filter(v => v != null)).size > 1;
    if (!matches(old) || (current && !matches(current)) || devices.size > 1 || conflict('model') || conflict('project')) {
      // 可能是同一回复的不同阶段。新元组仍要入账，冲突的已有记录保持原状。
      return current ? 0 : this.insertEvent(e);
    }
    // 正常升级保留原行 ID。两代键并存时先补齐目标行，再在同一回放事务内移除已核对的副本。
    const [device = 'unknown'] = devices;
    this._upgradeDoubao.run(e.dedup_key, device,
      old.model ?? e.model ?? null, old.project ?? e.project ?? null, (current ?? old).id);
    if (current) this._deleteEventById.run(old.id);
    return 0;
  }

  /** 积分账本（Qoder 等源）：幂等入账，返回是否为新行 */
  insertCredit(e) {
    return this._insertCredit.run(e.ts, e.tool, e.amount, e.dedup_key).changes === 1;
  }

  /** 各积分源的今日/累计消耗 */
  creditSummary() {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const out = {};
    for (const r of this.db.prepare(
      'SELECT tool, SUM(amount) total FROM credit_usage GROUP BY tool').all()) {
      out[r.tool] = { total: r.total || 0, today: 0 };
    }
    for (const r of this.db.prepare(
      'SELECT tool, SUM(amount) t FROM credit_usage WHERE ts >= ? GROUP BY tool').all(dayStart.getTime())) {
      if (out[r.tool]) out[r.tool].today = r.t || 0;
    }
    return out;
  }

  countEvents() {
    return deviceDb(this.db).prepare('SELECT COUNT(*) AS n, SUM(total_tokens) AS total FROM events').get();
  }

  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return null; }
  }

  setSetting(key, value) {
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, JSON.stringify(value));
  }

  /** 供 CLI / 对账用 */
  byTool() {
    return deviceDb(this.db).prepare(`
      SELECT tool, COUNT(*) AS n, SUM(input_tokens) AS input, SUM(cached_input) AS cached,
             SUM(cache_write) AS cache_write, SUM(output_tokens) AS output, SUM(total_tokens) AS total
      FROM events GROUP BY tool ORDER BY total DESC`).all();
  }

  close() { this.db.close(); this.localUsage?.close(); }
}
