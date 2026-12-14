# 决策：与 `@tintinweb/pi-subagents` 的关系（2026-12-14）

三份独立研究（2 个 codex 任务 + 3 个 pi-subagents 子 agent：scout / planner / reviewer）的收敛结论，
以及我自己实测过的部分。**本文件是裁决记录，不是方案**；方案在 `docs/PLAN-I088.md` 与 ISSUES 里。

## 一、结论：并存，不是替代

两套东西占的是**不同坐标轴**：

| | 上游 `pi-subagents` v0.27.0 | 我们 `pi-multi-agent` |
|---|---|---|
| 执行体 | Pi **进程内**子会话（`createAgentSession`） | **外部 CLI 进程**（codex app-server / qoder SDK） |
| 上下文 | 与父会话同进程，共享前缀缓存；可继承父对话 | 每个 run 冷启动 + 自己那份 brief |
| 生命周期 | 绑在父进程上（关 Pi 即全停，`src/index.ts:1282-1345`） | 可 detach、活过 Pi 退出、崩溃后可结账 |
| 回收 | worktree → 一句 `git merge <branch>` 交给人 | 回执 → 验证 → 加锁合并，失败留 worktree |
| 问人 | 无（只有 steer 单向） | 提问通道（`open/answered` + `resumeSpec`） |

**分场景结论**

| 场景 | 用哪个 |
|---|---|
| 同模型能干的活（探查 / 改写 / 评审 / 并行读同一仓库），要 FleetView / @提及 / 全屏观察 | **上游** |
| 要花另一家订阅（Codex / Qoder）、任务要活过 Pi 退出、多人并发写同一仓库需 worktree + verify 门禁 | **只装我们** |
| 没有外部 CLI 账号 | 上游（我们的价值以外部进程为前提） |

**该换边的信号**：上游 → 我们 = 需要 Pi 之外模型的额度 / 任务超过"愿意开着终端等" / 并发写出现覆盖；
我们 → 上游 = 连续两周派的都是 < 5 分钟同模型任务 / 账单里子 agent 的输出 token 高于主会话 / 从没用过
detach · worktree · 提问通道。

## 二、并存会不会打架（逐项核过）

| 面 | 上游 | 我们 | 结论 |
|---|---|---|---|
| 工具名 | `Agent` / `SubagentWorkflow` / `get_subagent_result` / `steer_subagent` | `delegate` / `codex_*` / `ask_user` | 不冲突 |
| 命令 | `/agents` | `/codex`、`/agent` | 不冲突，但 `/agent` 与 `/agents` 只差一个字母，补全里相邻（nit） |
| widget key | `agents` + **aboveEditor** | 原 `agents` + **belowEditor** | **原为真实冲突**，已修：改成 `codex-agents` |
| entry / customType | `subagents:*`、`subagent-notification` | `agent-run`、`codex-job` | 不冲突 |
| 快捷键 | ctrl+b | alt+w / alt+a / alt+o | 不冲突 |
| 配置目录 | `.pi/agents/*.md`、`.pi/subagents.json` | `~/.pi/agent/roles/*.md`、`agents.json` | 不冲突 |

**reviewer 提的阻断项已实测未复现**：上游子会话关闭时触发我们的 `session_shutdown`（`ui/events.ts:74`）
→ `markInterrupted()`（模块级 Map）→ 可能把父会话在跑的 run 标成 interrupted。
实测：先派一个 60s 的 codex 后台任务（`mxnfntgv`），再起上游子 agent（5.4s 完成），子 agent 结束后
该 run 目录**没有** `interrupted.json`，`attempt.json.status` 仍是 `running`；同期 `shutdown-trace.log`
记到 `interrupted=0`。→ 模块实例按会话隔离，未污染。
**保留条件**：只测了一次；若以后出现"跑完却多一张未结账回执"，回来复查这条。

## 三、还值不值得投人：8 / 15 → 收缩到最小内核

| 判据 | 分 | 依据 |
|---|---|---|
| 上游 6 个月内补上我们的核心差异 | 2/5 | 跨厂商额度隔离、孤儿回收、活过 Pi 退出，与"进程内子会话"互斥 |
| 维护成本能靠"删 + 收编"降下来 | 3/5 | `orchestration/` 与磁盘回执是第二真相层；`bridge/` 3.2k 行无法外包 |
| 真实用户只在我们这条路径受益 | 3/5 | 对"另有 Codex/Qoder 订阅"的人是唯一路径，对其他人价值为零 |

**必须保留**（删了用户就去开终端）：`bridge/*`、`run/detach-job.ts`、`store/receipt.ts` +
`store/reconcile-runs.ts` + `core/active-runs.ts`、`ui/merge-tool.ts` + `bridge/git.ts` +
`core/worktree-reap.ts`、`ui/questions.ts` + `answer-*`、`job/steer/cancel/plan` 四个薄入口、
`ui/events.ts`、`ui/prompts.ts`。

**评审建议删、但我不同意（需裁决）**：`ui/board.ts` / `follow-view.ts` / `watch-focus.ts` / `run-card.ts`
—— 理由"同时盯多个 agent 交给 FleetView"。但用户刚用上 `alt+w` 与底部面板，`follow-view` 是它的实现；
且我们的观察面看的是**外部进程**的事件流，FleetView 看不到。**保留**，除非用户明确说交出去。

## 四、优化清单（按 ROI，已验证过的才排进来）

| 序 | 条目 | 判据 | 状态 |
|---|---|---|---|
| 1 | **A 合批 + wake 回执** | 修 I-091（忙时延迟不可观测）；一个 job 内 N 个 run 只发一条 | 待做，~80 行 |
| 2 | **C 角色 model/thinking frontmatter** | `RoleDefinition` 已有 `defaultModel/defaultEffort` 但 `role-loader` 不解析 | 待做，~100 行 |
| 3 | ~~B 跟随视图内插话~~ | **不做**：follow 不是独立窗口，Pi 无内嵌输入组件；硬塞会挤掉其它 agent 行 | 撤销 |
| 4 | 上游 join strategies 的触发源不可照抄 | 它挂 `pi.on("turn_end")`（父会话边界），我们要换算成 job 完成事件 | 记入方案约束 |

## 五、planner 报的"我们独有能力的缺陷"——核实结果

| 说法 | 核实 |
|---|---|
| DAG `needs` 要求 `sandbox:"read"` 无代码强制 | ❌ **误报**：`run/dag.ts:48-49` 直接拒绝 |
| 额尽被拒的 task 静默丢失 | ❌ **半误报**：`ui/tools.ts:299` 写 `skipped:"quota-exhausted"` 返回给模型；真缺陷只是不会自动补发 |
| handoff 证据用相对路径、下游 cwd 可能不同 | 待验 |
| 白板 `pi_message` 无去重 | 待验 |
| `codex_plan` reject 后是重跑还是续跑无明确定义 | 待验 |

> 教训：子 agent 的结论也要按 `path:line` 复核再动手——这次两条误报都是"读到了注释/文档但没读到实现"。