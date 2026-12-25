import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { EXTRA_ROOTS, SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { Store } from '../src/store.js';
import { collectOpencodeDb } from '../src/collectors/opencode.js';

const SCHEMA = `
CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);`;

const SCHEMA_V2 = `
CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, model TEXT);
CREATE TABLE session_message (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
);
CREATE TABLE session_part (
  message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
  type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (message_id, ordinal)
);`;
const T = Date.parse('2026-10-14T00:00:00Z');
const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 3 } };

function makeDb(file, { messages = [], parts = [] }) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec("INSERT INTO session VALUES ('s1', '/work/projO')");
  const im = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)');
  const ip = db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const [id, data] of messages) im.run(id, 's1', T, T, typeof data === 'string' ? data : JSON.stringify(data));
  for (const [id, data] of parts) ip.run(id, 's1', T, typeof data === 'string' ? data : JSON.stringify(data));
  db.exec('COMMIT');
  db.close();
}

function makeV2Db(file, { sessions = [['s2', '/work/projV2', { id: 'MiniMax-M3' }]], messages = [], parts = [], alsoV1 = false }) {
  const db = new DatabaseSync(file);
  if (alsoV1) {
    db.exec(SCHEMA);
    db.exec("INSERT INTO session VALUES ('s1', '/work/projV1')");
  }
  db.exec(SCHEMA_V2);
  const is = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)');
  const im = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
  const ip = db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const [id, dir, model] of sessions) is.run(id, dir, model ? JSON.stringify(model) : null);
  messages.forEach(([id, type, created, updated, data, sid = 's2'], idx) => {
    im.run(id, sid, type, idx + 1, created, updated, typeof data === 'string' ? data : JSON.stringify(data));
  });
  for (const [msgId, ordinal, type, callId, created, updated, data, sid = 's2'] of parts) {
    ip.run(msgId, sid, ordinal, type, callId, created, updated, typeof data === 'string' ? data : JSON.stringify(data));
  }
  db.exec('COMMIT');
  db.close();
}

async function collect(store, path, state, version = 4) {
  const staged = store.stageWrites();
  const r = await collectOpencodeDb(staged.store, { tool: 'opencode', path, state, version });
  store.db.exec('BEGIN');
  try { r.inserted = staged.replay(); store.db.exec('COMMIT'); }
  catch (err) { store.db.exec('ROLLBACK'); throw err; }
  return r;
}

/**
 * OpenCode 的 part.data / session_part.data 是完整工具输出；字段在 SQLite 里投影后，
 * 堆占用不再随 data 列体积增长；同时验证 v1 / v2 / 混合库及先插占位后原地更新生命周期。
 */
