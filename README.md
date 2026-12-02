# dsh-fix-loop

面向 **DeepSeek Harness (DSH)** 的**零运行时依赖、零工具、单 Agent 轮间修复闭环插件**。

不拆主/子 Agent、不注册额外工具、不注入 System Prompt（**+0 静态前缀税**，首轮请求与无插件完全一致），直接附着在同一个 Agent 的连续对话与同一份 KV Cache 上，通过 DSH 官方 `tools/result`、`agent/pre-step` 和 `session/event` 钩子在 **自由 ReAct ⇄ 修复状态机** 之间无感切换。

## 工作机制

1. **常规工作零打扰**：日常问答、写文档、开发新功能时状态机保持空闲，不增加任何工具 Schema、系统提示或额外模型调用。
2. **验证失败自动 0-LLM 预装（Transition A）**：
   - 当 Agent 通过 DSH 的 `pwsh` 或 `bash` 运行独立验证命令（如 `node --test`、`pnpm test`、`pytest`、`node check.js`）并失败时，状态机激活。
   - 输出被截断或经已知的日志裁剪后缀（如 `2>&1 | Select-Object -Last 120`）处理时，插件通过原 DSH shell 在原工作目录复跑检查并提取失败断言。含切目录、多段语句或其他管道的命令，由 Agent 通过 DSH 按原命令验证。
   - 纯 0-LLM 确定性定位受牵连的实现文件、只读参考文件（如自定义检查脚本与 manifest）及失败测试上下文；如检测到明确环境/依赖/权限/外部服务错误则直接快停提示。
   - 通过 `matchSessionKnownSources` 回放当前会话已有的 `read` / `write` / `edit` 与历史预装内容并与磁盘逐字节校验，**跳过已在上下文中保持最新版本的完整文件**，避免重复发文件。
   - 对新预装的可编辑源码同步发出 DSH 官方 `fs/observed` 事件，让 Agent 在下一轮直接并行 `edit`，省去多轮串行 `read`。
3. **编辑落地自动复测（Transition B）**：
   - Agent 完成一批文件编辑后，`agent/pre-step` 通过 DSH 自动重跑当前检查，复用原 shell、工作目录和执行选项。每次跟踪一项检查，其他检查的结果不影响当前目标。
     - **当前检查通过**。确认原检查的退出状态为 `0` 且无失败信号后结束闭环。自动复测通过时附带 PASS 回执。
     - **仍有失败**：返回失败数变化与剩余失败断言增量；若一轮编辑后失败数未下降，自动执行一次 0-LLM 2-hop 导入图 / 符号声明展开补齐更深层上下文。
     - **复测未完成**。把超时或执行器的结果交回 Agent，由 Agent 在 DSH 中确认检查结果。
4. **安全边界**：始终在工作区物理路径内运行、不自动修改测试文件、检测到只读提示（如“只检查不要修改代码”）时自动跳过、单轮用户请求结束（`turn/end`）或达到最大自动复测次数后自动重置为空闲。

## 安装与使用

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-fix-loop
```

### 运行环境

- **Node `>= 20.12.0`**
- **DSH `>= 0.2.2-rc.5`**

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用单 Agent 轮间修复闭环状态机 |
| `checkTimeoutMs` | `60000` | 单次自动验证命令的超时时间（ms，下限 5000） |
| `maxAutoVerifyCycles` | `5` | 单轮用户请求内连续自动复测的最大次数（范围 1..10，上限 10） |

---

## 验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
pnpm run verify:package
```
