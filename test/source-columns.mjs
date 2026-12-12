import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { Store } from '../src/store.js';

// 旧源不一定有 provider_id、computed_total_tokens 或 api_call_count。
export async function testSourceColumns(ok, procHome) {
  assert.equal(DATA_DIR, join(procHome, '.tokenmeter'));
  const remote = join(DATA_DIR, 'remote/vps');
  mkdirSync(remote, { recursive: true });
  const root = mkdtempSync(join(remote, 'tw-columns-'));
  const paths = { zcode: join(root, 'zcode.db'), hermes: join(root, 'hermes.db') };
  const sources = SOURCES.slice();
  const z = new DatabaseSync(paths.zcode), h = new DatabaseSync(paths.hermes);
  const store = new Store(join(root, 'usage.db')), scanner = new Scanner(store);
  const query = sql => store.db.prepare(sql).all();
  const state = tool => JSON.parse(store.getFile(paths[tool]).state_json);
  const ts = new Date(2026, 8, 10, 12).getTime();
  try {
    SOURCES.splice(0, SOURCES.length, ...Object.entries(paths).map(([tool, path]) =>
      ({ ...sources.find(s => s.tool === tool), roots: [path] })));
    z.exec(`CREATE TABLE session(id, directory);
      CREATE TABLE model_usage(id TEXT PRIMARY KEY, session_id, model_id, started_at,
        input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens);
      CREATE TABLE tool_usage(session_id, tool_name, started_at);
      INSERT INTO model_usage VALUES ('a','s','glm-5.3',${ts},40,5,1,2,11);
      INSERT INTO tool_usage(rowid,session_id,tool_name,started_at) VALUES (4,'s','read',${ts});`);
    // 让 messages.id 与 rowid 不同，以区分工具去重键和读取水位。
    h.exec(`CREATE TABLE sessions(id, cwd);
      CREATE TABLE session_model_usage(session_id, model, billing_provider, billing_mode, billing_base_url,
        task, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, last_seen REAL);
      CREATE TABLE messages(id INT UNIQUE, session_id, tool_name, timestamp);
      INSERT INTO session_model_usage VALUES ('s','m','p','','','',10,5,3,2,1,${ts / 1000});
      INSERT INTO messages VALUES (91,'s','read',${ts / 1000});`);
    const first = await scanner.scanAll();
    const errors = Object.values(scanner.stats).filter(s => s.parse_errors).map(s => s.last_error);
    assert.deepEqual(errors, []);
    const initial = query("SELECT * FROM events WHERE tool='hermes'")[0];
    ok('精简源表首轮均可读取，ZCode 以 rowid、Hermes 以 last_seen 推进',
      first.inserted === 2 && initial?.total_tokens === 20 && state('zcode').maxRowid === 1 &&
      state('zcode').toolMaxRowid === 4 && state('hermes').smuLastSeen === ts / 1000 && state('hermes').msgMaxRowid === 1);

    z.exec(`INSERT INTO model_usage VALUES ('b','s','glm-5.3',${ts + 1000},10,1,0,0,0);
      INSERT INTO tool_usage(rowid,session_id,tool_name,started_at) VALUES (9,'s','write',${ts + 1000});`);
    h.exec(`UPDATE session_model_usage SET input_tokens=22, last_seen=last_seen+1;
      INSERT INTO messages VALUES (92,'s','write',${ts / 1000 + 1});`);
    const next = await scanner.scanAll();
    const events = query('SELECT * FROM events ORDER BY dedup_key');
    ok('第二轮仅新增 ZCode 一行，Hermes 同日原键补齐，缓存与推理不重复计数',
      next.inserted === 1 && events.length === 3 && events[0].dedup_key === initial.dedup_key &&
      events[0].total_tokens === 32 && events[1].dedup_key === 'zcode:a' && events[1].input_tokens === 29 &&
      events[1].cached_input === 11 && events[1].total_tokens === 47 && events[2].dedup_key === 'zcode:b' &&
      events[2].total_tokens === 11);
    const tools = query('SELECT dedup_key, device FROM tool_calls ORDER BY dedup_key');
    ok('工具键与双水位独立，Hermes 工具按消息 ID 与调用摘要去重',
      tools.map(t => t.dedup_key.replace(/:[a-f0-9]{20}$/, '')).join() === 'hermes:tc:91,hermes:tc:92,zcode:tc:4,zcode:tc:9' &&
      state('zcode').maxRowid === 2 && state('zcode').toolMaxRowid === 9 &&
      state('hermes').smuLastSeen === ts / 1000 + 1 && state('hermes').msgMaxRowid === 2);
    ok('两轮采集的事件、工具和文件游标都归属 VPS',
      [...events, ...tools, ...query('SELECT device FROM files')].every(r => r.device === 'vps'));
  } finally {
    SOURCES.splice(0, SOURCES.length, ...sources);
    scanner.stop();
    z.close(); h.close(); store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
