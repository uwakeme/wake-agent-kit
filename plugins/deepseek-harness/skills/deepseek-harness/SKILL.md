---
name: deepseek-harness
description: 操作本机 DeepSeek Harness（dsh）时使用：后台派发一次性任务、查询与续跑会话、查看 profile 组合配置、管理 dsh 插件、启停 dsh Web UI。触发：用户提到 dsh、DeepSeek Harness、headless 跑任务、查 dsh 会话、dsh Web UI、dsh 插件。不要在以下情况使用：普通的读写代码与本地命令（MCode 自己的工具更合适）、只想调用模型而不需要 dsh 运行时。
---

# DeepSeek Harness 操作

## 什么时候跑诊断

在进行 run / web / plugin / config 操作前跑一次 `dsh_doctor`（同一轮对话里环境没变就不必反复跑）：确认 dsh 路径、版本、能力（`--json` / `--session-id` 在不在）与状态目录可写性。它的 `warnings` 会说明当前 dsh 与已验证版本（0.3.0-rc.2）的差异、是否有插件被跳过，以及 headless profile 里是否有带 `failOnStartupError` 的 MCP 客户端。

只是查会话列表/详情（`dsh_sessions_list` / `dsh_session_get`）或轮询已有 run 的进度（`dsh_run_status` / `dsh_run_events` / `dsh_run_result`）时，不用先跑 `dsh_doctor`。

## 派发任务（标准流程）

1. `dsh_run_start`：传 `task` 与工作目录 `cwd`，立刻拿到 `runId`。泵进程独立于 MCP 服务存活，MCode 或 MCP 重启不会打断它。可选 `timeoutMs` 也由泵进程执行，不会随 MCP 重启失效。若返回带 `warning` 与 `detached: "fallback"`，说明 PowerShell 启动器不可用、已回退到直接启动，宿主树杀 MCP 服务时可能连带终止该 run。
2. `dsh_run_status`：轮询看进度（状态、步数、工具调用数、stderr 摘要），长任务间隔几秒到十几秒轮询即可，别密集刷。
3. `dsh_run_events`：需要细节时按 `types` 取事件（如只看 `tool_call` / `tool_result`），用 `fromSeq` 翻页。
4. `dsh_run_result`：拿最终答案。任务没结束时它只返回状态与提示，别反复调。
5. 需要中止：`dsh_run_cancel`（会杀整棵进程树）。若记录里的 PID 已被其他进程复用，返回值带 `stale: true`、状态记为 `failed`，不会误杀无关进程。

工具失败时返回 `isError: true`，文本与 `structuredContent` 里都是 `{error:{code,message,hint}}`。

## 什么时候该用 dsh

- 需要 dsh 自己的模型、工具集或已有会话上下文时。
- 只是读文件、改代码、跑命令时，用 MCode 自己的工具，不要绕 dsh。

## 续跑会话的硬约束

续跑前先 `dsh_session_get` 看 `resumeBlockers`：

- 会话记录了 agent preset（如 `standard`）→ headless 接管不了，换成新会话。
- 会话是 subagent 会话 → 不能直接驱动。
- 会话记录的工作目录与本次 `cwd` 不一致，或该目录在磁盘上已不存在 → 续跑会被拒绝。

## 权限与成本

- 插件不注入任何权限预设：不传 `permissionMode` / `approvalPolicy` / `addDir` 时，权限完全由 dsh 自身配置决定。
- 如果 dsh 当前是 `danger-full-access` + `never`，run 会直接改文件、跑命令，MCode 侧不会逐次确认。首次跑任务前可用 `dsh_doctor` 或直接看 `dsh_sessions_list` 里近期会话的 `permissions` 确认。
- 每次 run 都会消耗 dsh 配置的模型额度。`--add-dir` 在默认 profile 下会被拒绝（需要 profile 放行）。
- `dsh_plugin_manage` 的 `add` / `remove` 会修改 profile 目录并执行第三方包的安装脚本（相当于在本机跑陌生代码）：**调用前必须先征得用户明确同意，确认包名与来源**。`allow-version` 必须显式传 `acceptRisk: true`。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| `DSH_NOT_FOUND` | 装桌面版（或让 `dsh` 在 PATH 上），或设 `DSH_OPERATOR_CLI` 指向 dsh 可执行文件 |
| `CAPABILITY_MISSING` | dsh 版本太老，缺 `--json` 或 `--session-id` |
| `SESSION_NOT_RESUMABLE` | 看 `resumeBlockers`，多半是 agent preset 或 cwd 不一致 |
| `SESSION_BUSY` | 同一会话已有活跃 run，先看 `dsh_run_list` |
| `WORKSPACE_NOT_FOUND` | 目录不存在、不是目录，或续跑会话原来的目录已被删 |
| run 一直 `running` 但没事件 | dsh 在启动阶段卡住（常见于 profile 里的 MCP 客户端），看 `dsh_run_status` 的 `tail.stderr` 与 `tail.pumpErrors` |
| run 状态变成 `cancelled` 且 `timedOut: true` | 是 `timeoutMs` 到期被泵进程终止，不是手动取消 |
| run 状态 `failed` 且 `stale: true` | `dsh_run_cancel` 发现记录里的 PID 已被其他进程复用，已按过期记录归档，不会误杀无关进程 |
| 启动结果带 `detached: "fallback"` 与 `warning` | PowerShell 启动器不可用，树杀保护降级；尽量平稳停止 MCP 服务或恢复 PowerShell |
| `TASK_TOO_LONG` | 缩短任务文本（exe 直连 argv 上限约 16 KB） |
| `WEB_START_FAILED` | 看返回 `hint` 里的日志路径（stdout/stderr 在同一个 `.log` 里），端口可能已被占用 |

## dsh 升级后

在插件目录运行 `node scripts/selfcheck.mjs`：它会做协议握手、列出全部注册工具并调一次 `dsh_doctor`（工具数以 `lib/tools.js` 实际注册数为准）。失败时先核对 `dsh --version` 与 `dsh --profile headless --help` 里 `--json` / `--session-id` 等参数是否仍存在；`--version` 与 `0.3.0-rc.2` 不一致时 `dsh_doctor` 会在 `warnings` 里提示，但不会阻断。
