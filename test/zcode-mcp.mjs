import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { ZcodeQuotaPoller, zcodeQuotaView } from '../src/zcodeQuota.js';

// 必须穿过 Store 的实际时间戳检查。只看传给 saveQuota 的参数无法发现被拒绝的写入。
export async function testZcodeMcp(ok) {
  const home = mkdtempSync(join(tmpdir(), 'tw-zcode-mcp-'));
  const store = new Store(':memory:');
  try {
    const dir = join(home, '.zcode/v2');
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      provider: { 'builtin:bigmodel-coding-plan': { options: { apiKey: 'fixture' } } },
    }));
    const now = Date.now();
    const ts = now - 40 * 60_000;
    // 所有样本固定在上一个整点前一分钟，跨午夜运行也只重写同一天的日志。
    const d = new Date(now);
    d.setMinutes(0, 0, 0);
    d.setTime(d.getTime() - 60_000);
    const log = (ms, used) => {
      const pad = v => String(v).padStart(2, '0');
      const day = [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
      const clock = [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':');
      const body = JSON.stringify({ code: 0, data: { total_usage: { used, limit: 1000, remaining: 1000 - used } } });
      writeFileSync(join(dir, 'logs', day + '.log'),
        `[${day} ${clock}.${ms}] [info] [usage-stats] 官方 MCP 额度响应 ${JSON.stringify({ body })}\n`);
    };
    let changes = 0;
    const poller = new ZcodeQuotaPoller(store, {
      home, fetchImpl: async () => { throw new Error('HTTP 500'); },
    });
    poller.onChange = () => { changes++; };
    log(100, 3);
    await poller.poll();
    ok('ZCode 没有积分快照时不凭 MCP 编造积分窗口', !zcodeQuotaView(store) && changes === 0);

    const plan = { windows: [{ label: '5 小时', used_percent: 1 }], level: 'pro', mcp: null };
    store.saveQuota('zcode-plan', ts, plan);
    const online = () => globalThis.__twWithOnline(() => poller.poll());
    await online();
    const first = zcodeQuotaView(store);
    ok('ZCode 积分请求失败时仅更新 MCP，保留过期积分时间、窗口和级别',
      poller.status()?.error.includes('500') && first?.ts === ts && first.stale && first.level === 'pro' &&
      first.windows[0].used_percent === 1 && first.mcp?.used === 3 && changes === 1, JSON.stringify(first));
    await poller.poll();
    ok('ZCode 重读相同 MCP 日志不重复通知', changes === 1);
    log(300, 4);
    await poller.poll();
    const second = store.getQuota('zcode-plan');
    ok('ZCode 离线时更新同秒内更晚的 MCP 值，积分 ts 不动',
      second.ts === ts && second.data.mcp?.used === 4 && second.data.mcp.ts === d.getTime() + 300 && changes === 2);
    log(200, 2);
    await poller.poll();
    ok('ZCode 迟到的旧日志不覆盖 MCP、不发通知',
      zcodeQuotaView(store).mcp?.used === 4 && changes === 2);
    poller.fetchImpl = async () => ({ ok: true, json: async () => ({
      data: { level: 'lite', limits: [{ type: 'CREDIT_LIMIT', unit: 3, percentage: 9 }] },
    }) });
    await online();
    const fresh = zcodeQuotaView(store);
    ok('ZCode 网络恢复只刷新积分，旧日志不能覆盖较新 MCP',
      !poller.status() && !fresh.stale && fresh.ts > ts && fresh.level === 'lite' &&
      fresh.windows[0].used_percent === 9 && fresh.mcp?.used === 4 && changes === 3);
    store.saveQuota('zcode-plan', fresh.ts, plan);
    store.saveQuota('zcode-plan', ts, plan);
    ok('通用配额写入仍拒绝等时和更早的积分快照', zcodeQuotaView(store).level === 'lite');
    const newer = { ...second.data.mcp, ts: d.getTime() + 400, used: 5, remaining: 995 };
    const merged = store.saveZcodeQuota(ts, plan, newer);
    const view = zcodeQuotaView(store);
    ok('ZCode 慢请求的旧积分被拒，但较新 MCP 仍可合入',
      merged && view.ts === fresh.ts && view.level === 'lite' && view.mcp?.used === 5);
    ok('ZCode 相同时刻的冲突重放不改动快照',
      !store.saveZcodeQuota(fresh.ts, plan, { ...newer, used: 9 }) && zcodeQuotaView(store).mcp?.used === 5);
    store.saveQuota('zcode-plan', fresh.ts + 1, { ...plan, mcp: { ...newer, ts: now - 7 * 3600_000 } });
    ok('ZCode 新鲜积分不使超过六小时的本地 MCP 日志重新有效', zcodeQuotaView(store).mcp === null);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}
