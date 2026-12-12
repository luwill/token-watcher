import { readdir, stat } from 'node:fs/promises';
import { watch as watchCb, existsSync, statSync } from 'node:fs';
import path, { basename, dirname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { SOURCES } from './config.js';
import { sourceDevice } from './devices.js';
import { collectClaudeFile } from './collectors/claude.js';
import { collectCcmrUsageFile } from './collectors/ccmrUsage.js';
import { collectCodexFile } from './collectors/codex.js';
import { collectZcodeDb } from './collectors/zcode.js';
import { collectDshFile } from './collectors/dsh.js';
import { collectWorkbuddyFile } from './collectors/workbuddy.js';
import { collectGrokFile } from './collectors/grok.js';
import { collectPiFile } from './collectors/pi.js';
import { collectOpencodeDb } from './collectors/opencode.js';
import { collectAntigravityFile } from './collectors/antigravity.js';
import { collectKimiFile } from './collectors/kimi.js';
import { collectQoderFile } from './collectors/qoder.js';
import { collectDoubaoFile } from './collectors/doubao.js';
import { collectHermesDb } from './collectors/hermes.js';

const COLLECTORS = {
  // 测速需要跨增量扫描记住未配对的 api-request（collectors/claude.js），state 与版本戳合并保存
  claude: async (store, args) => {
    const r = await collectClaudeFile(store, args);
    return { ...r, state: { ...(r.state ?? {}), _v: args.version } };
  },
  // 网关日志的 state 只记文件首行（轮转检测），与版本戳合并保存
  ccmrUsage: async (store, args) => {
    const r = await collectCcmrUsageFile(store, args);
    return { ...r, state: { ...r.state, pending: r.settleAt > 0, _v: args.version } };
  },
  codex: collectCodexFile,
  zcode: collectZcodeDb,
  dsh: async (store, args) => ({ ...(await collectDshFile(store, args)), state: { _v: args.version } }), // 快照式，无跨次状态
  workbuddy: async (store, args) => ({ ...(await collectWorkbuddyFile(store, args)), state: { _v: args.version } }),
  grok: async (store, args) => ({ ...(await collectGrokFile(store, args)), state: { _v: args.version } }),
  pi: collectPiFile,             // 自带 state：project 来自首行 session.cwd，须跨增量轮次保留
  opencode: collectOpencodeDb,   // 自带 state：message / part 两张表各一个 rowid 水位
  antigravity: collectAntigravityFile, // 自带 state：上下文累计 + 模型 + 待补正事件
  kimi: collectKimiFile,         // 自带 state：config.update 的模型别名
  qoder: async (store, args) => ({ ...(await collectQoderFile(store, args)), state: { _v: args.version } }),
  doubao: async (store, args) => ({ ...(await collectDoubaoFile(store, args)), state: { _v: args.version } }), // 快照式：每个 leveldb 文件整体重解析
  hermes: collectHermesDb,     // 自带 state：session_model_usage last_seen 水位 + messages rowid 水位
};

/**
 * 同步盘冲突副本（Dropbox「name (1).ext」、Syncthing「name.sync-conflict-*.ext」）
 * 内容与原文件相同，但按文件名派生去重键的源（codex 的键含 rollout 茎名）会因改名
 * 整份双计；按消息 id 去重的源虽天然免疫，也没必要扫两遍——枚举阶段统一跳过。
 */
const isSyncConflict = (name) => name.includes('.sync-conflict-') || / \(\d+\)\.[^.]+$/.test(name);

// 网关用量日志排在 transcript 之后：同一轮里先入库落盘的响应，补记时才看得到它们
function* scanSources() {
  for (const source of SOURCES) {
    yield source;
    if (source.usageLog) {
      yield { ...source, journal: true, roots: [source.usageLog], collector: 'ccmrUsage', version: 1, usageLog: undefined };
    }
  }
}

async function* walkByExt(root, match, descend) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch { return; }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory() && (!descend || descend(p))) yield* walkByExt(p, match, descend);
    else if (e.isFile() && !isSyncConflict(e.name) && match(e.name, p)) yield p;
  }
}

