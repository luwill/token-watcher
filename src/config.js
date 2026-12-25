import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { normalizeExtraRoot } from './rootPaths.js';
import { coworkRoots, matchClaudeFile, descendClaudeDir } from './claudePaths.js';

export const HOME = homedir();

/**
 * 数据源注册表。
 * kind: jsonl  —— 递归扫描 *.jsonl（transcript 流式追加，字节游标增量；可用 match 收窄文件名）
 *       sqlite —— 单个 db 文件（rowid 水位增量，只读并发）
 *       zst    —— 递归扫描 *.zst（原子快照，mtime 变化即整体重解析 + dedup）
 *       leveldb —— Chromium IndexedDB 目录（*.indexeddb.leveldb 下的 .ldb 表 / .log WAL 与
 *                  *.indexeddb.blob 下的外置值；每个文件视为快照，size/mtime 变化即整文件
 *                  重解析 + dedup；解码见 src/v8leveldb.js）
 *       poller —— 非文件源（账号级 API 轮询，见 src/cursorUsage.js）：无 roots，仅为
 *                  健康表/前端登记工具名；事件由 poller 直接入库
 * version: 采集器逻辑版本；files.state_json._v 落后时会自动全量重扫补数据（dedup 幂等）。
 */
/**
 * OpenCode 的库位置随 XDG 规范走（实测自其可执行体内的字符串常量：
 * XDG_DATA_HOME / XDG_CONFIG_HOME / LOCALAPPDATA / .local/share）：
 *   Linux、macOS：$XDG_DATA_HOME 或 ~/.local/share
 *   Windows：%LOCALAPPDATA%
 * 几个候选全部登记，不存在的会被枚举阶段跳过；去重是因为 XDG_DATA_HOME 常被显式设成默认值，
 * 重复的 root 会让同一个库在一轮里被扫两遍。
 */
function opencodeDbPaths() {
  const bases = [process.env.XDG_DATA_HOME, join(HOME, '.local/share'), process.env.LOCALAPPDATA];
  return [...new Set(bases.filter(Boolean).map(b => join(b, 'opencode', 'opencode.db')))];
}

/**
 * apiBilled：该源的用量是否计入"你自己的 API key 余额"。
 *
 * 只有标了的源才参与余额对账（`computeRecon`）。ccmr 是路由器，会把请求分发到
 * DeepSeek / Kimi / GLM 等多个厂商，所以归属维度是"用谁的钱包"而非"哪个厂商"——
 * 具体厂商由模型 id 前缀决定。未标注的源要么走订阅（claude-code / codex / grok），
 * 要么走自家积分（workbuddy），不扣你的 key，计进去就是虚高。
 * 拿不准的源宁可不标：少算会显示成缺口（看得见），多算会掩盖真实缺口（看不见）。
 */
