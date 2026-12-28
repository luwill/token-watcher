import { basename } from 'node:path';
import { readLinesFrom } from './lines.js';
import { normalizeModel } from '../models.js';
import { quotaFromRateLimits } from '../codexQuota.js';
import { nextUsage, usageSnapshot } from '../codexUsage.js';
import { codexRewriteKeys, hasCodexHistory } from '../codexKeys.js';
import { responseTrace } from '../localRequests.js';
import { decompressZstdLines } from '../zstd.js';
import { MAX_DURATION_MS } from '../speed.js';

/**
 * Codex rollout 采集器（~/.codex/sessions 与 archived_sessions，2.4GB 量级）。
 *
 * - 单次用量取 token_count.info.last_token_usage；total_token_usage（累计值）只用来认
 *   重复通知与交错的累计流，规则见 codexUsage.js。
 * - 模型名（版本差异，两种都认）：新格式 thread_settings_applied.thread_settings.model；
 *   旧格式 turn_context.payload.model（2026-09 之前的 rollout）。
 * - 工具调用：response_item 且 payload.type=function_call（name/call_id）。
 * - rate_limits 为账号级配额快照：只保留全局最新一条（按 ts）；窗口识别与过滤见 codexQuota.js。
 * - 增量恢复：state（累计值 + 当前模型 + 项目 + 重放窗口）持久化在 files.state_json。
 * - OpenAI 口径：input_tokens 已含 cached_input_tokens，total = input + output。
 * - 开头重放：子代理 / 分叉 / 审查代理的文件在创建那一刻把父会话历史整段写进开头，
 *   那些请求父文件里已经计过。识别与阈值见 REPLAY_GAP_MS。
 * - 上下文压缩：压缩调用的用量只写在 token_usage_record 里（CLI 0.151 起），后面紧跟一行
 *   compacted；随后的 token_count 累计值不动，last 回报的是压缩后的上下文大小。
 *   其余 token_usage_record 与 token_count 说的是同一次请求，不另计。
 */

/**
 * 重放段内相邻两行的最大间隔。重放是一次性落盘，每行盖的是落盘时刻：
 * 698 个真实 rollout 里段内相邻行最多差 53ms，而真实请求要等模型返回，
 * 离会话创建最少 2135ms——阈值两侧各留 4 倍以上余量。
 * 判不准时一律当真实请求计入：漏掉真实用量比多算一段重放更糟。
 */
const REPLAY_GAP_MS = 500;

/**
 * 测速（近似）：rollout 不记请求发出时刻。响应终点取 token_usage_record（带 response_id，响应一结束就写）；
 * token_count 不能当终点——它要等这次响应要求的工具跑完才落盘，排在工具输出之后（实测）。
 * 起点取该记录之前最近一次「触发请求」的事件：轮次开始、用户消息、工具输出回填，或上一次响应记录
 * （模型连续多步时下一请求紧接着发出）。没有响应记录的旧版 rollout 不记耗时。
 * 触发行可能很大（工具输出），只在行首里认类型和时间，不整行 JSON.parse。
 */
const REQUEST_TRIGGER_HEAD = 400;
const COMPACTED = '"type":"compacted"';
const JSON_MARKERS = ['"token_count"', '"token_usage_record"', '"thread_settings_applied"',
  '"session_meta"', '"turn_context"', '"function_call"'];
const LINE_HINT = { headChars: REQUEST_TRIGGER_HEAD, markers: [COMPACTED, ...JSON_MARKERS] };
function needsJson(line) {
  for (const marker of JSON_MARKERS) if (line.includes(marker)) return true;
  return false;
}
const REQUEST_TRIGGER = /"type":"(?:task_started|user_message|function_call_output|custom_tool_call_output)"/;
const LINE_TS = /^\{"timestamp":"([^"]+)"/;

function requestTriggerTs(line) {
  const head = line.slice(0, REQUEST_TRIGGER_HEAD);
  if (!REQUEST_TRIGGER.test(head)) return NaN;
  return Date.parse(LINE_TS.exec(head)?.[1] ?? '');
}

