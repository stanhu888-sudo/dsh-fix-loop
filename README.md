# dsh-interstep

DeepSeek Harness（DSH）的会话内嵌验证闭环插件（原 `dsh-fix-loop`）。

测试或检查失败时，把**补齐未读源码**、**改后自动复跑**与**伴随门禁串联**收进同一会话的工具轮间，省掉反复 `read` 和多次手动复测的空轮唤醒。不注册额外工具、不改 system prompt、零运行时依赖，未触发时首请求字节一致、零开销。

```text
无插件 bare（hono PR 回归，n=6 中位：11 步 / 53.2s / ¥0.03649）
  pnpm test 失败 -> read 缺失文件 -> edit×6 -> 手动跑 pnpm test -> 手动跑 typecheck -> 回复

启用 dsh-interstep（同冻结快照，n=6 中位：3.5 步 / 29.2s / ¥0.01832）
  pnpm test 失败 -> [轮间补齐未读源码] -> 并行 edit×6 -> [轮间串跑 pnpm test + typecheck PASS] -> 回复
```

## 安装

环境要求：Node `>= 20.12.0`，DSH `>= 0.2.2-rc.5`，零运行时依赖。

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-interstep
```

安装后正常让 Agent 跑测试、修报错即可，无需额外命令或提示词。

## 实测效果

环境：DSH `0.2.2-rc.5`、`deepseek-v4.1-flash`（`low`）、Windows；每组对称运行 `n=6`（正反顺序各 3 对），全部通过独立验收且 0 次改动测试文件，首请求 `p0` 经代理 SHA-256 核对字节一致。

| 场景 | 仓库 / 门禁链 | 触发 | 费用中位（bare → 插件） | 用时中位（bare → 插件） | 步数中位 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`pr-mid-regression`**（PR 中段，2/5 已读）¹ | `hono@v4.9.9` (`test → typecheck`) | 6/6 | `¥0.03649 → ¥0.01832`（`-49.8%`） | `53.2s → 29.2s`（`-45.1%`） | `11 → 3.5` |
| **`py-packaging`**（冷启动，5 模块回归）³ | `packaging@24.2` (`unittest`) | 6/6 | `¥0.05780 → ¥0.04151`（`-28.2%`） | `67.7s → 36.0s`（`-46.8%`） | `19 → 9.5` |
| **`b2-t3-fork`**（31K 重上下文回归）¹ | `dayjs` (`plugins.test → 全量 test`) | 6/6 | `¥0.01175 → ¥0.00854`（`-27.3%`） | `13.7s → 11.8s`（`-14.2%`） | `4 → 3` |
| **`ctrl-already-read`**（46.5K，100% 已读）³ | `packaging@24.2` (`unittest`) | 6/6 | `¥0.03779 → ¥0.02967`（`-21.5%`） | `44.0s → 33.8s`（`-23.2%`） | `9.5 → 6` |
| **`packaging-ruff-bugs`**（5 模块 8 处 Ruff `F,B`）² | `packaging` (`ruff check`) | 6/6 | `¥0.01598 → ¥0.01576`（`-1.4%`） | `16.6s → 16.6s`（`+0.3%`） | `6 → 5` |
| **`ts-refactor`**（跨 8 文件签名迁移）² | `hono@v4.9.9` (`typecheck → test`) | 6/6 | `¥0.03250 → ¥0.03350`（`+3.1%`） | `60.5s → 68.3s`（`+13.1%`） | `13 → 11` |
| **`ctrl-clean-feature`**（零缺陷新功能）¹ | `hono@v4.9.9` (`typecheck`+`test`) | 0/6 | `¥0.03681 → ¥0.03495`（未触发） | `42.8s → 39.1s`（未触发） | `7 → 7` |
| **`ctrl-workflow-idle`**（干净 Ruff + 说明）¹ | `packaging` (`ruff check`) | 0/6 | `¥0.00715 → ¥0.00845`（未触发） | `11.3s → 11.8s`（未触发） | `4 → 5` |

<sub>¹ 提交 `3405ba2` / `5309ec8` 实测。² 提交 `8e23b2e` 实测（`packaging-ruff-bugs` 成对费用中位 `-10.3%`）。³ 提交 `b5f32ea` 同源 `verify-loop` 套件实测。</sub>

多文件测试排错里费用降 `21%–50%`、用时降 `14%–47%`（配合多门禁串联后 `pr-mid-regression` 与 `b2-t3-fork` 收益近乎翻倍）；行号已经明确的静态检查（Ruff / 机械式 `tsc` 迁移）仅保留改后自动复跑与紧凑诊断、不盲灌整文件，费用基本打平（`-1.4%` 至 `+3.1%`）；两组阴性对照均为 `0/6` 触发。

## 机制与项目规则

运行时挂在 DSH 的 `tools/result`、`agent/pre-step`、`session/event` 三个钩子上，每批工具调用落盘后最多触发一个工作流（优先级：项目规则 `200` > `verify-loop` `100`），`turn/end` 自动清空状态。

- **按失败类型分层补上下文**：测试/运行时失败静态定位并补齐未读源码（磁盘指纹去重，同步 `fs/observed`），无进展时展开 2-hop 依赖；纯行号明确的 `lint`/`type` 诊断不灌整文件，避免 `uncached` 膨胀。
- **改后自动复跑与多门禁串联**：编辑落盘后沿用原 Shell、目录、执行选项和沙箱重跑主检查；主检查通过后自动串联本轮未复验的伴随门禁（来自同轮已跑检查、用户提示里明确点名且经工作区核验的只读检查，或项目规则 `then`），遇错短路交回，全绿返回合并 PASS 回执。
- **项目规则**：在工作区根目录放置 `.dsh-interstep.json`（或写入用户级 `workflows`），为低频仓库定制检查（如 schema/codegen、跨包校验）声明预加载文档与串行复跑链：

```json
{
  "workflows": [{
    "id": "schema-check",
    "trigger": { "prefix": "pnpm run schema:check", "exit": "non-zero" },
    "preload": { "files": ["docs/schema.md"], "autoLocate": "errors" },
    "afterEdit": "replay-trigger",
    "then": ["pnpm run typecheck", "pnpm test"],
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
