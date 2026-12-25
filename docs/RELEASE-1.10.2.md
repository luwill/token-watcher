# Token Watcher 1.10.2

- 修复 T3 Code 中其他工具写入共享数据库导致 Cursor 被误判为 `stale` 的问题。健康检查使用 Cursor 已完成且声明用量完整的单模型轮次时间，保留文件更新时间、读取错误和解析错误提示。
- 兼容 OpenCode 同时保留完整旧表与新版会话、消息表，但没有 `session_part` 的布局。两套消息按 ID 去重，工具调用继续从旧版 `part` 表读取。只有新版表且缺少必要表时仍会报错。

运行 `npm install -g token-watcher@1.10.2` 后重启常驻服务。正常扫描会刷新 Cursor 活动时间，无需删除统计库或重新导入历史。
