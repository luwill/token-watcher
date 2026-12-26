import { stat } from 'node:fs/promises';
import { watch as watchCb, existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { preciseStat, scanCursor, saveCursorAnchor } from './scanCursor.js';
import { sourceDevice } from './devices.js';
import { changedFiles, collectSource, scanSources, enumerate, liveRootsOf, isUnderRoot } from './scanSources.js';

export { isUnderRoot };

// 诊断只传递预定义的错误分类，原始消息可能包含路径、会话内容或凭据。
const FS_ERRORS = new Set(['EACCES', 'EPERM', 'ENOENT', 'EIO', 'EISDIR', 'ENOTDIR', 'ELOOP',
  'EMFILE', 'ENFILE', 'EBUSY', 'ENODEV', 'ENXIO', 'ESTALE', 'ETIMEDOUT']);
function errorCode(err) {
  if (FS_ERRORS.has(err?.code)) return `（${err.code}）`;
  if (err?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(err.errcode)) return `（SQLite ${err.errcode}）`;
  return '';
}

// 一次性命令关闭数据库后不能再触发网关结算或补扫。待结算游标留给下一次扫描。
export async function scanOnce(store, { log, quiet = false } = {}) {
  const scanner = new Scanner(store, { log });
  try {
    await scanner.scanAll({ quiet });
    return scanner.stats;
  } finally {
    scanner.stop();
  }
}

export class Scanner extends EventEmitter {
  constructor(store, { log = () => {}, now = Date.now, watch = watchCb } = {}) {
    super();
    this.store = store;
    this.log = log;
    this.now = now; // 网关日志的结算窗口按它判断；测试注入
    this._watch = watch; // 文件监听实现；测试注入
    this._settleTimer = null;
    this.scanning = false;
    this.progress = 0; // 每处理一个文件 +1，卡死自检据此区分"慢"与"不动"
    this.stats = {}; // 仅发布最近一轮完成的诊断，避免半轮状态覆盖已知故障。
    this._watchers = [];
    this._debounceTimer = null;
    this._intervalTimer = null;
    this._codexBackfilled = false; // 本实例是否已做过一次全量 Codex 模型补全
    this._pending = new Set(); // 去重的变更路径；null 表示下一轮必须全扫
    this._stopped = false;
  }

  /** 启动、定时和手动扫描完整枚举；只有监听的明确变更可以缩小范围。 */
  async scanAll({ quiet = false, changes } = {}) {
    if (this.scanning) {
      // 本轮可能已经走过了刚变化的文件：直接丢掉的话，这次改动要等 60s 兜底扫描才入库
      this._scheduleScan();
      return { skippedConcurrent: true };
    }
    this.scanning = true;
    const t0 = Date.now();
    const stats = {};
    let targets, files = 0, inserted = 0, changed = false, codexTouched = false, settleAt = 0;
    let backfill = !this._codexBackfilled;

    try {
    const sources = [...scanSources()];
    if (changes?.size && Object.keys(this.stats).length) targets = await changedFiles(sources, this.store, changes);
    for (const src of sources) {
      if (targets && !targets.has(src)) continue;
      // 同一工具的私有目录和网关日志共用本轮计数。
      const st = stats[src.tool] ??= { parse_errors: 0, read_errors: 0, last_error: null, last_scan_ms: Date.now() };
      if (src.kind === 'poller') continue;
      st.roots_found ??= 0;
      st.roots_missing ??= 0;
      const fail = (kind, message) => {
        st[kind]++;
        if (kind === 'parse_errors' || !st.parse_errors) st.last_error = message;
        this.log(`${src.tool}: ${message}`);
      };
      const unreadable = err => fail('read_errors', '暂时无法读取' + errorCode(err));
      const before = st.read_errors;
      const liveRoots = targets ? null : await liveRootsOf(src, st, unreadable);
      if (src.localOnly && !liveRoots?.size) continue;
      const store = src.localOnly ? this.store.openLocalUsage() : this.store;
      const seen = new Set();
      const fileStat = process.platform === 'win32' && src.kind === 'jsonl' ? preciseStat : stat;
      const entries = targets ? targets.get(src) : enumerate(src, liveRoots, unreadable);
      for await (const [path, sessionKey, info, checkedCursor] of entries) {
        // 枚举与 stat 之间文件可能已被删除（Claude 会话清理 / Codex 归档搬移是常态）：
        // stat 抛 ENOENT 会让整轮扫描 reject，在防抖定时器里就是未处理 rejection → 进程退出
        const s = info ?? await fileStat(path).catch(unreadable);
        if (!s) continue;
        files++;
        this.progress++;
        seen.add(path);
        const fileId = sessionKey || (src.collector === 'codex'
          ? basename(path).replace(/\.jsonl(?:\.(?:zst|zstd))?$/i, '')
          : basename(path, '.jsonl'));
        const row = checkedCursor ? null : store.getFile(path);
        // 先在事务外解析（含 await 读文件），写入只记下；事务里同步回放。
        // 事务若跨 await，同一连接上轮询器的写入会落进来、随解析失败一起被回滚。
        let r, staged;
        try {
          const cursor = checkedCursor ?? await scanCursor(src, row, path, s);
          if (!cursor) continue;
          // 采集器原地更新游标，事先取出模型和父链。
          const model = cursor.state?.model, parent = cursor.state?.parent;
          staged = store.stageWrites({ device: sourceDevice(path) });
          r = await collectSource(src.collector, staged.store, {
            tool: src.tool, path, fileId, ...cursor, version: src.version,
            now: this.now(),
          });
          if (src.collector === 'codex') {
            codexTouched = true;
            backfill ||= !targets || !model || model !== r.state.model || parent !== r.state.parent;
          }
          // 读取跳过不能提交暂存操作，更不能确认新采集版本或前移文件游标。
          if (r.skip) {
            fail('read_errors', `SQLite 暂时无法读取（${r.reason}）`);
            continue;
          }
          await saveCursorAnchor(src, path, s, r);
        } catch (err) {
          if (FS_ERRORS.has(err.code)) unreadable(err);
          else if (src.kind === 'sqlite') fail('parse_errors', 'SQLite 文件或表结构解析失败' + errorCode(err));
          else if (/\.zstd?$/i.test(path)) fail('parse_errors', 'zstd 解压或解析失败');
          else fail('parse_errors', '源文件解析失败');
          continue;
        }
        // 0 表示没有待结算记录，不能拿它和第一份日志的到期时间取最小值。
        if (r.settleAt > 0 && (!settleAt || r.settleAt < settleAt)) settleAt = r.settleAt;

        store.db.exec('BEGIN');
        try {
          const added = staged.replay();
          store.saveFile({
            path, tool: src.tool, session_id: fileId, size: s.size,
            mtime_ms: s.mtimeMs,
            offset: src.kind === 'jsonl' ? r.newOffset : 0,
            state_json: r.state ? JSON.stringify(r.state) : null,
          });
          store.db.exec('COMMIT');
          inserted += added; // 游标写入失败时整个文件回滚，不能虚报新增或触发刷新
          changed ||= staged.changed;
        } catch (err) {
          store.db.exec('ROLLBACK');
          fail('parse_errors', '写入失败，已回滚并保留原游标' + errorCode(err));
        }
      }
      // 枚举或读取不完整时，不可把未见文件视作已删除。明确缺失的单文件网关日志仍清游标。
      if (targets) {
        if (st.read_errors || st.parse_errors) this._scheduleScan();
      } else if (st.read_errors === before) {
        this._pruneMissingFiles(src.tool, seen, src.journal ? src.roots : [...liveRoots.keys()], store.db);
      }
    }
    } finally {
      // 必须无条件复位：留在 true 会让之后每一轮扫描都被"并发中"挡掉，面板从此停更
      this.scanning = false;
      if (this._pending === null || this._pending.size) this._armScan();
    }
    if (!targets) this._armSettle(settleAt);
    // 首轮、常规重读、模型或父链变化照常回填。已知模型的局部追加仅在部分索引确认
    // 没有待补的 Codex 事件时跳过，避免每次写入都反序列化所有历史会话。
    if (backfill || (codexTouched && this.store.db.prepare(
      "SELECT 1 FROM events INDEXED BY idx_events_model_null WHERE tool = 'codex' AND model IS NULL LIMIT 1").get())) {
      this._inheritCodexModels();
      this._codexBackfilled = true;
    }
    if (!quiet) {
      this.log(`scan: ${files} files, +${inserted} events in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    // 局部成功不能清除其他文件的错误或根目录状态。局部失败已安排完整核对。
    const healthChanged = !targets && Object.entries(stats).some(([tool, next]) => {
      const prev = this.stats[tool];
      return prev && ['parse_errors', 'read_errors', 'roots_found', 'roots_missing', 'last_error']
        .some(key => next[key] !== prev[key]);
    });
    if (!targets) this.stats = stats;
    if (inserted > 0 || changed) this.emit('update');
    else if (healthChanged) this.emit('health');
    return { files, inserted };
  }

  /**
   * 清理已消失文件的游标行（真实库两天就攒下 40 条，且会让健康自检的文件数长期虚高）。
   * 只清"所属 root 当前存在"的路径；只删 files 行，绝不动 events——历史用量必须保留。
   * 文件若日后回来，dedup 保证重新解析是幂等的。
   */
  _pruneMissingFiles(tool, seen, liveRoots, db = this.store.db) {
    if (!liveRoots.length) return 0;
    const rows = db.prepare('SELECT path FROM files WHERE tool = ?').all(tool);
    const gone = rows.filter(r => !seen.has(r.path) && liveRoots.some(root => isUnderRoot(r.path, root)));
    if (!gone.length) return 0;
    const del = db.prepare('DELETE FROM files WHERE path = ?');
    db.exec('BEGIN');
    try {
      for (const g of gone) del.run(g.path);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      this.log(`${tool}: 游标清理失败，已回滚${errorCode(err)}`);
      return 0;
    }
    return gone.length;
  }

  /**
   * Codex 模型补全（两步）：
   * 1. resume 链继承：续写文件自身无模型记录，按 parent_thread_id 继承父的最终模型；
   * 2. 事件回填：dedup 只防重插不更新旧行——state.model 已知但事件为 null 的，UPDATE 补写。
   */
  _inheritCodexModels() {
    const db = this.store.db;
    const rows = db.prepare("SELECT * FROM files WHERE tool = 'codex'").all();
    // files.session_id 是完整 stem（rollout-时间-<uuid>），parent_thread_id 是裸 uuid → 按尾部 36 位匹配
    const uuidOf = (sid) => (sid || '').slice(-36);
    // 活跃与归档副本可能同名，只有模型允许继承。游标、累计头和序号始终按路径保存。
    const models = new Map();
    // 钉住部分索引（store.js）：只含缺模型的行。无统计信息时规划器可能改走 idx_events_session，
    // 那样每个会话的全部事件每轮都要过一遍
    const updState = db.prepare(`UPDATE events INDEXED BY idx_events_model_null SET model = ?
      WHERE tool = 'codex' AND session_id = ? AND model IS NULL`);
    const states = new Map();
    for (const r of rows) {
      let st;
      try { st = r.state_json ? JSON.parse(r.state_json) : null; } catch { continue; }
      states.set(r.path, st);
      if (st?.model) models.set(uuidOf(r.session_id), st.model);
    }
    let changed = true, passes = 0;
    while (changed && passes++ < 6) {
      changed = false;
      for (const r of rows) {
        const st = states.get(r.path);
        if (!st || st.model || !st.parent || !models.has(st.parent)) continue;
        st.model = models.get(st.parent);
        models.set(uuidOf(r.session_id), st.model);
        changed = true;
      }
    }
    // 首轮或重读 Codex 后统一回填事件和持久化 state。
    // 只写真正变化的 files 行，并合进一个事务——否则每个 Codex 会话每轮各一次自动提交。
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const st = states.get(r.path);
        if (!st) continue;
        if (st.model) updState.run(st.model, r.session_id); // 只查缺模型的部分索引
        const json = JSON.stringify(st);
        if (json !== r.state_json) this.store.saveFile({ ...r, state_json: json });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      this.log('codex: 模型回填失败，已回滚' + errorCode(err));
    }
  }

  /** 网关日志里还有没到结算窗口的条目：到点自己再扫一轮，不等下一次文件变化（可能是最后一条请求） */
  _armSettle(settleAt) {
    clearTimeout(this._settleTimer);
    this._settleTimer = null;
    if (!(settleAt > 0) || this._stopped) return;
    // 上游时钟偏差过大时避免 setTimeout 溢出变成每毫秒触发。
    const delay = Math.min(2_147_483_647, Math.max(0, settleAt - this.now() + 250));
    this._settleTimer = setTimeout(() => { this._settleTimer = null; this._scheduleScan(); }, delay);
    this._settleTimer.unref?.();
  }

  /** FSEvents 监听 + 防抖 + 周期兜底扫描 */
  startWatching() {
    this._stopped = false;
    for (const src of scanSources()) {
      for (const root of src.roots) {
        // sqlite 源：WAL 写入不改变主文件，必须监听父目录才能收到 -wal 变更事件。
        // 单文件源（sqlite 库、ccmr 网关用量日志）同理监听父目录；日志所在的 ~/.ccmr 下
        // 网关自己也逐请求写 gateway.log，所以只对日志本身的变更触发扫描。
        const onError = err => this.log(`${src.tool}: 监听失败，保留定时扫描${errorCode(err)}`);
        let fileRoot;
        try {
          fileRoot = !!src.journal || (src.kind !== 'sqlite' && !!statSync(root, { throwIfNoEntry: false })?.isFile());
        } catch (err) { onError(err); continue; }
        const watchDir = src.kind === 'sqlite' || fileRoot ? dirname(root) : root;
        // 工具未安装或镜像尚未挂载时，目录可能不存在。
        if (!existsSync(watchDir)) continue;
        // watchRecursive=false 的源及单库 sqlite 源（如 ~/.hermes 的 venv/缓存、~/.local/share/opencode
        // 的 log/repos）只监听父目录直接子项——其主库与 -wal/-journal 本就是直接子项，无需递归整棵树。
        const recursive = src.watchRecursive !== false && src.kind !== 'sqlite';
        const rootBase = basename(root);
        const fold = process.platform === 'darwin' || process.platform === 'win32'
          ? (s) => s.toLowerCase()
          : (s) => s;
        const rootMatch = fold(rootBase);
        const onChange = (event, filename) => {
          const raw = filename ? String(filename) : '';
          if ((src.kind === 'sqlite' || fileRoot) && raw) {
            // 单文件与单库监听只接受 watchDir 直接子项，排除子目录内的同名文件；目录型源不受此分支限制。
            if (raw.includes('/') || raw.includes('\\')) return;
            const name = fold(raw);
            if (src.kind === 'sqlite') {
              // 仅响应主库与 -wal/-journal 写入；忽略只读开关产生的 -shm 及同目录其他文件/日志目录变更
              if (name !== rootMatch && name !== `${rootMatch}-wal` && name !== `${rootMatch}-journal`) return;
            } else if (name !== rootMatch) {
              return;
            }
          }
          // macOS 也会把普通追加通知为 rename，仍须通过断点校验才能按追加处理。
          const possibleAppend = event === 'change' || (process.platform === 'darwin' && event === 'rename');
          const precise = possibleAppend && src.kind === 'jsonl' && !fileRoot &&
            raw && !isAbsolute(raw) && !raw.split(/[\\/]/).includes('..');
          this._scheduleScan(precise ? join(root, raw) : null);
        };
        let watcher;
        try { watcher = this._watch(watchDir, { recursive }, onChange); }
        catch {
          try { watcher = this._watch(watchDir, onChange); }
          catch (err) { onError(err); continue; }
        }
        watcher.on('error', onError);
        this._watchers.push(watcher);
      }
    }
    this._intervalTimer = setInterval(() => this._scheduleScan(), 60_000);
    this._intervalTimer.unref?.();
  }

  _scheduleScan(file = null) {
    if (this._stopped) return;
    if (file && this._pending) this._pending.add(file);
    // 大批搬迁不无限积压路径；周期扫描和无文件名事件优先于局部扫描。
    if (!file || this._pending?.size > 256) this._pending = null;
    this._armScan();
  }

  _armScan() {
    if (this._stopped || this._debounceTimer || this.scanning) return;
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      if (this.scanning) return; // 当前轮 finally 会重新设定防抖，不能丢掉本批路径。
      const changes = this._pending;
      this._pending = new Set();
      // 定时器回调里的 rejection 无人接手 = 未处理 rejection = 进程退出，必须就地收敛
      this.scanAll({ quiet: true, changes }).catch(err => this.log('扫描失败' + errorCode(err)));
    }, 800);
    this._debounceTimer.unref?.();
  }

  stop() {
    this._stopped = true;
    this._pending = new Set();
    for (const w of this._watchers) w.close();
    if (this._intervalTimer) clearInterval(this._intervalTimer);
    clearTimeout(this._settleTimer);
    this._settleTimer = null;
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = null;
  }
}
