# dsh-fix-loop

面向 **DeepSeek Harness (DSH)** 的**零运行时依赖单工具自愈闭环插件**，专注打磨 `offload_fix_loop`。

通过内置零依赖 `StateGraph` 确定性状态机、前置条件驱动的上下文收敛、只读父前缀 KV Cache 复用、事务性回滚与 DSH 官方 `fs/observed` 观测同步，把高频的多轮「跑检查 → 查报错 → 改多文件 → 复测」修复循环从主会话卸载出去，同时把常驻工具 Schema 与静态提示的前缀税压到最低。

## 核心设计

1. **单工具极简前缀**：只向 DSH 注册 `offload_fix_loop` 一个工具及两段静态启动提示（不注册其他低频工具，不篡改运行期 System Prompt，100% 保护 DeepSeek Prefix KV Cache）。
2. **前置条件驱动的上下文收敛**：
   - **三元模型**：可编辑 `targetFiles` + 机械写保护的只读 `referenceFiles`（配置/契约/调用方测试）+ 0-LLM 2-hop 导入图展开的 `expandedContextFiles`。
   - **两层 `discover_targets`**：Layer 1 纯确定性 0-LLM 解析（支持调用脚本/manifest/常见错误栈/TS 路径别名/薄 Barrel），仅在零栈黑盒报错且 Layer 1 无法定位时触发 Layer 2（最多 1 次有界 JSON 选文件调用）。
   - **按需反馈边（`needFiles`）**：补丁节点若发现缺少必要文件，可通过 `needFiles` 或 Direct Edit Mode 下的未加载 `read` 调用回到 0-LLM 文件装载节点补齐，无需猜改。
   - **不可修复快速止损**：0-LLM 环境/缺失工具链前置检测 + 补丁节点主动 `handoffReason` 交还控制权，避免在测试/环境问题上空转。
3. **只读父上下文继承 + 原生 `edit` 模式**：默认开启 `inheritParentContext: true`，复用父会话完全一致的 `system + tools + derivedMessages` 前缀（统一路由至 DeepSeek-V4.1-Flash，`reasoningEffort: low`，不设 `max_tokens`），直接拦截原生 `edit` 调用并执行事务落盘、测试文件保护、失败回滚与 `fs/observed` CAS 同步。
4. **官方 `tools/post-execute` 路由与失败缓存**：在主会话运行 `node --test`、`pnpm test`、`pytest`、`node check.js` 等命令（含 PowerShell 复合包装命令）发现失败时，原样保留终端输出并递送精准 `additionalContexts` 路由提示；通过 60s TTL 的 `RecentFailedCheckCache` 复用首轮完整失败输出，任意文件写操作立即失效。

## 使用模式

- **`mode: "repair"`（传入 `commands` 时默认）**：先运行或复用检查，失败时进入隔离自愈闭环，全部通过后交付回执与快照 diff。
- **`mode: "verify"`（传入 `preset` 或 `affected: true` 时默认）**：仅执行验证并交付结构化回执，零子模型调用、零文件写入。
- **`mode: "change"`**：在基线已通过的前提下按 `goal` 与可选 `fileOperations`（`create`/`delete`/`rename`）执行受检查保护的事务性修改。
- **项目预设（`.dsh-fix-loop.json` / `.dsh-offload.json`）**：优先读取项目根目录 `.dsh-fix-loop.json`，不存在时自动回退兼容 `.dsh-offload.json`：

```json
{
  "presets": {
    "check": ["pnpm run typecheck", "pnpm test", "pnpm run build"]
  }
}
```

- **pnpm Workspace 影响面验收（`affected: true`）**：根据 Git 暂存、工作区和未跟踪改动沿 pnpm 依赖图按拓扑顺序验收受影响包。
- **任务中途自动修复（`[offload-repair]`）**：在用户消息首行写 `[offload-repair]`，任务中途若出现直接验证失败，插件会在下一次模型请求前自动执行一次受策略保护的 `offload_fix_loop`。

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
| `registerTools` | `true` | 是否向 DSH 注册 `offload_fix_loop` 工具与失败路由器 |
| `delegateOnFailingCheck` | `true` | 在静态启动提示中引导主 Agent 尽早将失败检查委托给 `offload_fix_loop` |
| `checkHistory` | `false` | 是否开启会话内检查记录通知（实验功能） |
| `showStats` | `true` | 是否在报告末尾附带迭代与耗时统计 |
| `llm.provider` | 自动继承/检测 DeepSeek | 可选 DSH 内部 provider 路由（模型统一为 `deepseek-flash`） |
| `llm.reasoningEffort` | `'low'` | Flash 思考强度（默认 `low`，不设 `max_tokens`） |
| `llm.endpoint` | 无 | 可选 OpenAI-Compatible 端点（`baseUrl`、`apiKey`、`model`） |
| `fixLoop.maxIterations` | `5` | `offload_fix_loop` 最大串行修复迭代轮次（上限 8） |
| `fixLoop.checkTimeoutMs` | `120000` | 单条校验命令超时（ms） |
| `fixLoop.llmTimeoutMs` | `65000` | 单次 Flash 补丁生成超时（ms） |
| `fixLoop.focusedLlmTimeoutMs` | `40000` | Focused 单模块模式下单次 Flash 调用超时（ms）；较慢路由可调大 |
| `fixLoop.timeoutMs` | `240000` | 单次 `offload_fix_loop` 总超时（ms） |
| `fixLoop.inheritParentContext` | `true` | 只读继承父会话前缀，吃满 Prefix KV Cache |

---

## 验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
pnpm run verify:package
```
