import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { Store } from '../src/store.js';
import { collectZcodeDb } from '../src/collectors/zcode.js';
import { collectHermesDb } from '../src/collectors/hermes.js';
import { collectOpencodeDb } from '../src/collectors/opencode.js';

const T = Date.parse('2026-12-11T12:00:00Z');
export const sqliteFixtureSchema = {
  zcode: `CREATE TABLE session(id, directory);
    CREATE TABLE model_usage(id TEXT PRIMARY KEY, session_id, model_id, started_at,
      input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens);
    CREATE TABLE tool_usage(session_id, tool_name, started_at);`,
  hermes: `CREATE TABLE sessions(id, cwd);
    CREATE TABLE session_model_usage(session_id, model, billing_provider, billing_mode, billing_base_url,
      task, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, last_seen REAL);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id, tool_name, timestamp);`,
  opencode: `CREATE TABLE session(id, directory);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id, time_created, time_updated, data);
    CREATE TABLE part(id TEXT PRIMARY KEY, session_id, time_created, data);`,
};

function addTool(db, tool, session, id = 1, ts = T) {
  if (tool === 'zcode') db.prepare('INSERT INTO tool_usage(rowid, session_id, tool_name, started_at) VALUES (?,?,?,?)')
    .run(id, session, 'read', ts);
  else if (tool === 'hermes') db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run(id, session, 'read', ts / 1000);
  else db.prepare('INSERT INTO part(rowid,id,session_id,time_created,data) VALUES (?,?,?,?,?)')
    .run(id, 'part-' + session, session, ts, JSON.stringify({ type: 'tool', tool: 'read', callID: 'call-' + session }));
}

function addUsage(db, tool, session, ts) {
  if (tool === 'zcode') db.prepare("INSERT INTO model_usage VALUES (?,?,'glm-5.3',?,7,3,0,0,0)")
    .run(session, session, ts);
  else if (tool === 'hermes') db.prepare("INSERT INTO session_model_usage VALUES (?,'m','p','','','',7,3,0,0,0,?)")
    .run(session, ts / 1000);
  else db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('msg-' + session, session, ts, ts,
    JSON.stringify({ role: 'assistant', modelID: 'test-model', tokens: { input: 7, output: 3 } }));
}

