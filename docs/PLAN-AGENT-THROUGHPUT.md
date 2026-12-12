# PLAN：外部 agent 的吞吐与可观测（2026-12-12）

> 目标一句话：**让外部 agent 的长任务不被打断、卡住能被看出、能看见它此刻在做什么、能并行跑多件。**
> 判定标准不是"我跑过"，而是每条工作流都有**机器判据**（闸门 + 用例名）。

## 0 问题与实测（不是感觉，是数字）

| 事实 | 证据 |
|---|---|
| 单次 attempt 有 **780s 墙钟硬顶** | `core/config.ts:105` `QODER_MAX_SEC = num(PI_QODER_MAX_SEC, 780)` |
| 派单给的 `timeoutSec` 被**静默压小** | `run/orchestrator.ts:385` `Math.min(spec.timeoutSec ?? QODER_MAX_SEC, QODER_MAX_SEC)` |
| 超时 = 整次尝试作废、从头再来 | mount 任务：21:53 → 22:06 → 22:19 两次 `SDK attempt timed out`，每次重试都重新 Read/Grep 定位上下文（101 次工具调用里相当一部分是重读） |
| 超时后**未必能续跑**：`recovery.ts:41` 只有拿到 `threadId` 才 `setPrompt("继续上一次…")`，线程没拿到就是全新会话 | 同上；progress.log 里重试后紧跟 `MCP: chrome-devtools` = 新会话握手 |
| 外派**不能自验**：`acceptEdits` 只自动批准文件编辑，命令一律要审批 → headless 无审批面即拒绝 | 3 次写任务 3 次带编译级缺陷（`assertReceipts` 漏改、`fallback` 未赋值、prettier） |
| 写任务只能串行 | `scripts/test.mjs` 固定输出 `/tmp/pi-multi-agent-test`；两个写者并发跑闸门会互相覆盖（今天已踩） |
| 看不见它在干嘛 | 只有看板一行 + 静态 `/codex log`；超时/重试只在 `progress.log` 里 |

**结论：慢的根因不在模型，在"墙钟超时 + 不能自验 + 只能串行 + 看不见"。**

## 1 五条工作流

| # | 工作流 | 解决什么 | 主要交付 |
|---|---|---|---|
| **W1** | 可观测：`/codex follow` + jobs 增强 | 看不见 | 常驻 widget（增量读 events.jsonl）+ jobs 表加 attempt/超时/剩余时间 |
| **W2** | 取消墙钟超时，改"活着就不打断" | 41 分钟里最大那块浪费 | idle-watch + 硬顶默认关 + 超时后**续跑同一 thread** + 回执 `endReason` |
| **W3** | 测试输出目录参数化 | 写任务串行 | `scripts/test.mjs` 读 `PI_TEST_OUT`；配合 worktree 真并行 |
| **W4**（已被取代） | ~~`approvalPolicy` 收尾~~ → 见 `DESIGN-AGENT-FULL-ACCESS.md` §10：审批改为**零策略**（只有 allow-all，无开关），外派自验由 PATH/HOME 继承 + `allow-all` 解决 | 外派不能自验 | 评审 5 条必须改（暖连接串 run、`ask-human-unavailable` 未持久化、exec 伪命令、`FallbackContext` 放宽、`ApprovalCategory` 未用上） |
| **W5** | B4 剩余 | 能力上限 | `homeMount` → `multiTurn` → 会话只存指针（单向门，最后） |

## 2 W2 细则（用户已明确定口径：**只要还在干活就不该被打断**）

### 2.1 契约

1. **墙钟不再是终止条件。** `spec.timeoutSec` 的语义从"整次尝试的寿命"改为"**硬顶**"，默认 `0 = 不限`。
2. **判活看事件，不看总时长。** 每次事件（tool call/result、thinking delta、progress）刷新 `lastActivityAt`；
   定时器只问一句：`now - lastActivityAt > idleTimeoutMs`？
3. **空闲上限默认 30 分钟**（`PI_AGENT_IDLE_TIMEOUT_SEC=1800`）。没有任何事件、心跳也不动，才算卡死。
4. **卡死后不重派，先续跑。** 用已有 `retry(threadId)` 路径：把本次拿到的 `threadId` 带过去，
   prompt 用"继续上一次未完成的同一任务，不要重读仓库/brief"（`recovery.ts` 已有这句话，缺的是超时路径也走它）。
   **拿不到 `threadId` 直接失败**（不许从头重派——重派等于把已完成的工作再跑一遍），
   回执 `endReason: "upstream-ceiling"`。续跑次数受 `PI_AGENT_MAX_CONTINUATIONS` 限制（默认 6），
   回执 `continuations` 计数与传输重试 `automaticRetries` 分开。（2026-12-12 落地，口径以本行为准）
