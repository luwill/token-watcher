# Token Watcher 架构与数据源调研

> 本文档源自真实环境的逆向调研（2026-09），记录各数据源的本地格式、口径差异与设计决策。不含任何个人数据。

## 总体架构

```
bin/tokenwatcher.js      CLI（scan / serve / today）+ 一次性目录迁移
src/
  config.js              数据源注册表（kind + collector + version）
  collectorWrites.js     采集写入登记表（暂存、事件计数、设备标记）
  storeSchema.js         SQLite 建表、索引、迁移与连接设置
  store.js               事件写入、游标、去重、配额、费率与余额
  localRequests.js       本机 Codex 与 DSH 响应核对、归档和恢复
  scanSources.js         数据源展开、文件枚举、采集分派与版本戳
  scanCursor.js          JSONL 文件身份、已读区摘要与重读策略
  scanner.js             增量扫描、事务回放、文件监听与续写模型继承
  server.js              HTTP API、SSE 与每日备份
  summary.js             面板汇总、跨连接写入检测与 Claude 5h 推算
  historyCache.js        按连接、设备和时间窗口缓存历史分组
  health.js              面板和 doctor 共享的健康判断
  alerts.js              告警规则校验 / 原子配置存储 / 纯函数求值（web 与菜单栏共用）
  speed.js               模型测速：按模型汇总 duration_ms → 耗时 / 输出速度中位数与 P90
  balance.js             厂商余额轮询（DeepSeek/Kimi）
  priceBook.js           价目加载、模型匹配、单位价格选择
  pricing.js             费用分组、折算与余额对账
  rates.js               WorkBuddy 积分费率自学习（最小二乘）
  models.js              模型名归一化（跨源大小写合并）
  collectors/            各源适配器，SQLite 只读事务与水位校验共用 sqlite.js
web/                     零构建前端（vanilla JS + ECharts UMD）
  lib/heatmap.js         365 日热力图的分组、绘制与悬浮命中
menubar/                 macOS 菜单栏 App（Swift/AppKit，需 .app bundle）
~/.tokenmeter/           运行时数据（库 / 备份 / pricing.json / 日志）
```

## 首次升级和采集写入

仅当 `~/.tokenmeter` 不存在时，CLI 才迁入 `~/.token-stats`，并立即重读扩展目录配置。
`bar`、`uninstall-agent` 和非 macOS 的 `install-agent` 跳过迁移。
旧库 `token-stats.db` 只在打开 Store 前且新库不存在时改名。两份目录或库并存时保留两份，优先使用新路径。

扫描器异步解析文件期间，`Store.stageWrites()` 只记录已登记的写操作，代理返回 0。
解析完成后，扫描器在同一同步事务里回放写入和更新文件游标，提交成功才累计新增事件数。
覆盖旧值、补设备归属或写积分可触发刷新，但不增加事件数。回放即使抛错也要恢复之前的设备上下文。
积分合计由 `creditSummary()` 提供。正常完成扫描后，`(await scanner.scanAll()).files` 是该轮枚举的文件总数。
并发请求被跳过时只返回 `skippedConcurrent` 标记。健康面板按游标表分工具统计文件数。

## 面板汇总与历史缓存

先异步加载价格、订阅和告警配置，再同步读取用量。读取前后分别核对主库和已挂载私库的
`data_version`。如有其他连接提交，在读事务内重新汇总一次。共享连接不会跨异步等待持有事务。
本机私库只经显示视图参与合并，上传仍查询主库。最近 15 条先分库按时间索引取候选，再合并排序。

以本地零点为分界，缓存历史分组，今日现查。模型榜先合并两段再取前十。近七天、本月和累计
成本只缓存各计价分项，按当前单价和汇率重新折算。每个连接最多保留 96 项，超限淘汰最早插入项。
跨零点、历史行变更或其他连接提交都会使缓存失效，读写事务内旁路缓存。
自然日标签按毫秒时间戳的本地年月日生成，跨夏令时按日历推算边界。趋势图钻取使用完整日期。

## 归一化事件模型

`(ts, tool, model, session_id, project, input_tokens[不含缓存], cached_input, cache_write, output_tokens, reasoning_tokens, total_tokens, trace_id, dedup_key UNIQUE)`

**口径**：Anthropic 系（Claude Code/ccmr/dsh/Pi/OpenCode）`input_tokens` 不含缓存，total = 四项之和；OpenAI 系（Codex/ZCode/WorkBuddy/Grok）input 已含 cached，入库拆为 新输入/缓存命中 两列。total = input + cache_write + output。

两类口径落库后是同一个公式：`total_tokens = input_tokens + cached_input + cache_write + output_tokens`。
`reasoning_tokens` 只作信息列，**任何源都不得把它再加进 total**——Pi 与 OpenCode 的 reasoning
都已含在 output 内，重复相加会凭空多算。

## 数据源格式笔记

### Claude Code / ccmr（同一解析器）
`~/.claude/projects/<项目目录>/<会话>.jsonl`，ccmr 用独立 `CLAUDE_CONFIG_DIR=~/.claude-gateway` 同格式。每条 type=assistant 记录的 `message.usage` 即一次 API 调用；`model="<synthetic>"` 为本地合成消息须过滤。官方 Claude 在采集器 v3 按 message.id 全局去重，ccmr 保留 message.id+requestId。工具调用在 content[] 的 tool_use 块。

