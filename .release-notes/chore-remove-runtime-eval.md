# 移除 Runtime、Agent 与 Eval

## 新增功能

- 🧹 移除 Runtime、Agent 与 Eval 功能（执行配置、可复用 Agent、数据集、评估器、实验，以及工作台「效能评测」和设置中的 Eval 分区），应用更专注于会话、MCP、Skills 与团队资产。已有的 Eval 数据和历史调用记录保留在本机，由这些调用创建的会话仍可在「AgentRecall 调用」中筛选查看。
- 📊 Skill 触发统计移到 Skills 页新的「表现」视图，无需再开启 Eval：查看每个 Skill 的触发次数、已装未用的 Skill、与全库对比的 Token / 耗时 / 出错占比，以及可直接打开的最近触发会话。
- 曾手动注册到编码客户端的 `agent-recall-eval-mcp` 不再提供，请在客户端中删除该 MCP 配置。