5. **中断必须留痕**：`progress.log` + 回执 `endReason`，`/codex follow` 顶部红字显示。

### 2.2 回执字段

```ts
attempts: { endReason: "completed" | "idle-timeout" | "hard-ceiling" | "cancelled" | "failed"; idleMs: number }[]
resumed: boolean   // 这次是续跑还是重派
```

判据：**"超时续跑"与"从头重派"在回执里必须能区分**，否则事后无法回答"为什么它重做了一遍工作"。

### 2.3 用例（先红后修）

| 用例 | 断言 |
|---|---|
| 一直在出事件就永不超时 | 假 CLI 每 200ms 输出一行，跑到旧上限 780s 的 1% 也不 abort；`endReason: "completed"` |
| 完全静默才判卡死 | 假 CLI 只说一句就挂着 → idle 阈值到时 abort 一次，`endReason: "idle-timeout"`，且 `resumed: true`（threadId 可续） |
| 拿不到 threadId | 不续跑、直接失败：`endReason: "upstream-ceiling"`，error 写明"上游上限到了但拿不到 threadId，无法续跑" |
| 硬顶默认关 | 不设 `PI_AGENT_HARD_TIMEOUT_SEC` 时，`spec.timeoutSec` 不生效（旧行为只能靠显式配置复现） |

### 2.4 回滚

一个开关：`PI_AGENT_IDLE_TIMEOUT_SEC=0` → 回到"墙钟超时"（按 `spec.timeoutSec`）。不删旧代码路径，但**默认走新的**。

## 3 W1 细则（观测面）

- **唯一渲染源**：`events.jsonl`（tool.call/tool.result/thinking.delta）+ `heartbeat.json`（相位/pid）+ `progress.log`（重试/超时）。
- **增量读**：记 `offset`；文件变小（轮转/重建）就重置。**不许每帧全量读**（单 run 事件可到 MB 级）。
- **渲染**：≤12 行；顶部固定一行状态（阶段 · 空闲 · attempt N/M · 距空闲上限还剩多少）；中间最近 8 条事件；底部最近一条思考片段。
- **刷新**：250ms，仅在存在"未终结 run"时启动；空闲 30s 自动停（抄 `boardTimer` 的模式）。
- **跨进程**：run 目录是公共真相 → 别的 Pi 起的 run 也能跟。
- **不许**：进主 turn、阻塞派发、把大段模型输出灌进 widget。

## 4 顺序与依赖

```
W2（超时/续跑）──┐
W1（follow）────┼─→ W3（真并行）─→ W4（自验）─→ W5（B4 剩余）
W4（评审修复）──┘
```

先 W2：它不需要任何新机制，改的是判据本身，且立刻把 41 分钟那种浪费砍掉。

## 5 风险

| 风险 | 处置 |
|---|---|
| 取消墙钟后，一个"活着但不产出"的 run 可能挂很久 | 空闲上限（30 分钟）+ `maxTools` + `/codex jobs cancel` |
| 续跑依赖 threadId，拿不到就退回重派 | 回执 `resumed` 明示；重派前把已完成文件列表写进 prompt（"这些文件已改过，别重做"） |
| widget 拖慢 TUI | 12 行上限 + offset 增量 + 空闲停 |
| 并行后 `/tmp` 冲突 | W3 先落，再开并行 |

## 6 "最大能力"到底卡在哪（诚实清单）

| 限制 | 属于 | 这次改完还剩吗 |
|---|---|---|
| 不能自己跑测试/装依赖 | 审批面 | W4 后不再卡（白名单内） |
| 长任务被打断、上下文重读 | 调度判据 | W2 后不再卡 |
| 一次任务过大（20+ 文件） | 任务切分 | 仍在：靠 brief 强制"一次交付一个可验证切片" |
| 单轮只能干一件事 | 多轮 | W5 `multiTurn` 后放开 |
| 只能看到一个仓库 | 沙箱范围 | 仍在（放开 = 安全面扩大，需单独裁决） |
| 模型能力 | 外部 | 不在我们控制内 |