import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { Store } from '../src/store.js';
import { computeHealth } from '../src/health.js';
import { runDoctor } from '../src/doctor.js';
import { sqliteFixtureSchema } from './sqlite-cursors.mjs';

export async function testSourceHealth(ok, procHome) {
  assert.equal(DATA_DIR, join(procHome, '.tokenmeter'));
  mkdirSync(DATA_DIR, { recursive: true });
  const root = mkdtempSync(join(DATA_DIR, 'tw-health-'));
  const saved = SOURCES.slice(), logs = [];
  const store = new Store(join(root, 'usage.db'));
  const scanner = new Scanner(store, { log: line => logs.push(line) });
  let health = 0, updates = 0;
  scanner.on('health', () => health++);
  scanner.on('update', () => updates++);
  const scan = () => scanner.scanAll({ quiet: true });
  const checkStatus = async (status, message) => {
    const [entry] = computeHealth(store.db, scanner.stats);
    const output = [];
    const report = await runDoctor(store, scanner.stats, { log: line => output.push(line) });
    ok(`面板和 doctor 同报 ${status}，错误级别和恢复提示一致`,
      entry.status === status && report.ok === (status !== 'error') &&
      output.some(line => line.includes(status) && line.includes(message)));
  };
  try {
    for (const [tool, schema] of Object.entries(sqliteFixtureSchema)) {
      const source = saved.find(s => s.tool === tool);
      const path = join(root, tool + '.db'), other = path + '-healthy', absent = path + '-missing';
      SOURCES.splice(0, SOURCES.length, { ...source, roots: [path, other, absent] });
      const stats = () => scanner.stats[tool];
      await scan();
      ok(tool + ' 根未发现单列，缺失不能认定未安装',
        stats().roots_missing === 3 && !stats().roots_found && !stats().read_errors && !stats().parse_errors);
      if (tool === 'zcode') await checkStatus('missing', '未找到数据源');
      const writer = new DatabaseSync(path);
      try {
        writer.exec(schema);
        const good = new DatabaseSync(other);
        try { good.exec(schema); } finally { good.close(); }
        store.saveFile({ path, tool, size: 123, mtime_ms: 1, offset: 0,
          state_json: JSON.stringify({ _v: source.version - 1 }) });
        const before = store.getFile(path);
        writer.exec('BEGIN EXCLUSIVE');
        await scan();
        ok(tool + ' 某一源被锁不冒充空库，保留旧游标与版本，其他源照常读取',
          stats().roots_found === 2 && stats().roots_missing === 1 && stats().read_errors === 1 &&
          !stats().parse_errors && /SQLITE_BUSY|SQLITE_LOCKED/.test(stats().last_error) &&
          store.getFile(other) && JSON.stringify(store.getFile(path)) === JSON.stringify(before));
        const notified = health;
        if (tool === 'zcode') await checkStatus('unavailable', '保留游标并重试');
        await scan();
        ok(tool + ' 相同故障重复扫描不刷屏', health === notified);
        writer.exec('COMMIT');
        await scan();
        ok(tool + ' 恢复后有效空库清除故障，确认版本，仅发送健康通知',
          !stats().read_errors && !stats().parse_errors && stats().last_error === null &&
          JSON.parse(store.getFile(path).state_json)._v === source.version && health === notified + 1 && !updates);
        if (tool === 'zcode') await checkStatus('empty', '事件');
      } finally { writer.close(); }
    }

    const source = saved.find(s => s.tool === 'zcode');
    const broken = join(root, 'sensitive-fixture.db');
    writeFileSync(broken, 'corrupt fixture, contains no SQLite header');
    SOURCES.splice(0, SOURCES.length, { ...source, roots: [broken, root] });
    await scan();
    ok('损坏的 SQLite 文件与类型不符的根目录分别记解析与读取失败',
      scanner.stats.zcode.parse_errors === 1 && scanner.stats.zcode.read_errors === 1 &&
      !store.getFile(broken) && !store.getFile(root) && !scanner.stats.zcode.last_error?.includes(root));
    await checkStatus('error', '解析失败');
    SOURCES[0].roots = [join(root, 'zcode.db')];
    await scan();
    ok('源可读后不再展示上次解析错误', !scanner.stats.zcode.parse_errors && scanner.stats.zcode.last_error === null);

    const dir = join(root, 'logs'), sub = join(dir, 'sensitive-fixture'), away = join(root, 'moved');
    mkdirSync(sub, { recursive: true });
    const file = join(sub, 'old.jsonl');
    writeFileSync(file, '{}\n');
    const files = { tool: 'claude-code', kind: 'jsonl', collector: 'claude', version: 1, roots: [dir] };
    SOURCES.splice(0, SOURCES.length, files);
    await scan();
    assert(store.getFile(file));
    // 模拟 readdir 父目录之后子目录突然不可访问。无需修改权限，在高权限 CI 中也可复现。
    files.descend = () => { renameSync(sub, away); writeFileSync(sub, 'not a directory'); return true; };
    await scan();
    ok('目录枚举未完成时保留未见游标，日志及公开错误不暴露路径',
      scanner.stats[files.tool].read_errors === 1 && store.getFile(file) &&
      !JSON.stringify([logs, scanner.stats]).includes('sensitive-fixture'));
    delete files.descend;
    renameSync(sub, join(root, 'temp'));
    renameSync(away, sub);
    await scan();
    ok('目录恢复后清除读取错误，未变化文件继续使用原游标',
      !scanner.stats[files.tool].read_errors && scanner.stats[files.tool].last_error === null && store.getFile(file));
  } finally {
    SOURCES.splice(0, SOURCES.length, ...saved);
    scanner.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
