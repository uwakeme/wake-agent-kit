# @local/workspace-pet — 工作区桌宠 / Workspace Pet

一只 OS 级桌面宠物（透明、无边框、置顶的小窗），实时反映 DSH 各工作区与会话的工作状态：

- 💤 **空闲**：所有会话都闲着 → 宠物打瞌睡
- ⚙️ **忙碌**：有会话在运行 → 宠物转齿轮干活，角标显示运行中的会话数
- ❗ **等待**：有会话等待用户输入 → 琥珀色角标（协议已支持，等待状态源后续接入）
- ✕ **出错**：有会话报错 → X 眼 + 红色角标
- **?** / **!**：还没拿到 DSH 数据 / 与 DSH 失联

单击宠物 → 展开/收起状态面板（**只显示至少有一个非 idle 会话的工作区**；
全部空闲时显示一句"大家都闲着"提示）；拖动 → 移动位置；右键 → 退出宠物（并请求宿主不再拉起）。

## 架构

```
DSH Host 插件 (index.js)                宠物进程 (pet.ps1, WPF)
├─ 订阅 api-session/* 事件               ├─ 1s 轮询 state.json
├─ workspaceController.follow 流         ├─ 4s 写 pet-alive.json 心跳
├─ workspaceRegistry / agents / 标题种子  ├─ 250ms 动画 tick
└─ 看门狗：按心跳拉起宠物进程  ──────────→ └─ bye / 90s 无心跳 → 自动退出
```

- 插件经 `ctx.subprocess.spawn` 用 `wscript.exe + run-hidden.vbs` 隐藏启动
  Windows PowerShell 5.1（`-STA -File pet.ps1`），没有控制台黑窗。
  已确认的 SubprocessSpawnSpec 契约（dsh-subprocess-local）：
  `{ argv: [exe, ...args], graceMs: <正整数>, stdio: { stdin, stdout, stderr }, cwd? }`，
  每流 stdio 模式为 `'pipe' | 'inherit' | { maxBytes, spill? }`（本插件全用 `'ignore'`，
  宠物自带日志文件）。`env` 不传：服务会自动用 scrub 过的父环境。
- 桥是**文件**而非 stdio（隐藏启动拿不到可靠管道），协议见下。文件桥在
  第二阶段换 Electron 本体时可原样复用。

## 桥协议（`%TEMP%\dsh-workspace-pet\`）

| 文件 | 方向 | 内容 |
|---|---|---|
| `state.json` | 宿主 → 宠物 | 快照；宿主每 ≤3s 重写（含心跳 `ts`），原子写（tmp+rename） |
| `pet-alive.json` | 宠物 → 宿主 | `{"pid":N,"ts":ms}`，每 4s 重写；宿主看门狗以 mtime 判活 |
| `pet-exit-requested` | 宠物 → 宿主 | 用户右键退出时创建；存在期间宿主不再拉起宠物 |
| `debug.json` | 宿主自诊断 | 服务/事件计数、首批原始数据形状（discoveries）、spawn 尝试记录 |
| `pet-error.log` | 宠物自诊断 | 宠物侧未捕获异常 |

`state.json`：

```jsonc
{
  "v": 1, "type": "state",           // 或 "bye"（宠物应立即退出）
  "ts": 1730000000000,               // 宿主写入时刻（心跳）
  "hostPid": 1234,
  "summary": { "busy": 2, "idle": 3, "error": 0, "waiting": 0, "workspaces": 2, "sessions": 5 },
  "workspaces": [{
    "id": "…", "title": "…", "path": "…",
    "sessions": [{ "id": "…", "title": "…", "status": "running|idle|error|waiting",
                   "detail": "…", "updatedAt": 1730000000000 }]
  }]
}
```

宠物判定：`ts` 龄 >20s → 失联（灰色）；>90s 或 `bye` → 退出。

## 文件

- `index.js` — Host 半：事件聚合、快照、进程看门狗。**稳定壳**，尽量不改。
- `extract.js` — 数据形状适配器（未知 API 形状 → 归一化记录）。**支持热重载**：
  改完存盘 ≤2s 生效，无需重装 bundle。对着 `debug.json` 的 `discoveries` 修字段映射。
- `pet.ps1` — 宠物本体（WPF，PS 5.1 兼容，源码纯 ASCII；文案在 `strings.*.json`，
  emoji 用码点合成）。参数：`-StateDir <dir> -Lang zh|en [-ShowPanel]`。
- `run-hidden.vbs` — 隐藏控制台启动器。
- `spawn-spec.json` — 拉起配置：`enabled`、`hidden`、`lang`、`exe`（覆盖 PowerShell 路径）、
  `forceShape`（强制某一种 spawn 参数形状，见 index.js `shapeFactories`）。
- `strings.zh.json` / `strings.en.json` — 宠物面板文案。
- `../dev/mock.ps1` — 不装插件独立试跑宠物（mock 状态循环）。
- `../dev/shot.ps1` — 截屏自检工具。

## 开发工作流

1. 只改宠物外观/动画：直接编辑 `pet.ps1`（本地目录安装是链接的），右键退出宠物，
   宿主看门狗 ~8s 内会用新代码拉起。
2. 只改数据映射：编辑 `extract.js`，2s 内热重载（index.js 每 2s 检查 mtime 并重新 import）。
3. 改 `index.js`：模块世代固定，需要重挂载——`plugin_manager set_plugin`
   `include:workspace-pet` 关→开即可（已验证会重新加载代码），或重启 DSH。
4. 独立调试宠物：`powershell -ExecutionPolicy Bypass -File ..\dev\mock.ps1`
   （或加 `-Hidden -ShowPanel`）；`..\dev\shot.ps1` 截屏自检；`..\dev\wpf-probe.ps1`
   做 WPF 环境隔离探针。
5. 本机 shell 是 Windows PowerShell 5.1 且会话沙箱可能拦截直接 `& script.ps1`，
   一律用 `powershell -NoProfile -ExecutionPolicy Bypass -File <script>` 子进程跑。

## 已确认的真实数据形状（debug.json discoveries）

- `workspaceRegistry.list()` → `{ id, record: { path, title, sessionIds[] } , …methods }`
- `agents.list()` → `{ id: <sessionId>, phase: { kind: 'running'|… }, … }`
- `sessionQuery.readTitleSnapshots()` → `{ sessionId, status, value: { title: { title: string, … } } }`
- `workspaceController.follow()` → `{ type: 'baseline', value: { items: […] } }` 及增量帧

## 已知边界

- 宠物只在 DSH 运行期间有意义；DSH 退出（bye）或失联 90s 后宠物自动退场。
- 单实例互斥（`Local\dsh-workspace-pet`），多开 DSH 也只有一只宠物。
- `waiting` 状态协议已留好，宿主侧暂未接入（审批/提问是 waterfall 事件，v1 不碰）。
