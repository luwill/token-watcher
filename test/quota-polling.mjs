// test/run.mjs 在导入模块前已隔离 HOME、采集根、钥匙串与外网。
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { DATA_DIR } from '../src/config.js';
import { loadQuotaPolling } from '../src/quotaPolling.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

async function pollerCases(ok) {
  const { ClaudeUsagePoller } = await import('../src/claudeUsage.js');
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let reads = 0, requests = 0, saves = 0;
  const poller = new ClaudeUsagePoller({ saveQuota() { saves++; } }, {
    readToken: async () => { reads++; return 'fixture'; },
    fetchImpl: (_url, { signal }) => {
      requests++;
      started.resolve(signal);
      return response.promise;
    },
  });
  poller.start();
  await poller.poll();
  ok('全局离线时不读取 Claude 凭据', reads === 0);

  await globalThis.__twWithOnline(async () => {
    poller.stop();
    await poller.poll();
    ok('关闭后不读凭据、不查额度', reads === 0 && requests === 0);
    try {
      poller.start();
      const reading = poller.poll();
      poller.stop();
      poller.start();
      await Promise.race([reading, started.promise]);
      ok('读取凭据期间关闭再开启，旧查询不发请求', reads === 1 && requests === 0);

      const pending = poller.poll();
      const signal = await Promise.race([started.promise, pending]);
      poller.stop();
      poller.start();
      response.resolve({ ok: true, json: async () => ({ five_hour: { used_percent: 23 } }) });
      await pending;
      ok('关闭会取消在途请求，重开后也丢弃迟到的响应', signal?.aborted && requests === 1 && saves === 0);
      await poller.poll();
      ok('重新开启后可以保存新快照', requests === 2 && saves === 1);
    } finally { poller.stop(); }
  });
}

async function withServer(store, run) {
  const calls = { start: 0, stop: 0, cursor: 0, zcode: 0 };
  const server = await startServer({
    store, scanner: new EventEmitter(), port: 0,
    claudePoller: { start() { calls.start++; }, stop() { calls.stop++; } },
    cursorPoller: { start() { calls.cursor++; } },
    zcodePoller: { start() { calls.zcode++; } },
  });
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const get = async (name = 'quota-polling') => (await fetch(base + name)).json();
  const put = (config, headers = {}) => fetch(base + 'quota-polling', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(config),
  }).then(r => r.status);
  try { await run({ calls, get, put }); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

export async function testQuotaPolling(ok, home) {
  const path = join(DATA_DIR, 'quota-polling.json');
  if (DATA_DIR !== join(home, '.tokenmeter') || existsSync(path)) throw new Error('需要隔离的测试目录');
  await pollerCases(ok);
  const store = new Store(join(DATA_DIR, 'quota-fixture.db'));
  const off = { 'claude-code': false }, on = { 'claude-code': true };
  try {
    store.saveQuota('claude-usage', Date.now(), { five_hour: { used_percent: 88 } });
    store.insertEvent({ ts: Date.now() - 1000, tool: 'claude-code', session_id: 'example', total_tokens: 17, dedup_key: 'fixture' });
    await withServer(store, async ({ calls, get, put }) => {
      ok('额度查询默认开启，显示官方快照', (await get()).config['claude-code'] && calls.start === 1 &&
        (await get('summary')).quota.claude_usage.five_hour.used_percent === 88);
      ok('拒绝非法选项和外部来源', await put({ ...off, other: true }) === 400 &&
        await put({ 'claude-code': 'false' }) === 400 && await put(off, { Origin: 'https://example.org' }) === 403);
      ok('关闭立即生效，重复保存不重启轮询', await put(off) === 200 && await put(off) === 200 && calls.stop === 1);
      const summary = await get('summary');
      ok('隐藏旧快照并保留本地统计和其他轮询', summary.quota.claude_usage === null &&
        summary.quota.claude5h.window_tokens === 17 && calls.cursor === 1 && calls.zcode === 1);
    });
    await withServer(store, async ({ calls, get, put }) => {
      ok('重启后 Claude 仍关闭', (await get()).config['claude-code'] === false && calls.start === 0);
      ok('重新开启仅启动一次', await put(on) === 200 && await put(on) === 200 && calls.start === 1);
    });
    writeFileSync(path, '{');
    const invalid = loadQuotaPolling();
    ok('配置损坏时暂停查询并提示', invalid.config['claude-code'] === false && !!invalid.config_error);
    unlinkSync(path);
    mkdirSync(path);
    try {
      await withServer(store, async ({ calls, get, put }) => {
        ok('配置无法覆盖时保留关闭状态', await put(on) === 500 &&
          (await get()).config['claude-code'] === false && calls.start === 0);
      });
    } finally { rmdirSync(path); }
  } finally { store.close(); }
}