1.9.4 的采集器 v3 另接入 Desktop 本地 Cowork：`local-agent-mode-sessions/<org>/<account>/agent/local_ditto_*/` 下的 `audit.jsonl` 与隐藏 `.claude/projects/**`。macOS、Windows Roaming/MSIX roots 由 `claudePaths.js` 发现，目录遍历剪枝 outputs/插件。audit 使用 `_audit_timestamp` 和 `session_id`；标准 transcript 的来源优先级高于 audit。同级保留更完整用量，优先级持久化到 usage_quality，重开后不降级。仅迁移重扫时观察到的消息旧键，迁移/旧键删除/游标同事务；缺源历史保留，result.modelUsage 汇总不叠加。覆盖与恢复边界见 [Desktop 调查与修复](CLAUDE-DESKTOP-AUDIT-2026-10-14.md)。

**一次响应被拆成多行，只有终结块带真实 output_tokens。** 一条 assistant 消息按 content block 分行写入（`apiBlockIndex` 0..n），共享同一个 `message.id`，`input_tokens`/`cache_read_input_tokens` 每行重复，而 `output_tokens` 在前置分片里全是 0，只有最后一块是真值：

```
block0 thinking   3594/47360/0
block1 text       3594/47360/0
block2 tool_use   3594/47360/0
block3 tool_use   3594/47360/309   ← 唯一带真实输出的一行
```

官方 Claude Code 每行都重复携带最终 output，取首行等于取最大，看不出问题；**ccmr 网关不写 `requestId`**（官方每行都写），dedup_key 退化成 `tool:msg.id`，四个分片塌成一行，"先到者胜"留下的正是 output=0 的首块。2026-09-16 实测当日丢掉 94.5% 的输出量。

因此通用 `store.insertEvent` 的去重语义是**"输出更大的后来者补齐该行"**而非纯 `INSERT OR IGNORE`：无冲突时行为不变，且能扛住分片跨增量扫描轮次落到不同批次的情况。官方 Claude v3 使用专用 `upsertClaudeEvent`，先比较来源优先级，再比较同来源完整度。不采用"跳过 `stop_reason == null`"，是因为那会新增一条静默丢弃路径——某个源一旦不写该字段就整源归零，正是下面 dsh 踩过的坑。

### ccmr 网关用量日志（补记没落盘的请求）

transcript 只记录 Claude Code 最终落盘的响应。网关还可能收到已经消耗用量的中间响应，例如客户端在一次短回复后重试，只保存最后一次结果。判断一条请求是否已计入时，以网关返回的用量和响应标识核对，避免按内容或长度推测。

ccmr ≥ 1.29.0 把每次上游尝试写进 `~/.ccmr/usage.jsonl`：条目 id、起止时间、路由名 / 上游 model_id / 上游回报名、`message_id`、会话、`outcome`、线上原样的 `usage`（含 `cache_read_input_tokens`）。只有计数、id 和时间，不含任何文本。`src/collectors/ccmrUsage.js` 读它并与 transcript 事件按 `message.id` 对账：

- transcript 已有同 `message.id` 的事件 → 不重复计；
- 没有 → 补记一条 `dedup_key = ccmr-gateway:<message.id>:<条目id>` 的事件。模型取上游回报名，会话取网关从 `metadata.user_id` 读到的 Claude Code 会话（当前版是 JSON 里的 `session_id`，旧版是 `_session_<uuid>`），没有会话归入占省会话 `ccmr-gateway`，项目为空；
- 没拿到 `usage` 的尝试（被上游拒绝、连不上）无从计费，不计；`usage` 全 0 同理。

距 `ts_end` 不足 10 秒（`SETTLE_MS`）的条目先不结算——Claude Code 在流结束后几十毫秒内写 transcript，等一等再看"落盘与否"。游标停在它之前，扫描器按结算时刻定时再读：文件此后可能不再变化，只靠文件监听会永远等不到。更迟的落盘由 `store.reclaimCcmrGatewayEvents` 处理——transcript 采集器每入库一条 ccmr 事件，就撤掉同 `message.id` 且比它早入库的补记，总量不变。

日志是单文件根，不走目录枚举：按字节游标增量读，首行指纹存进游标状态。网关轮转日志（超过 64 MB 改名为 `usage.1.jsonl`）后首行必变，于是从头重读，已入库的条目按 id 幂等。坏行、未知版本、非 UUID 条目 id 跳过且不计解析错误；日志被删只清游标行，历史补记保留。

### Codex（坑最多）
Codex 同时读取 `.jsonl`、`.jsonl.zst` 与 `.jsonl.zstd`。压缩日志按完整快照解压重扫，不能以压缩字节数作为 JSONL 游标；三种扩展及 `sessions`/`archived_sessions` 中同 stem 副本共用 session 与事件/工具调用去重键。多帧优先由系统 `zstd` 完整解压，单帧可回落 Node 内置解压；Node 22.13 等无内置 zstd 的运行时需可用的 `zstd` CLI。

`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`：
- 单次用量取 `token_count.info.last_token_usage`；`total_token_usage` 是**累计值**，只用来认"这条见没见过"
  （Codex 保证 total = 上一条 total + last）。规则在 `src/codexUsage.js`：
  - 累计值没动 = 重复通知（配额刷新、压缩后的上下文回报），不产生用量
  - 会话隔几小时恢复后累计值从零重来，那一条是真实请求；全新会话的第一条同理（累计值 = 本次用量）
  - 同一文件里可能交错着几条累计流（主代理 + 内嵌审查代理），行上没有流标识，按 `total - last`
    对上哪条流的上一个累计值来认；对相邻行直接差分会把另一条流的整个累计差当成一次请求
  - 早期 rollout 没有 `last_token_usage`，才退回"对上一条累计值差分、首条只建基线"
