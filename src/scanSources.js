import { lstat, readdir, stat } from 'node:fs/promises';
import path, { basename, dirname, join } from 'node:path';
import { SOURCES } from './config.js';
import { preciseStat, scanCursor } from './scanCursor.js';
import { collectT3Cursor } from './collectors/t3Cursor.js';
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

// 文件版本统一由调度器写入，解析器只需提供自己跨扫描需要的状态。
const collectors = {
  t3Cursor: collectT3Cursor,
  claude: collectClaudeFile, ccmrUsage: collectCcmrUsageFile, codex: collectCodexFile,
  zcode: collectZcodeDb, dsh: collectDshFile, workbuddy: collectWorkbuddyFile,
  grok: collectGrokFile, pi: collectPiFile, opencode: collectOpencodeDb,
  antigravity: collectAntigravityFile, kimi: collectKimiFile, qoder: collectQoderFile,
  doubao: collectDoubaoFile, hermes: collectHermesDb,
};

export async function collectSource(collector, store, args) {
  const result = await collectors[collector](store, args);
  if (!result.skip) {
    result.state = { ...result.state, _v: args.version };
    if (collector === 'ccmrUsage') result.state.pending = result.settleAt > 0;
  }
  return result;
}

/**
 * 同步盘冲突副本（Dropbox「name (1).ext」、Syncthing「name.sync-conflict-*.ext」）
 * 内容与原文件相同，但按文件名派生去重键的源（codex 的键含 rollout 茎名）会因改名
 * 整份双计；按消息 id 去重的源虽天然免疫，也没必要扫两遍——枚举阶段统一跳过。
 */
const isSyncConflict = (name) => name.includes('.sync-conflict-') || / \(\d+\)\.(?:[^.]+|jsonl\.zstd?)$/i.test(name);
const jsonl = name => name.endsWith('.jsonl');

// Keep one dashboard source per tool. Only the scanner splits the two stores.
export function* scanSources() {
  for (const source of SOURCES) {
    yield source;
    // T3's isolated ACP profiles share native session/step keys with Antigravity.
    if (source.collector === 'antigravity' && source.t3Root) {
      const root = source.t3Root;
      yield { ...source, roots: [root], version: source.version + 1, descend(p) {
        const parts = path.relative(root, p).split(path.sep);
        const expected = [null, 'antigravity-acp', 'brain', null, '.system_generated', 'logs'];
        return parts.length <= expected.length && parts.every((s, i) => !expected[i] || s === expected[i]);
      }, match: (name, p) => basename(dirname(p)) === 'logs' && source.match(name, p) };
    }
    if (source.tool === 'cursor' && source.t3Root) {
      yield { ...source, kind: 'sqlite', collector: 't3Cursor', watchRecursive: false,
        roots: [source.t3Root] };
    }
    // 网关用量日志排在 transcript 之后：同一轮里先入库落盘的响应，补记时才看得到它们
    if (source.usageLog) {
      yield { ...source, journal: true, roots: [source.usageLog], collector: 'ccmrUsage', version: 2, usageLog: undefined };
    }
  }
}

async function* walkByExt(root, match, descend, unreadable) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (err) { unreadable(err); return; }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory() && (!descend || descend(p))) yield* walkByExt(p, match, descend, unreadable);
    else if (e.isFile() && !isSyncConflict(e.name) && match(e.name, p)) yield p;
  }
}

/** 同一次 stat 用于根的类型检查、枚举和单文件源的游标比较。 */
export async function* enumerate(source, roots, unreadable) {
  let match = source.match || jsonl;
  if (source.kind === 'zst') match = n => n.endsWith('.zst') || n.endsWith('.zstd');
  if (source.kind === 'leveldb') {
    // 仅限 IndexedDB 里的表、WAL 和外置值，跳过同一 root 下其它 LevelDB。
    match = (n, p) => dirname(p).endsWith('.indexeddb.leveldb')
      ? /\.(ldb|sst)$/.test(n) || /^\d{6}\.log$/.test(n)
      : /\.indexeddb\.blob[\\/]/.test(p);
  }
  for (const [root, info] of roots) {
    if (info.isFile()) { yield [root, null, info]; continue; }
    for await (const p of walkByExt(root, match, source.descend, unreadable)) {
      // dsh 会话快照全同名，按父目录确定会话。
      yield [p, source.kind === 'zst' ? basename(dirname(p)) : null];
    }
  }
}