/**
 * 这一行是否仍属于文件开头的重放段。st.replay 是窗口锚点：
 * undefined = 还没见到首行；数字 = 窗口开着（上一条重放行的时刻）；null = 已关闭，不再重开。
 */
function inReplay(st, ts) {
  if (st.replay == null) return false;
  if (Number.isFinite(ts) && ts >= st.replay && ts - st.replay < REPLAY_GAP_MS) {
    st.replay = ts;
    return true;
  }
  st.replay = null; // 首个明显间隔（或时钟回拨）之后都是真实活动
  return false;
}

export async function collectCodexFile(store, { path, fileId, offset, state, version, rewritten, checkHistory }) {
  const compressed = /\.jsonl\.(?:zst|zstd)$/i.test(path);
  let st = state ?? { model: null, heads: [], project: null, seq: 0, parent: null };
  st._v = version; // 版本戳：避免常驻服务每轮全量重扫
  let inserted = 0;
  // 初见路径只按文件名查一次索引。已入账的同名旧副本可能更完整，保留历史并逐请求核对。
  if (rewritten || (checkHistory && hasCodexHistory(store.db, fileId))) st.rewritten = true;
  // 旧计量规则升级或普通压缩快照替换仍按原规则重建，与文件写入同一事务。
  else if (!checkHistory && !state && offset === 0) store.dropStaleCodexRows(fileId, path, version);
  const rewriteKey = st.rewritten ? codexRewriteKeys(store.db, fileId, st) : null;

  const insert = (ts, d, sessionId, dedupKey, timing, responseId) => {
    const cached = Math.max(d.c, 0);
    const write = Math.max(d.w, 0);
    const output = Math.max(d.o, 0);
    // 标准输入已含缓存。只有上游总数明确多出写入量时，才把写入视为另列。
    const separateWrite = write > 0 && d.tt === d.i + output + write;
    const fresh = Math.max(0, d.i - cached - (separateWrite ? 0 : write));
    const parts = fresh + cached + write + output;
    const event = {
      ts,
      tool: 'codex',
      model: st.model,
      session_id: sessionId || fileId,
      project: st.project,
      input_tokens: fresh,
      cached_input: cached,
      cache_write: write,
      output_tokens: output,
      reasoning_tokens: Math.max(d.r, 0),
      total_tokens: d.i > 0 ? parts : Math.max(d.tt, parts),
      dedup_key: dedupKey,
    };
    if (responseId) event.trace_id = responseTrace(responseId);
    // 公开版 1.9.8 (v6) 未拆出缓存写入。旧日志晚到、移位或重新挂载时也要能认领原行。
    const oldInput = Math.max(d.i - d.c, 0);
    const oldTotal = d.i > 0 ? d.i + d.o : Math.max(d.tt, 0);
    const v6 = oldInput !== fresh || oldTotal !== event.total_tokens ? { input: oldInput, total: oldTotal } : null;
    if (rewriteKey && !dedupKey.startsWith('codex:resp:')) event.dedup_key = rewriteKey(event, v6);
    const added = store.insertEvent(event, v6);
    const ms = timing ? timing.end - timing.start : NaN;
    if (ms > 0 && ms <= MAX_DURATION_MS) store.noteDuration('codex', event.dedup_key, ms);
    return added;
  };

  const processLine = (line) => {
    const previous = st.record;
    // 刚记下的用量记录是不是压缩调用，只看紧跟的这一行
    if (st.record && !st.record.compacted) {
      if (line.includes(COMPACTED)) { st.record.compacted = true; return; }
      st.record = null;
    }
    const triggeredAt = requestTriggerTs(line);
    if (Number.isFinite(triggeredAt)) { st.reqStart = triggeredAt; return; }
    if (!needsJson(line)) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }
    const payload = rec?.payload;
    if (!payload) return;
    const ts = rec.timestamp ? Date.parse(rec.timestamp) : NaN;

    if (rec.type === 'token_usage_record') {
      if (Number.isFinite(ts)) {
        st.timing = Number.isFinite(st.reqStart) ? { start: st.reqStart, end: ts } : null;
        st.reqStart = ts; // 没有工具调用时，下一次请求紧接着这次响应发出
      }
      // 没有 response_id 就没法跨文件去重，不记
      if (payload.usage && payload.response_id && Number.isFinite(ts)) {
        st.record = { ts, id: payload.response_id, usage: usageSnapshot(payload.usage), sid: payload.session_id ?? null, compacted: false };
      }
      return;
    }

    const isMeta = rec.type === 'session_meta' || payload.type === 'session_meta';
    // 窗口只在文件首行是 session_meta 时打开：没有可靠锚点就不猜
    if (st.replay === undefined) st.replay = isMeta && Number.isFinite(ts) ? ts : null;

    if (isMeta) {
      // session_meta 的 type 在记录顶层，payload 即 SessionMeta（含 cwd）
      st.project = payload.cwd ? basename(payload.cwd) : st.project;
      st.parent = payload.parent_thread_id || null; // resume 链：模型可从父会话继承
      return;
    }
    if (rec.type === 'turn_context') {
      if (payload.model) st.model = normalizeModel(payload.model); // 旧格式模型位
      return;
    }
    if (rec.type === 'response_item' && payload.type === 'function_call') {
      if (inReplay(st, ts)) return; // 父会话的工具调用，父文件里已经计过
      if (payload.name && Number.isFinite(ts)) {
        store.insertToolCall({
          ts, tool: 'codex', name: payload.name,
          session_id: fileId,
          dedup_key: `codex:tc:${path}:${payload.call_id ?? `${st.seq}`}`,
        });
      }
      return;
    }
    if (payload.type === 'thread_settings_applied') {
      st.model = normalizeModel(payload.thread_settings?.model ?? st.model);
      return;
    }
    if (payload.type === 'token_count') {
      const info = payload.info;
      if (!info?.total_token_usage || !Number.isFinite(ts)) return;
      const timing = st.timing;
      st.timing = null; // 一次响应记录只配一个 token_count
      const replayed = inReplay(st, ts);

      // 重放行的配额是父会话当年的快照，却盖着分叉时刻：按 ts 取最新会把它当成当前值
      const quota = replayed ? null : quotaFromRateLimits(payload.rate_limits);
      if (quota) store.saveQuota('codex', ts, quota);

      const compaction = st.record?.compacted ? st.record : null;
      st.record = null;
      const { usage: d, heads } = nextUsage(st.heads, info.total_token_usage, info.last_token_usage);
      st.heads = heads; // 重放行也推进累计值：之后的真实请求要接着它认
      if (replayed) return;
      if (!d) {
        // 累计值没动又紧跟压缩记录：这次请求只在记录里。response_id 全局唯一，重扫与副本都幂等
        if (compaction) inserted += insert(compaction.ts, compaction.usage, compaction.sid, `codex:resp:${compaction.id}`, null, compaction.id);
        return;
      }
      if (d.i <= 0 && d.o <= 0 && d.tt <= 0) return; // 无新用量

      st.seq++;
      // 文件内单调序号，重放幂等
      const key = `codex:${path}:${st.seq}`;
      // 不能把更早一轮的响应 ID 绑定到这次使用量。相邻的原始记录须与本次分项完全一致。
      const adjacent = previous?.usage && !previous.compacted &&
        (!previous.sid || !payload.session_id || previous.sid === payload.session_id) &&
        Object.keys(previous.usage).every(k => previous.usage[k] === d[k]);
      inserted += insert(ts, d, payload.session_id, key, timing, payload.response_id ?? (adjacent ? previous.id : null));
    }
  };

  let newOffset;
  if (compressed) {
    // Compressed files are snapshots: their byte size is not a decompressed JSONL offset.
    // 大归档解压后可超 V8 字符串上限（~512MiB，issue #12），必须流式逐行解；
    // 无 zstd CLI 时 decompressZstdLines 内部回落内置整缓冲实现（单帧，既有边界）。
    for await (const line of decompressZstdLines(path)) processLine(line);
    newOffset = 0;
  } else {
    ({ newOffset } = await readLinesFrom(path, offset, processLine, LINE_HINT));
  }

  return { newOffset, inserted, state: st };
}
