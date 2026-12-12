# 贡献指南

感谢关注 Token Watcher！这是一个本地多源 AI Agent 用量统计工具，最容易也最有价值的贡献方向是**接入新的数据源**。

## 添加一个新数据源

前提：该工具在本机留有含 token 用量的本地记录（transcript/数据库）。网页版应用（服务端计数的）无法接入。

0. **先做可行性判定**：逐请求用量必须以**可解析**的形式落地。找不到就不要接——一个靠猜字段写出来的
   采集器会变成"永远报 0 却在健康面板显示正常"的假数据源，比不接更有害。
   格式会随版本变化，见 `docs/ARCHITECTURE.md` 的 Antigravity 一节：早期只能估算，新版 CLI 已提供真实 usage。

1. **调研格式**：找到数据文件，确认 usage 字段位置、口径（input 是否含缓存、reasoning 是否已含在 output 内）、
   模型名字段、时间戳格式与单位。口径结论要用原始数据验证，例如逐条核对
   `total == input + cacheRead + cacheWrite + output` 是否成立
2. **写 collector**（`src/collectors/<tool>.js`），实现统一接口：

```js
export async function collectXxxFile(store, { tool, path, fileId, offset, state, version }) {
  // 返回 { newOffset, inserted, state }
  // 事件：store.insertEvent({ ts, tool, model, session_id, project,
  //   input_tokens, cached_input, cache_write, output_tokens, reasoning_tokens,
  //   total_tokens, dedup_key })
  // 工具调用：store.insertToolCall({ ts, tool, name, session_id, dedup_key })
}
```

   模型名过 `normalizeModel()`，`dedup_key` 全局唯一且重放幂等。跨次解析状态放入 `state`，
   `src/scanSources.js` 的 `collectSource` 在成功后统一写入 `_v`。SQLite 读取暂时失败时用
   `src/collectors/sqlite.js` 的 `readSqlite` 返回 `skip` 和固定错误码，保留旧游标并在下轮重试。

   如果采集器需要新的 Store 写方法，在 `src/collectorWrites.js` 登记。仅新增用量事件的写法设置
   `countEvent`，返回实际新增行数。按首个参数的 `dedup_key` 直接标记设备时设置 `tagTable`。
   委托给 `insertEvent` 的方法由内层标记实际写入的键。补测回放、重复扫描、设备归属和游标失败回滚。

3. **注册**。在 `src/config.js` 的 `SOURCES` 配置 tool、roots、kind、collector 和 version。
   文件采集器还须在 `src/scanSources.js` 的 `collectors` 表中登记对应函数。
4. **前端登记**：`web/lib/theme.js` 的 `TOOL_COLORS`/`TOOL_LABEL` 各加一项，`web/style.css` 加 badge 配色。
   配色别凭眼挑：新色要在深色底上与既有各色算 CIEDE2000（含红盲/绿盲模拟），标准是
   **加入后全集的最差配对不比现状更差**。测试里有一条断言会拦住"加了源却忘了登记配色/标签"。
   （健康列表不用管，它从 `SOURCES` 推导。）
5. **补测试**（`test/run.mjs`）：在临时 HOME 下加 fixture，断言黄金数字、dedup 幂等、project 归属、
   工具调用；增量类源再补一条"续写/删行后仍正确"的用例。判断测试是否够格的办法是把实现改坏一行，
   看它会不会变红——不会变红的测试等于没写。
6. **对账**：写独立脚本（Python 等）直接重算原始文件，与 `tokenwatcher scan` 后的库内数字精确比对，
   把结果贴进 PR。数量对不上要能解释清楚（例如全 0 用量的空调用被 `total <= 0` 跳过）

## 采集逻辑升级（已有源）

改完 collector 后把 `config.js` 里对应源的 `version` +1——版本机制会自动对存量文件全量重扫回填（dedup 保证幂等）。

### 上游换了格式：最隐蔽的一类故障

采集器**不会**因为解析不出东西而报错。上游改了记录类型或字段路径，表现是"扫描正常、退出码 0、
入库 0 条"——面板上那个源就是一条平线，看起来像"最近没用"。dsh 曾这样静默归零整整一个月
（详见 `docs/ARCHITECTURE.md` 的 dsh 段）。文件发现通常按扩展名通配，所以连"找不到文件"
都不会发生，日志里一切正常。

排查与防范：

- 怀疑时先跑一次 `SELECT tool, MAX(ts), COUNT(*) FROM events GROUP BY tool`。某个源的
  `MAX(ts)` 停在一个整齐的时间点，基本就是那天上游改了格式
- 到数据目录对比新旧文件名与 `mtime`：并存的新旧两份文件里，旧的冻结时刻就是断点
- 改完务必让**新旧两种结构各有一份 fixture**，旧格式那份是防止"修好新的、改坏旧的"
- 先区分**日志行身份**和**请求身份**：新旧格式可能重排 seq，也可能用多行表示同一次请求。
  有稳定请求标识时应跨格式共用键（如 dsh 的 session + turn + step），并测试两份快照重叠与
  各自独有的历史。只有无法确认请求身份时才按原格式保留键，避免误合并。
- 改去重键还须迁移已入库的旧行，否则全量重扫只会再加一份。迁移与游标在同一事务中完成，
  只清理能从原始记录确认的旧键；不要清空会话，无法重读的历史须保留。

### sqlite 源：先问这张表会不会原地更新

rowid 水位只对"只追加"的表成立。上游若先插入占位行、完成后再 `UPDATE` 填值（OpenCode 的
assistant 消息就是如此），扫描一旦落在两次写入之间，占位行被跳过、水位越过它，之后的更新永远
读不到——同样是退出码 0、只是少数据。服务监听 WAL 写入，恰恰最容易在"写到一半"时扫描。

- 写采集器前先在真实库里比 `time_created` 与 `time_updated`：两者不等的行就是被改过的
- 会改行的表按 `time_updated` 增量，并留回看窗口兜住多写入方的乱序提交
- fixture 要覆盖"先扫到占位行、再更新"的两轮扫描，单轮 fixture 抓不到这类问题

## 其他约定

- 零依赖原则：后端只用 Node 内置模块（`node:sqlite`/`node:http`/`node:fs`）；前端零构建（vanilla JS + ECharts UMD）
- 提交信息用中文或英文均可，说清"改了什么、为什么"即可
- 新源请注意隐私：只读、不上传、统计库不存对话内容
