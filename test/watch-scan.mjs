import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { preciseStat, saveCursorAnchor, scanCursor } from '../src/scanCursor.js';
import { Store } from '../src/store.js';

const message = id => JSON.stringify({ type: 'assistant', timestamp: '2026-09-10T00:00:00Z', message: {
  id, model: 'fixture', usage: { input_tokens: 11, output_tokens: 3 },
} }) + '\n';

export async function testWatchScan(ok) {
  console.log('\n[scan] 监听路径、事件合并与全量兜底');
  const root = mkdtempSync(join(tmpdir(), 'tw-watch-'));
  const projects = join(root, 'projects'), sessions = join(root, 'sessions');
  const nested = join(projects, 'sub');
  const a = join(nested, 'a.jsonl'), b = join(projects, 'b.jsonl'), c = join(sessions, 'c.jsonl');
  const sources = SOURCES.slice();
  const source = (tool, ...roots) => ({ ...sources.find(s => s.tool === tool), roots });
  const store = new Store(':memory:');
  const listeners = new Map();
  const scanner = new Scanner(store, { watch(dir, opts, cb) {
    listeners.set(dir, cb);
    return { on() {}, close() {} };
  } });
  const scan = scanner.scanAll.bind(scanner);
  let scheduled, updates = 0;
  scanner.scanAll = opts => (scheduled = scan(opts));
  scanner.on('update', () => updates++);
  const flush = () => {
    scheduled = null;
    mock.timers.tick(800);
    return scheduled;
  };
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    mkdirSync(nested, { recursive: true });
    mkdirSync(sessions);
    writeFileSync(a, message('a'));
    writeFileSync(b, message('b'));
    writeFileSync(c, '{}\n');
    SOURCES.splice(0, SOURCES.length, source('claude-code', projects), source('codex', sessions),
      source('zcode', join(root, 'db.sqlite')));
    const first = await scan({ quiet: true, changes: new Set([a]) });
    ok('启动扫描不缩小范围', first.files === 3 && first.inserted === 2);
    const largeId = 2n ** 55n;
    const exact = ino => preciseStat(a, async (_, opts) => ({
      dev: 1n, ino, size: 42n, mtimeNs: 1234567n, ctimeNs: 2234567n, isFile: () => opts.bigint,
    }));
    const large = await exact(largeId), saved = { state: { _v: SOURCES[0].version }, newOffset: 0 };
    await saveCursorAnchor(SOURCES[0], a, large, saved);
    const prev = { state_json: JSON.stringify(saved.state), size: 42, mtime_ms: large.mtimeMs };
    ok('超出安全整数的相邻文件编号仍能识别替换', large.isFile() && large.size === 42 &&
      saved.state._cursor.file === '1:' + largeId && !(await scanCursor(SOURCES[0], prev, a, large)) &&
      (await scanCursor(SOURCES[0], prev, a, await exact(largeId + 1n)))?.rewritten);
    scanner.startWatching();
    const claude = listeners.get(projects), codex = listeners.get(sessions), sqlite = listeners.get(root);
    const changeA = () => claude('change', join('sub', 'a.jsonl'));
    const stats = scanner.stats;
    scanner._armSettle(Date.now() + 30_000);
    const settle = scanner._settleTimer;
    appendFileSync(a, message('a2'));
    appendFileSync(c, '{}\n');
    changeA();
    claude('change', Buffer.from(join('sub', 'a.jsonl')));
    codex('change', 'c.jsonl');
    const batch = await flush();
    ok('跨源合并去重，只扫描已变更文件，保留其他游标、根诊断和网关结算',
      batch.files === 2 && batch.inserted === 1 && updates === 2 && !!store.getFile(b) &&
      scanner.stats === stats && scanner._settleTimer === settle);

    appendFileSync(a, '{}\n');
    changeA();
    const running = flush();
    appendFileSync(b, message('b2'));
    claude('change', 'b.jsonl');
    const before = await running;
    const after = await flush();
    ok('扫描中途到达的变更单独补扫', before.files === 1 && !before.inserted && after.files === 1 && after.inserted === 1);

    if (process.platform === 'darwin') {
      appendFileSync(b, '{}\n');
      claude('rename', 'b.jsonl');
      ok('macOS 的 rename 通知也能识别已验证的追加', (await flush()).files === 1);
    }
    const d = join(projects, 'd.jsonl');
    writeFileSync(d, message('d'));
    claude('change', 'd.jsonl');
    const added = await flush();
    ok('未知文件回退枚举并建档', added.files === 4 && added.inserted === 1);
    rmSync(d);
    appendFileSync(a, '{}\n');
    changeA();
    claude('rename', 'd.jsonl');
    changeA();
    const deleted = await flush();
    ok('重命名或删除优先全扫，只清游标，历史保留',
      deleted.files === 3 && !store.getFile(d) && store.db.prepare('SELECT COUNT(*) n FROM events').get().n === 5);
    for (const [name, event] of [
      ['无文件名', () => claude('change', null)],
      ['目录', () => claude('change', 'sub')],
      ['路径越界', () => claude('change', '../sessions/c.jsonl')],
      ['WAL 写入', () => sqlite('change', 'db.sqlite-wal')],
    ]) {
      appendFileSync(a, '{}\n');
      changeA();
      event();
      ok(name + '覆盖整批定向请求', (await flush()).files === 3);
    }
    appendFileSync(a, '{}\n');
    SOURCES[0].roots.push(nested);
    changeA();
    ok('重叠根不猜测来源', (await flush()).files >= 3);
    SOURCES[0].roots.pop();

    writeFileSync(join(root, 'replacement'), '{}\n'.repeat(5));
    renameSync(join(root, 'replacement'), c);
    codex('change', 'c.jsonl');
    ok('同路径换成更大的新文件仍全扫', (await flush()).files === 3);
    writeFileSync(c, '{}\n');
    codex('change', 'c.jsonl');
    ok('截断回退全扫', (await flush()).files === 3);
    writeFileSync(c, '[]\n{}\n');
    codex('change', 'c.jsonl');
    ok('同文件变大但断点摘要不符回退全扫', (await flush()).files === 3);
    const old = store.getFile(c), state = JSON.parse(old.state_json);
    delete state._cursor;
    store.saveFile({ ...old, state_json: JSON.stringify(state) });
    appendFileSync(c, '{}\n');
    codex('change', 'c.jsonl');
    ok('旧游标缺少文件身份回退全扫', (await flush()).files === 3);

    const fail = mock.method(store, 'saveFile', () => { throw new Error('fixture'); }, { times: 1 });
    appendFileSync(b, message('retry'));
    claude('change', 'b.jsonl');
    const failed = await flush();
    fail.mock.restore();
    const retry = await flush();
    ok('局部写入失败回滚，自动全扫补入', failed.files === 1 && !failed.inserted && retry.files === 3 && retry.inserted === 1);

    renameSync(nested, join(root, 'external'));
    appendFileSync(join(root, 'external', 'a.jsonl'), message('outside'));
    symlinkSync(join(root, 'external'), nested, 'junction');
    changeA();
    const linked = await flush();
    ok('已建档目录换成软链后不跟随', linked.files === 2 && !linked.inserted && !store.getFile(a));
    appendFileSync(b, message('not-notified'));
    mock.timers.tick(60_000);
    const periodic = await flush();
    ok('未通知的追加由周期全扫发现', periodic.files === 2 && periodic.inserted === 1);
    claude('change', 'b.jsonl');
    scanner.stop();
    ok('停止后取消已排队的局部扫描', !flush());
  } finally {
    scanner.stop();
    mock.timers.reset();
    store.close();
    SOURCES.splice(0, SOURCES.length, ...sources);
    rmSync(root, { recursive: true, force: true });
  }
}