export const SOURCES = [
  {
    tool: 'claude-code',
    label: 'Claude Code',
    roots: [join(HOME, '.claude/projects'), ...coworkRoots(HOME)],
    kind: 'jsonl',
    collector: 'claude',
    // v3: Cowork discovery/audit fallback and cross-format message identity
    // v4: 测速——配对 api-request 与回复，补记 duration_ms；升版让存量会话重扫回填耗时
    version: 5, // 补记 Claude 1 小时缓存写入的分项
    match: matchClaudeFile,
    descend: descendClaudeDir,
    subscription: true,
  },
  {
    tool: 'ccmr',
    label: 'ccmr',
    roots: [join(HOME, '.claude-gateway/projects')],
    kind: 'jsonl',
    collector: 'claude',
    // v3: 网关不写 requestId，一次响应的多个 content block 塌成同一 dedup_key，
    // 输出曾被钉死在首个分片的 0；修复后需全量重扫补正存量行
    // v4: 测速——同 claude-code，回填 duration_ms
    version: 5, // 补记兼容接口的 1 小时缓存写入
    apiBilled: true, // 路由器用你自己的各厂商 API key，用量计入余额对账
    // ccmr ≥ 1.29.0 的网关逐请求用量日志（src/collectors/ccmrUsage.js）。transcript 只落盘
    // Claude Code 采纳的响应，厂商计费却含被放弃、超时和没落盘的请求——差额按 message.id 对账后从这里补。
    usageLog: join(HOME, '.ccmr', 'usage.jsonl'),
  },
  {
    tool: 'codex',
    label: 'Codex',
    roots: [join(HOME, '.codex/sessions'), join(HOME, '.codex/archived_sessions')],
    kind: 'jsonl',
    collector: 'codex',
    // v4: 子代理/分叉文件开头重放的父会话历史不再计入；单次用量改取 last_token_usage。
    // v5: 识别 .jsonl.zst/.jsonl.zstd 快照；路径后缀归一后与普通及归档副本共用去重键。
    // v6: 测速——按触发事件推算请求起点，补记 duration_ms（近似值）
    version: 8, // v7 拆分缓存写；v8 为 DSH 对账补记可校验的响应摘要，保留原键
    match: (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst') || name.endsWith('.jsonl.zstd'),
    subscription: true,
  },
  {
    tool: 'zcode',
    label: 'ZCode',
    roots: [join(HOME, '.zcode/cli/db/db.sqlite')],
    kind: 'sqlite',
    collector: 'zcode',
    version: 3, // 多库的工具调用补上会话、时间、名称摘要，重读核对旧键
    subscription: true,
  },
  {
    tool: 'dsh',
    label: 'dsh',
    roots: [join(HOME, '.dsh/sessions')],
    kind: 'zst',
    collector: 'dsh',
    // v2: 认 v3 会话结构（assistant/message + data.usage）。2026-08-14 dsh 切格式后
    //     本源静默归零一个月，升版触发全量重扫补回这段时间的用量
    // v3: 1.4.1 的内置 zstd 只解首帧，解析不出内容却照常推进游标，把"已处理"的
    //     假象写进了库。仅修解压不会回头重读——从 1.4.1 升级上来的用户游标都被
    //     污染了，必须靠升版强制全量重扫才能补回。
    // v4: chunk/message 与新旧快照按 session + turn + step 去重；重扫迁移旧行键。
    version: 5, // 对本地 Codex 包装仅按显式响应身份和分项对账
    apiBilled: true, // 与 ccmr 花的是同一个 DeepSeek 账户
  },
  {
    tool: 'grok',
    label: 'Grok Build',
    roots: [join(HOME, '.grok/sessions')],
    kind: 'jsonl',
    collector: 'grok',
    version: 1,
    subscription: true,
  },
  {
    tool: 'workbuddy',
    label: 'WorkBuddy',
    roots: [join(HOME, '.WorkBuddy/projects')],
    kind: 'jsonl',
    collector: 'workbuddy',
    version: 1,
    subscription: true,
  },
  {
    tool: 'pi',
    label: 'Pi',
    roots: [join(HOME, '.pi/agent/sessions')],
    kind: 'jsonl',
    collector: 'pi',
    version: 1,
  },
  {
    tool: 'opencode',
    label: 'OpenCode',
    roots: opencodeDbPaths(),
    kind: 'sqlite',
    collector: 'opencode',
    version: 4, // v4: 兼容 OpenCode 2.5+ 的 v2 表结构（session_v2 / session_message / session_part）
    watchRecursive: false, // ~/.local/share/opencode 含 log/repos/shell，只监听直接子项（db 与 -wal）
  },
  {
    tool: 'antigravity',
    label: 'Antigravity',
    t3Root: join(HOME, '.t3/userdata/providers/antigravity'),
    // IDE / cli /（历史）ide 三个 variant 的 brain 目录都可能有会话；只收 transcript*.jsonl
    roots: [join(HOME, '.gemini', 'antigravity', 'brain'),
            join(HOME, '.gemini', 'antigravity-cli', 'brain'),
            join(HOME, '.gemini', 'antigravity-ide', 'brain')],
    kind: 'jsonl',
    collector: 'antigravity',
    version: 3, // v3: 逐轮真实 usage（含缓存）；旧日志按完整上下文估算，重扫覆盖旧差分
    match: (name) => name.startsWith('transcript') && name.endsWith('.jsonl'),
    subscription: true,
  },
  {
    tool: 'kimi',
    label: 'Kimi Code',
    roots: [join(HOME, '.kimi-code', 'sessions')],
    kind: 'jsonl',
    collector: 'kimi',
    version: 2, // 旧版把 agents 目录误当成会话名，按原 UUID 重扫修正
    match: (name) => name === 'wire.jsonl',
    subscription: true,
  },
  {
    tool: 'qoder',
    label: 'Qoder',
    // 国际版与 CN 版（2026-08+ 起独立目录）都登记
    roots: [join(HOME, '.qoder', 'projects'), join(HOME, '.qoder-cn', 'projects')],
    kind: 'jsonl',
    collector: 'qoder',
    version: 1,
    subscription: true,
  },
  {
    tool: 'doubao',
    label: '豆包',
    // Chromium 壳应用：用量在 <profile>/IndexedDB/chrome_doubao-chat_0.indexeddb.leveldb（及同名 .blob）。
    // root 必须是 App 目录而不是 Default：多账号 / 工作身份时 App 会另建 "Profile 2" 之类的配置档
    // 并写在那里（2026-10-28 实测踩中——只扫 Default，换 profile 就静默采不到）。枚举阶段按
    // *.indexeddb.leveldb / *.indexeddb.blob 收窄，App 自己的日志、缓存目录不会产生文件行；
    // 代价是 watch 覆盖整个 App 目录、日志写入也会触发防抖扫描，可接受。
    // 只登 macOS 路径：Windows 下的 %LOCALAPPDATA% 位置未实测，不猜。
    roots: [join(HOME, 'Library', 'Application Support', 'Doubao')],
    kind: 'leveldb',
    collector: 'doubao',
    // v2: 去重键补上 cwu 摘要——同一条回复的 context_window_usage 随任务阶段变化，每个不同元组
    //     就是一次请求的输入上下文，v1 按 message_id 收成一条会少算。
    //     同批把 root 放宽到 App 目录覆盖多 profile。
    version: 3, // 保持 v2 键，重读时只迁移能核对的旧行
    subscription: true,
  },
  {
    tool: 'doubaowork',
    label: '豆包工作',
    // 与豆包同格式的工作版（独立 App，独立数据目录，同样可能多 profile）；任务状态记录只在任务
    // 进行中存在，靠常驻扫描在 compaction 前从 WAL 抓取——见 src/collectors/doubao.js
    roots: [join(HOME, 'Library', 'Application Support', 'DoubaoWork')],
    kind: 'leveldb',
    collector: 'doubao',
    version: 3, // 与 doubao 同步，保留源记录已不可用的历史
    subscription: true,
  },
  {
    tool: 'cursor',
    label: 'Cursor',
    t3Root: join(HOME, '.t3/userdata/statev2.sqlite'),
    // 账号级 CSV 轮询（src/cursorUsage.js），非本地文件源——占位让健康表/前端登记它
    roots: [],
    kind: 'poller',
    collector: null,
    version: 1,
    subscription: true,
  },
  {
    tool: 'hermes',
    label: 'Hermes',
    // Hermes Agent（Nous Research）：~/.hermes/state.db 的 session_model_usage（用量，原地累加，
    // 按 last_seen 水位）+ messages.tool_name（工具调用）。粒度为会话×模型×任务级聚合，
    // 上游不暴露逐请求明细（messages.token_count 全 0），如实呈现不造假。
    roots: [join(HOME, '.hermes/state.db')],
    kind: 'sqlite',
    collector: 'hermes',
    version: 2, // 多库的工具调用补上会话、时间、名称摘要，重读核对旧键
    watchRecursive: false, // ~/.hermes 顶层含 venv/缓存等数 GB 内容，只监听直接子项（-wal 在内）
  },
];

/**
 * 离线模式（TOKENMETER_OFFLINE=1）：完全不发外网请求。
 * 服务平时会访问三类外部端点——汇率接口、LiteLLM 牌价表、厂商余额接口（带 API key），
 * 离线时全部跳过，改用本地缓存 / pricing.json 的手动汇率 / 种子价继续出数。
 * 运行期读取，便于测试与用户临时切换。
 */
export const isOffline = () => process.env.TOKENMETER_OFFLINE === '1';

export const DATA_DIR = join(HOME, '.tokenmeter');
export const DB_PATH = join(DATA_DIR, 'tokenmeter.db');

/**
 * 本机扩展 root（~/.tokenmeter/extra-roots.json，可选）：给内置源追加扫描目录，如
 *   { "claude-code": ["~/.tokenmeter/remote/vps/claude/projects"] }
 * 场景：把另一台机器（VPS/家里电脑）上的 ~/.claude/projects 用任意传输（rsync/SSH、
 * Syncthing、手动拷贝）镜像到本机后并入统计。dedup_key 全局唯一：两台机器各自的会话
 * 自然并存，重复搬运的内容也只计一次。该文件只存在于配置它的那台机器上——个人配置
 * 留在数据目录，不进仓库与发布物。目录暂不存在不算错误（镜像还没同步过/外置盘未
 * 挂载），枚举阶段会自然跳过；修改后需重启服务才生效（config 在进程启动时读取一次）。
 */
export const EXTRA_ROOTS = {}; // tool -> [实际生效的追加路径]（供 doctor / CLI 展示）
function applyExtraRoots(sources) {
  let map;
  try {
    map = JSON.parse(readFileSync(join(DATA_DIR, 'extra-roots.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`extra-roots.json 无法解析，已忽略：${err.message}`);
    return;
  }
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    console.warn('extra-roots.json 应为 {"<tool>": ["绝对路径"]} 对象，已忽略');
    return;
  }
  for (const [tool, roots] of Object.entries(map)) {
    const src = sources.find(s => s.tool === tool);
    if (!src) { console.warn(`extra-roots.json：未登记的工具 "${tool}"，已忽略`); continue; }
    if (src.kind === 'poller') { console.warn(`extra-roots.json：${tool} 是账号级轮询源，无本地目录可扩展`); continue; }
    if (!Array.isArray(roots)) { console.warn(`extra-roots.json：${tool} 的值应为路径数组，已忽略`); continue; }
    for (const raw of roots) {
      const r = normalizeExtraRoot(raw, HOME);
      if (!r) { console.warn(`extra-roots.json：${tool} 的路径不是有效绝对路径，已忽略`); continue; }
      if (!src.roots.includes(r)) {
        src.roots.push(r);
        (EXTRA_ROOTS[tool] ??= []).push(r);
      }
    }
  }
}

/** 模块导入时加载。仅当 CLI 随后迁入旧目录时，再补读此前不存在的配置。 */
export function applySourceConfig() {
  applyExtraRoots(SOURCES);
}
applySourceConfig();
/**
 * 默认端口可用 TOKENMETER_PORT 覆盖（写进 LaunchAgent / 容器 / 测试环境时免 --port）。
 * serve 在"未显式指定 --port"时遇占用会自动向后尝试（见 bin/tokenwatcher.js）。
 */
export const DEFAULT_PORT = (() => {
  const p = Number(process.env.TOKENMETER_PORT);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 8787;
})();
export const WEB_DIR = join(import.meta.dirname, '..', 'web');
/**
 * ECharts 的磁盘路径。
 *
 * 不能写死 `<本包>/node_modules/echarts`：那只在仓库里直接跑时成立。作为依赖被安装时
 * （npx / npm i -g），npm 会把 echarts 提升到顶层 node_modules，嵌套路径根本不存在，
 * 于是 /vendor/echarts.min.js 返回 404 → echarts 全局缺失 → app.js 在 echarts.init
 * 处抛错 → 整个面板空白。1.2.0 就是这么坏的。
 *
 * 交给 Node 自己的解析算法：提升与嵌套两种布局都能找到。
 */
function resolveEcharts() {
  try {
    return createRequire(import.meta.url).resolve('echarts/dist/echarts.min.js');
  } catch {
    // 兜底：echarts 未安装时给出仓库内的预期路径，由 serveFile 统一报 404
    return join(import.meta.dirname, '..', 'node_modules', 'echarts', 'dist', 'echarts.min.js');
  }
}

export const ECHARTS_PATH = resolveEcharts();
