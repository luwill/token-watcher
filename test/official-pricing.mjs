import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { aggregateCosts, computeCosts } from '../src/pricing.js';
import { officialPrice } from '../src/officialPricing.js';

export async function testOfficialPricing(ok) {
  const now = Date.UTC(2026, 9, 14, 1);
  const db = new DatabaseSync(':memory:');
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
  try {
    db.exec(`CREATE TABLE events (ts INTEGER, tool TEXT, model TEXT, input_tokens INTEGER, cached_input INTEGER,
      cache_write INTEGER, output_tokens INTEGER, cache_write_1h INTEGER DEFAULT 0, total_tokens INTEGER DEFAULT 0, dedup_key TEXT)`);
    const insert = db.prepare(`INSERT INTO events (ts, tool, model, input_tokens, cached_input, cache_write, output_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const add = (tool, model, fi = 1e6, ci = 1e6, cw = 1e6, oi = 1e6) => insert.run(now, tool, model, fi, ci, cw, oi);
    // 独立预期值含缓存读/写；USD × 2，CNY 不乘汇率。工具合计不等于单次长上下文。
    const cases = [
      ['antigravity', 'gemini-3.8-flash-n', 9.15],
      ['ccmr', 'step-5-preview', 27.7],
      ['ccmr', 'qwen4-max', 53], // CNY 10 + 0.5 + 12.5（5min 缓存写）+ 30，不乘汇率
      ['cursor', 'claude-opus-5-5-max', 70.08],
      ['cursor', 'grok-4.7-high-fast', 34],
      ['grok', 'grok-4.7-build', 17],
      ['kimi', 'k3', 142],
      ['workbuddy', 'kimi-k3-1', 142],
      ['workbuddy', 'hy4-preview-f', 24.3],
      ['opencode', 'mimo-v2.5-free', 0],
      ['opencode', 'stealth/union-alpha', 0],
      ['pi', 'deepseek/deepseek-v4-flash-0731', 0.51],
    ];
    for (const [tool, model, expected] of cases) {
      db.exec('DELETE FROM events');
      add(tool, model);
      const result = aggregateCosts(db, 0, { rate: 2, now });
      near(result.cny, expected);
      assert.deepEqual(result.unpriced, []);
      assert.equal(result.by_model[0].tokens, 4e6);
      ok(`官方价格及来源别名：${model}（含缓存写、币种）`, true);
    }

    db.exec('DELETE FROM events');
    add('antigravity', 'gemini-3.8-flash-n', 1e6, 1e6, 0, 1e6);
    near(aggregateCosts(db, 0, { rate: 1, now: Date.UTC(2026, 11, 31, 23, 59, 59) }).cny, 4.575);
    near(aggregateCosts(db, 0, { rate: 1, now: Date.UTC(2027, 0, 1) }).cny, 9.15);
    ok('Gemini 3.8 Flash 优惠截止时刻与下一档官方价', true);
    const table = {
      'gemini-3.8-flash': { currency: 'CNY', input_miss: 1, input_hit: 2, output: 3 },
      'gemini-3.8-flash-n': { currency: 'CNY', input_miss: 5, input_hit: 6, output: 7 },
    };
    near(aggregateCosts(db, 0, { rate: 8, table, now }).cny, 18);
    delete table['gemini-3.8-flash-n'];
    near(aggregateCosts(db, 0, { rate: 8, table, now }).cny, 6);
    ok('原始别名用户价优先，规范模型用户价次之，官方价最后回退', true);

    db.exec('DELETE FROM events');
    add('kimi', 'k3');
    const k3 = { currency: 'CNY', input_miss: 1, input_hit: 2, output: 3 };
    near(aggregateCosts(db, 0, { rate: 8, table: { 'kimi-k3': k3 }, now }).cny, 26);
    near(aggregateCosts(db, 0, { rate: 8, table: { 'kimi-k3': { ...k3, input_write: 0 } }, now }).cny, 6);
    ok('旧三项 K3 用户表补官方默认缓存写价，显式零价保留', true);

    db.exec('DELETE FROM events');
    add('claude-code', 'claude-opus-5-5', 0, 0, 1e6, 0);
    near(aggregateCosts(db, 0, { rate: 2, now }).cny, 10);
    near(aggregateCosts(db, 0, { rate: 2, table: { 'claude-opus-5-5': { currency: 'USD', input_miss: 4, input_hit: .2, output: 20 } }, now }).cny, 10);
    ok('只有缓存写的事件仍计费，旧 Opus 三项价不漏写缓存费', true);

    db.exec('DELETE FROM events');
    add('pi', 'grok-4.7', 100000, 99999, 0, 1000); // 单次未满 200k
    add('pi', 'grok-4.7', 100000, 100000, 0, 1000); // 等于 200k 进入长上下文
    near(aggregateCosts(db, 0, { rate: 1, now }).cny, .7679995);
    assert.deepEqual(officialPrice('grok-4.7-fast', { tool: 'cursor', longContext: true }).input_miss, 6);
    ok('Grok 单次请求按含缓存输入的 200k 边界分档，Fast 长上下文按 1.5 倍', true);
    db.exec('DELETE FROM events');
    add('cursor', 'grok-4.7-high-fast', 50e6, 50e6, 0, 1e6);
    add('grok', 'grok-4.7-build', 50e6, 50e6, 0, 1e6);
    near(aggregateCosts(db, 0, { rate: 1, now }).cny, 262 + 131);
    ok('Cursor/Grok 多调用汇总不误当成单次长上下文加价', true);
    assert.equal(officialPrice('step-5-preview', { now: Date.UTC(2026, 9, 13, 16, 29, 59) }).input_hit, .35);
    assert.equal(officialPrice('step-5-preview', { now: Date.UTC(2026, 9, 13, 16, 30) }).input_hit, .7);
    ok('Step 5 缓存价格切换时刻；旧账户资格不从日志臆测', true);

    db.exec('DELETE FROM events');
    const guarded = ['gemini-3.8-flash-n', 'k3', 'kimi-k3-1', 'hy4-preview-f', 'grok-4.7-build', 'claude-opus-5-5-max', 'grok-4.7-high-fast', 'mimo-v2.5-free', 'stealth/union-alpha'];
    for (const model of guarded) {
      assert.equal(officialPrice(model, { tool: 'unverified-tool', now }), null);
      add('unverified-tool', model);
    }
    const unknown = ['water18-0910', 'codex-auto-review', 'auto', 'grok-bot-automation', 'grok-bot-cua', 'grok-bot-default'];
    for (const model of unknown) add('unverified-tool', model);
    const gaps = aggregateCosts(db, 0, { rate: 2, now });
    assert.equal(gaps.cny, 0);
    assert.deepEqual(new Set(gaps.unpriced), new Set([...guarded, ...unknown]));
    ok('别名/免费价严格限定来源；自动路由与未知模型继续明确缺价', true);

    const dec = Date.UTC(2026, 11, 11, 4);
    const aliases = [
      ['ccmr', 'qwen4-max-preview', 40.5],
      ['workbuddy', 'hy4-flash-free', 2.52],
      ['antigravity', 'gemini-4-argon-f', 48.4],
      ['antigravity', 'gemini-4-hydrogen-tiered', 18.15],
      ['antigravity', 'gemini-flash-worker-agy', 18.15],
      ['antigravity', 'gemini-pro-orchestrator', 48.4],
      ['antigravity', 'gemini-pro-orchestrator-neon', 36.3],
      ['antigravity', 'gemini-3.8-flash-tiered', 9.15],
    ];
    db.exec('DELETE FROM events');
    for (const [tool, model] of aliases) add(tool, model, 1e6, 1e6, 0, 1e6);
    const mapped = aggregateCosts(db, 0, { rate: 2, now: dec });
    for (const [tool, model, expected] of aliases) {
      near(mapped.by_tool_model.find(r => r.tool === tool && r.model === model).cost_cny, expected);
      assert.equal(officialPrice(model, { tool: 'unknown', now: dec }), null);
    }
    assert.deepEqual(mapped.unpriced, []);
    near(mapped.cny, aliases.reduce((s, a) => s + a[2], 0));
    ok('Antigravity 逐请求角色、千问旧 ID 和 WorkBuddy 赠送档按来源计算 API 等值', true);
    const qwen = now => officialPrice('qwen4-max-preview', { tool: 'ccmr', now });
    assert.equal(qwen(Date.UTC(2026, 10, 25, 2) - 1), null);
    assert.equal(qwen(Date.UTC(2026, 10, 25, 2)).input_write, 12.5);
    const agy = (model, now) => officialPrice(model, { tool: 'antigravity', now });
    assert.equal(agy('gemini-pro-orchestrator', Date.UTC(2026, 11, 1) - 1).input_miss, 2);
    assert.equal(agy('gemini-pro-orchestrator', Date.UTC(2026, 11, 1)).input_miss, 4);
    assert.equal(agy('gemini-flash-worker-agy', dec).input_write, null);
    assert.equal(agy('gemini-flash-worker-agy', Date.UTC(2027, 0, 12)).input_write, 1.875);
    assert.equal(agy('gemini-pro-orchestrator-neon', Date.UTC(2027, 0, 12)).input_write, 3.75);
    ok('官方切换时间以估值日判断，未公布缓存写价不补零', true);

    db.exec('DELETE FROM events');
    const free = 'qiniu/conatus-free';
    const start = Date.UTC(2026, 9, 23, 16), end = Date.UTC(2026, 11, 31, 16);
    // 两侧跨 UTC+8 午夜，前后各一条缺价。跨历史缓存/当天、活动结束后复算都必须一致。
    for (const ts of [start - 1, start, end - 1, end]) insert.run(ts, 'ccmr', free, 11, 13, 0, 17);
    insert.run(start, 'unknown', free, 2, 0, 0, 0);
    const promo = aggregateCosts(db, 0, { now: end + 86400000 });
    assert.equal(promo.cny, 0);
    assert.equal(promo.by_model[0].tokens, 82);
    assert.equal(promo.unpriced_tokens, 84);
    const graph = await computeCosts(db, 90, { now: end + 3600000 });
    assert.equal(graph.by_model[0].tokens, 82);
    assert.equal(graph.unpriced_tokens, 84);
    assert.equal(graph.by_day.reduce((a, d) => a + d.unpriced_tokens, 0), 84);
    assert.ok(graph.by_day.some(d => d.models[free] === 0));
    const override = { [free]: { currency: 'CNY', input_miss: 3, input_hit: 1, output: 5 } };
    near(aggregateCosts(db, 0, { now: dec, table: override }).cny, (4 * (33 + 13 + 85) + 6) / 1e6);
    ok('七牛限免按调用时的北京时间判断，期限之外和其他来源不自动免费，支持用户价覆盖', true);

    db.exec('DELETE FROM events');
    for (const [tool, model] of cases) add(tool, model);
    add('unverified-tool', 'gemini-3.8-flash-n');
    const chart = await computeCosts(db, 30, { now });
    const day = chart.by_day.find(d => d.models['gemini-3.8-flash-n'] > 0);
    assert.ok(day);
    near(day.models['gemini-3.8-flash-n'], 4.575 * chart.usd_to_cny);
    near(chart.by_day.reduce((sum, d) => sum + d.total, 0), chart.today_cny);
    near(chart.today_cny, chart.all_cny);
    assert.ok(chart.unpriced.includes('gemini-3.8-flash-n')); // 只有未知工具下的同名事件缺价
    assert.equal(day.models['mimo-v2.5-free'], 0);
    assert.ok(!chart.unpriced.includes('mimo-v2.5-free'));
    ok('按天图/费用卡/总费用一致；同名不同来源不混价，免费不冒充缺价', true);
  } finally { db.close(); }
}
