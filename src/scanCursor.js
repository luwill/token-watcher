import { createHash } from 'node:crypto';
import { open, stat as pathStat } from 'node:fs/promises';

const WINDOW = 2048;
const identity = s => `${s.dev}:${s.ino}`;

// NTFS 文件编号可能超过 Number 的安全范围。只把大小和时间转回游标/SQLite 的单位，
// 保留 dev 和 ino 的全部位数，避免相邻编号被认成同一个文件。
export async function preciseStat(path, read = pathStat) {
  const s = await read(path, { bigint: true });
  const ms = ns => Number(ns / 1000000n) + Number(ns % 1000000n) / 1e6;
  return { dev: s.dev, ino: s.ino, isFile: () => s.isFile(),
    size: Number(s.size), mtimeMs: ms(s.mtimeNs), ctimeMs: ms(s.ctimeNs) };
}

// 仅校验已消费区。半行和等待结算的尾部可以变化，不能影响上一个完整断点。
// 单次最多读 4 KiB，持久化摘要和文件身份，不复制消息内容。
async function fingerprint(path, offset, stat) {
  const file = await open(path, 'r');
  try {
    const hash = createHash('sha256');
    const size = Math.min(offset, WINDOW * 2);
    const buf = Buffer.allocUnsafe(size);
    const read = async (start, length, position) => {
      const { bytesRead } = await file.read(buf, start, length, position);
      if (bytesRead !== length) throw new Error('JSONL file truncated during scan');
    };
    if (offset <= size) await read(0, size, 0);
    else {
      await read(0, WINDOW, 0);
      await read(WINDOW, WINDOW, offset - WINDOW);
    }
    // 枚举与校验都按路径取元数据。不同平台的句柄 stat 与路径 stat 可能给出不同的设备号。
    // 放在读取之后检查，摘要计算期间同路径被替换也要放弃本轮写入。
    const current = typeof stat.ino === 'bigint' ? await preciseStat(path) : await pathStat(path);
    if (identity(current) !== identity(stat) || current.size < offset ||
        (current.size <= stat.size && current.ctimeMs !== stat.ctimeMs)) {
      throw new Error('JSONL file replaced during scan');
    }
    return hash.update(buf).digest('hex');
  } finally { await file.close(); }
}

export async function scanCursor(src, row, path, stat) {
  let prev;
  try { prev = row?.state_json ? JSON.parse(row.state_json) : undefined; }
  catch { /* 损坏的状态只重读本文件 */ }
  const compressed = src.collector === 'codex' && /\.jsonl\.(?:zst|zstd)$/i.test(path);
  const jsonl = src.kind === 'jsonl' && !compressed;
  const current = prev && prev._v === src.version;
  const anchor = jsonl && prev?._cursor;
  // 旧游标没有文件身份。ctime 晚于最近一次扫描时，即使镜像保留了 mtime 也要核对。
  const sameFile = !jsonl || (anchor
    ? anchor.file === identity(stat) && anchor.ctime === stat.ctimeMs
    : Math.floor(stat.ctimeMs) <= row?.last_scan_ms);
  const unchanged = row && row.size === stat.size && row.mtime_ms === stat.mtimeMs && sameFile;
  const pending = (src.journal && prev?.pending) ||
    (src.collector === 'antigravity' && prev?.pending?.length > 0);
  // WAL 可在主库时间不变时增长。网关待结算条目、晚到元数据也必须重试。
  if (src.kind !== 'sqlite' && current && unchanged && !pending) return null;
  if (src.collector === 'codex' && src.version === 8) {
    // v6 的缓存写入分项按实际重读到的请求修正，v7 只补响应摘要。短副本不能清掉缺失的历史。
    if (prev?._v === 6 || prev?._v === 7 || (compressed && prev?.rewritten)) return { offset: 0, rewritten: true };
    // 路径初见也可能是搬移或重新挂载，旧路径的游标甚至可能已清理。
    if (!row) return { offset: 0, checkHistory: true };
  }
  // 损坏的状态无法证明需要升级，不能因此让 Codex 清掉无法从现存文件恢复的历史。
  if (jsonl && row && !Number.isSafeInteger(prev?._v)) return { offset: 0, rewritten: true };
  if (!jsonl || !current) return { offset: 0, state: current && !compressed ? prev : undefined };

  const offset = row.offset;
  // 旧版尚无摘要，稳定文件保持快路径，首次变化再核对整份内容。
  // 长度不增却改了时间或文件身份，可能只有中间被改动，不能信任两端摘要。
  const append = offset > 0 && stat.size > row.size && stat.size >= offset &&
    anchor?.file === identity(stat) && anchor.digest === await fingerprint(path, offset, stat);
  if (unchanged || append) return { offset, state: prev };
  return { offset: 0, rewritten: true };
}

export async function saveCursorAnchor(src, path, stat, result) {
  if (src.kind !== 'jsonl' || !result.state || /\.jsonl\.(?:zst|zstd)$/i.test(path)) return;
  result.state._cursor = {
    file: identity(stat), ctime: stat.ctimeMs,
    digest: result.newOffset ? await fingerprint(path, result.newOffset, stat) : null,
  };
}