- **子代理 / 分叉 / 审查代理的文件开头是父会话历史的重放**：文件创建那一刻整段写入，每行盖的是
  落盘时刻而非原始时刻，内容是父文件里已经计过的请求（token_count、工具调用、配额快照都有）。
  1.8.0 及以前把它们逐条差分计入——本机 698 个 rollout 里多算 11.3 亿（+23%），子代理用得越多越离谱。
  - 识别靠时间特征，不靠 `forked_from_id`（只有 `parent_thread_id` 的子代理文件同样重放）：
    从首行 `session_meta` 起，相邻用量行间隔 < 500ms 的连续段。实测段内最大间隔 53ms，
    真实请求离会话创建最少 2135ms。首个明显间隔之后窗口永久关闭；判不准一律当真实请求
  - 重放行照常推进累计值（之后的真实请求要接着它认），但不入事件、不入工具调用、不更新配额
    （配额快照是父会话当年的值，却带着最新的时间戳）
- **上下文压缩是一次真实请求**：用量只写在 `token_usage_record` 里（CLI 0.151 起），后面紧跟一行
  `compacted`；随后的 token_count 累计值不动，`last` 回报的是压缩后的上下文大小。按
  `codex:resp:<response_id>` 去重（全局唯一，重放与副本自动幂等）。其余 `token_usage_record`
  与 token_count 说的是同一次请求，不另计
- 普通事件键含文件内序号。v6 到 v8 逐请求核对旧分项并修正缓存写入口径，v7 到 v8 补响应摘要。两种迁移均保留旧日志缺失的历史。普通日志原地重写、截短或
  在新路径找到同名历史时，按同一 rollout 的会话、时间与用量核对，避免短副本冲掉尾部或复用序号。
  需要重建旧计量规则的场景仍在采集事务内调用 `dropStaleCodexRows`，已采集的同名副本受保护。
- 模型名版本漂移：新格式在 `thread_settings_applied.thread_settings.model`，旧格式在 `turn_context.payload.model`；续写文件两者皆无 → 按 `session_meta.parent_thread_id` 继承链回填（dedup 只防重插不更新旧行，需显式 UPDATE）
- `rate_limits` 为账号级配额快照，只保留全局最新（按 ts，与扫描顺序无关）。解析在 `src/codexQuota.js`：
  - **primary / secondary 是位置不是含义**，按 `window_minutes` 认窗口：plus 为 primary=300（5 小时）、
    secondary=10080（周）；pro / prolite 只有 primary=10080。同一套餐也在两种形态间切换过
  - 同一条流里混着非主额度的快照：`limit_id=codex_bengalfox`（GPT-5.3-Codex-Spark 的独立额度）、
    窗口全空的 `premium`。只收 `limit_id` 为 `codex` 或缺失（旧版）的快照，没有窗口的不入库
  - 升级前存的旧形态（只取了 primary 的平铺字段）由 `codexQuotaView` 在输出时转成窗口列表，
    不为单条"最新值"全量重扫 rollout
- 工具调用在 `response_item` 且 `payload.type=function_call`（name/call_id）
- `codex-auto-review` 是 Codex Desktop 内置自动审查子代理的模型槽位，真实用量

### ZCode
`~/.zcode/cli/db/db.sqlite`（WAL，可只读并发）：`model_usage` 表逐请求明细（rowid 水位增量；实测 computed_total=input+output 推得 input 含 cached）；`tool_usage` 表逐工具调用；`session.directory` 取项目名。**WAL 写入不改变主文件 mtime**——mtime 跳过判断对 sqlite 源无效，须每轮执行水位查询（微秒级）。

### dsh
`~/.dsh/sessions/**/session*.jsonl.zstd`（zstd 压缩，快照式：mtime 变化整体重解析 + dedup）。模型优先取记录自带的 `data.message.source.model`，回落顺序解析 `request/header.config.model`；cwd 在 `session` 记录。口径：input 不含缓存，reasoning 已含在 output 内，`total = input + cacheRead + cacheWrite + output`（v3 自带 `totalTokens`，实测 548/548 恒等）。

**两种记录结构并存，必须都认：**

| | 旧 `session.jsonl.zstd` | v3 `session.v3.jsonl.zstd` |
|---|---|---|
| 记录类型 | `assistant/chunk` + `chunk.type=='usage'` | `assistant/message` |
| usage 路径 | `data.chunk.usage` | `data.usage` |
| 字段名 | `inputTokens` / `cacheReadTokens` 等 | 不变 |

2026-08-14 dsh 切到 v3，采集器当时只认旧结构，于是**打开文件、一条也匹配不上、返回 0 且不抛错**，整源静默归零一个月（全库停在 165 条，而那之后单日就有 548 次请求 / 5,960 万 tokens）。文件发现一直是按 `.zstd` 通配的，所以表面上"扫到了文件"——没有任何一层会为"解析出 0 条"报警，这是它能瞒一个月的原因。

会话键用父目录名。同一次请求在旧文件里可能同时写 `assistant/chunk` 和 `assistant/message`，迁移期 v3 文件还会保存同一次请求的副本，seq 与时间戳不保证相同。**按会话 + `data.turn` + `data.step` + 输入侧用量去重**（`dsh:request:${fileId}:${turn}:${step}:${input}:${cacheRead}:${cacheWrite}`），新旧快照都读取，独有的请求都保留。缺少有效 turn/step 时回落旧行键，不靠相同时间或用量猜测合并。

键里带输入侧用量是为了让它只取决于记录自身：同一请求的各份副本输入必然相同（流式只会让输出增长，两个数据集共 2.1 万次请求的所有副本逐项一致），输入不同就是两次请求（如某一步失败后重试）。若改成"扫到冲突再区分"，两份快照的先后顺序不同就会得出不同的键。