export async function testSqliteCursors(ok, procHome) {
  assert.equal(DATA_DIR, join(procHome, '.tokenmeter'));
  const remote = join(DATA_DIR, 'remote/vps');
  mkdirSync(remote, { recursive: true });
  const root = mkdtempSync(join(DATA_DIR, 'tw-sqlite-'));
  const mirror = mkdtempSync(join(remote, 'tw-sqlite-'));
  const sources = SOURCES.slice();
  const store = new Store(join(root, 'usage.db')), scanner = new Scanner(store);
  const calls = tool => store.db.prepare('SELECT * FROM tool_calls WHERE tool = ? ORDER BY dedup_key').all(tool);
  const scan = async () => {
    const result = await scanner.scanAll();
    assert.deepEqual(Object.values(scanner.stats).filter(s => s.parse_errors).map(s => s.last_error), []);
    return result;
  };
  const create = (path, tool, session) => {
    const db = new DatabaseSync(path);
    try {
      db.exec(sqliteFixtureSchema[tool]);
      if (session) addTool(db, tool, session);
    } finally { db.close(); }
    return path;
  };
  try {
    for (const tool of ['zcode', 'hermes']) {
      // 先读撞号的另一台机器，再读能核对旧行的文件，最后读其完整镜像。
      const paths = [create(join(mirror, tool), tool, 'b'), create(join(root, tool), tool, 'a'),
        create(join(mirror, tool + '-copy'), tool, 'a')];
      const src = sources.find(s => s.tool === tool);
      SOURCES.splice(0, SOURCES.length, { ...src, roots: paths });
      const legacy = { ts: T, tool, session_id: 'a', name: 'read', dedup_key: tool + ':tc:1' };
      const old = store.stageWrites({ device: 'windows' });
      old.store.insertToolCall(legacy);
      old.store.insertToolCall({ ...legacy, session_id: 'gone', dedup_key: tool + ':tc:9' });
      old.replay();
      const before = calls(tool), save = store.saveFile;
      try {
        store.saveFile = () => { throw Error('fixture cursor failure'); };
        await scanner.scanAll();
        ok(tool + ' 工具键迁移与游标在同一事务中回滚',
          scanner.stats[tool].parse_errors === paths.length && paths.every(p => !store.getFile(p)) &&
          JSON.stringify(calls(tool)) === JSON.stringify(before));
      } finally { store.saveFile = save; }
      const result = await scan();
      const rows = calls(tool);
      ok(tool + ' 跨库同号不合并，镜像去重，旧键保留已知归属，缺源行不动',
        result.inserted === 0 && rows.length === 3 &&
        rows.some(r => r.session_id === 'a' && r.device === 'windows' && r.dedup_key.startsWith(legacy.dedup_key + ':')) &&
        rows.some(r => r.session_id === 'b' && r.device === 'vps' && r.dedup_key.startsWith(legacy.dedup_key + ':')) &&
        rows.some(r => r.session_id === 'gone' && r.dedup_key === tool + ':tc:9'));
      // 模拟升级前后两种键同时存在；强制版本重扫，随后再跑正常增量。
      store.db.prepare('INSERT OR IGNORE INTO tool_calls(ts, tool, name, session_id, dedup_key, device) VALUES (?, ?, ?, ?, ?, ?)').run(
        T, tool, 'read', 'a', legacy.dedup_key, 'windows');
      store.db.prepare("UPDATE files SET state_json = json_set(state_json, '$._v', ?) WHERE tool = ?")
        .run(src.version - 1, tool);
      await scan();
      await scan();
      ok(tool + ' 两代键核实后合并，版本重扫和增量幂等',
        rows.length === 3 && JSON.stringify(calls(tool)) === JSON.stringify(rows));
    }
    for (const [tool, collect, callTable, usageTable, key] of [
      ['zcode', collectZcodeDb, 'tool_usage', 'model_usage', 'toolMaxRowid'],
      ['hermes', collectHermesDb, 'messages', 'session_model_usage', 'msgMaxRowid'],
      ['opencode', collectOpencodeDb, 'part', 'message', 'partMaxRowid'],
    ]) {
      const path = create(join(root, tool + '-cursor'), tool);
      SOURCES.splice(0, SOURCES.length, { ...sources.find(s => s.tool === tool), roots: [path] });
      const state = () => JSON.parse(store.getFile(path).state_json);
      const history = () => calls(tool).filter(c => c.session_id.startsWith('cursor-')).map(c => c.session_id).sort();
      const db = new DatabaseSync(path);
      try {
        const add = (session, id, ts) => {
          addTool(db, tool, 'cursor-' + session, id, ts);
          addUsage(db, tool, 'cursor-' + session, ts);
        };
        const clear = () => db.exec(`DELETE FROM ${callTable}; DELETE FROM ${usageTable}`);
        add('a', 5, T);
        await scan();
        clear();
        add('b', 5, T - 120_000);
        const replaced = await scan();
        ok(tool + ' 两次扫描间删插复用最大行号且时间倒退，旧历史和新记录都保留',
          history().join() === 'cursor-a,cursor-b' && replaced.inserted === 1 && state()[key] === 5);
        clear();
        add('c', 5, T - 300_000);
        add('d', 6, T + 120_000);
        const grew = await scan();
        ok(tool + ' 新快照最高水位更大时，仍能发现原水位及回看窗之前的替换行',
          grew.inserted === 2 && history().join() === 'cursor-a,cursor-b,cursor-c,cursor-d' && state()[key] === 6);
        // 去重会掩盖误触发的整表重读，直接检查稳定水位下采集器请求的写入。
        const attempted = [];
        const record = e => { attempted.push(e.session_id); return 0; };
        await collect({ insertToolCall: record, insertEvent: record, upsertHermesEvent: record },
          { tool, path, state: state(), version: SOURCES[0].version });
        ok(tool + ' 稳定水位不重放工具或窗外用量', attempted.join() === (tool === 'zcode' ? '' : 'cursor-d'));
        clear();
        await scan();
        const empty = state();
        add('e', 1, T - 600_000);
        const shrank = await scan(), replay = await scan();
        const totals = store.db.prepare('SELECT COUNT(*) n, SUM(total_tokens) total FROM events WHERE tool = ?').get(tool);
        ok(tool + ' 清空后水位回退，从小号重建且重复扫描保持幂等',
          empty[key] === 0 && shrank.inserted === 1 && replay.inserted === 0 && state()[key] === 1 &&
          history().join() === 'cursor-a,cursor-b,cursor-c,cursor-d,cursor-e' && totals.n === 5 && totals.total === 50);
      } finally { db.close(); }
    }

    // SQLite 目录监听：对未显式设 watchRecursive 的 zcode 与 opencode 均强制非递归，
    // 忽略 -shm、同目录日志与子目录同名库，仅响应直接子项的主库及 -wal/-journal（含 Buffer / 空回退）。
    {
      const watchCalls = [];
      const watchStub = (dir, opts, cb) => {
        const listener = typeof opts === 'function' ? opts : cb;
        const options = typeof opts === 'function' ? {} : opts;
        const entry = { dir, options, listener, closed: false, on() { return this; }, close() { this.closed = true; } };
        watchCalls.push(entry);
        return entry;
      };
      const zDir = join(root, 'zcode-watch'), ocDir = join(root, 'opencode-watch'), cdxDir = join(root, 'codex-watch');
      mkdirSync(zDir, { recursive: true });
      mkdirSync(ocDir, { recursive: true });
      mkdirSync(cdxDir, { recursive: true });
      const zPath = join(zDir, 'db.sqlite'), ocPath = join(ocDir, 'opencode.db');
      SOURCES.splice(0, SOURCES.length,
        { ...sources.find(s => s.tool === 'zcode'), roots: [zPath] },
        { ...sources.find(s => s.tool === 'opencode'), roots: [ocPath] },
        { ...sources.find(s => s.tool === 'codex'), roots: [cdxDir] },
      );
      const watchScanner = new Scanner(store, { watch: watchStub });
      try {
        watchScanner.startWatching();
        assert.equal(watchCalls.length, 3);
        const [zw, ow, cw] = watchCalls;
        const triggeredBy = (w, filename) => {
          clearTimeout(watchScanner._debounceTimer);
          watchScanner._debounceTimer = null;
          w.listener('change', filename);
          const armed = watchScanner._debounceTimer !== null;
          clearTimeout(watchScanner._debounceTimer);
          watchScanner._debounceTimer = null;
          return armed;
        };
        const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
        ok('SQLite 源非递归过滤 -shm / 日志 / 子路径，目录型 JSONL 源保留递归嵌套路径触发',
          zw.dir === zDir && zw.options.recursive === false &&
          ow.dir === ocDir && ow.options.recursive === false &&
          cw.dir === cdxDir && cw.options.recursive === true &&
          triggeredBy(cw, '2026/12/21/rollout-1.jsonl') &&
          triggeredBy(cw, '2026\\12\\21\\rollout-1.jsonl') &&
          !triggeredBy(zw, 'db.sqlite-shm') && !triggeredBy(zw, 'sub/db.sqlite') &&
          !triggeredBy(ow, 'opencode.db-shm') && !triggeredBy(ow, 'log') &&
          !triggeredBy(ow, 'log/opencode.log') && !triggeredBy(ow, 'sub/opencode.db') &&
          !triggeredBy(ow, 'sub\\opencode.db') && !triggeredBy(ow, 'other.db-wal') &&
          triggeredBy(zw, 'db.sqlite') && triggeredBy(zw, Buffer.from('db.sqlite-wal')) &&
          triggeredBy(ow, 'opencode.db') && triggeredBy(ow, 'opencode.db-wal') &&
          triggeredBy(ow, 'opencode.db-journal') && triggeredBy(ow, null) &&
          triggeredBy(ow, Buffer.alloc(0)) &&
          triggeredBy(ow, 'OPENCODE.DB-WAL') === caseInsensitive);
      } finally {
        watchScanner.stop();
      }
    }
  } finally {
    SOURCES.splice(0, SOURCES.length, ...sources);
    scanner.stop();
    store.close();
    for (const dir of [root, mirror]) rmSync(dir, { recursive: true, force: true });
  }
}
