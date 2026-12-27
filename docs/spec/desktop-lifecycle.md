# 桌面启动、退出与应用更新

范围：Electron 主进程的后台启动工作和更新流程。安装命令和通道规则由 [安装指南](../../Install.md)及 [贡献指南](../../CONTRIBUTING.md)维护。

## 启动任务所有权

窗口出现不代表后台索引、工具服务和更新检查全部完成。可延后的启动工作通过调度器持有计时器，并在退出开始后拒绝触发任务。

[StartupTaskScheduler](../../apps/main-2.0/src/main/startup-tasks.ts)提供：

| 接口 | 语义 |
| --- | --- |
| schedule(delayMs, task) | 延时调度，保存 timer 以便取消 |
| whenSettled(promise, task) | 当前实现是在 promise resolve 后运行，并再次检查退出状态 |
| cancelAll() | 清理尚未触发的 timer；不终止已经运行的任务 |

方法名 whenSettled 不表示 reject 后也会运行任务；不能仅凭名称推断 finally 语义。已启动任务的停止仍由其服务负责。调度器本身也不替业务任务吞掉和展示所有异常。

## 退出顺序约束

退出先阻止新任务、取消未触发的计时器并注销全局快捷键。主窗口关闭后再释放 IPC 处理程序、统计线程和数据库，避免页面的延迟请求访问已经关闭的服务。automation 服务需要停止本机 MCP bridge，窗口归属的团队预览需要失效。

renderer 卸载不能代替 main-process 清理；反过来，离开一个页面也不应无条件终止产品明确允许后台运行的任务。

本地会话索引线程和本地 SQLite 数据库由下述独立后台协调访问。重复刷新仍由索引协调器合并；线程完成数据库写入并关闭本轮连接后返回最终结果，桌面收到结果后发布完成状态。线程崩溃使当前请求失败，下次刷新可重建线程。桌面退出关闭自己的数据库连接并释放租约，不再启动索引后的远端任务。后台自身关闭时先等待活动请求，再终止索引线程并关闭数据库连接。

<a id="v2-常驻搜索后台"></a>

## 常驻搜索后台

