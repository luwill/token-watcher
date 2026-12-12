import assert from 'node:assert/strict';
import { runSmoke } from '../cloud/smoke.mjs';

// 只模拟 HTTP 响应和回执写入。实际 Worker 的累计规则由 leaderboard-antiforgery.mjs 覆盖。
function fixture(echoField) {
  const receipts = [], periods = [];
  let report;
  const fetchImpl = async (url, options) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, 'https://worker.test');
    if (pathname === '/healthz') return new Response('ok');
    if (pathname === '/report') {
      const body = JSON.parse(options.body);
      if (body.extra) return new Response(null, { status: 413 });
      if (body.id === 'invalid-id' || body.day === '2000-01-01') return new Response(null, { status: 400 });
      if (report) return new Response(null, { status: 429 });
      assert.equal(receipts[0].id, body.id); // 发出写请求前已经留下清理回执
      assert.ok(body.day_tokens < body.week_tokens && body.week_tokens < body.month_tokens);
      report = body;
      return new Response('ok');
    }
    assert.equal(pathname, '/leaderboard');
    assert.equal(options.headers['X-Leaderboard-ID'], report.id);
    const period = searchParams.get('period');
    periods.push(period);
    const me = { day_tokens: report.day_tokens, week_tokens: report.day_tokens, month_tokens: report.day_tokens,
      models_period: period, models: report.models_by_period[period], roi: report.roi_ratio };
    if (echoField) me[echoField] = report[echoField];
    return Response.json({ me, period, me_rank: 1, timezone: 'UTC' }, { headers: { 'cache-control': 'no-store' } });
  };
  return { receipts, periods, run: () => runSmoke('https://worker.test', {
    fetchImpl, saveReceipt: r => receipts.push(structuredClone(r)), log: () => {},
  }) };
}

export async function testLeaderboardSmoke(ok) {
  console.log('\n[LB 烟测] 离线校验服务端累计和清理回执');
  const good = fixture();
  await good.run();
  assert.deepEqual(good.periods, ['day', 'week', 'month']);
  const final = good.receipts.at(-1);
  ok('新 ID 的三种榜单都只累计首次上报的当天用量', final.status === 'passed' && final.checks.length === 9);
  const cleanup = `DELETE FROM daily WHERE id = '${final.id}'; DELETE FROM players WHERE id = '${final.id}';`;
  ok('从首次请求前到验收完成，清理仅限同一合成 ID 的两张表', good.receipts.every(r => r.cleanup_sql === cleanup));
  for (const [field, value] of [['week_tokens', 5678], ['month_tokens', 12345]]) {
    const bad = fixture(field);
    await assert.rejects(bad.run, { code: 'ERR_ASSERTION', actual: value, expected: 1234 });
    const failed = bad.receipts.at(-1);
    ok(`误用客户端 ${field} 时验收失败并保留清理回执`, failed.status === 'failed' &&
      failed.cleanup_sql === bad.receipts[0].cleanup_sql && failed.checks.length === 3);
  }
}
