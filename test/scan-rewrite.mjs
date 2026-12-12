import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { SOURCES } from '../src/config.js';
import { Scanner } from '../src/scanner.js';
import { open, stat } from 'node:fs/promises';
import { mock } from 'node:test';
import { scanCursor, saveCursorAnchor } from '../src/scanCursor.js';
import { enumerate, liveRootsOf } from '../src/scanSources.js';
import { Store } from '../src/store.js';

const stamp = n => new Date(Date.UTC(2026, 8, 10, 0, 0, n)).toISOString();
const line = obj => JSON.stringify(obj) + '\n';
const claude = id => line({ type: 'assistant', timestamp: stamp(1), message: {
  id, model: 'fixture', usage: { input_tokens: 11, output_tokens: 3 },
} });
const token = (n, total, input, response_id) => line({ type: 'event_msg', timestamp: stamp(n), payload: {
  type: 'token_count', response_id, info: { total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: input } },
} });

export async function testScanRewrite(ok) {
  console.log('\n[scan] 同路径替换、截断与 JSONL 断点');
  const root = mkdtempSync(join(tmpdir(), 'tw-rewrite-'));
  const sources = SOURCES.slice();
  const store = new Store(join(root, 'usage.db'));
  const scanner = new Scanner(store);
  const scan = () => scanner.scanAll({ quiet: true });
  const state = path => JSON.parse(store.getFile(path).state_json);
  const total = tool => store.byTool().find(t => t.tool === tool)?.total;
  const write = (path, contents, n) => {
    writeFileSync(path, contents);
    utimesSync(path, new Date(stamp(n)), new Date(stamp(n)));
  };
  const source = (tool, ...roots) => ({ ...sources.find(s => s.tool === tool), roots });
  try {
    const path = join(root, 'example.jsonl');
    SOURCES.splice(0, SOURCES.length, source('claude-code', path));
    write(path, claude('a'), 1);
    {
      // 模拟同一个文件的路径和打开句柄报告不同设备号，随后让文件在保存游标之前被替换。
      const before = await stat(path);
      const handle = await open(path, 'r');
      const proto = Object.getPrototypeOf(handle);
      await handle.close();
      const original = proto.stat;
      const mockStat = mock.method(proto, 'stat', async function (...args) {
        const info = await original.call(this, ...args);
        info.dev++;
        return info;
      });
      const cursor = { newOffset: before.size, state: {} };
      try {
        await saveCursorAnchor(SOURCES[0], path, before, cursor);
        ok('同一日志在路径和句柄报告不同设备号时仍可保存游标', !!cursor.state._cursor.digest);
      } finally { mockStat.mock.restore(); }
      const replacement = join(root, 'next.jsonl');
      write(replacement, claude('a'), 1);
      renameSync(replacement, path);
      let rejected = false;
      try { await saveCursorAnchor(SOURCES[0], path, before, cursor); }
      catch (err) { rejected = err.message === 'JSONL file replaced during scan'; }
      ok('保存游标前同路径被替换，即使长度和时间相同也须放弃写入', rejected);
    }
    await scan();
    write(path, claude('b'), 2);
    ok('原地等长改写仍能读取新增消息', (await scan()).inserted === 1 && total('claude-code') === 28);
    // 镜像工具原子替换，文件大小和 mtime 与上次一致。
    write(path + '.new', claude('c'), 2);
    renameSync(path + '.new', path);
    ok('保留修改时间的替换文件也会重读', (await scan()).inserted === 1);
    const prefix = line({ padding: 'p'.repeat(9000) });
    write(path, prefix + claude('d'), 3);
    await scan();
    write(path, prefix + claude('e') + claude('f'), 4);
    ok('首段不变但游标前发生改写，增长部分和替换部分均入账', (await scan()).inserted === 2);
    const before = store.getFile(path);
    appendFileSync(path, '半行');
    await scan();
    ok('未完成的 UTF-8 行既不推进游标也不存入游标原文',
      store.getFile(path).offset === before.offset && !store.getFile(path).state_json.includes('半行'));
    appendFileSync(path, '\n' + claude('g'));
    ok('续写只计一次，重复扫描不产生新增', (await scan()).inserted === 1 && !(await scan()).inserted);

    // 旧应用写过版本号和 offset，但没有文件身份及摘要。改写后不能盲信旧 EOF。
    store.saveFile({ ...store.getFile(path), state_json: JSON.stringify({ _v: SOURCES[0].version }) });
    write(path, prefix + claude('h') + claude('i') + claude('j') + line({ appended: true }), 5);
    ok('无指纹旧游标在文件变化后安全重读', (await scan()).inserted === 3);
    const cursor = store.getFile(path);
    write(path, claude('k'), 6);
    const save = store.saveFile;
    try {
      store.saveFile = () => { throw new Error('synthetic rollback'); };
      await scan();
    } finally { store.saveFile = save; }
    ok('事务失败保留旧游标与摘要，重试能读入新消息', store.getFile(path).state_json === cursor.state_json &&
      store.getFile(path).offset === cursor.offset && (await scan()).inserted === 1);

    const pi = join(root, 'pi.jsonl');
    const msg = id => line({ type: 'message', timestamp: stamp(10), id,
      message: { role: 'assistant', usage: { input: 7 } } });
    SOURCES.splice(0, SOURCES.length, source('pi', pi));
    write(pi, line({ type: 'session', cwd: '/synthetic/old-project' }) + msg('1'), 7);
    await scan();
    appendFileSync(pi, msg('2'));
    await scan();
    write(pi, msg('3'), 8);
    await scan();
    const projects = store.db.prepare("SELECT project FROM events WHERE tool = 'pi' ORDER BY id").all();
    ok('正常追加沿用解析状态，截断后新记录不继承旧项目', projects.length === 3 &&
      projects[1].project === 'old-project' && projects[2].project === null);

    const live = join(root, 'live'), archive = join(root, 'archive');
    mkdirSync(live); mkdirSync(archive);
    const rollout = join(live, 'rollout-s.jsonl'), copy = join(archive, 'rollout-s.jsonl');
    SOURCES.splice(0, SOURCES.length, source('codex', live, archive));
    const a = token(1, 10, 10), b = token(2, 30, 20), c = token(3, 50, 40);
    write(rollout, a + b, 9);
    await scan();
    write(rollout, a, 10);
    await scan();
    ok('Codex 缩短副本从头计算，保留已入账尾部', total('codex') === 30 && state(rollout).seq === 1);
    appendFileSync(rollout, c);
    await scan();
    ok('Codex 序号复用但时间不同，旧请求与新请求都保留', total('codex') === 70);
    write(rollout, b + c, 11);
    await scan();
    ok('Codex 已入账请求移位后不重复', total('codex') === 70);
    write(copy, a, 12);
    await scan();
    ok('同名 Codex 副本独立保存累计值、序号和断点', state(rollout).seq === 2 && state(copy).seq === 1 &&
      state(rollout)._cursor?.digest !== state(copy)._cursor?.digest);
    write(rollout, a + b, 13);
    await scan();
    ok('旧版完整副本再次出现不多计，不撤掉已消失的请求', total('codex') === 70 && !(await scan()).inserted);
    const other = join(live, 'rollout-other.jsonl');
    write(other, a + b, 14);
    await scan();
    store.saveFile({ ...store.getFile(other), state_json: '{invalid' });
    write(other, b, 15);
    await scan();
    ok('Codex 坏游标按原地替换处理，不触发旧版整文件清理', total('codex') === 100 && state(other).seq === 1);
    write(other, a, 16);
    await scan();
    appendFileSync(other, token(1, 20, 10));
    await scan();
    ok('Codex 同毫秒、同用量的两次请求跨扫描仍分别入账', total('codex') === 110);

    const oldDir = join(root, 'v7'), newDir = join(root, 'v8');
    mkdirSync(oldDir); mkdirSync(newDir);
    const v7 = { ...source('codex', oldDir), version: 7 };
    const v8 = { ...source('codex', newDir, oldDir), version: 8 };
    const moving = join(oldDir, 'moving.jsonl'), orphan = join(oldDir, 'orphan.jsonl');
    const call = line({ type: 'response_item', timestamp: stamp(4), payload: {
      type: 'function_call', name: 'shell', call_id: 'tool-in-missing-tail',
    } });
    SOURCES.splice(0, SOURCES.length, v7);
    write(moving, a + b + call, 20);
    write(orphan, a + b, 21);
    await scan();
    renameSync(orphan, orphan + '.gone');
    await scan(); // 原文件消失，清游标但保留历史
    const restored = join(newDir, 'moving.jsonl');
    store.db.exec('BEGIN');
    try {
      ok('Codex v8 重建时保护同名 v7 游标对应的历史',
        !store.dropStaleCodexRows('moving', restored, 8));
    } finally { store.db.exec('ROLLBACK'); }
    renameSync(moving, moving + '.gone');
    write(restored, a, 22);
    write(join(newDir, 'orphan.jsonl'), b, 23);
    SOURCES.splice(0, SOURCES.length, v8);
    await scan();
    const history = id => store.db.prepare("SELECT SUM(total_tokens) t FROM events WHERE session_id=? AND tool='codex'").get(id).t;
    ok('Codex v7→8 移动后只读到短副本时保留历史和工具记录',
      history('moving') === 30 && state(restored)._v === 8 &&
      store.db.prepare("SELECT COUNT(*) n FROM tool_calls WHERE session_id='moving'").get().n === 1);
    ok('Codex 旧游标早已清理，副本重新出现仍按原始请求核对', history('orphan') === 30);
    const restoredArchive = await scanCursor(v8, { size: 7, mtime_ms: 1, state_json: '{"_v":8,"rewritten":true}' },
      'moving.jsonl.zst', { size: 8, mtimeMs: 2 });
    ok('已按保留历史方式升级的压缩副本后续变化仍保留历史', restoredArchive?.rewritten === true);

    // 公开版 1.9.8 的 v6 把缓存写入同时算进新输入，且未识别另列写入的总量。
    // 直接种入旧行，避免用当前的采集器假冒旧版本。
    for (const compressed of [false, true]) {
      if (compressed && !zlib.zstdCompressSync) continue;
      const sid = compressed ? 'legacy-zst' : 'legacy-plain';
      const path = join(newDir, sid + (compressed ? '.jsonl.zst' : '.jsonl'));
      const key = n => `codex:file:${sid}:${n}`;
      for (const n of [1, 2, 3]) store.insertEvent({
        tool: 'codex', session_id: sid, ts: Date.parse(stamp(n)), dedup_key: key(n),
        input_tokens: 80, cached_input: 20, cache_write: 10, output_tokens: 5, total_tokens: 105,
      });
      store.insertToolCall({ tool: 'codex', session_id: sid, ts: Date.parse(stamp(4)),
        name: 'shell', dedup_key: `codex:tc:file:${sid}:tail` });
      store.saveFile({ path, tool: 'codex', session_id: sid, size: 2048, offset: compressed ? 0 : 2048,
        mtime_ms: 1, state_json: JSON.stringify({ _v: 6, seq: 3 }) });
      const event = (n, total) => line({ type: 'event_msg', timestamp: stamp(n), payload: {
        type: 'token_count', info: { total_token_usage: { input_tokens: 100 * n },
          last_token_usage: { input_tokens: 100, cached_input_tokens: 20, cache_write_input_tokens: 10,
            output_tokens: 5, total_tokens: total } },
      } });
      const snapshot = (data, n) => write(path, compressed ? zlib.zstdCompressSync(Buffer.from(data)) : data, n);
      const rows = () => store.db.prepare(`SELECT dedup_key, input_tokens, total_tokens FROM events
        WHERE session_id = ? ORDER BY ts`).all(sid);
      snapshot(event(2, 115), 30);
      const first = await scan(), initial = rows();
      ok(`${sid} v6→8 截短后按旧用量核对移位请求，保留缺失历史和工具调用`,
        first.inserted === 0 && initial.length === 3 && initial[1].dedup_key === key(2) &&
        initial[1].input_tokens === 80 && initial[1].total_tokens === 115 && state(path)._v === 8 &&
        store.db.prepare('SELECT COUNT(*) n FROM tool_calls WHERE session_id=?').get(sid).n === 1);
      snapshot(event(1, 105) + event(2, 115), 31);
      const replay = await scan(), corrected = rows();
      ok(`${sid} v6 旧行恢复时扣除输入中已含的写入，重复重读不新增`,
        replay.inserted === 0 && corrected.length === 3 && corrected[0].dedup_key === key(1) &&
        corrected[0].input_tokens === 70 && corrected[0].total_tokens === 105 && history(sid) === 325 &&
        !(await scan()).inserted);
    }

    // 在解压前验证枚举，未安装 zstd 的环境也能覆盖两种压缩后缀。
    const synced = join(root, 'synced');
    mkdirSync(synced);
    const keep = ['rollout.jsonl', 'rollout.jsonl.zst', 'rollout.jsonl.zstd', 'rollout (1).part.jsonl'];
    const skip = ['rollout (1).jsonl', 'rollout (2).jsonl.zst', 'rollout (12).jsonl.zstd',
      'rollout.sync-conflict-20261212.jsonl.zst'];
    for (const name of [...keep, ...skip]) writeFileSync(join(synced, name), '');
    const syncedSource = source('codex', synced), seen = new Set();
    const fail = err => { throw err; };
    const roots = await liveRootsOf(syncedSource, { roots_found: 0, roots_missing: 0 }, fail);
    for await (const [file] of enumerate(syncedSource, roots, fail)) seen.add(file);
    ok('Codex 枚举保留正常多后缀文件，跳过普通与压缩日志的同步冲突副本',
      seen.size === keep.length && keep.every(name => seen.has(join(synced, name))));

    // 相同毫秒、会话和用量不构成已知响应身份的替代品。
    const traced = join(newDir, 'traced.jsonl');
    const responses = ['resp_aaaaaaaa', 'resp_bbbbbbbb', 'resp_cccccccc'];
    for (const [i, id] of responses.entries()) {
      write(traced, token(1, 10, 10, id), 25 + i);
      await scan();
    }
    const traces = () => store.db.prepare("SELECT COUNT(DISTINCT trace_id) n FROM events WHERE session_id='traced'").get().n;
    ok('同一原始序号及用量遇到不同响应 ID 时，各保留一次', history('traced') === 30 && traces() === 3);
    write(traced, token(1, 10, 10, responses[2]) + token(1, 20, 10, responses[1]), 28);
    ok('带响应 ID 的事件移位后精确命中原键', (await scan()).inserted === 0 && history('traced') === 30 && traces() === 3);
  } finally {
    scanner.stop();
    SOURCES.splice(0, SOURCES.length, ...sources);
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
