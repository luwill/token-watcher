/**
 * node scripts/benchmark-summary.mjs [--million]
 * 只测离线 buildSummary，冷读指进程内尚未缓存历史聚合，操作系统仍可能缓存文件。
 * 固定 365 个 UTC 自然日。构造数据不计入汇总耗时，校验在每次计时结束之后执行。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args.length && !(args.length === 1 && args[0] === '--million')) {
  throw new Error('用法 node scripts/benchmark-summary.mjs [--million]');
}
const count = args.length ? 1_000_000 : 100_000;
const dayMs = 86400_000;
const now = Date.UTC(2026, 11, 13) - 1;
const devices = ['local', 'vps', 'windows', 'unknown'];
const sum = (rows, key = 'total') => rows.reduce((total, r) => total + r[key], 0);
const round = n => Math.round(n * 100) / 100;

if (!process.env.TW_BENCH_CHILD) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tw-bench-')));
  const home = join(root, 'home');
  try {
    // 等价于 env -i，子进程只收到这里列出的变量，不继承调用者的采集根或凭据。
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), ...args], {
      cwd: root, stdio: 'inherit', env: {
        TW_BENCH_CHILD: '1', TZ: 'UTC', HOME: home, USERPROFILE: home, TMPDIR: root, TEMP: root, TMP: root,
        XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'),
        LOCALAPPDATA: join(home, 'local'), APPDATA: join(home, 'app'),
        TOKENMETER_OFFLINE: '1', TOKENMETER_NO_KEYCHAIN: '1',
      },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
} else {
  const home = join(process.cwd(), 'home');
  assert.equal(homedir(), home);
  assert.equal(process.env.TOKENMETER_OFFLINE, '1');
  assert.equal(process.env.TOKENMETER_NO_KEYCHAIN, '1');
  assert.equal(process.env.TZ, 'UTC');
  mkdirSync(home, { mode: 0o700 }); // 必须新建，已存在即终止
  let attempts = 0;
  globalThis.fetch = () => { attempts++; throw new Error('禁止联网'); };
  const { DATA_DIR, DB_PATH } = await import('../src/config.js');
  assert.equal(DATA_DIR, join(home, '.tokenmeter'));
  assert.equal(DB_PATH, join(DATA_DIR, 'tokenmeter.db'));
  const { Store } = await import('../src/store.js');
  const { buildSummary } = await import('../src/server.js');
  const store = new Store(DB_PATH);
  try {
    writeFileSync(join(DATA_DIR, 'pricing.json'), JSON.stringify({ usd_to_cny: 7.2, usd_to_cny_manual: true, models: {} }));
    writeFileSync(join(DATA_DIR, 'litellm-prices.json'), '{}');
    const report = await measure(store, buildSummary);
    assert.equal(attempts, 0);
    console.log(JSON.stringify(report, null, 2));
  } finally { store.close(); }
}

async function measure(store, buildSummary) {
  const started = performance.now();
  const local = store.openLocalUsage();
  const expected = Object.fromEntries(['all', ...devices].map(d => [d, { total: 0, recent: 0, events: 0 }]));
  function add(device, age, tokens) {
    for (const key of ['all', device]) {
      expected[key].events++;
      expected[key].total += tokens;
      if (age < 30) expected[key].recent += tokens;
    }
  }

  // 直接装载标准化行，避免采集器、网络和外部日志影响基准。每十行中一行在本机私库。
  const models = ['kimi-k3', 'claude-opus-5-5', 'deepseek-v4-pro', 'gpt-5.5', 'synthetic-unknown'];
  const tools = ['ccmr', 'claude-code', 'codex', 'opencode', 'hermes', 'zcode'];
  const insert = db => db.prepare(`INSERT INTO events
    (ts, tool, model, session_id, input_tokens, cached_input, output_tokens, total_tokens, dedup_key, device)
    VALUES (?, ?, ?, ?, ?, 16, 32, ?, ?, ?)`);
  const primary = insert(store.db), secondary = insert(local.db);
  store.db.exec('BEGIN');
  local.db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    const ageMs = Math.floor((count - 1 - i) * (365 * dayMs / count));
    const slot = i % 10;
    const device = slot < 5 ? 'local' : slot < 7 ? 'vps' : slot < 9 ? 'windows' : 'unknown';
    const amount = 100 + i % 997;
    const tool = slot === 0 ? 'ccmr' : tools[i % tools.length];
    (slot === 0 ? secondary : primary).run(now - ageMs, tool, models[Math.floor(i / 10) % models.length],
      's' + Math.floor(i / 16), amount - 48, amount, 'synthetic:' + i, device);
    add(device, Math.floor(ageMs / dayMs), amount);
  }
  local.db.exec('COMMIT');
  store.db.exec('COMMIT');
  const seedMs = round(performance.now() - started);
  const results = {};
  async function sample(name, device = 'all', days = 30, repeats = 1) {
    const ms = [];
    for (let i = 0; i < repeats; i++) {
      const start = performance.now();
      const s = await buildSummary(store, {}, days, { now, device });
      ms.push(performance.now() - start);
      const { total, events, recent } = expected[device];
      assert.equal(s.totals.all_time_tokens, total);
      assert.equal(s.totals.all_time_events, events);
      assert.equal(s.totals.active_days, 365);
      assert.equal(sum(s.devices), expected.all.total);
      assert.equal(sum(s.by_day_all), total);
      assert.equal(sum(s.costs.by_model, 'tokens') + s.costs.unpriced_tokens, total);
      assert.ok(s.costs.unpriced_tokens > 0 && s.costs.unpriced_tokens < total);
      for (const rows of [s.by_day, s.by_model, s.by_tool]) assert.equal(sum(rows), days ? recent : total);
    }
    const sorted = ms.slice().sort((a, b) => a - b);
    results[name] = { median_ms: round(sorted[Math.floor(repeats / 2)]), samples_ms: ms.map(round) };
  }
  const warm = (name, device = 'all', days = 30) => sample(name, device, days, 5);
  await sample('cold');
  await warm('warm');
  for (const device of devices) {
    await sample(device + '_first', device);
    await warm(device + '_warm', device);
  }
  await sample('all_history_first', 'all', 0);
  await warm('all_history_warm', 'all', 0);
  for (const [name, age, target] of [['append_today', 0, store], ['backfill', 14, local]]) {
    target.insertEvent({ ts: now - age * dayMs, tool: 'ccmr', model: 'kimi-k3', session_id: name,
      input_tokens: 101, total_tokens: 101, dedup_key: name });
    add('local', age, 101);
    await sample(name);
    await warm(name + '_warm');
  }
  const { rss, heapUsed } = process.memoryUsage();
  return {
    node: process.version, platform: process.platform, arch: process.arch, timezone: 'UTC',
    seed_events: count, private_events: count / 10, active_days: 365, range_days: 30, seed_ms: seedMs,
    results, final_tokens: expected.all.total, rss_mib: round(rss / 2 ** 20),
    heap_used_mib: round(heapUsed / 2 ** 20), peak_rss_mib: round(process.resourceUsage().maxRSS / 1024),
  };
}
