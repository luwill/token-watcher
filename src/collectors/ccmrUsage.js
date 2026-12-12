import { closeSync, openSync, readSync } from 'node:fs';
import { readLinesFrom } from './lines.js';
import { normalizeModel } from '../models.js';
import { cacheWrite1h } from './claude.js';

/**
 * ccmr 网关用量日志采集器：~/.ccmr/usage.jsonl（ccmr ≥ 1.29.0），每次上游尝试一行 JSON。
 *
 * transcript 只落盘 Claude Code 采纳的响应，厂商计费却包含被客户端放弃、超时和没落盘的请求。
 * 这里按 message.id 与 transcript 事件对账：transcript 里有的请求不重复计，没有的补记为
 * dedup_key = ccmr-gateway:<message.id>:<条目id> 的事件，会话取网关从 metadata.user_id 读到的
 * Claude Code 会话。没拿到 usage 的尝试（被上游拒绝、连不上）无从计费，不计。
 *
 * 距 ts_end 不足 SETTLE_MS 的条目先不结算：Claude Code 在流结束后几十毫秒内写 transcript，
 * 等一等再看"落盘与否"。游标停在它之前，下次接着读；更迟的落盘由
 * store.reclaimCcmrGatewayEvents 撤销补记，不靠这里兜底。
 */
export const SETTLE_MS = 10_000;
/** 条目 id（crypto.randomUUID()）：补记键的尾段，store 撤销补记时按它精确匹配 */
const ENTRY_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NO_SESSION = 'ccmr-gateway';

/** 文件首行：网关轮转日志后首行必变，据此从头重读（条目 id 幂等，不会重复入库） */
function headLine(path) {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString('utf8', 0, bytesRead);
    const i = text.indexOf('\n');
    return i === -1 ? text : text.slice(0, i);
  } finally {
    closeSync(fd);
  }
}

export async function collectCcmrUsageFile(store, { tool, path, offset, state, now = Date.now() }) {
  const head = headLine(path);
  if (offset > 0 && state?.head !== undefined && head !== state.head) offset = 0;
  let inserted = 0;
  let settled = offset;
  let open = false;
  let settleAt = 0; // 第一个未结算条目的结算时刻：扫描器到点再读一次（文件可能不再变化）
  await readLinesFrom(path, offset, (line, end) => {
    if (open) return; // 未结算条目之后的行留到下一轮
    let e;
    try { e = JSON.parse(line); } catch { settled = end; return; } // 坏行跳过，不卡住游标
    if (e?.v !== 1 || typeof e.id !== 'string' || !ENTRY_ID.test(e.id)) { settled = end; return; }
    const ended = Date.parse(e.ts_end);
    if (now - ended < SETTLE_MS) { open = true; settleAt = ended + SETTLE_MS; return; }
    settled = end;

    const u = e.usage;
    if (!u || typeof u !== 'object') return;
    const count = k => (Number.isSafeInteger(u[k]) && u[k] > 0 ? u[k] : 0);
    const input = count('input_tokens');
    const cached = count('cache_read_input_tokens');
    const cacheWrite = count('cache_creation_input_tokens');
    const output = count('output_tokens');
    const total = input + cached + cacheWrite + output;
    if (!total) return; // 没拿到可计的用量
    const thinking = u.output_tokens_details?.thinking_tokens;
    const messageId = typeof e.message_id === 'string' && e.message_id ? e.message_id : null;
    // 在回放事务内匹配，此时并发扫描中先提交的 transcript 也已可见。
    inserted += store.insertCcmrGatewayEvent({
      ts: Date.parse(e.ts_end) || Date.parse(e.ts) || now,
      tool,
      model: normalizeModel(e.response_model || e.model_id || e.model),
      session_id: typeof e.session_id === 'string' && e.session_id ? e.session_id : NO_SESSION,
      project: null,
      input_tokens: input,
      cached_input: cached,
      cache_write: cacheWrite,
      cache_write_1h: cacheWrite1h(u),
      output_tokens: output,
      reasoning_tokens: Number.isSafeInteger(thinking) && thinking > 0 ? thinking : 0,
      total_tokens: total,
      dedup_key: `ccmr-gateway:${messageId ?? 'noid'}:${e.id}`,
    }, messageId);
  });
  return { newOffset: settled, inserted, settleAt, state: { head } };
}