// 监听只提供线索。仅已由正常枚举确认、且仍属于唯一目录源的普通 JSONL 走快路径。
// 返回 null 表示整批按常规枚举处理，不能拿一份不完整的清单清理游标。
export async function changedFiles(sources, store, changes) {
  const batches = new Map();
  for (const file of changes) {
    if (!path.isAbsolute(file) || path.normalize(file) !== file) return null;
    let src, root;
    for (const source of sources) {
      for (const dir of source.roots) {
        if (!isUnderRoot(file, dir)) continue;
        if (src || dir === file) return null;
        src = source;
        root = dir;
      }
    }
    // 网关结算、Antigravity 晚到元数据和快照仍由全扫核对。
    if (src?.kind !== 'jsonl' || src.journal || src.usageLog || src.localOnly || src.collector === 'antigravity') return null;
    const name = basename(file);
    if (!jsonl(name) || isSyncConflict(name) || (src.match && !src.match(name, file))) return null;
    const row = store.getFile(file);
    if (row?.tool !== src.tool) return null;
    // 与 walkByExt 一样不进入软链目录。文件建档后中间任意一层也可能已被替换。
    try {
      let dir = root;
      if (!(await lstat(dir)).isDirectory()) return null;
      for (const part of path.relative(root, file).split(path.sep).slice(0, -1)) {
        dir = join(dir, part);
        if (!(await lstat(dir)).isDirectory() || (src.descend && !src.descend(dir))) return null;
      }
      const info = process.platform === 'win32' ? await preciseStat(file, lstat) : await lstat(file);
      if (!info.isFile() || info.ino <= 0 || info.size <= row.size) return null;
      if (typeof info.ino !== 'bigint' && !Number.isSafeInteger(info.ino)) return null;
      // 复用游标的文件身份和断点摘要校验，只有可从非零断点续读才算追加。
      const cursor = await scanCursor(src, row, file, info);
      if (!cursor?.offset) return null;
      if (!batches.has(src)) batches.set(src, []);
      batches.get(src).push([file, null, info, cursor]);
    } catch { return null; } // 删除、移动或权限变化由常规扫描诊断。
  }
  return batches;
}

/**
 * path 是否归属 root：等于 root（sqlite 源的 root 就是库文件），或在 root 之下且以分隔符为界。
 * 纯字符串前缀会让 `~/.foo` 认领 `~/.foo-bar` 的文件。pathMod 供测试注入 posix / win32。
 */
export function isUnderRoot(p, root, pathMod = path) {
  const r = root.endsWith(pathMod.sep) ? root.slice(0, -pathMod.sep.length) : root;
  return p === r || p.startsWith(r + pathMod.sep);
}

// 多个候选根可以只存在一处。缺少目录也可能是镜像未到或外置盘未挂载。
export async function liveRootsOf(source, st, unreadable) {
  const roots = new Map();
  for (const root of source.roots) {
    let info;
    try { info = await stat(root); }
    catch (err) {
      if (err.code === 'ENOENT') st.roots_missing++;
      else unreadable(err);
      continue;
    }
    const valid = info.isFile() ? source.kind === 'sqlite' || source.kind === 'jsonl'
      : info.isDirectory() && source.kind !== 'sqlite' && !source.journal;
    if (!valid) {
      unreadable({ code: info.isDirectory() ? 'EISDIR' : 'ENOTDIR' });
      continue;
    }
    roots.set(root, info);
  }
  st.roots_found += roots.size;
  return roots;
}
