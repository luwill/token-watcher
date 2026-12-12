import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { aggregateCosts, computeCosts, computeRecon, loadPricing } from '../src/pricing.js';
import { ensurePrices, lookupPrice } from '../src/litellm.js';
import { collectClaudeFile } from '../src/collectors/claude.js';
import { normalizeZcodeQuota } from '../src/zcodeQuota.js';
import { buildSessions } from '../src/sessions.js';
import { buildWrapped } from '../src/wrapped.js';
import { buildSummary, computeHealth } from '../src/server.js';
import { collectCodexFile } from '../src/collectors/codex.js';

export async function testUsageAccuracy(ok, home) {
  const store = new Store(':memory:');
  const db = store.db;
  const now = Date.UTC(2026, 11, 11, 3);
  const ev = (model, fi, ci = 0, cw = 0, oi = 0, tool = 'codex', ts = now) => {
    store.insertEvent({ model, tool, ts, input_tokens: fi, cached_input: ci, cache_write: cw,
      output_tokens: oi, total_tokens: fi + ci + cw + oi, dedup_key: [tool, model, fi, ci, cw, oi, ts].join(':') });
  };
  const amount = (table = {}) => aggregateCosts(db, 0, { table, rate: 1, now }).cny;
  const clear = () => db.exec('DELETE FROM events');
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);
  try {
    const quota = percentage => normalizeZcodeQuota({ data: { limits: [{ percentage, currentValue: 500, usage: 1000 }] } });
    ok('ZCode 空百分比回退到分子分母，保留真实 0', quota(null).windows[0].used_percent === 50 &&
      quota(' ').windows[0].used_percent === 50 && quota(0).windows[0].used_percent === 0);
    ev('glm-5.3', 0, 1e6, 0, 0, 'ccmr');
    ev('glm-5.3', 0, 1e6, 0, 0, 'zcode');
    near(amount(), 4);
    near(amount({ 'glm-5.3': { currency: 'CNY', input_miss: 0, input_hit: 0, output: 0 } }), 0);
    ok('GLM 国内缓存读与显式零价', true);
    clear();
    ev('glm-5.4', 1e6, 1e6, 0, 1e6, 'ccmr');
    ev('glm-5.3-flash', 1e6, 1e6, 0, 1e6, 'workbuddy');
    ev('glm-5.3', 1e6, 0, 0, 0, 'unverified-tool');
    near(amount(), 38 + 3.83);
    assert.equal(aggregateCosts(db, 0).unpriced_tokens, 1e6);
    clear();
    ev('minimax-m3', 500000, 12000, 0, 100, 'zcode');
    ev('minimax-m3', 500001, 12000, 0, 100, 'zcode');
    near(amount(), (500000 * 2.1 + 12000 * .42 + 840 + 500001 * 4.2 + 12000 * .84 + 1680) / 1e6);
    ok('国内价限定来源，MiniMax M3 缓存输入参与 512k 分档', true);
    clear();
    ev('gpt-6.2-astra', 1000, 270000, 1000, 100);
    ev('gpt-6.2-astra', 1001, 270000, 1000, 100);
    near(amount(), (8000 + 108000 + 10000 + 4000 + 16016 + 216000 + 20000 + 6000) / 1e6);
    const chart = await computeCosts(db, 0, { now });
    near(chart.by_day[0].total, amount() * chart.usd_to_cny);
    near(chart.all_cny, chart.today_cny);
    ok('GPT 输入含读写缓存，以 272000/272001 逐请求分档，日图与累计一致', true);
    clear();
    const codexPath = join(home, 'cache-write.jsonl');
    const usage = { input_tokens: 100, cached_input_tokens: 60, cache_write_input_tokens: 15, output_tokens: 8 };
    const record = (n, total) => JSON.stringify({ timestamp: new Date(now + n).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { total_tokens: n },
        last_token_usage: { ...usage, total_tokens: total } } } });
    writeFileSync(codexPath, [record(108, 108), record(231, 123)].join('\n') + '\n');
    await collectCodexFile(store, { path: codexPath, fileId: 'cache-write', offset: 0, version: 7 });
    const splits = db.prepare('SELECT input_tokens, cached_input, cache_write, output_tokens, total_tokens FROM events ORDER BY ts').all();
    assert.deepEqual(splits.map(r => Object.values(r)), [[25, 60, 15, 8, 108], [40, 60, 15, 8, 123]]);
    ok('Codex 用已报总量区分包含和另列的缓存写，分项不重复', true);
    clear();
    ev('claude-haiku-5-5', 100000, 0, 0, 0, 'claude-code');
    ev('claude-haiku-5-5', 110000, 0, 0, 0, 'claude-code');
    near(amount(), .065);
    clear();
    ev('grok-4.5', 0, 1e6, 0, 0, 'cursor');
    ev('gemini-3.1-pro', 0, 1e6, 0, 0, 'cursor');
    near(amount(), .7);
    ok('Haiku 长档和 Cursor 产品缓存价', true);
    clear();
    const path = join(home, 'ttl.jsonl');
    const msg = { id: 'ttl', model: 'claude-opus-5-5', usage: { cache_creation_input_tokens: 1000 } };
    const replay = async () => {
      writeFileSync(path, JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'assistant', message: msg }) + '\n');
      await collectClaudeFile(store, { tool: 'claude-code', fileId: 'ttl', path, offset: 0 });
    };
    await replay();
    msg.usage.cache_creation = { ephemeral_1h_input_tokens: 700, ephemeral_5m_input_tokens: 300 };
    await replay();
    delete msg.usage.cache_creation;
    await replay();
    near(amount(), .0071);
    assert.equal(db.prepare('SELECT SUM(total_tokens) t FROM events').get().t, 1000);
    ok('Claude 一小时写入细分重扫补齐，旧记录不覆盖已知时长', true);
    clear();
    store.insertEvent({ tool: 'kimi', ts: now, model: 'k3', session_id: 'agents', dedup_key: 'kimi:old',
      input_tokens: 10, total_tokens: 10 });
    store.insertEvent({ tool: 'kimi', ts: now, model: 'k3', session_id: 'session_a', dedup_key: 'kimi:old',
      input_tokens: 10, total_tokens: 10 });
    assert.equal(db.prepare("SELECT session_id FROM events WHERE tool='kimi'").get().session_id, 'session_a');
    ok('Kimi 旧键只纠正会话归属，保持幂等', true);
    store.insertEvent({ tool: 'pi', ts: now, model: 'x', session_id: 'session_a', dedup_key: 'pi:same-id',
      input_tokens: 12, total_tokens: 12 });
    assert.equal(buildSessions(db).length, 2);
    assert.equal((await buildSummary(store, {}, 0, { now })).totals.today_active_sessions, 2);
    assert.deepEqual(buildWrapped(db, 2026).biggest_session, { tool: 'pi', session_id: 'session_a', tokens: 12 });
    ok('不同工具下的同名会话在面板、CLI 和年度汇总中分别计数', true);
    clear();
    store.insertEvent({ tool: 'codex', model: 'gpt-5.5', ts: now, total_tokens: 12016, dedup_key: 'codex:total' });
    ev('gpt-5.5', 100);
    const gap = await computeCosts(db, 0, { now });
    assert.equal(gap.unpriced_tokens, 12016);
    assert.equal(gap.today_unpriced_tokens, 12016);
    assert.equal(gap.by_day[0].unpriced_tokens, 12016);
    assert.equal(gap.by_model[0].tokens, 100);
    ok('仅有总数的记录单列未计价用量，已知分项照算', true);
    clear();
    const agy = { tool: 'antigravity', model: 'gemini-4-argon', input_tokens: 100, cached_input: 0,
      output_tokens: 25, reasoning_tokens: 0, total_tokens: 125 };
    for (const quality of [1, 2, 3]) {
      store.upsertAntigravityEvent({ ...agy, ts: quality === 1 ? now - 86400000 : now,
        usage_quality: quality, dedup_key: 'antigravity:' + quality });
    }
    const estimated = () => computeHealth(db, {}, now).find(h => h.tool === 'antigravity').estimated_tokens;
    assert.equal(estimated(), 250);
    store.upsertAntigravityEvent({ ...agy, ts: now - 86400000, usage_quality: 3, dedup_key: 'antigravity:1' });
    assert.equal(estimated(), 125);
    ok('Antigravity 标出估算记录的用量，历史实数补齐后更新', true);
    clear();
    for (const ts of [now - 3000, now - 1000]) db.prepare("INSERT INTO balance_history VALUES (?, 'kimi', 10)").run(ts);
    for (const dt of [-4000, -3000, -2000, -1000, 0]) ev('kimi-k3', 1e6, 0, 0, 0, 'ccmr', now + dt);
    const balances = { getBalances: () => [{ id: 'kimi' }] };
    near(computeRecon(db, balances, {}, { now })[0].spend, 40);
    ev('kimi-unknown', 31, 0, 0, 0, 'ccmr', now - 1500);
    const recon = computeRecon(db, balances, {}, { now })[0];
    assert.equal(recon.unpriced_tokens, 31);
    near(recon.spend, 40);
    ok('仅对账首笔采样之后至末笔采样在内的用量', true);
    clear();
    const dir = join(home, '.tokenmeter');
    mkdirSync(dir, { recursive: true });
    const pricingPath = join(dir, 'pricing.json');
    writeFileSync(pricingPath, JSON.stringify({ models: { custom: { input_miss: 1 } } }));
    assert.equal((await loadPricing()).models.custom.input_miss, 1);
    writeFileSync(pricingPath, '{"models":');
    assert.equal((await loadPricing()).models.custom.input_miss, 1);
    assert.equal(readFileSync(pricingPath, 'utf8'), '{"models":');
    writeFileSync(pricingPath, JSON.stringify({ models: {} }));
    assert.deepEqual((await loadPricing()).models, {});
    writeFileSync(join(dir, 'litellm-prices.json'), JSON.stringify({
      'proxy/test': { input_cost_per_token: 5e-6 }, 'openai/test': { input_cost_per_token: 1e-6 },
      'openai/gpt-test-tier': { input_cost_per_token: 1e-6, input_cost_per_token_above_272k_tokens: 2e-6 },
    }));
    await ensurePrices({ force: true });
    near(lookupPrice('proxy/test').input, 5);
    near(lookupPrice('test').input, 1);
    near(lookupPrice('openai/gpt-test-tier', { longContext: true }).input, 2);
    ev('proxy/test', 100, 200, 0, 300, 'pi');
    const partial = aggregateCosts(db, 0, { rate: 1 });
    near(partial.cny, .0005);
    assert.equal(partial.unpriced_by_tool_model[0].tokens, 500);
    ok('热更新价格、完整供应商键、缺缓存及输出单价只计已知部分', true);
  } finally {
    store.close();
  }
}
