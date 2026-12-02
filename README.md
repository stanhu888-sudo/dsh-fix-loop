# dsh-fix-loop

DeepSeek Harness (DSH) 插件。它不注册额外工具，也不修改 system prompt，只挂在 DSH 的 `tools/result`、`agent/pre-step` 和 `session/event` 钩子上，在同一个会话的轮间处理失败的验证命令。

平时问答、读代码或写新功能时插件不会介入。只有当 Agent 通过 DSH 原生 `pwsh` 或 `bash` 运行验证命令并失败时，它才会在下一轮模型请求前做两件事：

1. **补齐缺失上下文**：基于报错输出、调用链和本地检查脚本静态定位相关文件，回放当前会话里的 `read` / `write` / `edit` 记录并与磁盘内容比对，跳过已经在上下文中且未变化的文件。对新注入的可编辑源码同步发出 DSH `fs/observed` 事件，让 Agent 可以直接调用 `edit`。
2. **改后自动复测**：当 Agent 在激活状态下完成一批文件修改，插件会在下一步开始前通过原 DSH shell 工具重跑同一条验证命令（沿用原 shell、工作目录、执行选项和沙箱模式）。通过则附上结果回执并结束当前闭环；仍失败则只返回剩余报错和新增涉事文件；若一轮修改后失败数没有下降，会再做一次 2-hop 导入和符号声明展开。

## 边界与限制

- **仅跟踪单个独立检查命令**：支持常见测试、类型检查、lint 和本地检查脚本（如 `node --test`、`pnpm test`、`pytest`、`node check.js`），会自动剥离纯输出裁剪/格式化后缀（`Select-Object -First/-Last N`、`Out-String`、`head`、`tail`）后再复跑。包含 `&&`、`;`、`cd`、重定向或其他管道的组合命令会原样留给 Agent 自己处理。
- **锁定当前目标**：激活期间只认同一条目标检查（命令、工作目录、shell、执行选项和沙箱设置一致，且明确以退出码 `0` 无失败标记结束）才会关闭闭环；其他检查的结果不会覆盖或提前结束当前目标。同一批次中如果验证通过后又有新的编辑，会在下一步重新验证。
- **复测异常不静默吞掉**：遇到超时、任务转为后台（`promoted`）、执行器报错或工作目录漂移时，会明确交回未完成回执，由 Agent 在 DSH 中确认结果。
- **不碰测试与越界路径**：只定位工作区物理路径内的文件，不将测试文件标为可编辑目标；检测到明确的缺命令、缺依赖、权限或外部服务错误时会直接提示并退出闭环；用户明确要求只读检查、达到复测次数上限或本轮对话结束（`turn/end`）时自动复位。

## 安装

环境要求：Node `>= 20.12.0`，DSH `>= 0.2.2-rc.5`，无运行时第三方依赖。

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-fix-loop
```

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用轮间修复闭环 |
| `checkTimeoutMs` | `60000` | 单次自动复测超时时间（ms，下限 5000） |
| `maxAutoVerifyCycles` | `5` | 单轮用户请求内连续自动复测的次数上限（范围 1..10） |

---

## 本地验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
pnpm run verify:package
```

`bench/ab/` 下包含与无插件基线（`bare`）对照的评测脚本，支持通过固定前序会话与工作区快照（`preTurns`）控制切换前上下文，具体用法见 [bench/ab/run-ab.mjs](bench/ab/run-ab.mjs)。
