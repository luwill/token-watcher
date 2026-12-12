/** One DSH request can appear as a chunk, a message and a v3 snapshot copy. */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { Store } from '../src/store.js';
import { Scanner } from '../src/scanner.js';
import { SOURCES } from '../src/config.js';
import { collectDshFile } from '../src/collectors/dsh.js';
import { collectCodexFile } from '../src/collectors/codex.js';

const T = Date.parse('2026-09-01T10:00:00Z');
const usage = { inputTokens: 100, cacheReadTokens: 850, cacheWriteTokens: 50,
  outputTokens: 100, reasoningTokens: 20, totalTokens: 1100 };
const chunk = (seq = 10, turn = 1, step = 1, u = usage) => ({
  type: 'assistant/chunk', seq, time: T,
  data: { turn, step, chunk: { type: 'usage', usage: u } },
});
const message = (seq = 11, turn = 1, step = 1, u = usage) => ({
  type: 'assistant/message', seq, time: T + 1,
  data: { turn, step, usage: u, message: { source: { model: 'Dsh-Final-Model' } } },
});
const rows = store => store.db.prepare("SELECT * FROM events WHERE tool = 'dsh' ORDER BY dedup_key").all();
const total = store => rows(store).reduce((sum, e) => sum + e.total_tokens, 0);
const legacyKey = (rec, file, id = 'session-a') => rec.type === 'assistant/chunk'
  ? `dsh:${id}:${rec.seq}:${rec.data.turn ?? ''}:${rec.data.step ?? ''}`
  : `dsh:${id}:${file}:${rec.seq}`;
const seedLegacy = (store, rec, file, id = 'session-a') => {
  const u = rec.data.usage ?? rec.data.chunk.usage;
  store.insertEvent({ ts: rec.time, tool: 'dsh', session_id: id, model: 'dsh-header-model',
    input_tokens: u.inputTokens, cached_input: u.cacheReadTokens, cache_write: u.cacheWriteTokens,
    output_tokens: u.outputTokens, reasoning_tokens: u.reasoningTokens,
    total_tokens: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens,
    dedup_key: legacyKey(rec, file, id) });
};