采集器 v4 强制重扫已有文件，并在同一文件事务中把实际读到的旧键替换为请求键，修正历史重复计数。只删除能由原始记录确认的旧行；源文件已经丢失或无法解压的旧用量暂时保留，不能自动保证这部分历史已去重。

v5 与 Codex v8 核对本地包装请求。仅在来源明确为 `local-codex`、响应 ID 摘要相同、
设备已知且一致、输入输出及缓存等分项一致、两侧各有一条可匹配的记录时，只统计原生记录。
匹配的 DSH 规范化行保存到本地 `dsh_codex_pairs`，供原生记录重建时恢复。
同一轮同一输入出现不同的有效响应 ID 时分别记账。同一响应后续补齐输出时更新旧行。
单侧、缺 ID 或证据冲突的记录不做跨工具合并，`doctor` 提示可能重叠。真实上游是否提供可核对的 ID 仍需实测。

### WorkBuddy
`~/.WorkBuddy/projects/<目录>/<会话>.jsonl`（Electron 版 transcript）：`message.usage`（input 含 cache）；`providerData` 携带真实模型名（sessions 表的 model 列只是别名如 fast-model）与 traceId。
- `workbuddy.db.session_usage` 是上下文水位表（used=最近请求 input_tokens，非累计）
- `credit_json` 键 = 轮次 traceId、值 = 该轮积分消耗 → 与事件表按 trace_id 连接可**经验性标定积分费率**（纯单模型轮次无截距最小二乘，实测残差≈两位小数舍入）；混合轮次与 <3 样本不参与
- SQLite 为 WAL 写入，transcript 与水位表同秒落盘

### Grok Build
`~/.grok/sessions/<URL编码项目目录>/<会话id>/updates.jsonl`：`turn_completed.usage` 带全量明细（含 cachedRead/reasoning/modelCalls/costUsdTicks 厂商成本刻度）与 `modelUsage` 逐模型拆分；timestamp 为 Unix 秒。工具调用在 `tool_call` 事件（title/kind）。注意 `_meta.totalTokens` 是会话上下文水位而非轮次用量，勿用。

### Pi
`~/.pi/agent/sessions/<编码cwd>/<ISO时间>_<会话uuid>.jsonl`，追加式。用量在 `type=message` 的
`message.usage`（input/output/cacheRead/cacheWrite/reasoning + **逐项 USD 成本**），工具调用在
assistant 内容的 `toolCall` 块。
- **project 只能取首行 `type=session` 的 `cwd`**：目录名把 `/` 换成了 `-`（`--Users-x-Vibing-daily-test--`），
  `daily-test` 与 `daily/test` 编码后同形，无法反推。而增量扫描从字节游标往后读、读不到首行，
  所以 project 必须随 collector state 落库带过后续轮次，否则续写的事件会是 `project=null`（静默）
- 会话 id 取文件名 `_` 之后的 uuid（实测与 session 记录的 id 一致），去重键为 `pi:<会话>:<记录id>`；
  记录 id 只有 8 位十六进制，**不带会话前缀会在数万条量级上生日碰撞**
- 模型名保留厂商原样：openrouter 通路是 `deepseek/deepseek-v4-flash-0731`，与直连的 `deepseek-v4-flash`
  是不同价格的不同路由，**不做前缀剥离合并**
- 用量全 0 的记录（空调用/中断）按 `total <= 0` 跳过，与 Grok/ZCode 一致

### OpenCode
`opencode.db`（SQLite + WAL）。库位置随 XDG 走——`$XDG_DATA_HOME` 或 `~/.local/share`，
Windows 下 `%LOCALAPPDATA%`（取自其可执行体内的字符串常量），三个候选全登记、不存在的跳过。
- 一条 assistant `message` = 一次 API 调用，用量在 `data` 列 JSON 的 `tokens`
  （实测 session 表的 `tokens_*` 聚合列恰等于各 message 之和，故 message 级不重不漏）；
  user 消息没有 `tokens`，须跳过而不是记成 0 用量事件
- 工具调用在 `part` 表 `data.type='tool'`（`tool` 为名、`callID` 去重）
- **message 按 `time_updated` 水位增量，不能按 rowid**：assistant 消息是"先插后改"——开始生成
  就插入一行（`tokens` 全 0），生成结束才原地 `UPDATE` 写入用量并刷新 `time_updated`（实测
  1.18.31，每条消息恰一个 `step-finish`，用量只写这一次）。服务监听 `-wal`，生成过程中的写入
  本身就会触发扫描，扫描几乎总落在"已插入、未完成"的窗口里：0 用量被跳过、rowid 水位却越过了它，
  完成后的更新再也读不到。1.4.2 及以前因此漏掉约八成 OpenCode 消息。按 `time_updated` 增量也
  顺带免疫了下面的 rowid 复用问题。水位每轮回看 60 秒：同库可能有多个写入方（并行子 agent、
  多开），时间戳较小的行可能晚提交
- **part 仍按 rowid 水位**：工具块插入时已带 `tool` 名，后续更新不影响采集。但 `part` 随
  `message` `ON DELETE CASCADE`，session 还带 `revert` 列——删掉最大 rowid 后 SQLite 会把该号
  让给下一条插入。OpenCode v3、ZCode v3 和 Hermes v2 在只读事务中同时检查行号上界和旧边界记录的
  身份摘要。边界消失、被替换或表缩短时从头重读。OpenCode 与 Hermes 的时间水位回看 60 秒，
  上次锚点消失时补读更早的记录。锚点保持不变且在回看窗口外的历史改动仍可能漏掉。
- ZCode 与 Hermes 的工具调用键在原编号之外加入会话、时间和工具名的摘要。读到可核对的记录时
  才升级旧键。ZCode 使用物理 rowid，恢复快照时若重排 rowid，同一次调用可能再次计数。
  同毫秒同名调用可能真实发生多次，不能只按时间与工具名清理旧记录。

