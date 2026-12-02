# dsh-interstep

DeepSeek Harness（DSH）的会话内嵌工作流插件。它在一批工具调用完成后补齐缺失的源码上下文，或用原 DSH Shell 复跑检查。定位、去重和复跑都在同一会话完成。

## 安装

需要 Node ≥ 20.12、DSH ≥ 0.2.2-rc.5。

```bash
pnpm install
pnpm run build
dsh plugin --profile <profile> add /absolute/path/to/dsh-interstep
```

## 工作流

- **`verify-loop`** 在测试、类型检查、lint、构建、安全扫描或 IaC 校验失败后启动。它锁定原命令，在编辑落盘后用原 Shell、目录、执行选项和沙箱复跑。失败数无进展时展开一次两跳上下文。
- **`diff-review`** 从 `git diff`、`git show`、`git log -p` 或 `gh pr diff` 的实质补丁补齐改动文件、调用方、接口和测试，核对补丁目标侧与本地文件。每次最多 6 个文件、12,000 字符。超出 20 个文件或输出已截断时，最多补 3 个改动文件。只读审阅仅补上下文。
- **项目规则** 可按原生 Shell 命令和退出状态补齐文档、报错或 diff 上下文，并按配置复跑原检查。

活动闭环优先处理当前批次。空闲时按优先级取一个匹配项，默认项目规则 200、`verify-loop` 100、`diff-review` 10，同优先级按 ID 排序。`turn/end` 清理活动状态和计数。整文件优先，经磁盘核对的已读源码和窗口会跳过。自动注入受工作区物理路径、敏感文件和字符预算限制。

插件注册三个 DSH 钩子，增加 0 个工具、0 个模型调用、0 个运行时依赖。首个模型请求保持字节一致。

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 启用工作流 |
| `checkTimeoutMs` | `60000` | 单次自动检查超时，单位 ms，范围 5000–2147483647 |
| `maxAutoVerifyCycles` | `5` | 单轮改后自动复跑总上限，范围 1–10 |
| `allowWorkspaceReplay` | `false` | 在用户级插件配置中启用工作区规则的改后复跑 |
| `workflows` | `[]` | 用户级工作流规则，同 ID 覆盖工作区规则 |

---

在工作区根目录创建 `.dsh-interstep.json`，或把同样的 `workflows` 数组写入插件配置。

```json
{
  "workflows": [{
    "id": "schema-check",
    "trigger": { "prefix": "pnpm run schema:check", "exit": "non-zero" },
    "preload": { "files": ["docs/schema.md"], "autoLocate": "errors" },
    "afterEdit": "replay-trigger",
    "maxCycles": 2
  }]
}
```

命令前缀按参数边界匹配。`exit` 支持 `zero` 和 `non-zero`，`autoLocate` 支持 `errors` 和 `diff`。规则默认启用、优先级 200，`maxCycles` 默认 2，受单轮总上限约束。省略 `afterEdit` 即仅补上下文。`replay-trigger` 只复跑 Agent 已完成的独立检查，支持内置检查命令、工作区内的 Node/Python 脚本及包管理器校验脚本。工作区规则的复跑还需要上表的用户级开关。

## 实测

Windows、DSH 0.2.2-rc.5、`deepseek-v4.1-flash`（`low`）。同一构建在四组场景中各做六对正反顺序 A/B。48 次独立验收全部通过，24 对 `p0` 原始字节一致，测试文件改动为 0。

| 场景 | 启用臂触发 | 费用中位数 | 用时中位数 |
| :--- | :---: | :--- | :--- |
| Packaging 真实变更审阅 | 6/6 | ¥0.03476 → ¥0.03058 | 39.0s → 39.5s |
| Ruff 导入修复，允许后续验证 | 6/6 | ¥0.01248 → ¥0.01479 | 26.4s → 32.8s |
| Ruff 导入修复，仅用 Ruff 验证 | 6/6 | ¥0.00879 → ¥0.00881 | 17.1s → 15.8s |
| 干净校验与代码说明 | 0/6 | ¥0.00741 → ¥0.00796 | 13.6s → 13.9s |

审阅使用 Packaging 提交 `cf2cbe2` 的官方父子快照。收紧符号定位后，首批工具结果之后的额外输入从约 3,125 降到 1,002 token。Ruff 单一 `F821` 场景先沿用定位明确的诊断，编辑后自动复跑，仍失败时再补源码。允许后续验证的任务中，额外 Python 检查占用了较多步骤。 [Packaging 提交](https://github.com/pypa/packaging/commit/cf2cbe2aec28f87c6228a6fb136c27931c9af407)

## 开发与评测

```bash
pnpm run typecheck
pnpm test
pnpm run build
pnpm run verify:package
```

受控评测使用已链接本插件的 `headless` 配置、本地模型网关及 Ruff 0.7.4。`--order balanced --reps 3` 按两种顺序各跑三对。代理保留逐请求的用量与原始请求哈希，`--strict` 核验冻结检查点、字节一致的 `p0`、独立验收及测试文件完整性。

```bash
node bench/ab/fetch-repos.mjs --review-only
node bench/ab/proxy.mjs --port 8799 --log-dir bench/ab/.runtime/runs
# 在另一终端运行。其余场景为 packaging-ruff、packaging-ruff-focused、ctrl-workflow-idle。
node bench/ab/run-ab.mjs --scenario packaging-diff-review --order balanced --reps 3
node bench/ab/summarize.mjs --results results-packaging-diff-review.jsonl --strict
```

原测试修复闭环在提交 `b5f32ea` 的六组正反顺序 A/B 中共运行 72 次。Hono PR 回归的费用中位数为 ¥0.03268 → ¥0.02216，用时中位数为 43.5s → 35.4s。详见 [A/B 脚本](bench/ab/run-ab.mjs)。
