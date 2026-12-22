import { DatabaseSync } from 'node:sqlite';
import { normalizeModel } from './models.js';
import { migrateCodexKeys, offloadCodexKeyArchive } from './codexKeys.js';

/**
 * 归一化事件模型：
 *   ts(ms) | tool | model | session_id | project
 *   input_tokens(不含缓存) | cached_input(缓存读) | cache_write | output_tokens | reasoning_tokens
 *   total_tokens(按各源语义计算的总口径)
 * dedup_key 全局唯一，重复解析同一文件区域时 INSERT OR IGNORE 幂等。
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,
  model TEXT,
  session_id TEXT,
  project TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  dedup_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_tool_ts ON events(tool, ts);
-- 只收录缺模型的行（通常为空或极少）：Codex 模型回填每轮扫描对每个会话各 UPDATE 一次，
-- 走 idx_events_session 要把该会话全部事件过一遍，百万行时每轮约 0.5 s；部分索引下只碰 NULL 行。
CREATE INDEX IF NOT EXISTS idx_events_model_null ON events(session_id) WHERE model IS NULL;

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  session_id TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0,     -- 已解析到的字节偏移（仅推进到完整行尾）
  state_json TEXT,                        -- collector 跨次解析所需状态（codex 累计用量/当前模型等）
  last_scan_ms INTEGER NOT NULL DEFAULT 0
);
-- Codex 首扫按会话茎名找同名副本（dropStaleCodexRows）：无索引时每个文件全表扫一遍，首扫 O(n²)
CREATE INDEX IF NOT EXISTS idx_files_tool_session ON files(tool, session_id);

CREATE TABLE IF NOT EXISTS quota (
  tool TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  data TEXT NOT NULL                      -- 最新配额快照 JSON（含 balance:* 余额）
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL                      -- JSON 编码；榜单开关/昵称/匿名 ID 等
);

CREATE TABLE IF NOT EXISTS rates (
  model TEXT PRIMARY KEY,
  fresh_rate REAL NOT NULL,               -- 积分 / 百万新输入 token
  cache_rate REAL NOT NULL,               -- 积分 / 百万缓存读 token
  out_rate REAL NOT NULL,                 -- 积分 / 百万输出 token
  turns INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS balance_history (
  ts INTEGER NOT NULL,
  provider TEXT NOT NULL,
  balance REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS credit_usage (
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,                     -- qoder 等以积分为计费单位的源
  amount REAL NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_credit_ts ON credit_usage(ts);
CREATE TABLE IF NOT EXISTS tool_calls (
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,                     -- claude-code | ccmr | zcode
  name TEXT NOT NULL,
  session_id TEXT,
  dedup_key TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_ts ON tool_calls(ts);
-- 记录正式键对应的旧键/占位键（如 OpenCode v2 的 message_id:ordinal），使多快照「新 → 旧」逆序扫描也不重复入库。
CREATE TABLE IF NOT EXISTS tool_call_aliases (
  legacy_key TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  PRIMARY KEY (legacy_key, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_tool_call_aliases_dedup ON tool_call_aliases(dedup_key);
`;

/** 增量迁移：旧库补列、模型名归一（幂等，每次启动跑一遍，DISTINCT 很小） */
function migrate(db, dbPath) {
  migrateCodexKeys(db);
  // 归档搬家纯属腾空间：失败不该拦住启动，原表留在库里下次再试。
  try { offloadCodexKeyArchive(db, dbPath); } catch { /* 并发占锁或磁盘满：下次启动重试 */ }
  const cols = db.prepare('PRAGMA table_info(events)').all().map(c => c.name);
  if (!cols.includes('trace_id')) db.exec('ALTER TABLE events ADD COLUMN trace_id TEXT');
  // Antigravity: 0=历史未知，1=字符估算，2=真实上下文+估算输出，3=逐轮真实 usage。
  // claude-code: 1=audit 回退，2=标准 transcript；旧 0 行来自原标准解析器。
  if (!cols.includes('usage_quality')) db.exec('ALTER TABLE events ADD COLUMN usage_quality INTEGER NOT NULL DEFAULT 0');
  // 模型测速：单次请求耗时（毫秒）。只有日志能推出请求起点的源才有值，其余为 NULL（见 speed.js）
  if (!cols.includes('duration_ms')) db.exec('ALTER TABLE events ADD COLUMN duration_ms INTEGER');
  if (!cols.includes('cache_write_1h')) db.exec('ALTER TABLE events ADD COLUMN cache_write_1h INTEGER NOT NULL DEFAULT 0');
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_events_session'").get();
  if (!idx) db.exec('CREATE INDEX idx_events_session ON events(session_id)'); // 会话钻取/模型回填高频查询
  // v2 模型归一：大小写变体合并（GLM-5.3-Flash → glm-5.3-flash）
  const upd = db.prepare('UPDATE events SET model = ? WHERE model = ?');
  for (const r of db.prepare('SELECT DISTINCT model FROM events WHERE model IS NOT NULL').all()) {
    const n = normalizeModel(r.model);
    if (n && n !== r.model) upd.run(n, r.model);
  }
  const updRates = db.prepare('UPDATE rates SET model = ? WHERE model = ?');
  for (const r of db.prepare('SELECT DISTINCT model FROM rates').all()) {
    const n = normalizeModel(r.model);
    if (n && n !== r.model) {
      try { updRates.run(n, r.model); } catch { /* 归一后与既有键冲突：保留旧行，下次学习覆盖 */ }
    }
  }
}

export function openUsageDatabase(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(SCHEMA);
    migrate(db, dbPath);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