export async function testDshDedup(ok) {
  console.log('\n[dsh] 按请求去重与旧数据迁移');
  const bins = ['zstd', '/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd'];
  const bin = bins.find(b => spawnSync(b, ['--version']).status === 0);
  if (!bin && typeof zlib.zstdCompressSync !== 'function') {
    console.log('  – 跳过（无 zstd CLI 或内置压缩，无法构造夹具）');
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'tw-dsh-dedup-'));
  const stores = [];
  const makeStore = () => { const st = new Store(join(root, `${stores.length}.db`)); stores.push(st); return st; };
  const check = async (name, fn) => {
    try { await fn(); ok(name, true); }
    catch (err) { ok(name, false, err.stack); }
  };
  let n = 0;
  // Use concatenated frames when the CLI is available, as DSH does in production.
  const fixture = (name, records, dir = join(root, `f${n++}`, 'session-a')) => {
    mkdirSync(dir, { recursive: true });
    const lines = [
      { type: 'session', cwd: '/work/example' },
      { type: 'request/header', data: { header: { config: { model: 'Dsh-Header-Model' } } } },
      ...records,
    ].map(r => JSON.stringify(r) + '\n');
    const compress = text => {
      if (typeof zlib.zstdCompressSync === 'function') return zlib.zstdCompressSync(Buffer.from(text));
      const r = spawnSync(bin, ['-q', '-c'], { input: text });
      assert.equal(r.status, 0, r.stderr?.toString());
      return r.stdout;
    };
    const path = join(dir, name);
    writeFileSync(path, bin ? Buffer.concat(lines.map(compress)) : compress(lines.join('')));
    return path;
  };
  const scan = (store, path, fileId = 'session-a') => collectDshFile(store, { path, fileId });
  const oldName = 'session.jsonl.zstd', v3Name = 'session.v3.jsonl.zstd';
  try {
    const response = 'resp_synthetic_shared_0001';
    const wrapper = (provider = 'local-codex', id = response) => {
      const rec = message();
      rec.data.message.source = { model: 'test-model', provider, responseId: id };
      return rec;
    };
    const writeNative = (id, output, file) => {
      const path = join(root, file + '.jsonl');
      const usage = { input_tokens: 1000, cached_input_tokens: 850, cache_write_input_tokens: 50,
        output_tokens: output, reasoning_output_tokens: 20, total_tokens: 1000 + output };
      const timestamp = new Date(T).toISOString();
      writeFileSync(path, [
        { type: 'turn_context', timestamp, payload: { model: 'test-model' } },
        { type: 'token_usage_record', timestamp, payload: { response_id: id, usage } },
        { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
          last_token_usage: usage, total_token_usage: usage } } },
      ].map(r => JSON.stringify(r) + '\n').join(''));
      return path;
    };
    const native = async (store, id = response, output = 100, file = 'native') => {
      const path = writeNative(id, output, file);
      return collectCodexFile(store, { path, fileId: file, version: 8, offset: 0, state: { seq: 0, heads: [] } });
    };
    for (const dshFirst of [true, false]) {
      await check(`Codex 与 DSH 同一响应仅统计原生请求，先读 ${dshFirst ? 'DSH' : 'Codex'}`, async () => {
        const store = makeStore();
        const path = fixture(v3Name, [chunk(), wrapper()]);
        const viaDsh = () => scan(store, path);
        const order = dshFirst ? [viaDsh, () => native(store)] : [() => native(store), viaDsh];
        await order[0]();
        assert.equal(store.countEvents().total, 1100);
        await order[1]();
        assert.equal(store.countEvents().total, 1100);
        assert.equal(rows(store).length, 0);
        // 旧快照只有 chunk，不能在重扫时使同一包装记录复活。
        await scan(store, fixture(oldName, [chunk()]));
        await viaDsh();
        assert.equal(store.countEvents().total, 1100);
        assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM events').all()).includes(response));
      });
    }
    for (const dshFirst of [true, false]) {
      await check(`同一响应原地补齐，先更新 ${dshFirst ? 'DSH' : 'Codex'} 仍只计完整用量`, async () => {
        const store = makeStore();
        const dir = join(root, 'stream-' + dshFirst, 'session-a');
        const partial = wrapper();
        partial.data.usage = { ...usage, outputTokens: 80, totalTokens: 1080 };
        fixture(v3Name, [partial], dir);
        const file = 'stream-' + dshFirst;
        const path = writeNative(response, 80, file);
        const original = SOURCES.slice();
        const codex = { ...original.find(s => s.tool === 'codex'), roots: [path] };
        const dsh = { ...original.find(s => s.tool === 'dsh'), roots: [dir] };
        SOURCES.splice(0, SOURCES.length, ...(dshFirst ? [dsh, codex] : [codex, dsh]));
        const scanner = new Scanner(store);
        const run = () => scanner.scanAll({ quiet: true });
        try {
          await run();
          assert.equal(store.countEvents().total, 1080);
          const updateDsh = () => utimesSync(fixture(v3Name, [wrapper()], dir), 1, 1);
          const updateCodex = () => writeNative(response, 100, file);
          for (const write of dshFirst ? [updateDsh, updateCodex] : [updateCodex, updateDsh]) {
            write();
            await run();
          }
          assert.equal(store.countEvents().total, 1100);
          assert.equal(store.countEvents().n, 1);
          assert.equal(rows(store).length, 0);
          writeNative(response, 80, file); // 较旧的原生副本迟到，不应回退或重计。
          assert.equal((await run()).inserted, 0);
          assert.equal(store.countEvents().total, 1100);
        } finally {
          scanner.stop();
          SOURCES.splice(0, SOURCES.length, ...original);
        }
      });
    }
    const retry = () => {
      const rec = wrapper('local-codex', response + '_retry');
      rec.seq++;
      rec.data.usage = { ...usage, outputTokens: 120, totalTokens: 1120 };
      return rec;
    };
    await check('仅 DSH 有记录，同轮同输入的不同响应在单份快照和反向重扫时各计一次', async () => {
      const store = makeStore();
      await scan(store, fixture(v3Name, [chunk(), wrapper(), retry()]));
      assert.equal(total(store), 2220);
      await scan(store, fixture(oldName, [retry(), wrapper(), chunk()]));
      assert.equal(total(store), 2220);
      assert.equal(new Set(rows(store).map(r => r.trace_id)).size, 2);
    });
    await check('旧键原地补身份，不同响应跨文件重放不覆盖存量', async () => {
      const store = makeStore();
      await scan(store, fixture(oldName, [message()]));
      await scan(store, fixture(v3Name, [wrapper()]));
      await scan(store, fixture(oldName, [retry()]));
      assert.equal(total(store), 2220);
      await native(store);
      assert.equal(total(store), 1120);
      assert.equal(store.countEvents().total, 2220);
    });
    await check('首个响应已与 Codex 配对，同输入的另一响应仍可独立配对和重放', async () => {
      const store = makeStore();
      await native(store);
      await scan(store, fixture(v3Name, [wrapper()]));
      await scan(store, fixture(oldName, [retry()]));
      assert.equal(total(store), 1120);
      await native(store, response + '_retry', 120, 'native-retry');
      await scan(store, fixture(v3Name, [retry(), wrapper()]));
      assert.equal(total(store), 0);
      assert.equal(store.countEvents().total, 2220);
    });
    await check('已匹配的流式结果晚到更多用量，原生记录更新后仍可重新核对', async () => {
      const store = makeStore();
      const partial = wrapper();
      partial.data.usage = { ...usage, outputTokens: 80, totalTokens: 1080 };
      await native(store, response, 80);
      await scan(store, fixture(v3Name, [partial]));
      assert.equal(store.countEvents().total, 1080);
      await scan(store, fixture(v3Name, [wrapper()]));
      assert.equal(store.countEvents().n, 2);
      store.dropStaleCodexRows('native', join(root, 'native.jsonl'), 9);
      await native(store);
      assert.equal(store.countEvents().total, 1100);
    });
    await check('缺身份、非本地提供方、用量冲突或不同设备时保留两份证据', async () => {
      for (const [rec, output, device] of [
        [wrapper('local-codex', null)], [wrapper(null)], [wrapper('other')], [wrapper('local-codex', response + 'b')],
        [wrapper(), 99], [wrapper(), 100, 'vps'],
      ]) {
        const store = makeStore();
        await native(store, response, output);
        const staged = store.stageWrites({ device });
        await scan(staged.store, fixture(v3Name, [rec]));
        staged.replay();
        assert.equal(store.countEvents().n, 2);
      }
    });
    await check('另一台设备的同键副本不能代替本机补记响应身份', async () => {
      const store = makeStore();
      await native(store, null);
      await scan(store, fixture(v3Name, [wrapper()]));
      const staged = store.stageWrites({ device: 'vps' });
      await native(staged.store);
      staged.replay();
      assert.equal(store.countEvents().n, 2);
      assert.equal(store.db.prepare("SELECT trace_id FROM events WHERE tool='codex'").get().trace_id, null);
    });
    await check('DSH 早期行晚到身份可补齐；失败回滚、缺源恢复及提供方重置', async () => {
      const store = makeStore();
      const paths = [fixture(oldName, [chunk()]), fixture(v3Name, [wrapper()])];
      await scan(store, paths[0]);
      await native(store);
      assert.equal(store.countEvents().n, 2);
      store.db.exec('BEGIN');
      await scan(store, paths[1]);
      assert.equal(store.countEvents().n, 1);
      store.db.exec('ROLLBACK');
      assert.equal(store.countEvents().n, 2);
      await scan(store, paths[1]);
      assert.equal(store.countEvents().n, 1);
      store.dropStaleCodexRows('native', join(root, 'native.jsonl'), 9);
      assert.equal(total(store), 1100);
      await native(store);
      assert.equal(store.countEvents().n, 1);
      const plain = wrapper(null);
      await scan(store, fixture(v3Name, [
        { type: 'request/header', data: { header: { config: { provider: 'local-codex' } } } },
        { type: 'request/header', data: { header: { config: {} } } }, plain,
      ]), 'another-session');
      assert.equal(store.countEvents().n, 2);
    });
    await check('chunk + message 的时间差 1ms，仍只算一次请求；reasoning 不再加一次', async () => {
      const store = makeStore();
      const path = fixture(oldName, [chunk(), message()]);
      assert.equal((await scan(store, path)).inserted, 1);
      assert.equal(total(store), 1100);
      const [e] = rows(store);
      assert.equal(e.reasoning_tokens, 20);
      assert.equal(e.model, 'dsh-final-model');
      assert.equal(e.project, 'example');
      assert.equal((await scan(store, path)).inserted, 0);
      assert.equal(rows(store).length, 1);
    });

    for (const reverse of [false, true]) {
      await check(`新旧快照${reverse ? '倒序' : '正序'}扫描：重叠只算一次，独有历史与相撞的 seq 都保留`, async () => {
        const store = makeStore();
        const paths = [fixture(oldName, [chunk(), message(), message(20, 1, 2)]),
          fixture(v3Name, [message(10), message(20, 2, 1)])];
        if (reverse) paths.reverse();
        for (const path of paths) await scan(store, path);
        assert.equal(rows(store).length, 3);
        assert.equal(total(store), 3300);
        for (const path of paths) assert.equal((await scan(store, path)).inserted, 0);
        await scan(store, fixture(oldName, [chunk()])); // stale, shorter snapshot
        assert.equal(total(store), 3300);
      });
    }

    await check('相同时间/用量的不同请求、不同会话不合并；turn/step=0 有效', async () => {
      const store = makeStore();
      const path = fixture(v3Name, [message(1, 0, 0), message(2, 0, 1), message(3, 1, 0)]);
      await scan(store, path);
      await scan(store, path, 'session-b');
      assert.equal(rows(store).length, 6);
      assert.equal(total(store), 6600);
    });

    for (const reverse of [false, true]) {
      await check(`存量迁移${reverse ? '倒序' : '正序'}：3 行归为 1 行，只删除原始文件证实的旧键`, async () => {
        const store = makeStore();
        const records = [[oldName, [chunk(), message()]], [v3Name, [message(3)]]];
        for (const [name, recs] of records) for (const rec of recs) seedLegacy(store, rec, name);
        seedLegacy(store, message(99, 99), oldName); // source record no longer available
        seedLegacy(store, message(), oldName, 'session-a-sibling');
        store.insertEvent({ tool: 'other', ts: T, total_tokens: 777, dedup_key: 'other:keep' });
        assert.equal(total(store), 5500);
        if (reverse) records.reverse();
        for (const [name, recs] of records) await scan(store, fixture(name, recs));
        assert.equal(rows(store).length, 3);
        assert.equal(total(store), 3300);
        assert.ok(rows(store).some(e => e.dedup_key === legacyKey(message(99, 99), oldName)));
        assert.equal(store.db.prepare("SELECT total_tokens t FROM events WHERE tool = 'other'").get().t, 777);
        for (const [name, recs] of records) assert.equal((await scan(store, fixture(name, recs))).inserted, 0);
        assert.equal(total(store), 3300);
      });
    }

    for (const reverse of [false, true]) {
      await check(`同一 turn/step 但输入用量不同的是两次请求（如失败后重试）：${reverse ? '倒序' : '正序'}扫描都各算一次`, async () => {
        const store = makeStore();
        const retry = { ...usage, inputTokens: 300, totalTokens: 1300 };
        // 两份快照里的 seq 与先后顺序都不同：去重键只能取决于记录自身
        const paths = [fixture(oldName, [chunk(), message(), message(12, 1, 1, retry)]),
          fixture(v3Name, [message(5, 1, 1, retry), message(6)])];
        if (reverse) paths.reverse();
        for (const path of paths) await scan(store, path);
        assert.deepEqual(rows(store).map(e => e.total_tokens).sort(), [1100, 1300]);
        for (const path of paths) assert.equal((await scan(store, path)).inserted, 0);
        assert.equal(total(store), 2400);
      });
    }

    await check('PR #1 分支存下的请求键（不含输入用量）升级后被替换，不重复计数', async () => {
      const store = makeStore();
      store.insertEvent({ ts: T + 1, tool: 'dsh', session_id: 'session-a', model: 'dsh-final-model',
        input_tokens: 100, cached_input: 850, cache_write: 50, output_tokens: 100, total_tokens: 1100,
        dedup_key: 'dsh:request:session-a:1:1' });
      store.insertEvent({ ts: T, tool: 'dsh', session_id: 'session-a', input_tokens: 1, total_tokens: 1,
        dedup_key: 'dsh:request:session-a:1:10' }); // 键只是前缀相同
      await scan(store, fixture(v3Name, [message()]));
      assert.deepEqual(rows(store).map(e => e.total_tokens).sort((a, b) => a - b), [1, 1100]);
    });

    await check('先读流式用量、后读完整消息时补齐；旧副本不回退用量', async () => {
      const store = makeStore();
      const partial = fixture(oldName, [chunk(10, 1, 1, { ...usage, outputTokens: 0 })]);
      await scan(store, partial);
      assert.equal(total(store), 1000);
      await scan(store, fixture(oldName, [chunk(), message()]));
      assert.equal(total(store), 1100);
      await scan(store, partial);
      assert.equal(total(store), 1100);
      assert.equal(rows(store).length, 1);
    });

    await check('缺少或非法 turn/step 时保持旧键，不猜测合并历史事件', async () => {
      const store = makeStore();
      const recs = [chunk(1, null, null), message(2, null, null), message(3, 1, null),
        message(4, '1', 1), message(5, -1, 1), message(6, 1, 1.5)];
      for (const rec of recs) seedLegacy(store, rec, oldName);
      await scan(store, fixture(oldName, recs));
      assert.deepEqual(rows(store).map(e => e.dedup_key).sort(), recs.map(r => legacyKey(r, oldName)).sort());
      assert.equal(total(store), recs.length * 1100);
    });

    await check('升采集版本后 mtime/size 未变也重扫；失败回滚旧行与游标，重试可恢复', async () => {
      const source = SOURCES.find(s => s.tool === 'dsh');
      assert.ok(source.version > 3, 'DSH collector version must invalidate v3 file cursors');
      const store = makeStore();
      const dir = join(root, 'scanner', 'session-a');
      const recs = [chunk(), message(), message(30, 1, 2)];
      const path = fixture(oldName, recs, dir);
      for (const rec of recs) seedLegacy(store, rec, oldName);
      const s = statSync(path);
      store.saveFile({ path, tool: 'dsh', session_id: basename(dir), size: s.size,
        mtime_ms: s.mtimeMs, offset: 0, state_json: '{"_v":3}' });
      const savedSources = [...SOURCES];
      SOURCES.splice(0, SOURCES.length, { ...source, roots: [dir] });
      const originalInsert = store.insertEvent;
      let calls = 0;
      try {
        store.insertEvent = function (e) {
          if (++calls === 2) throw new Error('injected write failure');
          return originalInsert.call(this, e);
        };
        const scanner = new Scanner(store);
        await scanner.scanAll();
        assert.equal(scanner.stats.dsh.parse_errors, 1);
        assert.equal(total(store), 3300);
        assert.equal(JSON.parse(store.getFile(path).state_json)._v, 3);
        store.insertEvent = originalInsert;
        await scanner.scanAll();
        assert.equal(scanner.stats.dsh.parse_errors, 0);
        assert.equal(total(store), 2200);
        assert.equal(rows(store).length, 2);
        assert.equal(JSON.parse(store.getFile(path).state_json)._v, source.version);
        assert.equal((await scanner.scanAll()).inserted, 0);
        writeFileSync(path, 'broken zstd');
        await scanner.scanAll();
        assert.equal(scanner.stats.dsh.parse_errors, 1);
        assert.equal(total(store), 2200);
      } finally {
        store.insertEvent = originalInsert;
        SOURCES.splice(0, SOURCES.length, ...savedSources);
      }
    });
  } finally {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
