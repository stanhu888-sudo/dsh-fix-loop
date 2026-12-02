# dsh-interstep

DeepSeek Harness（DSH）的会话内嵌工作流插件（原 `dsh-fix-loop`）。

在同一会话的工具调用轮间，自动补齐缺失的源码上下文或用原 DSH Shell 复跑验证——覆盖**验证修复闭环**、**Diff 影响面审阅**与**项目自定义规则**。不注册额外工具、不改 system prompt、零运行时依赖，未触发时首请求字节一致、零开销。

```text
verify-loop（hono PR 回归，n=6 中位：8→5 步 / 43.5s→35.4s / ¥0.03268→¥0.02216）
  pnpm test 失败 -> [轮间补齐未读源码] -> 并行 edit×6 -> [轮间复跑 pnpm test PASS] -> 回复

diff-review（hono 跨文件审阅，n=6 中位：6.5→4 步 / 31.3s→26.9s / ¥0.02265→¥0.02075）
  git diff -> [轮间全量扫描并补齐改动源码 + 3 个直接调用方] -> 直接给出审阅结论
```

## 安装

环境要求：Node `>= 20.12.0`，DSH `>= 0.2.2-rc.5`，零运行时依赖。

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-interstep
```

安装后正常让 Agent 跑测试、做 lint、看 `git diff` 即可，无需额外命令或提示词。

## 实测效果

环境：DSH `0.2.2-rc.5`、`deepseek-v4.1-flash`（`low`）、Windows；每组对称运行 `n=6`（正反顺序各 3 对），全部通过独立验收且 0 次改动测试文件，首请求 `p0` 经代理 SHA-256 核对字节一致。

| 场景 | 工作流 / 工具链 | 触发 | 费用中位（bare → 插件） | 用时中位（bare → 插件） | 步数中位 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`hono-diff-review`**（跨 3 调用方 PR 审阅）¹ | `diff-review` / `hono@v4.9.9` | 6/6 | `¥0.02265 → ¥0.02075`（`-8.4%`） | `31.3s → 26.9s`（`-14.2%`） | `6.5 → 4` |
| **`packaging-ruff-bugs`**（5 模块 8 处 Ruff `F,B` 缺陷）¹ | `verify-loop` / `packaging` (`ruff`) | 6/6 | `¥0.01922 → ¥0.02023`（`+5.3%`） | `19.9s → 14.8s`（`-25.6%`） | `6 → 3` |
| **`ctrl-workflow-idle`**（干净 Ruff 校验 + 说明）¹ | 阴性对照 / `packaging` (`ruff`) | 0/6 | `¥0.00941 → ¥0.00640`（未触发） | `10.6s → 9.4s`（未触发） | `4.5 → 4` |
| **`pr-mid-regression`**（PR 中段，2/5 已读）² | `verify-loop` / `hono` (`vitest`+`tsc`) | 6/6 | `¥0.03268 → ¥0.02216`（`-32.2%`） | `43.5s → 35.4s`（`-18.5%`） | `8 → 5` |
| **`py-packaging`**（冷启动，5 模块回归）² | `verify-loop` / `packaging` (`unittest`) | 6/6 | `¥0.05780 → ¥0.04151`（`-28.2%`） | `67.7s → 36.0s`（`-46.8%`） | `19 → 9.5` |
| **`ctrl-already-read`**（46.5K，100% 已读）² | `verify-loop` / `packaging` (`unittest`) | 6/6 | `¥0.03779 → ¥0.02967`（`-21.5%`） | `44.0s → 33.8s`（`-23.2%`） | `9.5 → 6` |
| **`b2-t3-fork`**（31.1K 重上下文回归）² | `verify-loop` / `dayjs` (`node --test`) | 5/6 | `¥0.02198 → ¥0.01865`（`-15.2%`） | `21.3s → 19.9s`（`-6.1%`） | `6 → 4` |
| **`ts-refactor`**（跨 8 文件签名迁移）² | `verify-loop` / `hono` (`tsc`+`vitest`) | 6/6 | `¥0.03030 → ¥0.03020`（`-0.3%`） | `44.2s → 43.8s`（`-0.9%`） | `11 → 7` |
| **`ctrl-clean-feature`**（零缺陷新功能）² | 阴性对照 / `hono` (`tsc`+`vitest`) | 0/6 | `¥0.02767 → ¥0.01653`（未触发） | `23.4s → 24.6s`（未触发） | `6 → 6` |

<sub>¹ 提交 `34b56a0` 实测（36 次全通过，`--strict` 验收）。² 提交 `b5f32ea` 同源 `verify-loop` 套件实测（72 次全通过）。</sub>

多文件测试排错里费用降 `15%–32%`、用时降 `6%–47%`；跨文件 Diff 审阅费用降 `8.4%`、用时降 `14.2%`（工具调用 `-55%`）；行号明确的快检（Ruff 语义修复 / 机械签名迁移）能将步数压低 `36%–50%`、Ruff 用时降 `25.6%`，因整文件预加载换取一步到位修改，费用基本打平（`-0.3%` 至 `+5.3%`）；两组阴性对照均为 `0/6` 触发。

## 内置工作流与项目规则

运行时挂在 DSH 的 `tools/result`、`agent/pre-step`、`session/event` 三个钩子上，每批工具调用落盘后最多注入一个工作流（优先级：项目规则 `200` > `verify-loop` `100` > `diff-review` `10`），`turn/end` 自动清空状态。已读源码按磁盘指纹去重，所有读取与复跑受工作区物理路径和敏感文件过滤约束。

- **`verify-loop`**：测试、类型检查、lint、构建、安全扫描、IaC 校验失败后，静态定位并补齐未读源码（同步 `fs/observed`）；编辑完成后沿用原 Shell、目录、执行选项与沙箱复跑，失败无进展时展开 2-hop 上下文。
- **`diff-review`**：捕获 `git diff`、`git show`、`git log -p`、`gh pr diff` 的实质补丁，核对本地文件后补齐带行号的改动源码、直接调用方、关联接口与测试（全量扫描完成时附带范围说明）；只读审阅仅补上下文。
- **项目规则**：在工作区根目录放置 `.dsh-interstep.json`（或写入用户级 `workflows`），按命令前缀和退出状态预加载静态文档或自动定位源码，并可选改后 `replay-trigger` 复跑原独立检查：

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

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用工作流运行时 |
| `checkTimeoutMs` | `60000` | 单次自动复跑超时时间，单位 ms（下限 5000） |
| `maxAutoVerifyCycles` | `5` | 单轮用户请求内改后自动复跑总上限（范围 1–10） |
| `allowWorkspaceReplay` | `false` | 是否允许工作区 `.dsh-interstep.json` 规则执行改后复跑 |
| `workflows` | `[]` | 用户级自定义工作流规则（同 ID 覆盖工作区规则） |

---

## 开发与评测

```bash
pnpm run typecheck && pnpm test && pnpm run build && pnpm run verify:package
```

复现受控 A/B：先拉取基准仓库 `node bench/ab/fetch-repos.mjs`，再按 [bench/ab/run-ab.mjs](bench/ab/run-ab.mjs) 启动代理与 `--order balanced --reps 3` 评测，并用 `node bench/ab/summarize.mjs --results <file> --strict` 验收。
