import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { SOURCES } from '../src/config.js';
import { computeHealth } from '../src/health.js';
import { collectT3Cursor } from '../src/collectors/t3Cursor.js';

export function testT3Cursor(ok) {
  const dir = mkdtempSync(join(tmpdir(), 'tw-t3-'));
  const path = join(dir, 'statev2.sqlite');
  const db = new DatabaseSync(path);
  const store = new Store(':memory:');
  try {
    db.exec(`
      CREATE TABLE orchestration_v2_projection_runs(run_id, payload_json);
      CREATE TABLE orchestration_v2_projection_run_attempts(attempt_id, run_id, provider);
      CREATE TABLE orchestration_v2_projection_provider_turns(provider_turn_id, run_attempt_id,
        started_at, completed_at, status, payload_json);
      INSERT INTO orchestration_v2_projection_runs VALUES(1, '{"modelSelection":{"model":"grok-4.7"}}');
      INSERT INTO orchestration_v2_projection_run_attempts VALUES(1,1,'cursor'),(2,1,'codex');`);
    const add = db.prepare(`INSERT INTO orchestration_v2_projection_provider_turns
      VALUES(?, ?, '2026-12-25T01:00:00Z','2026-12-25T01:02:00Z','completed',?)`);
    for (const [id, provider, usageStatus] of [[1, 1, 'complete'], [2, 2, 'complete'], [3, 1, 'partial']]) {
      add.run(id, provider, JSON.stringify({ nativeTurnRef: { nativeId: 'run-' + id },
        turnTokenUsage: { usageStatus, inputTokens: 120, cachedInputTokens: 80, outputTokens: 20, reasoningTokens: 5 } }));
    }
    const scan = () => collectT3Cursor(store, { path });
    const total = () => store.db.prepare('SELECT SUM(total_tokens) n FROM events').get().n;
    ok('T3 Cursor 仅计完整轮次，缓存和推理不重复', scan().inserted === 1 && scan().inserted === 0 && total() === 140);
    const row = store.db.prepare('SELECT * FROM events').get();
    ok('T3 从 run 识别模型', row.model === 'grok-4.7' && row.input_tokens === 40);
    const now = row.ts + 3600000;
    const health = (stats = {}) => computeHealth(store.db, { cursor: stats }, now).find(h => h.tool === 'cursor');
    const save = state => store.saveFile({ path: SOURCES.find(s => s.tool === 'cursor').t3Root,
      tool: 'cursor', session_id: 't3', size: 1, offset: 0, mtime_ms: now, state_json: JSON.stringify(state) });
    save({});
    ok('旧版 T3 游标不从共享库时间推断 Cursor 活动', health().status === 'ok');
    db.exec("UPDATE orchestration_v2_projection_provider_turns SET completed_at='2026-12-25T02:02:00Z' WHERE provider_turn_id IN (2,3)");
    save(scan().state);
    ok('其他驱动与不完整轮次更新共享库不误报 stale', health().status === 'ok' && health().last_file_mtime === now);
    db.exec(`INSERT INTO orchestration_v2_projection_provider_turns VALUES
      (4,1,'2026-12-25T02:00:00Z','2026-12-25T02:02:00Z','completed',
      '{"turnTokenUsage":{"usageStatus":"complete","inputTokens":"invalid","outputTokens":2}}')`);
    save(scan().state);
    ok('Cursor 完整轮次计数字段异常仍提示 stale', health().status === 'stale');
    ok('Cursor 解析与读取错误优先', health({ parse_errors: 1 }).status === 'error' &&
      health({ read_errors: 1 }).status === 'unavailable');
    for (const i of [1, 2]) store.insertEvent({ ...row, ts: row.ts - i * 1000,
      dedup_key: 'cursor:csv:' + i, input_tokens: 20, cached_input: 40, output_tokens: 10, total_tokens: 70 });
    scan();
    ok('迟到账单对齐后只保留账单明细', total() === 140 && scan().inserted === 0 && total() === 140);
  } finally { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
}