### Kimi Code（官方 @moonshot-ai/kimi-code，本机实测）
`~/.kimi-code/sessions/<wd 目录>/session_<uuid>/agents/<agent>/wire.jsonl`，字节游标增量。
- 逐轮用量在 `context.append_loop_event` 包着的 `step.end` 上；`usage.record` 与 step.end
  携带同一份数据，**只读 step.end，两处都读会双计**；
- usage 跨版本三种形状：camelCase（`inputOther` 已是新输入）为主，Anthropic 风格兜底，
  OpenAI 兼容形状（cached 折在 `input_tokens` 里、`input_tokens_details.cached_tokens`
  单独减出——不减会缓存双计）；
- 模型在文件头 `config.update.modelAlias`（"kimi-code/k3"→k3），随 state 存活跨增量轮次；
- 时间戳在顶层 `entry.time`（epoch 毫秒）；dedup_key = `kimi:<step uuid>`；
- 项目名读 `~/.kimi-code/workspaces.json`（wd 目录键 → name）。
本机 9 条真实事件与独立重算逐条一致。

### Qoder（本机实测：本地不报 token，只报积分）
`~/.qoder/projects/<编码目录>/<session>.jsonl`（Anthropic Messages 形状，与 Claude Code
transcript 同构；CN 版 2026-08+ 起用 ~/.qoder-cn/projects 姊妹目录）。旧版 IDE 的
`SharedClientCache/cache/db/local.db` sqlite（token_info 列）已不存在于新版安装。
- **实测（2026-09，qmodel_38max）：assistant 行 usage 四项全 0，真实消耗只在 `credits`
  字段**（`original_credits` 为折前值）。取舍与 TokenTracker 一致：有真实 token 的行才入
  事件（上游恢复上报即自动生效）；credits 不折算 token（无官方兑换率）——走独立的
  `credit_usage` 表出"积分消耗"卡；
- 同一 message.id 按 content block 拆多行（thinking 行无 usage、终结行带 usage），dedup
  复用 store 的"输出更大者补齐"语义（与 ccmr 同坑同防）；
- BYOK 模型 id 带 `qoder-custom-<uuid>/` 安装期前缀，剥离后入库（跨重装稳定）；
- cwd 在 `workspace-directories` 行（转录首部）。
本机 3 条积分记录与独立重算一致（1.30 积分）。

### Cursor（账号级 CSV 账单）
本地逐请求数据**不存在**：state.vscdb 的 bubble `tokenCount` 全 0、`cursorDiskKV` 的
agentKv blob 无用量字段。唯一权威来源是官方导出
`GET cursor.com/api/dashboard/export-usage-events-csv?strategy=tokens`：
- 凭证全取本地：ItemTable `cursorAuth/accessToken`（JWT）+ JWT `sub` 归一 userId
  （native `…|user_XXX` 取尾段；WorkOS 桥接的 `google-oauth2|…` 整体保留）→ 拼
  `WorkosCursorSessionToken` cookie。30 分钟轮询，未装/未登录静默跳过，fail-soft；
- CSV **列名按表头解析**（Cursor 多次在表头插列改序）；口径：fresh input =
  "Input (w/o Cache Write)"、cache_write = "Input (w/ Cache Write)"、cached = "Cache Read"，
  total = 四项之和（与官方 Total 列核验相等）；Cost 列不采用（全源统一本地价格表）；
- **dedup 边界**：CSV 行无稳定 id，用「日期|模型|五数值|同指纹序号」做指纹。重导出时
  被修正数值的旧行会残留（新指纹另插）——已知边界，若 Cursor 未来提供行 id 再换。
本机 546 行与 CSV 独立重算完全一致，重拉幂等。

### Doubao / Doubao Work（Chromium LevelDB，本机实测 2026-10）
`~/Library/Application Support/Doubao/<profile>/IndexedDB/chrome_doubao-chat_0.indexeddb.leveldb/`
（Doubao Work 同名目录在 `…/DoubaoWork/…`；`.indexeddb.blob/` 存外置大值）。**root 登记为 App 目录
而非 `Default`**：多账号 / 工作身份时 App 会另建 `Profile 2` 等配置档并写在那里（2026-10-28 实测——
只扫 Default 时换 profile 即静默采不到），枚举阶段按 `*.indexeddb.leveldb` / `*.indexeddb.blob` 收窄，
App 自己的日志、缓存目录不产生文件行。
采集器 `src/collectors/doubao.js` + 解码器 `src/v8leveldb.js`：
- **表格式**：.ldb 文件尾 48B footer，magic `57fb808b247547db`；数据块 = 载荷（含
  restart 数组）+ 1B type（0=raw、1=snappy 压缩）+ 4B CRC32，handle 尺寸不含 5B 尾。
  值可为 V8 structured-clone 内联（`ff 0f` 前缀）、Blink 信封（`ff 12 fe` + 12B trailer）、
  值级 snappy（`ff 11 02`，须先解压再快筛 `context_window_usage`）、外置（`ff 11 01` 无负载，
  快筛直接跳过）、.blob 文件（无版本前缀的包装值）；
- **WAL**：`00000N.log`，32768B 块、记录头 crc(4)+len(2)+type(1)，
  FULL/FIRST/MIDDLE/LAST（type 0 块尾停），跨块 batch 重组；write batch = seq(8)+count(4)+
  type(1)+key/value varint…；
