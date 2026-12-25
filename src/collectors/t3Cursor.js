import { readSqlite } from './sqlite.js';
import { normalizeModel } from '../models.js';

// Read only usage and identifiers. Other drivers already have native collectors.
export function collectT3Cursor(store, { path, state }) {
  return readSqlite(path, state, db => {
    let inserted = 0, lastCursorTurnMs = 0;
    const turns = db.prepare(`
      SELECT t.started_at, t.completed_at, t.provider_turn_id,
        t.payload_json ->> '$.nativeTurnRef.nativeId' AS native_id,
        t.payload_json ->> '$.turnTokenUsage' AS usage,
        COALESCE(t.payload_json ->> '$.model', r.payload_json ->> '$.modelSelection.model') AS model
      FROM orchestration_v2_projection_run_attempts a
      JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id = a.attempt_id
      JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
      WHERE a.provider = 'cursor' AND t.status = 'completed'`);
    for (const row of turns.iterate()) {
      const u = JSON.parse(row.usage ?? 'null');
      if (u?.usageStatus !== 'complete' || u.models?.length > 1) continue;
      const model = normalizeModel(u.models?.[0] || row.model);
      const start = Date.parse(row.started_at), ts = Date.parse(row.completed_at);
      // Mark relevant activity before validating token fields so format drift remains visible.
      if (Number.isFinite(ts)) lastCursorTurnMs = Math.max(lastCursorTurnMs, ts);
      const { inputTokens: input, cachedInputTokens: cached = 0, outputTokens: output,
        reasoningTokens: reasoning = 0, cacheCreationTokens: write = 0 } = u;
      if (!model || !(ts >= start) || ![input, cached, output, reasoning, write, input + output]
        .every(n => Number.isSafeInteger(n) && n >= 0) || cached + write > input || !input && !output) continue;
      inserted += store.upsertT3Cursor({
        ts, tool: 'cursor', model, session_id: row.native_id || row.provider_turn_id,
        dedup_key: 't3:cursor:' + (row.native_id || row.provider_turn_id),
        input_tokens: input - cached - write, cached_input: cached, cache_write: write,
        output_tokens: output, reasoning_tokens: reasoning, total_tokens: input + output,
      }, start);
    }
    return { inserted, state: { lastCursorTurnMs } };
  });
}
