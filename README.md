# dsh-fix-loop

DeepSeek Harness (DSH) 的单会话自动修复插件。

测试或类型检查失败时，把“补齐缺失源码”和“改完自动重跑验证”收进轮间，省掉反复 `read` 和手动复测的回合。不注册额外工具，也不改 system prompt，未触发时零开销。

```text
无插件 bare（hono PR 回归，中位 8 步 / 43.5s / ¥0.03268）
  pnpm test 失败 -> read 缺失文件 -> edit×6 -> 手动重跑 pnpm test -> typecheck -> 回复

启用 dsh-fix-loop（同冻结快照，中位 5 步 / 35.4s / ¥0.02216）
  pnpm test 失败 -> [轮间补齐未读源码] -> 并行 edit×6 -> [轮间复跑 pnpm test PASS] -> typecheck -> 回复
```

## 安装

环境要求：Node `>= 20.12.0`，DSH `>= 0.2.2-rc.5`，无运行时依赖。

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-fix-loop
```

安装后正常让 Agent 跑测试、修报错即可，无需额外命令或提示词。

## 实测效果

环境：DSH `0.2.2-rc.5`、`deepseek-v4.1-flash` (`low`)、Windows、提交 `b5f32ea`。每组对称运行 `n=6`（共 72 次），全部通过独立验收且 0 次改动测试文件；中段场景从同一冻结 `(workspace + session)` 快照分叉。

| 场景 | 仓库 / 工具链 | 触发 | 费用中位（bare → 插件） | 用时中位（bare → 插件） | 步数中位 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`pr-mid-regression`**（PR 中段，2/5 已读） | `hono@v4.9.9` (`vitest`+`tsc`) | 6/6 | `¥0.03268 → ¥0.02216`（`-32.2%`） | `43.5s → 35.4s`（`-18.5%`） | `8 → 5` |
| **`py-packaging`**（冷启动，5 模块回归） | `packaging@24.2` (`unittest`) | 6/6 | `¥0.05780 → ¥0.04151`（`-28.2%`） | `67.7s → 36.0s`（`-46.8%`） | `19 → 9.5` |
| **`ctrl-already-read`**（46.5K，100% 已读） | `packaging@24.2` (`unittest`) | 6/6 | `¥0.03779 → ¥0.02967`（`-21.5%`） | `44.0s → 33.8s`（`-23.2%`） | `9.5 → 6` |
| **`b2-t3-fork`**（31.1K 重上下文回归） | `dayjs` (`node --test`) | 5/6 | `¥0.02198 → ¥0.01865`（`-15.2%`） | `21.3s → 19.9s`（`-6.1%`） | `6 → 4` |
| **`ts-refactor`**（跨 8 文件签名迁移） | `hono@v4.9.9` (`tsc`+`vitest`) | 6/6 | `¥0.03030 → ¥0.03020`（`-0.3%`） | `44.2s → 43.8s`（`-0.9%`） | `11 → 7` |
| **`ctrl-clean-feature`**（零缺陷新功能） | `hono@v4.9.9` (`tsc`+`vitest`) | 0/6 | `¥0.02767 → ¥0.01653`（未触发） | `23.4s → 24.6s`（`+5.4%`） | `6 → 6` |

多文件逻辑排错里费用降 `15%–32%`、用时降 `6%–47%`；机械式 `grep` 替换（`ts-refactor`）费用与用时基本打平；零缺陷新功能 0 触发且首轮 `p0` 一致（`6284 / 6284`）。

## 机制简述

挂在 DSH 的 `tools/result`、`agent/pre-step`、`session/event` 三个钩子上：

1. **补齐缺失源码**：验证命令失败后，静态定位报错关联文件并跳过会话里已读且未改的内容，同步 `fs/observed` 让 Agent 直接并行 `edit`。
2. **改后自动复测**：编辑完成后，沿用原 DSH shell、目录与沙箱重跑同一条检查；通过直接交回 PASS 回执，未过只补剩余报错（无进展时展开 2-hop 依赖）。
3. **安全约束**：仅处理工作区内的非测试文件与单条独立检查命令；只读提示、环境错误、达到上限或本轮结束时自动退出。

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用轮间修复闭环 |
| `checkTimeoutMs` | `60000` | 单次自动复测超时时间（ms，下限 5000） |
| `maxAutoVerifyCycles` | `5` | 单轮用户请求内连续自动复测的次数上限（范围 1..10） |

---

## 开发与评测

```bash
pnpm run typecheck && pnpm test && pnpm run build && pnpm run verify:package
```

复现基准：先运行 `node bench/ab/fetch-repos.mjs`，再参考 [bench/ab/run-ab.mjs](bench/ab/run-ab.mjs)。