/** 按源类型枚举待解析文件，返回 [path, sessionKey]；sqlite 直接判断文件存在 */
async function* enumerate(source) {
  if (source.kind === 'sqlite') {
    for (const root of source.roots) {
      const s = await stat(root).catch(() => null);
      if (s?.isFile()) yield [root, null];
    }
    return;
  }
  if (source.kind === 'zst') {
    for (const root of source.roots) {
      for await (const p of walkByExt(root, (n) => n.endsWith('.zst') || n.endsWith('.zstd'))) {
        yield [p, basename(dirname(p))]; // session.jsonl.zstd 全同名，以父目录为会话键
      }
    }
    return;
  }
  if (source.kind === 'leveldb') {
    // Chromium IndexedDB：只认 *.indexeddb.leveldb/ 里的表与 WAL（跳过 MANIFEST/CURRENT/LOCK/LOG）
    // 和 *.indexeddb.blob/ 下的外置值（有 5/00/2 式层级子目录，文件无后缀）。同一 root 下
    // Local Storage 等别的 leveldb 不碰。
    const match = (n, p) => dirname(p).endsWith('.indexeddb.leveldb')
      ? /\.(ldb|sst)$/.test(n) || /^\d{6}\.log$/.test(n)
      : /\.indexeddb\.blob[\\/]/.test(p);
    for (const root of source.roots) {
      for await (const p of walkByExt(root, match, source.descend)) yield [p, null];
    }
    return;
  }
  for (const root of source.roots) {
    // jsonl 源可声明 match 收窄文件名（antigravity 的 brain 下只认 transcript*.jsonl，
    // 其余 jsonl（如会话元数据）不产生文件行）
    const match = source.match || ((n) => n.endsWith('.jsonl'));
    // root 也可以是单个文件（ccmr 网关用量日志）：不做目录遍历
    const s = await stat(root).catch(() => null);
    if (s?.isFile()) { yield [root, null]; continue; }
    for await (const p of walkByExt(root, match, source.descend)) yield [p, null];
  }
}

/**
 * path 是否归属 root：等于 root（sqlite 源的 root 就是库文件），或在 root 之下且以分隔符为界。
 * 纯字符串前缀会让 `~/.foo` 认领 `~/.foo-bar` 的文件。pathMod 供测试注入 posix / win32。
 */
export function isUnderRoot(p, root, pathMod = path) {
  const r = root.endsWith(pathMod.sep) ? root.slice(0, -pathMod.sep.length) : root;
  return p === r || p.startsWith(r + pathMod.sep);
}

/** 当前确实存在的 roots；root 整体不可用（外置盘未挂载/目录重命名）时不清理其游标 */
async function liveRootsOf(source) {
  const out = [];
  for (const root of source.roots) {
    if (await stat(root).then(() => true).catch(() => false)) out.push(root);
  }
  return out;
}

export class Scanner extends EventEmitter {
  constructor(store, { log = () => {}, now = Date.now } = {}) {
    super();
    this.store = store;
    this.log = log;
    this.now = now; // 网关日志的结算窗口按它判断；测试注入
    this._settleTimer = null;
    this.scanning = false;
    this.progress = 0; // 每处理一个文件 +1，卡死自检据此区分"慢"与"不动"
    this.stats = {}; // tool -> { files, parse_errors, last_error, last_scan_ms }
    this._watchers = [];
    this._debounceTimer = null;
    this._intervalTimer = null;
    this._codexBackfilled = false; // 本实例是否已做过一次全量 Codex 模型补全
    this._rescan = false;  // 扫描进行中又有扫描请求：本轮结束后补一轮
    this._stopped = false;
  }

  _stat(tool) {
    if (!this.stats[tool]) this.stats[tool] = { files: 0, parse_errors: 0, last_error: null, last_scan_ms: 0 };
    return this.stats[tool];
  }