CLI 和 Gateway MCP 可在 Dock「退出」或 ⌘Q 完全结束 Electron 后搜索与读取本机会话。它们以 Node 模式启动 [session-backend-entry](../../apps/main-2.0/src/main/session-backend-entry.ts)，不会启动桌面、模型或自动化服务。范围及操作见 [CLI 指南](../v2/cli.md#无窗口本机会话检索)。首版不注册开机或登录自启项；可以通过桌面、检索或 backend start 启动。

[客户端](../../apps/main-2.0/bin/session-backend-client.cjs)冷启动后台时优先使用 Electron 内置的 Node.js（`ELECTRON_RUN_AS_NODE`），先用它创建内存 FTS5 trigram 表确认可用。npm 安装的 Electron 尚未下载、下载不完整或缺少系统库时，改用启动器或当前进程的 Node.js。选择过程不会触发 Electron 下载。后台占用 Electron 可执行文件，更新和卸载须先停止后台。

后台在实际数据库连接上创建并删除临时 FTS5 trigram 表，在迁移前验证搜索能力，已有索引也执行检查。缺少模块或分词器时后台通过启动时的临时 IPC 通道返回实际 Node.js 路径和版本后退出，桌面启动弹窗和 CLI 提示切换 Node.js 构建。后台无法在数据目录创建 owner 锁时，经同一通道返回目录、系统错误码和运行程序路径，不与“已被其他后台占用”混淆。其他错误保留原诊断路径。详见[安装指南](../../Install.md)。

后台沿用应用 userData（`<appData>/agent-recall-v2`）、本地 SQLite（WAL + FTS5）和本地增量索引。启动后持续运行，直到手动停止、更新、卸载、进程终止或系统关闭。桌面未连接时每十分钟刷新本地索引，桌面连接时使用原桌面刷新周期。搜索与读取前默认立即补齐，[刷新较慢时搜索可先返回现有结果](knowledge-search.md#索引更新较慢时的本机搜索)，MCP 读取可[复用最近一次本机搜索](knowledge-search.md#复用最近一次本机搜索)。周期任务不与活动请求或索引重叠，关闭前等待已启动的扫描结束，不在退出后重新排队。桌面每三十秒续租，租约九十秒过期。正常退出仅释放自己的租约。后台丢失后重连若数据库连接改变，桌面提示重启。

[Host](../../apps/main-2.0/src/main/session-backend-host.ts)在数据库创建前获取 owner 锁，并持有到清理完成。客户端使用另一个启动锁合并冷启动。`session-backend.json` 原子发布协议版本、PID、回环端口、随机 token、安装路径和应用版本；POSIX 权限为 0600。只接受认证 POST，输入最多 32 KiB，完整输出最多 1 MiB。设置损坏、认证失败或业务失败不会被解释为后台不存在并另起一个实例。

终端 backend start 显式启动或复用后台，底层复用 status 请求；status/stop 不会冷启动后台。状态、搜索、读取、刷新、桌面 attach/release 和停止分别对应 `/session/{status,search,get,refresh,attach,release,stop}`；Skill 与资源的只读操作为 `/session/{list-skills,get-skill,search-resources,get-resource}`。attach 返回的连接串仅供桌面内部使用，公开状态不包含凭据。停止命令在桌面持有租约或请求/索引进行中时返回冲突；成功必须等待旧 PID 退出及发现文件清理，不能只收到确认就报告关闭完成。

升级或卸载先等待桌面退出，再持有启动锁停止后台并等待关闭；后台忙时中止操作。持锁期间禁止另一个客户端冷启动。旧桌面没有租约机制，检测到仍运行时拒绝后台启动；不同版本或安装路径拒绝执行搜索、读取和 attach，但允许状态与停止命令。同一安装路径和版本在后台启动后重新构建时，会冷启动的请求先停止旧后台再启动新后台；旧后台仍有租约或索引进行中时在启动时限内重试，超时则报错。外部数据库不由后台停止。进程所有权取舍见 [ADR 0012](../adr/0012-on-demand-session-backend.md)。

验证：[Host 生命周期测试](../../apps/main-2.0/src/main/session-backend-host.test.ts)、[客户端并发/维护测试](../../apps/main-2.0/scripts/session-backend-client.test.mjs)、[桌面租约测试](../../apps/main-2.0/src/main/session-backend-client.test.ts)、[真实 Node/SQLite 隔离验收](../../apps/main-2.0/scripts/session-backend-smoke.mjs)。

### 存储整理

升级后，[Host](../../apps/main-2.0/src/main/session-backend-host.ts)每 30 秒检查一次是否空闲。没有请求和索引时，在索引线程中按每步约 0.5 秒压缩旧的工具内容；有请求到达即暂停，桌面是否连接不影响这一步。归还磁盘空间需要重写整个文件，期间其他连接不能写入，因此只在没有桌面租约时执行一次。此时搜索的索引刷新和桌面 attach 等待其完成，停止请求返回冲突。Windows 不能截断仍被其他连接内存映射的文件，因此后台自身的常驻连接在此期间停用内存映射。完成后核对文件大小，没有缩小按出错处理；旧版本已标记完成但文件仍明显大于数据量时，会重新执行这一步。

可用磁盘空间少于数据量的 2.2 倍或整理出错时写入后台日志，本次运行不再重试，下次启动后台时继续。整理未完成不影响搜索、阅读和索引。

## 更新对象

[AppUpdateStatus](../../apps/main-2.0/src/core/app-update-types.ts)包含 currentVersion、developmentBuild、checkedAt、fromCache、updateAvailable、manifest 和 error。缓存结果与刚刚联网检查不同；error 非空不能解释为已经确认没有更新。

Manifest 包含版本、tag、发布时间、发布链接、说明和包下载/校验信息；完整格式由解析器校验。更新只读取仓库 `Latest` Release 的清单。

## 检查和安装

[AppUpdateService](../../apps/main-2.0/src/main/services/app-update-service.ts)区分开发模式与发布运行环境：开发环境不提供安装更新。普通检查遵守自动检查设置和缓存；强制检查有明确入口。

安装启动返回 `{ started, version }`，不是最终完成结果。重复安装请求复用活动安装状态，不启动多个竞争安装任务。流程先 stageInstaller，再启动独立安装器，然后请求旧应用退出。

| 进度阶段 | 含义 |
| --- | --- |
| checking | 获取和校验更新信息 |
| downloading / verifying | 下载并验证包 |
| staging / validating | 准备候选安装并验证 |
| restarting | 安装切换/重新启动流程正在进行 |
| completed | 安装流程报告完成 |
| error | 保留失败原因和恢复路径 |

这些阶段来自类型契约，不表示每次调用一定发出所有阶段事件。新进程能启动、窗口已出现和用户数据可正常读取仍需相应运行证据。

终端安装器订阅相同的进度事件，显示下载字节数、速度、校验、备份、依赖安装和运行时准备阶段；下载输出限频，等待期间每五秒输出当前阶段及累计时间。阶段提示不代表该阶段已完成。

安装包请求等待响应和读取响应体分别计时：默认连接等待及连续无数据上限均为三十秒，最多尝试三次。中断后的请求携带已写入字节的 Range；仅接受匹配偏移的 Content-Range，服务器返回完整响应时清空旧内容重新下载。成功必须通过完整 SHA-256 校验；校验失败、无效范围和永久 HTTP 错误不会被重试掩盖。续传只限同一次更新调用，退出后不保留跨次续传缓存。

Electron 验证仅读取路径和版本文件，并执行二进制版本探测，不加载可能自动启动下载的 Electron 模块入口；Linux 上的版本探测附带 `--no-sandbox`，避免在默认 AppArmor userns 限制下误判健康运行时并触发重复修复。实际桌面启动通过 [agent-recall.cjs](../../apps/main-2.0/bin/agent-recall.cjs) 保留 Electron 沙箱，并在启动观察窗口内捕获子进程 `stderr` 与早期退出：若异常退出或被信号中止，启动器输出原因和排障入口并返回非零退出码；若子进程正常存活，启动器及时交还终端；若再次执行命令唤起已有窗口导致第二进程以 `0` 正常退出，启动器不误报。缺失运行时优先从匹配版本的旧包备份及下载缓存恢复。V2 的主下载源尝试最多等待一分钟，再尝试现有备用镜像；显式安装子进程持有超时，进度继续显示当前阶段。

## 安装与恢复边界

安装器保留 live、stage、backup 的区分。候选提升失败应保留旧包可用，候选运行时验证失败需要恢复旧包；成功安装后的重启失败与包安装失败分别处理，不能将已完成安装误报为应该重复覆盖安装。

操作的是应用包和更新缓存，不是删除用户数据库。测试不得在当前全局 Node 前缀安装/卸载真实包，必须使用临时 HOME、prefix 和合成包。

## 验收场景

Ubuntu x86_64 桌面当前为实验性支持。验收使用临时 npm prefix 安装本次构建的 `agent-recall`，按环境分别记录 `sysctl kernel.apparmor_restrict_unprivileged_userns`、桌面环境与显示后端的结果：

- **默认 AppArmor 策略（`userns=1`）**：Ubuntu 26.04.1 默认策略下 npm 安装包已实测会被沙箱拦截、无法打开窗口。本轮验收确认执行 `agent-recall --no-update-check` 时失败可见，终端输出失败原因与排障入口并返回非零退出码（保留沙箱，不全局放宽 AppArmor）。
- **已验证可用的 KDE 桌面环境（`userns=0`）**：确认首次执行 `agent-recall --no-update-check` 主窗口实际可见，隐藏窗口后再次执行同一命令可重新显示原实例且启动器不误报。

无头检索、Electron 版本探测和第二进程退出码均不作为 GUI 启动通过的证据。

| 场景 | 应观察到的结果 | 测试入口 |
| --- | --- | --- |
| 桌面启动异常退出、信号中止与正常唤起 | 异常退出/信号中止返回非零并输出排障入口；二次唤起退出 `0` 不误报，正常驻留及时交还终端 | [桌面启动器测试](../../apps/main-2.0/scripts/agent-recall-launcher.test.mjs) |
| 退出先于启动 timer | 后台服务不被再次启动 | [调度测试](../../apps/main-2.0/src/main/startup-tasks.test.ts) |
| 退出先于等待的 promise resolve | 不继续启动任务 | 同上 |
| 候选包提升失败 | 旧包仍可用 | [安装器测试](../../apps/main-2.0/scripts/apply-update.test.mjs) |
| 候选运行时验证失败 | 恢复旧包 | 同上 |
| 已安装成功但重启失败 | 区分安装完成与启动问题 | 同上 |
| Manifest/通道或校验异常 | 不将错误候选当成有效更新 | [更新客户端测试](../../apps/main-2.0/scripts/update-client.test.mjs) |

跨平台文件替换、权限、进程退出时序需要相应平台验证，Linux 单测不替代 Windows/macOS 包验收。实际耗时和流畅度要测量，启动任务延迟本身不是性能改善证明。