- **用量口径**：一条机器人回复（receivedMessage）是一次 Agent 运行，内部多次调用模型；其
  `context_window_usage` 元组在流式分片间不变，只在阶段切换时变化（实测一条回复重写 290 次、
  9 个不同元组）。**每个不同元组 = 一次请求 = 一条事件**，input = system_prompt+messages+skills+
  tools 四项和（有 `total_tokens`/`used_tokens` 键时显式优先，`total_window_size` 容量不计）；
  output/cached/cache_write/reasoning 恒 0（上游本地不存）；model 数字 id → `doubao-model-<id>`，
  非数字走 normalizeModel（不配价）；同一回复的多条事件共用 `extra.create_time`；
- **时间/会话/项目**：ts 毫秒取 create_time_ms/create_time/createTime/
  update_time_ms/querySendTimestamp 任一（须落在 [2023-01-01, now+1d]）；session_id =
  conversation_id（fallback identity）；project = workspace/agent_workspace/shared_folder_path/
  folder/cwd 绝对路径 basename（含 `*_task_param` JSON 字符串内解析）；
- **dedup_key = `<tool>:<conversation??'-'>:<identity>:<cwu sha1 前 16 hex>`**（identity =
  message_id/local_message_id/uniqueId，缺则也用 cwu 摘要）——字节相同的重写、WAL/.ldb 双份、
  其他窗口 store 副本、scopes 撤销日志旧版全收成一条，元组变化即新请求。
- **采集器 v3 沿用 v2 的四段键**。两个源升级时各重读可用文件一次。
  v1 三段键仅记录一次回复的一个阶段，缺少 cwu 摘要。`insertDoubaoEvent` 根据本次读到的
  四段键反查旧键，核对工具、会话、时间和用量。仅在已知模型、项目、设备均无冲突时原地换键。
  两代键已并存时先核对两行，合并可确认的副本，和游标一起提交或回滚。
- **缺源保留**。豆包工作任务结束后会删记录，需靠常驻扫描从 WAL 抓取。旧版按整个工具清理时曾有
  两条回复无法补回。现在读到另一配置档不会清掉缺源历史。无法核对的旧行仍计入统计，
  `doctor` 报告残留三段键和潜在重叠。若原文件已消失，本次升级无法恢复此前丢失的记录。
- **健康表 stale 边界**：一条回复 >30 分钟时，文件持续重写而事件 ts 停在该回复的
  create_time，`max_mtime - last_event_ts > 30min` 触发 stale——与 kimi 的 error
  瞬时信号同类，属如实表象而非解析故障；下一条回复开始即自愈。
本机 C2 单元测试 + C3 端到端 fixture（合成真实格式 .ldb/.log/.blob，含 Profile 2 与 App 日志目录）
已锁格式；C4 落地以真实设备库逐条核对；v1→v2 迁移与多 profile 覆盖有 Scanner 级用例。

### Claude 官方配额（1.5.0 新增；2026-09 适配接口改版）
凭证：macOS 登录钥匙串（service `Claude Code-credentials`）/ Linux·Windows 的
`~/.claude/.credentials.json`，payload 形如 `{claudeAiOauth:{accessToken,...}}`。
端点 `GET api.anthropic.com/api/oauth/usage`（`anthropic-beta: oauth-2025-04-20`），
返回 `five_hour`/`seven_day`/`seven_day_opus` + scoped 周窗。**两种形状并存，归一化都认**：
- 旧：窗口主体 `used_percent`，scoped 在顶层 `weekly_scoped[]`（元素用 `percent`）；
- 新（2026-09 实测）：窗口主体 `utilization`，scoped 在 `limits[]` 数组
  （`kind='weekly_scoped'`，带 `percent` + `scope.model.display_name` + `is_active`，
  如 "Fable"）。
结构不认识时返回 null（接口改版≠0%），前端回落 5h 推算卡。401 = token 过期
（跑一次 claude 刷新），10 分钟轮询，快照 30 分钟内视为有效，无凭证静默跳过。
`TOKENMETER_NO_KEYCHAIN=1` 跳过钥匙串（测试环境用）。官方卡（最多 3 窗）放宽卡网格。

### ZCode / GLM Coding Plan 配额（1.7.0 新增）
凭证：`~/.zcode/v2/config.json` 里启用的 `builtin:bigmodel/zai-coding-plan` provider
自带明文 apiKey（无需解密 credentials.json）。端点 `GET {bigmodel.cn|api.z.ai}
/api/monitor/usage/quota/limit`，headers 用裸 `authorization: <key>`（无 Bearer）。
字段语义按实测：`percentage`=已用%、`usage`=窗口总额度、`currentValue`=已用、
`number`≠额度；`unit=3`=5 小时窗、`unit=6`=每周窗（重置落固定周几）。标签只贴
验证过的 `CREDIT_LIMIT:3/6`，其余组合如实显示 unit。team 版需要组织路由头，未实现
不硬造。MCP 调用配额（1000 次/期）是纯本地源：`~/.zcode/v2/logs/*.log` 里
`[usage-stats] 官方 MCP 额度响应` 行（6 小时新鲜窗，跨午夜看昨日），进 summary
JSON 的 `quota.zcode.mcp`。同一条 `zcode-plan` 快照按积分和 MCP 各自的时间戳更新。
离线或积分拉取失败时，更新的本地 MCP 日志仍可写入已有快照，积分时间保持不变。
较晚返回的旧响应也不能覆盖较新的 MCP 记录。

## 计价：DeepSeek 的峰谷价

单价表 `~/.tokenmeter/pricing.json` 记的是**峰时价**，`off_peak` 为谷时折扣系数（DeepSeek 为 0.5）。

峰时的官方定义（api-docs.deepseek.com/quick_start/pricing，2026-09-16 核对）是 **UTC 周一至周五 01:00-04:00 与 06:00-10:00**，其余一切时段按谷时价。三处反直觉，实现时都踩得到：

