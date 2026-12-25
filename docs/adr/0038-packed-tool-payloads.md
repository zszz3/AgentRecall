# ADR 0038：工具内容压缩存储，轮次表不留副本

## 状态

已采用。补充 [ADR 0033](0033-single-engine-sqlite-storage.md) 的存储格式。

## 背景

同一份工具输出曾保存在 `session_turns.tool_text`、`trace_spans` 和 `session_raw_events` 三处。维护者本机的数据库为 3.9 GB，其中对话正文约 40 MB。体积带来两个可感知的问题：短于三个字符的查询需要扫描轮次表，会连带读取工具文本所在的页；诊断统计需要读取全部工具输出。

## 决策

- 删除 `session_turns.tool_text`。它只供团队搜索和经验卡使用，两者改为读取 `trace_spans`。
- 保留 `trace_spans` 和 `session_raw_events`，对较长内容逐行 deflate 压缩，写在原列中。
- 压缩工具记录时一并保存列表和诊断需要的有界摘要，聚合查询不解压。
- 启动迁移只改表结构。旧行在后台空闲时分批压缩，最后在桌面未连接时执行一次 `VACUUM`。

## 影响

- 维护者本机 3,842 个会话压缩后为 1.9 GB。详情、轨迹、导出事件和诊断统计与压缩前逐项一致。
- 旧版本不能打开升级后的数据库，降级需要保留升级前的数据库副本。
- 直接用 SQL 查看工具内容时需要先解压 BLOB。
- `VACUUM` 期间搜索的索引刷新和桌面连接会等待，每个数据库只发生一次。

## 考虑的替代方案

- 不保存原始事件，查看时重新解析源文件：可降到约 0.6 GB，但源文件变化、来源为 SSH、WSL、团队快照或共享数据库时无法还原，未采用。
- 查询时用 SQL 函数解压：实测诊断统计从 1.5 秒增加到 14 秒，未采用。
- 在启动迁移中完成压缩：本机约需一分半钟，慢速磁盘会超过后台 120 秒的启动时限并反复回滚，未采用。
- 用 Zstandard 代替 deflate：逐行压缩率相近，且受支持的最低 Node.js 版本不提供，未采用。

## 关联

[会话索引规格](../spec/session-indexing.md#工具内容的存储)、[桌面生命周期](../spec/desktop-lifecycle.md#存储整理)、[载荷编解码](../../apps/main-2.0/src/core/sqlite/span-payload.ts)、[存储整理](../../apps/main-2.0/src/core/sqlite/storage-compaction.ts)。