export async function testOpencodeMemory(ok) {
  console.log('\n[opencode] large part.data stays out of the JS heap / v1 & v2 lifecycle');
  const root = mkdtempSync(join(tmpdir(), 'tw-opencode-'));
  const check = async (name, fn) => {
    try { await fn(); ok(name, true); } catch (err) { ok(name, false, err.stack); }
  };
  try {
    await check('malformed / non-tool / user rows are skipped, watermark reaches MAX(rowid)', async () => {
      const file = join(root, 'semantics.db');
      makeDb(file, {
        messages: [
          ['m1', { role: 'assistant', modelID: 'GPT-5', time: { created: T + 1 }, tokens }],
          ['m2', { role: 'user', time: { created: T + 2 }, tokens }],
          ['m3', '{not json'],
          ['m4', { role: 'assistant', time: { created: T + 4 }, tokens: { input: 0, output: 0 } }],
          ['m5', { role: 'assistant', time: { created: T + 5 }, tokens: { input: true, output: 5 } }],
          ['m6', `{"role":"assistant","time":{"created":${T + 6}},"tokens":{"input":9007199254740992,"output":1}}`],
        ],
        parts: [
          ['p1', { type: 'tool', tool: 'bash', callID: 'c1', state: { time: { start: T + 1 } } }],
          ['p2', { type: 'text', text: 'hello' }],
          ['p3', '{not json'],
          ['p4', { type: 'tool', tool: 'read', state: { time: { start: T + 4 } } }],
          ['p5', { type: 'tool' }],
        ],
      });
      const store = new Store(join(root, 'semantics-store.db'));
      try {
        const r = await collect(store, file);
        const ev = store.db.prepare("SELECT * FROM events WHERE tool = 'opencode'").all();
        assert.equal(ev.length, 1);
        assert.equal(ev[0].dedup_key, 'opencode:m1');
        assert.equal(ev[0].total_tokens, 19);
        assert.equal(ev[0].reasoning_tokens, 2);
        assert.equal(ev[0].ts, T + 1);
        assert.equal(ev[0].project, 'projO');
        const tc = store.db.prepare("SELECT name, dedup_key FROM tool_calls ORDER BY dedup_key").all()
          .map(x => `${x.name}:${x.dedup_key}`);
        assert.deepEqual(tc, ['bash:opencode:tc:c1', 'read:opencode:tc:p4']);
        assert.equal(r.state.partMaxRowid, 5);
        const again = await collect(store, file, r.state);
        assert.equal(again.inserted, 0);
        assert.equal(store.db.prepare("SELECT COUNT(*) n FROM tool_calls").get().n, 2);
      } finally { store.close(); }
    });

    await check('message and part iterators survive GC between rows', async () => {
      const file = join(root, 'gc.db');
      makeDb(file, {
        messages: [0, 1].map(i => [`m${i}`, { role: 'assistant', time: { created: T + i }, tokens }]),
        parts: [0, 1].map(i => [`p${i}`, { type: 'tool', tool: 'bash', callID: `c${i}` }]),
      });
      const src = pathToFileURL(join(import.meta.dirname, '../src/collectors/opencode.js')).href;
      const script = `
        const { collectOpencodeDb } = await import(${JSON.stringify(src)});
        const events = [], calls = [];
        const sink = {
          insertEvent(e) { global.gc(); events.push(e); return 1; },
          insertToolCall(c) { global.gc(); calls.push(c); },
        };
        const r = await collectOpencodeDb(sink, { tool: 'opencode', path: ${JSON.stringify(file)}, version: 4 });
        console.log(JSON.stringify({ events: events.length, calls: calls.length, inserted: r.inserted }));`;
      const res = spawnSync(process.execPath, ['--expose-gc', '--disable-warning=ExperimentalWarning',
        '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 0, `exit ${res.status}\n${(res.stderr || '').slice(0, 600)}`);
      assert.deepEqual(JSON.parse(res.stdout.trim().split('\n').pop()), { events: 2, calls: 2, inserted: 2 });
    });

    await check('first scan of a large v1 and v2 part table fits a 48 MiB heap', async () => {
      const big = 'x'.repeat(256 * 1024);
      const n = 400; // ~100 MiB of part.data
      const v1File = join(root, 'large-v1.db');
      makeDb(v1File, {
        messages: Array.from({ length: n }, (_, i) => [`m${i}`, { role: 'assistant', modelID: 'gpt-5', time: { created: T + i }, tokens }]),
        parts: Array.from({ length: n }, (_, i) => [`p${i}`, { type: 'tool', tool: 'bash', callID: `c${i}`, state: { time: { start: T + i }, output: big } }]),
      });
      const v2File = join(root, 'large-v2.db');
      makeV2Db(v2File, {
        messages: Array.from({ length: n }, (_, i) => [`vm${i}`, 'assistant', T + i, T + i, { model: { id: 'gpt-5' }, time: { created: T + i }, tokens }]),
        parts: Array.from({ length: n }, (_, i) => [`vm${i}`, 1, 'tool', `vc${i}`, T + i, T + i, { type: 'tool', name: 'bash', id: `vc${i}`, time: { created: T + i, ran: T + i + 1 }, state: { output: big } }]),
      });
      const src = (rel) => pathToFileURL(join(import.meta.dirname, '..', rel)).href;
      for (const [label, file] of [['v1', v1File], ['v2', v2File]]) {
        const script = `
          const { Store } = await import(${JSON.stringify(src('src/store.js'))});
          const { collectOpencodeDb } = await import(${JSON.stringify(src('src/collectors/opencode.js'))});
          const store = new Store(${JSON.stringify(join(root, `large-${label}-store.db`))});
          const staged = store.stageWrites();
          await collectOpencodeDb(staged.store, { tool: 'opencode', path: ${JSON.stringify(file)}, version: 4 });
          store.db.exec('BEGIN'); staged.replay(); store.db.exec('COMMIT');
          const e = store.db.prepare("SELECT COUNT(*) n FROM events").get().n;
          const t = store.db.prepare("SELECT COUNT(*) n FROM tool_calls").get().n;
          console.log(JSON.stringify({ e, t }));`;
        const res = spawnSync(process.execPath, ['--max-old-space-size=48', '--disable-warning=ExperimentalWarning',
          '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 60_000 });
        assert.equal(res.status, 0, `${label} exit ${res.status} ${res.signal ?? ''}\n${(res.stderr || '').slice(0, 600)}`);
        assert.deepEqual(JSON.parse(res.stdout.trim().split('\n').pop()), { e: n, t: n });
      }
    });

    await check('OpenCode 2.5+ v2 schema: message & tool in-place updates match fresh snapshot scan across >60s window', async () => {
      const file = join(root, 'v2.db');
      makeV2Db(file, {
        messages: [
          // input as numeric string "10" coerces cleanly to 19 instead of string concat "10135"
          ['vm1', 'assistant', T + 1, T + 120_000, { model: { id: 'GPT-5', providerID: 'openai' }, time: { created: T + 1 }, tokens: { ...tokens, input: '10' } }],
          // model omitted on message -> falls back to session_v2.model.id
          ['vm2', 'assistant', T + 2, T + 120_000, { time: { created: T + 2 }, tokens }],
          // placeholder with time_created=T+3 (far older than T+120_000 - 60s), updated in round 2
          ['vm3', 'assistant', T + 3, T + 10, { model: { id: 'GPT-5' }, time: { created: T + 3 }, tokens: { input: 0, output: 0 } }],
          // non-assistant rows even with positive tokens must never be counted
          ['vm4', 'user', T + 4, T + 120_000, { time: { created: T + 4 }, tokens }],
          ['vm5', 'idle', T + 5, T + 120_000, { time: { created: T + 5 }, tokens }],
          // negative / float / boolean / >MAX_SAFE_INTEGER / non-numeric token values must be rejected without aborting scan
          ['vm6', 'assistant', T + 6, T + 120_000, { model: { id: 'GPT-5' }, time: { created: T + 6 }, tokens: { input: -5, output: 10 } }],
          ['vm7', 'assistant', T + 7, T + 120_000, { model: { id: 'GPT-5' }, time: { created: T + 7 }, tokens: { input: 'oops', output: 10 } }],
          ['vm7b', 'assistant', T + 7, T + 120_000, { model: { id: 'GPT-5' }, time: { created: T + 7 }, tokens: { input: 1.9, output: 5 } }],
          ['vm7c', 'assistant', T + 7, T + 120_000, { model: { id: 'GPT-5' }, time: { created: T + 7 }, tokens: { input: 1e308, output: 5 } }],
          ['vm7d', 'assistant', T + 7, T + 120_000, { model: { id: 'GPT-5' }, time: { created: T + 7 }, tokens: { input: true, output: 5 } }],
          ['vm7e', 'assistant', T + 7, T + 120_000, `{"model":{"id":"GPT-5"},"time":{"created":${T + 7}},"tokens":{"input":9007199254740992,"output":1}}`],
          ['vm8', 'assistant', T + 8, T + 120_000, '{broken json'],
        ],
        parts: [
          ['vm1', 1, 'tool', 'call_fn_1', T + 1, T + 120_000, { type: 'tool', name: 'websearch', id: 'call_fn_1', time: { created: T + 1, ran: T + 500 } }],
          // call_id column null, only $.id present
          ['vm1', 2, 'tool', null, T + 2, T + 120_000, { type: 'tool', name: 'ls', id: 'json_only_id', time: { created: T + 2 } }],
          // permanent fallback to message_id:ordinal
          ['vm1', 3, 'tool', null, T + 3, T + 120_000, { type: 'tool', name: 'bash', time: { created: T + 3 } }],
          // stub 1: call_id exists on insert, but name/ran arrive later via UPDATE >60s after T+120_000
          ['vm1', 4, 'tool', 'c_late_name', T + 4, T + 10, {}],
          // stub 2: name exists on insert without call_id (enters as vm1:5), later UPDATE supplies call_id='c_upgraded'
          ['vm1', 5, 'tool', null, T + 5, T + 10, { type: 'tool', name: 'edit', time: { created: T + 5 } }],
          ['vm1', 6, 'reasoning', null, T + 6, T + 120_000, { type: 'reasoning', name: 'ignored' }],
          ['vm2', 1, 'text', null, T + 7, T + 120_000, '{broken json'],
        ],
      });
      const incStore = new Store(join(root, 'v2-inc.db'));
      const freshStore = new Store(join(root, 'v2-fresh.db'));
      try {
        const first = await collect(incStore, file);
        assert.equal(first.inserted, 2);
        assert.equal(incStore.db.prepare("SELECT COUNT(*) n FROM tool_calls").get().n, 4); // call_fn_1, json_only_id, vm1:3, vm1:5

        // Round 2 (>60s later): placeholder message vm3 and both tool stubs finalize in place
        const db = new DatabaseSync(file);
        db.prepare('UPDATE session_message SET time_updated = ?, data = ? WHERE id = ?').run(
          T + 240_000, JSON.stringify({ model: { id: 'GPT-5' }, time: { created: T + 3 }, tokens }), 'vm3');
        db.prepare('UPDATE session_part SET time_updated = ?, data = ? WHERE message_id = ? AND ordinal = ?').run(
          T + 240_000, JSON.stringify({ type: 'tool', name: 'grep', id: 'c_late_name', time: { created: T + 4, ran: T + 900 } }), 'vm1', 4);
        db.prepare('UPDATE session_part SET call_id = ?, time_updated = ?, data = ? WHERE message_id = ? AND ordinal = ?').run(
          'c_upgraded', T + 240_000, JSON.stringify({ type: 'tool', name: 'edit', id: 'c_upgraded', time: { created: T + 5, ran: T + 950 }, state: { time: { start: T + 700 } } }), 'vm1', 5);
        db.close();

        const second = await collect(incStore, file, first.state);
        assert.equal(second.inserted, 1);

        // Fresh snapshot scan on final DB must match incremental DB BEFORE any forced rescan
        await collect(freshStore, file);
        const queryEvents = (s) => s.db.prepare("SELECT dedup_key, model, project, total_tokens, reasoning_tokens, ts FROM events ORDER BY dedup_key").all();
        const queryTools = (s) => s.db.prepare("SELECT dedup_key, name, session_id, ts FROM tool_calls ORDER BY dedup_key").all();
        assert.deepEqual(queryEvents(incStore), queryEvents(freshStore));
        assert.deepEqual(queryTools(incStore), queryTools(freshStore));

        // Forced rescan without state must add 0 duplicates and keep rows identical
        const forced = await collect(incStore, file, undefined);
        assert.equal(forced.inserted, 0);
        assert.deepEqual(queryEvents(incStore), queryEvents(freshStore));
        assert.deepEqual(queryTools(incStore), queryTools(freshStore));
        assert.deepEqual(queryTools(incStore).map(x => `${x.name}:${x.ts}:${x.dedup_key}`), [
          `grep:${T + 4}:opencode:tc:c_late_name`,
          `edit:${T + 5}:opencode:tc:c_upgraded`,
          `websearch:${T + 1}:opencode:tc:call_fn_1`,
          `ls:${T + 2}:opencode:tc:json_only_id`,
          `bash:${T + 3}:opencode:tc:vm1:3`,
        ]);
      } finally {
        incStore.close();
        freshStore.close();
      }
    });

    await check('upgraded mixed v1+v2 DB tracks 4 independent cursors, deduplicates migrated rows, and Scanner upgrades v3->v4', async () => {
      const file = join(root, 'mixed.db');
      makeV2Db(file, {
        alsoV1: true,
        sessions: [['s1', '/work/projV1', { id: 'GPT-5' }], ['s2', '/work/projV2', { id: 'MiniMax-M3' }]],
        messages: [
          ['shared-msg', 'assistant', T + 1, T + 10, { model: { id: 'GPT-5' }, time: { created: T + 1 }, tokens }, 's1'],
          ['v2-a', 'assistant', T + 2, T + 20, { model: { id: 'GPT-5' }, time: { created: T + 2 }, tokens }, 's2'],
        ],
        parts: [
          ['shared-msg', 1, 'tool', 'shared-call', T + 1, T + 20, { type: 'tool', name: 'read', id: 'shared-call', time: { created: T + 1 } }, 's1'],
        ],
      });
      const db = new DatabaseSync(file);
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('shared-msg', 's1', T + 1, T + 10,
        JSON.stringify({ role: 'assistant', modelID: 'GPT-5', time: { created: T + 1 }, tokens }));
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('v1-a', 's1', T, T + 5,
        JSON.stringify({ role: 'assistant', modelID: 'GPT-5', time: { created: T }, tokens }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p1', 's1', T + 1,
        JSON.stringify({ type: 'tool', tool: 'read', callID: 'shared-call', state: { time: { start: T + 1 } } }));
      db.close();

      const saved = SOURCES.slice();
      const store = new Store(join(root, 'mixed-store.db'));
      const scanner = new Scanner(store);
      try {
        const ocSrc = saved.find(s => s.tool === 'opencode');
        assert.equal(ocSrc.version, 4);
        SOURCES.splice(0, SOURCES.length, { ...ocSrc, roots: [file] });

        // Simulate stale v3 cursor that had not ingested v2 rows yet
        store.saveFile({
          path: file, tool: 'opencode', size: 1, mtime_ms: 1, offset: 0,
          state_json: JSON.stringify({ _v: 3, msgUpdatedAt: T + 999_999, msgUpdatedAtAnchor: 'stale' }),
        });
        const first = await scanner.scanAll({ quiet: true });
        assert.equal(first.inserted, 3); // shared-msg once + v1-a + v2-a
        assert.equal(store.db.prepare("SELECT COUNT(*) n FROM tool_calls WHERE tool = 'opencode'").get().n, 1);

        const st1 = JSON.parse(store.getFile(file).state_json);
        assert.equal(st1._v, 4);
        assert.equal(st1.msgUpdatedAt, T + 10);
        assert.equal(st1.v2MsgUpdatedAt, T + 20);
        assert.equal(st1.partMaxRowid, 1);
        assert.equal(st1.v2PartUpdatedAt, T + 20);
        assert.ok(st1.msgUpdatedAtAnchor && st1.v2MsgUpdatedAtAnchor && st1.partMaxRowidAnchor && st1.v2PartUpdatedAtAnchor);

        // Advance v1 and v2 independently beyond 60s lookback window
        const db2 = new DatabaseSync(file);
        db2.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('v1-b', 's1', T + 180_000, T + 180_000,
          JSON.stringify({ role: 'assistant', modelID: 'GPT-5', time: { created: T + 180_000 }, tokens }));
        db2.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('v2-b', 's2', 'assistant', 9, T + 240_000, T + 240_000,
          JSON.stringify({ model: { id: 'GPT-5' }, time: { created: T + 240_000 }, tokens }));
        db2.close();

        const second = await scanner.scanAll({ quiet: true });
        assert.equal(second.inserted, 2);
        const st2 = JSON.parse(store.getFile(file).state_json);
        assert.equal(st2.msgUpdatedAt, T + 180_000);
        assert.equal(st2.v2MsgUpdatedAt, T + 240_000);
      } finally {
        SOURCES.splice(0, SOURCES.length, ...saved);
        scanner.stop();
        store.close();
      }
    });

    await check('v2 tool placeholder vs completed snapshots deduplicate to formal key regardless of scan order while preserving ID-less calls', async () => {
      const olderDir = join(root, 'snap-old'), newerDir = join(root, 'snap-new');
      const olderFile = join(olderDir, 'opencode.db'), newerFile = join(newerDir, 'opencode.db');
      const otherFile = join(root, 'snap-other-session.db');
      mkdirSync(olderDir, { recursive: true });
      mkdirSync(newerDir, { recursive: true });

      const baseParts = [
        // Permanent ID-less tool call (different tool & timestamp)
        ['vm1', 3, 'tool', null, T + 3, T + 10, { type: 'tool', name: 'bash', time: { created: T + 3 } }],
        // Permanent ID-less tool call sharing the EXACT same session, tool name ('edit'), and timestamp (T + 5) as vm1:5
        ['vm1', 6, 'tool', null, T + 5, T + 10, { type: 'tool', name: 'edit', time: { created: T + 5 } }],
      ];
      // Older mirror: vm1:5 in s2 has tool name 'edit', but neither call_id column nor JSON id/callID yet
      makeV2Db(olderFile, {
        parts: [
          ...baseParts,
          ['vm1', 5, 'tool', null, T + 5, T + 10, { type: 'tool', name: 'edit', time: { created: T + 5 } }],
        ],
      });
      // Newer snapshot: vm1:5 in s2 has finalized call_id='c_upgraded'
      makeV2Db(newerFile, {
        parts: [
          ...baseParts,
          ['vm1', 5, 'tool', 'c_upgraded', T + 5, T + 240_000, {
            type: 'tool', name: 'edit', id: 'c_upgraded',
            time: { created: T + 5, ran: T + 950 }, state: { time: { start: T + 700 } },
          }],
        ],
      });
      // Separate DB from another session sharing synthetic message_id:ordinal ('vm1:5') without call_id
      makeV2Db(otherFile, {
        sessions: [['s_other', '/work/other', { id: 'GPT-5' }]],
        parts: [
          ['vm1', 5, 'tool', null, T + 5, T + 10, { type: 'tool', name: 'edit', time: { created: T + 5 } }, 's_other'],
        ],
      });

      const expectedPair = [
        { dedup_key: 'opencode:tc:c_upgraded', name: 'edit', session_id: 's2', ts: T + 5, device: 'local' },
        { dedup_key: 'opencode:tc:vm1:3', name: 'bash', session_id: 's2', ts: T + 3, device: 'local' },
        { dedup_key: 'opencode:tc:vm1:6', name: 'edit', session_id: 's2', ts: T + 5, device: 'local' },
      ];
      const expectedWithOther = [
        { dedup_key: 'opencode:tc:c_upgraded', name: 'edit', session_id: 's2', ts: T + 5, device: 'local' },
        { dedup_key: 'opencode:tc:vm1:3', name: 'bash', session_id: 's2', ts: T + 3, device: 'local' },
        { dedup_key: 'opencode:tc:vm1:5', name: 'edit', session_id: 's_other', ts: T + 5, device: 'unknown' },
        { dedup_key: 'opencode:tc:vm1:6', name: 'edit', session_id: 's2', ts: T + 5, device: 'local' },
      ];
      const queryTools = (s) => s.db.prepare(
        "SELECT dedup_key, name, session_id, ts, device FROM tool_calls WHERE tool = 'opencode' ORDER BY dedup_key, session_id",
      ).all().map(r => ({ ...r }));

      const collectWithDevice = async (store, path, state, device) => {
        const staged = store.stageWrites({ device });
        const r = await collectOpencodeDb(staged.store, { tool: 'opencode', path, state, version: 4 });
        store.db.exec('BEGIN');
        try { r.inserted = staged.replay(); r.changed = staged.changed; store.db.exec('COMMIT'); }
        catch (err) { store.db.exec('ROLLBACK'); throw err; }
        return r;
      };

      // Test both scan orders from fresh empty Stores (Windows-safe filenames: no '>' in path!)
      for (const [label, firstSnap, secondSnap] of [
        ['old-to-new', { path: olderFile, device: 'local' }, { path: newerFile, device: 'unknown' }],
        ['new-to-old', { path: newerFile, device: 'unknown' }, { path: olderFile, device: 'local' }],
      ]) {
        const storePath = join(root, `order-${label}.db`);
        let store = new Store(storePath);
        try {
          const r1 = await collectWithDevice(store, firstSnap.path, undefined, firstSnap.device);
          const r2 = await collectWithDevice(store, secondSnap.path, undefined, secondSnap.device);
          // Immediately after 2nd scan: vm1:5 in s2 exists once under formal key c_upgraded, ID-less calls remain intact
          assert.deepEqual(queryTools(store), expectedPair, `${label} after initial pair scan`);

          // Incremental repeat scans with each file's independent cursor must leave rows & SQLite changes untouched
          const inc1 = await collectWithDevice(store, firstSnap.path, r1.state, firstSnap.device);
          const inc2 = await collectWithDevice(store, secondSnap.path, r2.state, secondSnap.device);
          assert.equal(inc1.changed, false, `${label} incremental rescan 1 changed`);
          assert.equal(inc2.changed, false, `${label} incremental rescan 2 changed`);
          assert.deepEqual(queryTools(store), expectedPair, `${label} after incremental repeat scans`);

          // Cross-DB another session sharing synthetic vm1:5 (device='unknown') is neither swallowed nor falsely tagged 'local' when olderFile ('local') rescans
          const rOther = await collectWithDevice(store, otherFile, undefined, 'unknown');
          assert.equal(rOther.changed, true, `${label} other session insert`);
          assert.deepEqual(queryTools(store), expectedWithOther, `${label} after cross-DB other session scan`);

          // Reopen Store from disk and force full rescans without cursor (including local olderFile after unknown otherFile)
          store.close();
          store = new Store(storePath);
          const full2 = await collectWithDevice(store, secondSnap.path, undefined, secondSnap.device);
          const full1 = await collectWithDevice(store, firstSnap.path, undefined, firstSnap.device);
          const fullOther = await collectWithDevice(store, otherFile, undefined, 'unknown');
          assert.equal(full2.changed, false, `${label} full rescan 2 after reopen changed`);
          assert.equal(full1.changed, false, `${label} full rescan 1 after reopen changed`);
          assert.equal(fullOther.changed, false, `${label} full rescan other after reopen changed`);
          assert.deepEqual(queryTools(store), expectedWithOther, `${label} after reopen and forced full rescans`);
        } finally {
          store.close();
        }
      }

      // End-to-end Scanner + EXTRA_ROOTS check: newer snapshot in extra-roots scanned BEFORE older local root
      const savedSources = SOURCES.slice();
      const savedExtra = EXTRA_ROOTS.opencode;
      const e2eStore = new Store(join(root, 'scanner-extra-roots.db'));
      const scanner = new Scanner(e2eStore);
      try {
        const ocSrc = savedSources.find(s => s.tool === 'opencode');
        EXTRA_ROOTS.opencode = [newerFile];
        SOURCES.splice(0, SOURCES.length, { ...ocSrc, roots: [newerFile] });
        await scanner.scanAll({ quiet: true });
        assert.equal(queryTools(e2eStore).find(r => r.session_id === 's2' && r.dedup_key === 'opencode:tc:c_upgraded')?.device, 'unknown');

        SOURCES[0].roots = [newerFile, olderFile];
        await scanner.scanAll({ quiet: true });
        assert.deepEqual(queryTools(e2eStore), expectedPair);
        await scanner.scanAll({ quiet: true });
        assert.deepEqual(queryTools(e2eStore), expectedPair);
      } finally {
        SOURCES.splice(0, SOURCES.length, ...savedSources);
        if (savedExtra === undefined) delete EXTRA_ROOTS.opencode;
        else EXTRA_ROOTS.opencode = savedExtra;
        scanner.stop();
        e2eStore.close();
      }
    });

    await check('dual OpenCode with inline v2 content uses v1 parts and counts mirrored messages once', async () => {
      const file = join(root, 'dual-inline.db');
      makeV2Db(file, { alsoV1: true, messages: ['shared', 'new'].map(id =>
        [id, 'assistant', T, T, { tokens, content: [] }]) });
      const db = new DatabaseSync(file);
      db.exec('DROP TABLE session_part');
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('shared', 's1', T, T,
        JSON.stringify({ role: 'assistant', tokens }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('p', 's1', T, JSON.stringify({ type: 'tool', tool: 'read' }));
      db.close();
      const store = new Store(join(root, 'dual-inline-store.db'));
      try {
        const first = await collect(store, file);
        assert.equal(first.inserted, 2);
        assert.equal((await collect(store, file, first.state)).inserted, 0);
        assert.equal(store.db.prepare('SELECT COUNT(*) n FROM tool_calls').get().n, 1);
      } finally { store.close(); }
    });

    await check('incomplete OpenCode schema (missing part/session_part or half-migrated tables) throws parse error', async () => {
      for (const [name, ddl] of [
        ['v1-no-part', 'CREATE TABLE session (id TEXT); CREATE TABLE message (id TEXT);'],
        ['v2-no-part', 'CREATE TABLE session_v2 (id TEXT); CREATE TABLE session_message (id TEXT);'],
        ['v2-plus-half-v1', `${SCHEMA_V2} CREATE TABLE session (id TEXT);`],
      ]) {
        const file = join(root, `${name}.db`);
        const db = new DatabaseSync(file);
        db.exec(ddl);
        db.close();
        const store = new Store(join(root, `${name}-store.db`));
        try {
          await assert.rejects(() => collect(store, file), /OpenCode/);
        } finally { store.close(); }
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
