# DeepSeek Harness（MiniMax Code 本地插件）

在本机用 MiniMax Code（MCode）操作 DeepSeek Harness（`dsh`）：后台派发一次性任务、查询与续跑会话、查看组合配置、按白名单管理插件、启停 Web UI。

- 形态：MiniMax 格式本地插件（`.minimax-plugin/plugin.json`），包含一个零依赖 stdio MCP 服务（`server.js` + `lib/`，14 个 `dsh_*` 工具）和一个 Skill（`skills/deepseek-harness/SKILL.md`）。
- 运行要求：Node ≥ 18（只用内置模块）；本机装了 DeepSeek Harness 桌面版（已验证 0.3.0-rc.2），或 `dsh` 在 PATH 上，或用 `DSH_OPERATOR_CLI` 指定 dsh 入口。

## 图标与授权

`icon.png` 取自本机 DeepSeek Harness 桌面版自带的 `resources/icon.png`（1024×1024 官方鲸鱼应用图标，自带浅色圆角底板，明暗两套主题下都能看清）。清单不声明 `darkIcon`：避免与图标池里无关的暗色图标混搭。

图标版权归 DeepSeek 所有：本地个人使用没问题；**如果把本仓库推送到公开 GitHub 仓库、对外再分发包含该图标的包**，请先确认商标/图标授权，或换成自绘图标。

## 为什么不放 `skills/`、也不登记进 `marketplace.json`

本仓库的 `.claude-plugin/marketplace.json` 只收 `./skills/<name>` 形式的 skill，并据此生成主页、README 和安装命令。本插件带 MCP 服务和运行脚本，放进 `skills/` 不登记会触发孤儿 skill 告警、导致 `npm run lint` 失败；登记进去又会被当成纯 skill 发布。所以源码放在 `plugins/deepseek-harness/`，不进主页，也不参与主页构建。根目录 `plugins/` 只放这类 MiniMax 本地插件，`skills/` 只放登记进 marketplace 的 skill，两者互不干扰。

## 开发目录与安装位置

- 仓库内源码：`plugins/deepseek-harness/`（改代码在这里改）。
- MiniMax Code 实际加载的目录：`D:/Agent/.minimax/plugins/deepseek-harness/`。

包内 `package.json` 声明了 `"type": "commonjs"`，用来覆盖仓库根的 `"type": "module"`。`server.js` 和 `lib/*.js` 是 CommonJS，删掉这个字段它们在仓库目录里会直接报错。

## 自检命令

在本目录（`plugins/deepseek-harness/`）下执行：

```powershell
npm test            # 单元测试（node:test，测试状态目录指向临时目录，不碰真实 ~/.dsh-operator）
npm run validate    # 清单、路径、包体限制、版本一致性等静态校验
npm run selfcheck   # 协议握手 + 全部注册工具清单 + 真实 dsh_doctor
```

## 同步到 MiniMax Code 本地插件目录

先 dry-run 看差异，确认后再写：

```powershell
node scripts/sync-installed.mjs --dry-run
node scripts/sync-installed.mjs
```

`test/` 只在仓库里用于开发回归，同步时会自动排除、不进已安装目录。同步只复制有差异的文件，目标目录里多出的旧文件移到回收站（不做永久删除），清完顺手删空目录；目标目录若不是本插件会直接拒绝执行。可用环境变量 `MINIMAX_PLUGINS_DIR` 指定别的插件根目录。同步后 MiniMax Code 会自动重扫本地插件；包内容变更时按 SemVer 同时更新 `.minimax-plugin/plugin.json` 和 `package.json` 的 `version`（`validate` 会检查两者一致）。

## 运行期行为与边界（v0.2.2）

- **进程解耦**：Windows 下优先用 PowerShell `Start-Process`（隐藏窗口、不重定向流）异步拉起独立 Node 包装进程，启动器退出后 PPID 链即断开——宿主对 MCP 服务执行 `taskkill /T` 不会连坐杀掉正在跑的 run；PowerShell 不可用或被策略拦住时回退到 `detached` 直接启动，并在启动结果里返回 `detached: "fallback"` 与 `warning`（树杀保护降级）。取消（`dsh_run_cancel` / `dsh_web_stop`）异步执行：先核对 PID 存活与映像名（核对不到时 fail-closed 拒绝杀），杀完复查进程确实退出后才写 `cancelled` / 注销登记；终止失败时保留原状态与登记并明确报错，绝不假报已停。记录里的 PID 已被其他进程复用时按过期记录归档（`stale: true`、状态 `failed`），不会误杀无关进程。
- **超时**：`dsh_run_start` 的 `timeoutMs` 由泵进程执行，MCP 服务重启后依然生效；到期后状态记为 `cancelled` 且 `timedOut: true`。默认不设超时。
- **不注入权限**：插件不注入任何权限预设，不传 `permissionMode` / `approvalPolicy` / `addDir` 时完全沿用 dsh 自身配置。若 dsh 当前是 `danger-full-access` + `never`，run 会直接改文件、跑命令。每次真实 run 消耗 dsh 配置的模型额度。
- **插件子命令风险**：`dsh_plugin_manage` 只暴露白名单子命令，其中 `add` / `remove` 会改 profile 目录并执行第三方安装脚本，`allow-version` 必须显式传 `acceptRisk: true`。
- **Web UI 参数**：`dsh_web_start` 可选 `cwd`（默认当前进程工作目录）；默认加 `--no-open` 不弹浏览器；支持 HTTPS 自签证书探测；日志 URL 里的 `token` 等访问令牌一律打码后再返回和落盘；shell 规格（`.cmd`）下参数含 `& | < > ^ % !` 会直接返回 `INVALID_ARGUMENT`；停止实例时子进程映像名从启动记录推导。
- **大结果截断**：单次工具返回序列化后超过 256 KiB 时只返回 `content` 文本，不再重复附 `structuredContent`。
- **运行期状态**：插件包目录视为只读，运行期状态写在 `~/.dsh-operator/`（可用 `DSH_OPERATOR_HOME` 覆盖），不自动清理。
