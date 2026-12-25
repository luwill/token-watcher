/**
 * 采集器可暂存的写操作。countEvent 仅统计新增用量事件，覆盖旧值也可触发刷新。
 * tagTable 表示用首个参数的 dedup_key 标记设备。委托给 insertEvent 的写入
 * 由内层按实际键标记，包括 Hermes 跨日生成的键。轮询器、游标不经过采集代理。
 */
export const COLLECTOR_WRITES = {
  insertEvent:            { countEvent: true, tagTable: 'events' },
  upsertT3Cursor:         { countEvent: true },
  upsertClaudeEvent:      { countEvent: true, tagTable: 'events' },
  upsertAntigravityEvent: { countEvent: true, tagTable: 'events' },
  upsertHermesEvent:      { countEvent: true, tagTable: 'events' }, // 兼顾旧版无日期后缀的聚合行
  insertDshEvent:         { countEvent: true },
  insertDoubaoEvent:      { countEvent: true }, // 迁移时单独核对来源，冲突不得重标
  insertCcmrGatewayEvent: { countEvent: true },
  insertToolCall:         {}, // 换键与别名核对后在 insertToolCall 内按实际匹配键标记设备
  insertCredit:           { tagTable: 'credit_usage' },
  saveQuota: {},
  noteDuration: {},
  reclaimCcmrGatewayEvents: {},
  dropStaleCodexRows: {},
};