- 按 **UTC** 而非本地时区（按"北京时间半夜打折"去猜会大面积算错）
- **整个周末**都是谷时，哪怕落在窗口时刻上
- 两段峰时之间 **04:00-06:00 是空档**，属谷时

判定以 `PEAK_SQL` 片段落地而非 JS 函数，让分组与计价共用同一份定义；费用卡、按天堆叠图、余额对账三处聚合都带上它。`off_peak` 缺失时回落种子表——老用户的 `pricing.json` 里没有这个字段，若实现成"缺失即不打折"，这个规则对他们就是个静默空操作。

## 关键机制

- **增量三策略**：jsonl 字节游标（只推进到完整行尾，写入中的半行下次重读；UTF-8 跨块安全）/ sqlite 水位（只追加的表用 rowid，会原地更新的表用 `time_updated`）/ zst 快照重解析
- **dedup 幂等**：所有事件带全局唯一 dedup_key，重复解析 INSERT OR IGNORE
- **采集器版本号**：`SOURCES.version` 与 `files.state_json._v` 不符 → 自动全量重扫回填（用于采集逻辑升级，如新增工具调用提取）
- **版本与文件游标**。采集成功后由 `collectSource` 统一写入 `_v`。普通 JSONL 记录文件身份和 ctime，
  追加时核对已读区首尾各 2 KiB，短文件核对完整已读区。等长改写、截短或替换后重读。
  如果只改中段又同时增长，且两端采样未变，增量扫描可能无法发现。压缩日志按快照处理，
  枚举时跳过同步冲突副本，包括 `.jsonl.zst` 和 `.jsonl.zstd` 的编号副本。
- **健康自检**。按优先级依次判断解析失败 `error`、暂时不可读 `unavailable`、未找到根 `missing`、
  无用量 `empty`、文件近期在写但事件滞后 `stale` 和正常 `ok`。读取失败保留旧游标和采集版本，
  成功后清除错误。单独的健康变化只通知面板，不触发用量上报。
- **卡死防线**（2026-09 用户实报：合盖睡眠后进程还在、端口开着、CPU 为 0，面板打不开也不再采集）：
  Node 的异步文件操作与域名解析（getaddrinfo）共用 libuv 线程池，默认 4 个线程。线程全卡在
  不返回的系统调用上时，扫描读不了目录、面板读不出页面，而主循环空闲——没有任何报错。
  本地以"4 个线程各卡在一个无写入方的命名管道上"完整复现，`test/stall-guard.mjs` 用真实进程回归。
  对方机器上具体是什么占住了线程尚未取得采样，最可能是唤醒后的域名解析。三层：
  - `src/netGate.js`：所有外网请求走 `netFetch`，发请求前先解析一次，"系统调用尚未返回"的解析
    最多 2 个。名额以回调真正触发为准归还——请求超时只是不再等结果，线程并不释放
  - `src/threadpool.js`：线程池 4 → 16，须是入口的第一个 import（大小只在首次使用前读一次）。
    macOS 实测运行时设置有效；Windows 上 libuv 读不到运行时改的环境变量，那里靠另外两层
  - `src/watchdog.js`：每 30 秒做一次轻量文件操作，连续 10 次没完成，或扫描在跑却 10 次没有进展，
    即打印原因并结束进程（launchd `KeepAlive` 会拉起）。**按检查次数计不按挂钟时间计**：唤醒时
    系统时间一次跳过几小时。**必须 SIGKILL 自己**：线程池里有线程卡着时 `process.exit()` 会等它们
    结束，永远退不出去（实测）

## 已验证的对账方法

每源接入后用独立脚本（Python/独立 SQL）对原始文件重算比对，全部精确一致。Codex 的正确口径经"官方面板累计值 vs 本地差分值"交叉验证（差值为官方跨设备统计）；2026-09-28 又与 TokenTracker 1.1.2 的解析器在同一批 rollout 上逐文件比对：修正后相差 0.15%，差额精确等于对方仍计入的"重放段首条"。WorkBuddy 积分费率经最小二乘残差验证。

## Antigravity / antigravity-cli：真实 usage 优先，旧日志估算（2026-10-14）

新版 CLI 的 PLANNER_RESPONSE 已写入逐轮 `input_tokens`、`cache_read_tokens`、`output_tokens`。
输入字段不含缓存，输出已包含 thinking，本项目总量为 input + cache_read + output，思维不重复相加。
旧日志没有完整实数字段时依次使用 gen_metadata 的完整 contextTokens、完整 transcript 字符上下文；
输出与思维按字符估算。每轮完整上下文都应计入，不能拿相邻上下文增量代替请求输入。

`conversations/<uuid>.db` 的 gen_metadata 为未加密 protobuf，可解出：
`root.f1 → { f19: 模型名, f9.f10.f1: contextTokens, f20 KV{1:"last_step_index", 2:N} }`。
该 gen 行覆盖到 step N，映射下一步 PLANNER_RESPONSE。模型优先级为 metadata → 用户模型切换 → settings 默认。

常规/full/重放日志按会话与步骤键去重，ACTIVE 不抢占最终 DONE。Store 以 usage_quality 保护来源质量：
3=真实 usage，2=完整 metadata 上下文与估算输出，1=字符估算，0=旧记录尚未分类。
实数即使比旧估算小也能覆盖；估算副本和晚到 metadata 不能覆盖已有实数。

pending 按事件补正，不维护相邻轮的全局差分基线；Scanner 在 transcript 不变时仍重试 pending，
只有已有记录被修改时也发送刷新通知。采集版本 v3 触发现存历史重扫，升级前应生成一致的统计库备份。

