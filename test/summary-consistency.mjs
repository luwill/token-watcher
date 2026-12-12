import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { buildSummary } from '../src/server.js';
import { deviceDb } from '../src/devices.js';

export async function testSummaryConsistency(ok) {
  const root = mkdtempSync(join(tmpdir(), 'tw-summary-'));
  const path = join(root, 'usage.db');
  const store = new Store(path);
  const now = new Date(2026, 11, 12, 12).getTime();
  let seq = 0;
  const insert = (target, amount, model = 'unknown-summary-model') => target.insertEvent({
    ts: now - 1000, tool: 'ccmr', model, session_id: 'synthetic',
    input_tokens: amount, total_tokens: amount, dedup_key: `summary-${++seq}`,
  });
  const summary = (device = 'all') => buildSummary(store, {}, 0, { now, device });
  const sum = (rows, key = 'total') => rows.reduce((v, r) => v + r[key], 0);
  const verify = (s, total) => {
    assert.equal(s.totals.all_time_tokens, total);
    assert.equal(sum(s.costs.by_model, 'tokens') + s.costs.unpriced_tokens, total);
    assert.equal(sum(s.by_day_all), total);
    assert.equal(sum(s.by_tool), total);
    assert.equal(sum(s.by_model), total); // 此组只有两个模型，未触及 Top 10 截断
    assert.equal(sum(s.devices), total); // 此组所有事件均在本机
    assert.equal(s.health.find(h => h.tool === 'ccmr').events, s.totals.all_time_events);
  };
  let writer;
  try {
    insert(store, 100, 'kimi-k3');
    const pending = summary();
    // 价目尚在异步加载，扫描器提交新事件。汇总必须一起读到新用量和费用。
    insert(store, 20);
    const first = await pending;
    verify(first, 120);
    assert.equal(first.costs.unpriced_tokens, 20);
    ok('异步加载价目期间新增的事件在总量、计价、设备和健康表中一致', true);

    store.openLocalUsage();
    writer = new Store(path);
    const credits = store.creditSummary.bind(store);
    for (const [label, target] of [['主库', writer], ['私库', writer.localUsage]]) {
      let reads = 0;
      const before = (await summary()).totals.all_time_tokens;
      // 另一连接在汇总前半段与健康表之间持续提交。第二次读取也有写入时仍须有界结束。
      store.creditSummary = () => {
        if (++reads <= 2) insert(target, 10);
        return credits();
      };
      const value = await summary('local');
      store.creditSummary = credits;
      assert.equal(reads, 2);
      verify(value, before + 10);
      verify(await summary(), before + 20);
      ok(`${label}跨连接写入时只重读一次，读中新增留给下次刷新`, true);
    }
    let reads = 0;
    store.creditSummary = () => {
      if (++reads === 2) throw new Error('synthetic summary failure');
      insert(writer, 1);
      return credits();
    };
    await assert.rejects(summary(), /synthetic summary failure/);
    store.creditSummary = credits;
    store.db.exec('BEGIN; ROLLBACK'); // 即使重读失败，扫描器也能在共享连接上开启新事务
    verify(await summary(), 161);
    ok('汇总重读异常不遗留事务，后续刷新恢复', true);

    const add = (target, ts, model, amount, device) => {
      const stage = target.stageWrites({ device });
      stage.store.insertEvent({ ts, model, tool: 'ccmr', input_tokens: amount, total_tokens: amount,
        dedup_key: 'rank-' + ++seq });
      stage.replay();
    };
    for (let i = 0; i < 10; i++) {
      add(store, now - 86400000 + i, 'historical-' + i, 1100 + i, 'local');
      add(store.localUsage, now + i, 'today-' + i, 1200 + i, 'local');
    }
    add(store, now - 86400000, 'shared', 1000, 'local');
    add(store.localUsage, now, 'shared', 1000, 'local');
    const { by_model } = await summary();
    assert.equal(by_model.length, 10);
    assert.deepEqual(by_model[0], { model: 'shared', total: 2000, n: 2 });
    ok('两段分别排第十一的模型先合并再截取，保留总量和调用次数', true);

    for (let i = 0; i < 42; i++) {
      add(i % 2 ? store : store.localUsage, now + 100 + i, 'recent-' + i, i + 1,
        i % 4 === 1 ? 'windows' : 'local');
    }
    for (const device of ['all', 'local', 'windows']) {
      const expected = deviceDb(store.db, device).prepare(`
        SELECT ts, tool, model, project, device, input_tokens, cached_input, cache_write, output_tokens, total_tokens
        FROM events ORDER BY ts DESC, id DESC LIMIT 15`).all();
      assert.deepEqual((await summary(device)).recent, expected);
    }
    assert.equal(store.db.prepare("SELECT COUNT(*) n FROM events WHERE model = 'recent-0'").get().n, 0);
    ok('主库与私库分头取最近记录，设备过滤和直接合并排序一致，私库记录不进入主库', true);
  } finally {
    writer?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