  /** 全量增量扫描：游标未变的文件直接跳过。 */
  async scanAll({ quiet = false } = {}) {
    if (this.scanning) {
      // 本轮可能已经走过了刚变化的文件：直接丢掉的话，这次改动要等 60s 兜底扫描才入库
      this._rescan = true;
      return { skippedConcurrent: true };
    }
    this.scanning = true;
    const t0 = Date.now();
    let files = 0, inserted = 0, changed = false, codexTouched = false, settleAt = 0;

    try {
    for (const src of scanSources()) {
      const st = this._stat(src.tool);
      if (!src.journal) st.parse_errors = 0; // 同一 tool 的日志变体不清前面的计数
      st.last_scan_ms = Date.now();
      const liveRoots = await liveRootsOf(src);
      const seen = new Set();
      for await (const [path, sessionKey] of enumerate(src)) {
        // 枚举与 stat 之间文件可能已被删除（Claude 会话清理 / Codex 归档搬移是常态）：
        // stat 抛 ENOENT 会让整轮扫描 reject，在防抖定时器里就是未处理 rejection → 进程退出
        const s = await stat(path).catch(() => null);
        if (!s) continue;
        files++;
        st.files++;
        this.progress++;
        seen.add(path);
        const fileId = sessionKey || (src.collector === 'codex'
          ? basename(path).replace(/\.jsonl(?:\.(?:zst|zstd))?$/i, '')
          : basename(path, '.jsonl'));
        const row = this.store.getFile(path);
        let prev;
        // 坏的 state 只该让这一个文件全量重扫，不能抛出去中断整轮扫描
        try { prev = row?.state_json ? JSON.parse(row.state_json) : undefined; } catch { prev = undefined; }
        // 采集器版本落后 → 全量重扫补数据（dedup 幂等，仅一次性成本）
        const needFull = !prev || prev._v !== src.version;
        // mtime 跳过仅用于文件型源（sqlite 的 WAL 写入不改变主文件 mtime），且须版本一致
        const unchanged = row && row.size === s.size && row.mtime_ms === s.mtimeMs &&
          !(src.journal && prev?.pending); // 网关日志没变但还有没到结算窗口的条目：到点要再读一次
        // Antigravity metadata 可能在最后一条 transcript 之后到位；pending 仍须重试。
        const retryPending = src.collector === 'antigravity' && prev?.pending?.length > 0;
        if (src.kind !== 'sqlite' && unchanged && !needFull && !retryPending) continue;
        const compressedSnapshot = src.collector === 'codex' && /\.jsonl\.(?:zst|zstd)$/i.test(path);
        const state = needFull || compressedSnapshot ? undefined : prev;
        const cursor = row?.offset ?? 0;
        const offset = src.kind === 'jsonl'
          ? (needFull || compressedSnapshot || s.size < cursor ? 0 : cursor)
          : 0;

        const fail = (err) => {
          st.parse_errors++;
          st.last_error = `${new Date().toISOString()} ${err.message}`;
          this.log(`parse error ${path}: ${err.message}`);
        };
        // 先在事务外解析（含 await 读文件），写入只记下；事务里同步回放。
        // 事务若跨 await，同一连接上轮询器的写入会落进来、随解析失败一起被回滚。
        if (src.collector === 'codex') codexTouched = true;
        const staged = this.store.stageWrites({ device: sourceDevice(path) });
        let r;
        try {
          r = await COLLECTORS[src.collector](staged.store, {
            tool: src.tool, path, fileId, offset, state, version: src.version,
            now: this.now(),
          });
        } catch (err) { fail(err); continue; }
        if (r.settleAt) settleAt = Math.min(settleAt, r.settleAt);


        this.store.db.exec('BEGIN');
        try {
          inserted += staged.replay();
          this.store.saveFile({
            path, tool: src.tool, session_id: fileId, size: s.size,
            mtime_ms: s.mtimeMs,
            offset: src.kind === 'jsonl' ? r.newOffset : 0,
            state_json: r.state ? JSON.stringify(r.state) : null,
          });
          this.store.db.exec('COMMIT');
          changed ||= staged.changed;
        } catch (err) {
          this.store.db.exec('ROLLBACK');
          fail(err);
        }
      }
      // 网关日志是单文件源：文件不在就是没了，没有"挂载点暂不可用"一说，照常清游标行
      this._pruneMissingFiles(src.tool, seen, src.journal ? src.roots : liveRoots);
    }
    } finally {
      // 必须无条件复位：留在 true 会让之后每一轮扫描都被"并发中"挡掉，面板从此停更
      this.scanning = false;
      if (this._rescan) {
        this._rescan = false;
        this._scheduleScan(); // 走防抖：持续写入时不会变成背靠背的连续扫描
      }
    }
    this._armSettle(settleAt);
    // 模型只会在 Codex 文件被重新解析后变得可知（自身记录或父会话）；没有 Codex 文件变化的轮次
    // 无事可补。每个实例首轮仍全量跑一次，兜住旧库与上次中断留下的空模型。
    if (codexTouched || !this._codexBackfilled) {
      this._inheritCodexModels();
      this._codexBackfilled = true;
    }
    if (!quiet) {
      this.log(`scan: ${files} files, +${inserted} events in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    if (inserted > 0 || changed) this.emit('update');
    return { files, inserted };
  }

  /**
   * 清理已消失文件的游标行（真实库两天就攒下 40 条，且会让健康自检的文件数长期虚高）。
   * 只清"所属 root 当前存在"的路径；只删 files 行，绝不动 events——历史用量必须保留。
   * 文件若日后回来，dedup 保证重新解析是幂等的。
   */
  _pruneMissingFiles(tool, seen, liveRoots) {
    if (!liveRoots.length) return 0;
    const db = this.store.db;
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
      this.log(`prune ${tool}: ${err.message}`);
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
    const byUuid = new Map(rows.map(r => [uuidOf(r.session_id), r]));
    // 钉住部分索引（store.js）：只含缺模型的行。无统计信息时规划器可能改走 idx_events_session，
    // 那样每个会话的全部事件每轮都要过一遍
    const updState = db.prepare(`UPDATE events INDEXED BY idx_events_model_null SET model = ?
      WHERE tool = 'codex' AND session_id = ? AND model IS NULL`);
    const states = new Map();
    for (const r of rows) {
      try { states.set(r.session_id, r.state_json ? JSON.parse(r.state_json) : null); } catch { states.set(r.session_id, null); }
    }
    let changed = true, passes = 0;
    while (changed && passes++ < 6) {
      changed = false;
      for (const [sid, st] of states) {
        if (!st || st.model || !st.parent) continue;
        const pst = states.get(byUuid.get(st.parent)?.session_id ?? '') ?? null;
        if (!pst?.model) continue;
        st.model = pst.model;
        changed = true;
      }
    }
    // 统一回填事件 + 持久化 state。每轮扫描都会走到这里（活跃时约每秒一次）：
    // 只写真正变化的 files 行，并合进一个事务——否则每个 Codex 会话每轮各一次自动提交。
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const st = states.get(r.session_id);
        if (!st) continue;
        if (st.model) updState.run(st.model, r.session_id); // 走 session 索引，无 NULL 行时不改任何数据
        const json = JSON.stringify(st);
        if (json !== r.state_json) this.store.saveFile({ ...r, state_json: json });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      this.log(`codex model backfill: ${err.message}`);
    }
  }

  /** 网关日志里还有没到结算窗口的条目：到点自己再扫一轮，不等下一次文件变化（可能是最后一条请求） */
  _armSettle(settleAt) {
    clearTimeout(this._settleTimer);
    this._settleTimer = null;
    if (!(settleAt > 0) || this._stopped) return;
    this._settleTimer = setTimeout(() => { this._settleTimer = null; this._scheduleScan(); },
      Math.max(0, settleAt - this.now() + 250));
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
        const fileRoot = !!src.journal ||
          (src.kind !== 'sqlite' && !!statSync(root, { throwIfNoEntry: false })?.isFile());
        const watchDir = src.kind === 'sqlite' || fileRoot ? dirname(root) : root;
        // 目录不存在 = 用户没装这个工具，属正常情况，不该刷一行 watch failed 吓人
        if (!existsSync(watchDir)) continue;
        // watchRecursive=false 的源（如 hermes：父目录 ~/.hermes 含 venv/缓存/日志达数 GB）
        // 只监听父目录直接子项——其 -wal 文件本就是直接子项，无需递归整棵树（避免无关
        // FSEvent 触发全源扫描）。周期性兜底扫描仍覆盖它。
        const recursive = src.watchRecursive !== false;
        const onChange = (_event, filename) => {
          if (fileRoot && filename && basename(String(filename)) !== basename(root)) return;
          this._scheduleScan();
        };
        try {
          const w = watchCb(watchDir, { recursive }, onChange);
          this._watchers.push(w);
        } catch {
          try {
            const w = watchCb(watchDir, onChange);
            this._watchers.push(w);
          } catch (err) {
            this.log(`watch failed ${watchDir}: ${err.message}`);
          }
        }
      }
    }
    this._intervalTimer = setInterval(() => this._scheduleScan(), 60_000);
    this._intervalTimer.unref();
  }

  _scheduleScan() {
    if (this._stopped || this._debounceTimer) return;
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      // 定时器回调里的 rejection 无人接手 = 未处理 rejection = 进程退出，必须就地收敛
      this.scanAll({ quiet: true }).catch(err => this.log(`scan failed: ${err?.message ?? err}`));
    }, 800);
    this._debounceTimer.unref();
  }

  stop() {
    this._stopped = true;
    for (const w of this._watchers) w.close();
    if (this._intervalTimer) clearInterval(this._intervalTimer);
    clearTimeout(this._settleTimer);
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
  }
}
