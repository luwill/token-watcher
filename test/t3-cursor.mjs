import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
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
    for (const i of [1, 2]) store.insertEvent({ ...row, ts: row.ts - i * 1000,
      dedup_key: 'cursor:csv:' + i, input_tokens: 20, cached_input: 40, output_tokens: 10, total_tokens: 70 });
    scan();
    ok('迟到账单对齐后只保留账单明细', total() === 140 && scan().inserted === 0 && total() === 140);
  } finally { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
}
