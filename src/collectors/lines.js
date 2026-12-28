import { createReadStream } from 'node:fs';

// 只有采集器能明确给出正文所需的全部 ASCII 标记时才启用。遇到标记仍按原样
// 解码整行。没有标记时保留采集器需要的行首，用于计时及相邻行状态更新。
function decodeParts(parts, bytes, hint) {
  if (hint && bytes >= 1024 * 1024) {
    const { markers, headChars } = hint;
    const overlap = Math.max(...markers.map(s => s.length)) - 1;
    let tail = '';
    for (const part of parts) {
      // 标记可能跨块；latin1 按字节取边界，不会破坏跨块 UTF-8。
      const edge = tail + part.toString('latin1', 0, overlap);
      if (markers.some(s => part.includes(s) || edge.includes(s))) {
        return Buffer.concat(parts, bytes).toString('utf8');
      }
      tail = part.length >= overlap ? part.toString('latin1', part.length - overlap) : edge.slice(-overlap);
    }
    return Buffer.concat(parts, Math.min(bytes, 4 * headChars)).toString('utf8').slice(0, headChars);
  }
  return Buffer.concat(parts, bytes).toString('utf8');
}

/**
 * 从字节偏移 offset 起逐行读取，onLine(line, endOffset) 回调每行内容（不含换行符）
 * 与该行结束后（换行符之后）的字节偏移；offset 只推进到最后一个 '\n' 之后，正在写入的半行下次重读。
 * 跨 chunk 的 UTF-8 多字节字符安全（pending 保持 Buffer）。不传 hint 时总是返回完整行。
 * 返回 { newOffset }。
 */
export function readLinesFrom(path, offset, onLine, hint) {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path, { start: offset });
    let pos = offset, newOffset = offset;
    const pending = [];
    stream.on('data', (chunk) => {
      let start = 0;
      try {
        for (let idx; (idx = chunk.indexOf(0x0a, start)) !== -1; start = idx + 1) {
          const end = pos + idx;
          if (pending.length) {
            if (idx) pending.push(chunk.subarray(0, idx));
            const line = decodeParts(pending, end - newOffset, hint);
            pending.length = 0;
            onLine(line, end + 1);
          } else {
            onLine(chunk.toString('utf8', start, idx), end + 1);
          }
          newOffset = end + 1;
        }
      } catch (err) {
        // data 回调不在 Promise executor 的同步调用栈内：必须显式 reject，
        // 扫描器才会回滚当前文件事务，并继续处理下一文件。
        stream.destroy();
        reject(err);
        return;
      }
      pos += chunk.length;
      // 只保留当前块的尾部，不让小小的残行继续引用上一条大行拼接出的 Buffer。
      if (start < chunk.length) pending.push(start ? chunk.subarray(start) : chunk);
    });
    stream.on('end', () => resolve({ newOffset }));
    stream.on('error', reject);
  });
}
