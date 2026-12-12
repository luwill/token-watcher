import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, SOURCES } from '../src/config.js';
import { Store } from '../src/store.js';
import { Scanner } from '../src/scanner.js';
import { SETTLE_MS } from '../src/collectors/ccmrUsage.js';
import { computeHealth } from '../src/server.js';

/**
 * ccmr 网关用量日志（~/.ccmr/usage.jsonl）与 transcript 的对账：
 * transcript 记下的请求不重复计，没落盘的补记，迟到的落盘撤销补记。
 */
export async function testCcmrGateway(ok) {
  const root = join(HOME, 'ccmr-gateway-test');
  const transcripts = join(root, 'projects');
  const journal = join(HOME, '.ccmr', 'usage.jsonl');
  const transcriptFile = join(transcripts, '-proj', 's-ccmr.jsonl');
  const source = SOURCES.find(s => s.tool === 'ccmr');
  const saved = SOURCES.slice();
  // 时钟可控：结算窗口（SETTLE_MS）按它判断
  const T0 = Date.now() - 3_600_000;
  let now = T0 + 600_000;
  const iso = ms => new Date(ms).toISOString();
  mkdirSync(join(transcripts, '-proj'), { recursive: true });
  mkdirSync(join(HOME, '.ccmr'), { recursive: true });
  SOURCES.splice(0, SOURCES.length, { ...source, roots: [transcripts], usageLog: journal });
  const store = new Store(join(root, 'usage.db'));
  const scanner = new Scanner(store, { now: () => now });

  const transcriptLine = (id, input, cached, out, requestId) => JSON.stringify({
    timestamp: iso(T0 + 500), type: 'assistant', sessionId: 's-ccmr', cwd: '/work/proj',
    message: { id, model: 'MiniMax-M4', stop_reason: 'end_turn',
      usage: { input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: out },
      ...(requestId ? { requestId } : {}) },
  }) + '\n';
  let clock = T0;
  const entry = (over = {}) => {
    clock += 1000;
    const ended = over.ts_end ? Date.parse(over.ts_end) : clock;
    return { v: 1, id: randomUUID(), ts: iso(ended - 800), ts_end: iso(ended), port: 8080,
      model: 'minimax-m4', provider: 'minimax', model_id: 'MiniMax-M4', stream: true, outcome: 'ok', status: 200,
      message_id: 'm', response_model: 'MiniMax-M4', stop_reason: 'tool_use', session_id: 'sess-1',
      usage: { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 1 }, ...over };
  };
  const lines = (...entries) => entries.map(e => JSON.stringify(e) + '\n').join('');
  const q = (sql, ...args) => store.db.prepare(sql).all(...args);
  const one = (sql, ...args) => store.db.prepare(sql).get(...args);
  const total = () => one("SELECT COUNT(*) n, SUM(total_tokens) t FROM events WHERE tool = 'ccmr'");
  const GATEWAY_RANGE = "dedup_key >= 'ccmr-gateway:' AND dedup_key < 'ccmr-gateway;'";
  const gateway = () => one(`SELECT COUNT(*) n FROM events WHERE ${GATEWAY_RANGE}`);
  const gatewayKeys = () => q(`SELECT dedup_key k FROM events WHERE ${GATEWAY_RANGE} ORDER BY k`).map(r => r.k);
  const cursor = () => one('SELECT offset o FROM files WHERE path = ?', journal)?.o;

  try {
    // transcript 已落盘 m1（网关不写 requestId）与 m2（带 requestId）
    writeFileSync(transcriptFile, transcriptLine('m1', 10, 1000, 50) + transcriptLine('m2', 20, 2000, 5, 'r9'));
    const e1 = entry({ message_id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 1000, output_tokens: 50 } });
    const e2 = entry({ message_id: 'm2', usage: { input_tokens: 20, cache_read_input_tokens: 2000, output_tokens: 5 } });
    // 路由名、上游 model_id、上游回报的模型名三者不同：补记跟 transcript 一致，用上游回报的
    const e3 = entry({ message_id: 'm3', session_id: 'sess-1', model: 'glm-plan-5.3', model_id: 'GLM-5.3', response_model: 'glm-5.3',
      usage: { input_tokens: 30, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0, output_tokens: 7,
        output_tokens_details: { thinking_tokens: 4 } } });
    const e4 = entry({ message_id: 'm4', session_id: undefined, model: 'glm-plan-5.3', model_id: 'glm-5.3', response_model: undefined,
      usage: { input_tokens: 5, cache_read_input_tokens: 50, cache_creation_input_tokens: 5, output_tokens: 0 } });
    const e5 = entry({ message_id: 'm5', outcome: 'upstream_error', status: 429, usage: undefined });
    const e6 = entry({ message_id: 'm6', outcome: 'connection_error', status: null, usage: undefined });
    const e7 = entry({ message_id: 'm7', outcome: 'client_abort', stop_reason: null,
      usage: { input_tokens: 7, cache_read_input_tokens: 700, output_tokens: 0 } });
    const firstBatch = lines(e1, e2, e3, e4, e5, e6, e7);
    writeFileSync(journal, firstBatch);

    await scanner.scanAll();

    // m1/m2 transcript 已记 → 不重复；m3/m4/m7 补记；m5/m6 没有 usage → 不计
    ok('网关日志与 transcript 按 message.id 对账后不重复计数',
      total().n === 5 && total().t === 1060 + 2025 + 3037 + 60 + 707, JSON.stringify(total()));
    ok('补记恰好 3 条，键形如 ccmr-gateway:<message.id>:<条目id>',
      gatewayKeys().join() === [`ccmr-gateway:m3:${e3.id}`, `ccmr-gateway:m4:${e4.id}`, `ccmr-gateway:m7:${e7.id}`].join(),
      JSON.stringify(gatewayKeys()));
    const g3 = one('SELECT * FROM events WHERE dedup_key = ?', `ccmr-gateway:m3:${e3.id}`);
    ok('补记事件字段照网关日志：模型取上游回报名，会话取 metadata 里的会话，无项目',
      g3 && g3.model === 'glm-5.3' && g3.session_id === 'sess-1' && g3.project === null && g3.device === 'local' &&
      g3.input_tokens === 30 && g3.cached_input === 3000 && g3.cache_write === 0 && g3.output_tokens === 7 &&
      g3.reasoning_tokens === 4 && g3.total_tokens === 3037 && g3.ts === Date.parse(e3.ts_end) && g3.duration_ms === null,
      JSON.stringify(g3));
    const g4 = one('SELECT * FROM events WHERE dedup_key = ?', `ccmr-gateway:m4:${e4.id}`);
    ok('没有会话 id 的条目归入占省会话；模型名回落到上游 model_id 并归一',
      g4 && g4.session_id === 'ccmr-gateway' && g4.model === 'glm-5.3' && g4.total_tokens === 60, JSON.stringify(g4));
    ok('中断的请求按已收到的用量计入',
      one('SELECT total_tokens t FROM events WHERE dedup_key = ?', `ccmr-gateway:m7:${e7.id}`)?.t === 707);
    const health = computeHealth(store.db, {}).find(h => h.tool === 'ccmr');
    ok('健康信息带上补记条数与 token',
      health?.gateway_supplement?.n === 3 && health?.gateway_supplement?.t === 3037 + 60 + 707,
      JSON.stringify(health?.gateway_supplement));
    ok('游标行带首行指纹与版本戳（不触发每轮全量重读）',
      /"head":"\{.*"_v":2/.test(one('SELECT state_json s FROM files WHERE path = ?', journal)?.s ?? ''));

    // 结算窗口：刚结束的条目先不入库，游标停在它之前
    const e8 = entry({ message_id: 'm8', ts_end: iso(now - 2000),
      usage: { input_tokens: 8, cache_read_input_tokens: 80, output_tokens: 8 } });
    const e9 = entry({ message_id: 'm9', usage: { input_tokens: 9, cache_read_input_tokens: 90, output_tokens: 9 } });
    appendFileSync(journal, lines(e8) + JSON.stringify(e9).slice(0, -6));
    await scanner.scanAll();
    ok('距结束不足结算窗口的条目先不入库，游标停在它之前',
      total().n === 5 && cursor() === Buffer.byteLength(firstBatch), `${cursor()} vs ${Buffer.byteLength(firstBatch)}`);
    now += 60_000;
    await scanner.scanAll();
    ok('过了结算窗口（transcript 始终没落盘）才补记', total().n === 6 && total().t === 6889 + 96, JSON.stringify(total()));
    await scanner.scanAll();
    ok('没写完的半行不入库', total().n === 6);
    appendFileSync(journal, JSON.stringify(e9).slice(-6) + '\n');
    await scanner.scanAll();
    ok('半行补齐后下一次扫描接上', total().n === 7 && total().t === 6889 + 96 + 108, JSON.stringify(total()));

    // 迟到的落盘：m3 的 transcript 行此刻才出现 → 撤掉为它补记的事件，总量不变
    const before = total();
    appendFileSync(transcriptFile, transcriptLine('m3', 30, 3000, 7));
    await scanner.scanAll();
    ok('transcript 迟到时撤销同一条响应的补记，总量不变',
      total().t === before.t && total().n === before.n && gateway().n === 4 &&
      one("SELECT COUNT(*) n FROM events WHERE dedup_key = 'ccmr:m3:'").n === 1,
      JSON.stringify({ total: total(), gateway: gateway() }));
    await scanner.scanAll();
    ok('重扫幂等（迟到落盘不会被重复处理成补记）', total().t === before.t && gateway().n === 4, JSON.stringify(total()));

    // 坏行跳过、不卡游标；非 UUID 条目 id 与未知版本不入库；前缀相近的 message.id 互不误撤
    const e10 = entry({ message_id: 'ma:mb', usage: { input_tokens: 2, cache_read_input_tokens: 20, output_tokens: 2 } });
    const e11 = entry({ message_id: 'ma', usage: { input_tokens: 3, cache_read_input_tokens: 30, output_tokens: 3 } });
    appendFileSync(journal, '{"v":1,"id":"broken\n' + lines(e10, e11) +
      lines(entry({ id: 'not-a-uuid', message_id: 'm-legacy' }), { v: 2, id: randomUUID(), usage: { input_tokens: 99 } }));
    await scanner.scanAll();
    ok('坏行、非 UUID 条目 id 与未知版本跳过，后续条目照常入库，不计解析错误',
      total().n === 9 && total().t === before.t + 24 + 36 && (scanner.stats.ccmr?.parse_errors || 0) === 0,
      JSON.stringify(total()));
    appendFileSync(transcriptFile, transcriptLine('ma', 3, 30, 3));
    await scanner.scanAll();
    ok('只撤销同 id 的补记，前缀相近的 message.id 不受影响',
      gatewayKeys().join() === [`ccmr-gateway:ma:mb:${e10.id}`, `ccmr-gateway:m4:${e4.id}`, `ccmr-gateway:m7:${e7.id}`,
        `ccmr-gateway:m8:${e8.id}`, `ccmr-gateway:m9:${e9.id}`].sort().join(), JSON.stringify(gatewayKeys()));

    // 网关轮转日志：首行变了 → 从头重读，已入库的条目按 id 幂等。新文件要长得超过旧游标，
    // 否则"文件变小 → 归零"的既有逻辑就能蒙对，测不到首行指纹
    const rotated = total();
    const cursorBefore = cursor();
    const e12 = entry({ message_id: 'm12', usage: { input_tokens: 12, cache_read_input_tokens: 120, output_tokens: 12 } });
    const filler = [];
    let content = lines(e12, e1, e2, e3, e4, e5, e6, e7);
    while (Buffer.byteLength(content) <= cursorBefore + 2000) {
      const e = entry({ message_id: `mf${filler.length}`, usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 0 } });
      filler.push(e);
      content += lines(e);
    }
    writeFileSync(journal, content);
    await scanner.scanAll();
    const added = 1 + filler.length;
    ok('日志轮转后从头重读：新条目全部入库，旧条目不重复',
      total().t === rotated.t + 144 + filler.length && total().n === rotated.n + added && gateway().n === 5 + added,
      JSON.stringify({ total: total(), rotated, gateway: gateway(), filler: filler.length, cursor: cursor(), cursorBefore }));

    // usage 全 0 的条目无从计费，不计
    appendFileSync(journal, lines(entry({ message_id: 'm13', usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } })));
    await scanner.scanAll();
    ok('usage 全 0 的条目不计', total().n === rotated.n + added, JSON.stringify(total()));

    appendFileSync(transcriptFile, transcriptLine('partial', 10, 20, 0));
    const full = id => entry({ message_id: id, usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 55 } });
    appendFileSync(journal, lines(full('partial'), full('late')));
    await scanner.scanAll();
    appendFileSync(transcriptFile, transcriptLine('late', 10, 20, 0));
    await scanner.scanAll();
    const repaired = q("SELECT * FROM events WHERE dedup_key IN ('ccmr:partial:', 'ccmr:late:')");
    ok('先到和迟到的 transcript 都保留网关完整用量与会话归属',
      repaired.length === 2 && repaired.every(e => e.total_tokens === 85 && e.output_tokens === 55 &&
        e.session_id === 's-ccmr') && gateway().n === 5 + added, JSON.stringify(repaired));
    await scanner.scanAll();
    ok('重扫不会重复补记完整网关响应', total().n === rotated.n + added + 2);

    rmSync(journal);
    await scanner.scanAll();
    ok('日志被删只清游标行，历史补记保留',
      one('SELECT COUNT(*) n FROM files WHERE path = ?', journal).n === 0 && gateway().n === 5 + added, JSON.stringify(gateway()));

    // 撤销补记只认"早于 transcript 事件入库"的那一条：同 id 的另一次请求晚于它入库，不是它
    const supplement = (id, messageId) => store.insertEvent({ ts: T0, tool: 'ccmr', model: 'minimax-m4',
      session_id: 'ccmr-gateway', project: null, input_tokens: 1, cached_input: 0, cache_write: 0, output_tokens: 1,
      reasoning_tokens: 0, total_tokens: 2, dedup_key: `ccmr-gateway:${messageId}:${id}` });
    const persisted = (messageId) => store.insertEvent({ ts: T0, tool: 'ccmr', model: 'minimax-m4',
      session_id: 's-ccmr', project: null, input_tokens: 1, cached_input: 0, cache_write: 0, output_tokens: 1,
      reasoning_tokens: 0, total_tokens: 2, dedup_key: `ccmr:${messageId}:` });
    supplement('11111111-1111-4111-8111-111111111111', 'm-early');
    persisted('m-early');
    supplement('22222222-2222-4222-8222-222222222222', 'm-early');
    ok('撤销补记只撤早于 transcript 事件入库的那一条',
      store.reclaimCcmrGatewayEvents('m-early') === 1 &&
      q("SELECT dedup_key k FROM events WHERE dedup_key >= 'ccmr-gateway:m-early:' AND dedup_key < 'ccmr-gateway:m-early;'")
        .map(r => r.k).join() === 'ccmr-gateway:m-early:22222222-2222-4222-8222-222222222222');
    ok('没有 transcript 事件时什么都不撤', store.reclaimCcmrGatewayEvents('m-none') === 0 && gateway().n === 6 + added);

    // 两份日志最后一行都没到结算时间。文件不再写入，也没有手动补扫或 60 秒轮询。
    const other = join(root, 'other.jsonl');
    const pending = (id, age) => lines(entry({ message_id: id, ts_end: iso(now - age) }));
    writeFileSync(journal, pending('later', 1000));
    writeFileSync(other, pending('sooner', 6000));
    SOURCES.push({ ...source, roots: [], usageLog: other });
    const atStart = total().n;
    const scan = scanner.scanAll.bind(scanner);
    let scheduled;
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await scan();
      scanner.scanAll = opts => (scheduled = scan(opts));
      const advance = ms => { now += ms; mock.timers.tick(ms); };
      advance(SETTLE_MS - 6000);
      ok('结算窗结束前不提前补记', !scheduled && total().n === atStart);
      advance(250); // 结算宽限
      advance(800); // 复用文件变动扫描的防抖
      await scheduled;
      ok('不再写入也会按最早到期的网关记录自动重扫',
        scheduled && total().n === atStart + 1 && cursor() === 0 && store.getFile(other).offset > 0);
      scheduled = null;
      ok('尚未到期的另一份日志继续等待结算', !!scanner._settleTimer);
      scanner.stop();
      advance(SETTLE_MS);
      advance(800);
      ok('停止后取消待结算重扫', !scheduled && total().n === atStart + 1);
    } finally {
      scanner.stop();
      mock.timers.reset();
    }
  } finally {
    SOURCES.splice(0, SOURCES.length, ...saved);
    scanner.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
    // 共享临时 HOME 里不能留下日志：后续用例按真实 SOURCES 全量扫描时会把它读进去
    rmSync(journal, { force: true });
  }
}