旧版本调查中的“没有可解析 usage”和按同一估算法独立重算一致，不能证明新版真实 token 的准确性。
目前明确确认真实字段的版本为 CLI 1.3.4；旧 IDE/CLI 历史仍可能只能估算，所以 UI 保留 ≈。
合成回归和逐键对账方法见 [审计说明](ANTIGRAVITY-AUDIT-2026-10-14.md)，升级步骤见
[恢复说明](ANTIGRAVITY-RECOVERY-2026-10-14.md)。token 及 API 等值费用不等同于账号额度或账单。

## 不可统计的边界

网页版聊天（ChatGPT/豆包/DeepSeek 网页、Grok Bot 等 Electron 薄壳）：token 计数在服务端，浏览器本地零留痕（实测 IndexedDB 无 usage 字段），且无公开用量 API。除非厂商开放 API 或用户接受浏览器扩展拦截（高维护成本、随改版失效），否则不可覆盖。


## ECharts calendar + custom series 的三个坑（实踩记录，2026-09）

热力图显示截至今天的 365 个本地日。每日按当天求和，每周按周一至周日汇总，首周纳入窗口前的同周数据。
累计从最早记录算到该格日期。格子颜色与悬浮提示共用同一组值。

在"GitHub 风格正方形热力图"上连续翻车的根因，贡献者改热力图前必读：

1. **`renderItem` 返回 `roundRect` 会抛空错误**（消息为空字符串，且被 ECharts 吞掉，
   图表整片空白、无 console 线索）——此构建只支持 `rect`；
2. **calendar 同时给定 `top` 与 `bottom` 时，`cellSize` 高度被归一为 `auto`**，
   行距 = 可用高度 ÷ 行数。容器高度必须精确等于 `top + 7×cell + bottom`，
   多 1px 都会被摊进行距导致栅格不对称（同理 `left`+`right` 会拉宽格子）；
3. **custom series 元素的鼠标命中检测不可靠**：`dispatchAction showTip` 正常但真实
   mousemove 不触发。解决：容器监听 mousemove + `convertFromPixel` 反查日期 +
   半格命中校验的自管理 tooltip（见 `bindHeatTooltip`）；
4. **line series 渲染不确定**（同配置时有时无，bar 的生长动画同样会挂起不落帧）——
   逐日密度曲线最终改为**纯 Canvas 手绘**（贝塞尔平滑 + 渐变填充 + 自管理悬停），
   行为完全确定。前端图表遇到玄学空白时优先考虑自绘。

相关回归防护：`test/run.mjs` 的静态断言层（safe() 调用的函数必须存在、DOM id 一致性）
与端到端冒烟层（fixtures 黄金数字、幂等、API 结构）。历史事故：误删 renderLive 导致
整页空白、roundRect 导致热力图消失——均已由测试覆盖。


## 告警规则

`src/alerts.js` 管理 DATA_DIR 下的 `alerts.json`（version 1），缺失使用默认规则，
损坏时回落并返回不含路径的 `config_error`。`evaluateAlerts(summary, config)` 是纯函数，
Codex 取窗口最大已用比例，余额按 id/provider 分键，Claude 5h 只看 active 窗口。
高于型含边界，低于型不含边界；严重项优先。多个同指标规则的 key 加规则 id 以避免互相覆盖。

`buildSummary` 附加 `alerts.items/config_error/rules`；网页和 Swift 不再各自定义告警阈值。
网页使用生效 rules 给 Codex 条着色，横幅和菜单通知直接消费 items。
`GET /api/alerts/config` 返回当前与默认配置；`PUT` 校验完整配置、临时文件写入后 rename，
成功推一次现有 SSE update。沿用 Host 防护，额外检查 Origin、JSON 类型及 64 KiB 请求体上限。
Swift 容忍缺失/损坏 alerts 和坏单项，保留同 key 级别上升通知、消失重置语义。

## 模型测速

不主动发请求，耗时全部从日志推出，存在 `events.duration_ms`（只增不减的 `Store.noteDuration`，
NULL 表示该源推不出请求起点）。`/api/speed?days&device` 由 `speed.js` 的 `modelSpeed()` 汇总：
每个模型给请求数、输出速度（output_tokens ÷ 耗时）与耗时的中位数和 P90。输出不足 20 tokens 的请求
只计耗时、不计速度；耗时超出 (0, 15 分钟] 的样本丢弃。

- **Claude Code / ccmr（实测）**：较新的 Claude Code 在每次请求前写一行 `type=api-request`（`id` + 发出时刻），
  回复的每个 content block 带 `requestRef` 指回它。耗时 = block 落盘时刻 − 请求发出时刻，按块取最大（末块）。
  api-request 行带完整请求参数，只在行首 1 KiB 内正则取 `id`/`timestamp`，不整行 JSON.parse。
  请求与回复可能被切进两次增量扫描，未配对的请求经 `files.state_json.reqs` 随游标持久化；
  收尾时只留离文件最新一行不到 15 分钟的请求（更早的已不可能配对），再以 200 条封顶。
  老版本日志没有 api-request / requestRef，这些请求没有耗时。
- **Codex（近似）**：rollout 只记响应完成（`token_count`），不记请求发出。起点取最近一个触发事件：
  `task_started`、`user_message`、`function_call_output`、`custom_tool_call_output`，或上一次 `token_count`
  （模型连续多步时下一请求紧接着发出）。起点会落在工具回填之后、请求真正发出之前，耗时偏大、速度偏低，
  网页标「≈」。压缩调用与开头重放段不记耗时。

采集器版本 claude-code/ccmr v4、codex v6 用于让存量日志重扫回填耗时（一次性成本，dedup 幂等）。
