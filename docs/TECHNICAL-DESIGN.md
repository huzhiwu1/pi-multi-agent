# 总技术方案：pi-multi-agent

> 给懂技术、第一次接触这个仓库的读者。前 10 分钟读 §1–4，接着 10 分钟读 §5–7，最后 10 分钟用 §9、§11 与附录 A/E 复述一次派发及其失败恢复。
>
> 状态以 PLAN、STATUS 与各 SPEC 为准；本文件是跨规范的方案导读，不替代契约。

## 1. 摘要

Pi 把工作交给本机的帮手，并留下足够的记录，让你知道做了什么、下一步怎么办。

| 问题 | 方案 | 收益 |
|---|---|---|
| 外部命令行工具（CLI）的运行结果散落在 meta、result、heartbeat，互相矛盾 | 【部分】常规收尾写五态 `receipt.json`；启动前写 `call.json`【计划】 | 崩溃可归因，调用可重建，结果可机器处置 |
| 一次性调用无法纠偏、改策略或取消 | 【部分】可显式续跑和取消；自动多轮、按顺序送达指令与策略变更见 §5 | 长任务可以在边界上干预并审计 |
| CLI 版本和参数能力不同，失败发现太晚 | 【计划】按工具版本缓存已探明的能力，启动前检查 | 不支持的透传提前拒绝，避免空烧上下文 |
| 多 agent 同时写同一工作区会互相污染 | 【部分】写任务可用独立 Git 工作目录；合并条件见 §6 | 并行结果可隔离，冲突保留现场 |
| 逐文件白名单妨碍跨仓重构 | 【部分】允许声明合法目录，审计范围偏移与受保护路径 | 真实任务可完成，风险仍有边界和回执 |
| 长报告和完整历史挤占主 agent 上下文 | 【部分】磁盘存证、主会话取摘要；回执 ≤250 token 是目标 | 重启后可恢复，常规会话负担小 |

【部分】Pi 扩展用 TypeScript 和 Node 管理本机子进程，将证据存到普通文件。Markdown 规范说明派发、验收和恢复的约定。

**边界：**本版不做远端 runtime、容器、中心化服务、通用 workflow 引擎或 agent discovery；Pi 主 agent 仍负责判断任务、授权例外和最终合并。

## 2. 五个真实生产场景

同一套派发要能应付跨仓修改、多人并行和任务做到一半时的中断。

【部分】下表第三列描述现场问题，第四列包含计划能力，现有运行边界见 §4–8。

| 场景 | 谁、何时 | 现在会怎样 | 框架怎么变 |
|---|---|---|---|
| 跨仓重构 | 仓库主人需要同步改调用方、共享包和测试仓 | 单 cwd/文件白名单会把合法改动判越界，或多个目录互相污染 | 调用显式声明多个 `roots`；每个写任务隔离；越界硬拦，root 内范围漂移记录审计 |
| 三端并行 | 主 agent 把 API、CLI、文档拆给三个外部 agent | 共享目录出现半成品；verify 可能读到别人的中间状态 | 每个 run 有独立 worktree；目录所有权检查重叠；合并各自过三门 |
| plan→实现两阶段 | 先让 agent 读仓库规划，再按计划实施 | resume 参数丢失可能把只读任务带入写阶段；已有事故验证此类风险 | Session 每轮持久化 sandbox/model；resume 重建完整 argv；preflight 检查能力和策略 |
| 断网、限流、长任务 | 网络不稳或 CLI 长时间无输出，主 agent 仍需处理其他事项 | 事件文件增长/截断，进程退出与 result 状态矛盾，人工只能翻日志 | 心跳与事件分开；事件追加写；stalled/failed 有明确判据；detach 唤醒前确保 receipt 落盘 |
| 重启后接手两小时的 run | 仓库主人重启 Pi 后继续未结工作 | 会话上下文已丢，无法判断跑到哪、策略是否变过、产物在哪 | 从 session/ledger、policy、call、receipt、worktree 指针重建短记忆块；详情按需读取 |

### 场景判据

换个场景做同样的事，也要能找回任务证据。

- 任一场景都以 runId 为关联键，调用、策略、事件、验证和产物可互相定位。
- 不能确认外部 CLI 支持的能力时，标记“未确证”，不得静默假设可透传。
- 进入收尾的取消可保留 worktree 和已有产物，receipt 记录 `cancelled` 及原因。

## 3. 系统架构分层

你交给 Pi 一件事：先判断能不能做、在哪做、用谁做，再启动帮手，最后把结论和证据写下来。
**下面这张图就是全部结构**——调度、执行环境、观测都在里面，没有"另外还有三块"。

### 3.1 一条请求穿过所有层

```mermaid
flowchart TD
  Pi["Pi 主会话"] --> Entry["extensions/pi-multi-agent.ts<br/>薄入口：只注册"]
  Entry --> UI["1 接入层 · ui/*<br/>tools / commands / board / questions"]
  UI --> Orch["2 编排层 · run/orchestrator.ts<br/>prepareSpec → spawnOne → finalize"]
  Orch --> Sess["run/session.ts<br/>多轮循环 / steering / cancel"]
  Orch --> Sched["3 调度与租约<br/>run/scheduler.ts · run/leases.ts<br/>并发槽 / Retry-After / 同 thread 互斥"]
  Orch --> Pol["4 策略层 · core/*<br/>sandbox 意图 / 账户与模型 / 补丁白名单"]
  Orch --> Tr["5 传输层 · bridge/*<br/>argv 或 SDK · 事件归一化"]
  Orch --> Env["6 执行环境<br/>worktree · 写守卫 · 单真源挂载 · 隔离配置根"]
  Tr --> CLI["外部 agent：codex / qoder"]
  Env --> CLI
  Orch --> Fact["7 事实层 · store/*<br/>meta / receipt / ledger"]
  Orch --> Obs["8 观测层<br/>heartbeat.json · progress.log · footer【计划】"]
  Fact -. 回执契约 .-> Obs
  Pol -. 能力与权限契约 .-> Tr
```

### 3.2 每层职责（一句话 + 关键文件 + 失败时）

| # | 层 | 干什么（人话） | 关键文件 | 失败时 |
|---|---|---|---|---|
| 1 | **接入** | 人怎么用：派发、看板、查日志、注册登录 | `ui/tools.ts`、`ui/commands.ts`、`ui/board.ts`、`ui/questions.ts`；`ui/setup.ts`【计划】、`ui/footer.ts`【计划】 | 参数或守卫拒绝 → **不 spawn**，直接返回可操作错误 |
| 2 | **编排** | 一次委托跑几轮、什么时候停、谁先谁后 | `run/orchestrator.ts` + `orchestrator/{prepare,policies,recovery,finalize,result-post}.ts`、`run/session.ts`、`run/dag.ts`、`run/validation.ts`、`run/detach-job.ts` | 解析失败 → `skipped`（可能早于回执）；中途异常 → 走收尾补回执 |
| 3 | **调度与租约** | 现在能不能开跑：并发槽、排队、`Retry-After` 冷却、同 thread 互斥 | `run/scheduler.ts`、`run/leases.ts` | 排队或拒绝，**不消耗额度** |
| 4 | **策略** | 用谁的钱/哪个模型/什么提示词/能碰哪些文件 | `core/sandbox.ts`、`core/agents-config.ts`、`core/dispatch-guard.ts`；`core/permissions.ts`【计划】、`core/providers.ts`【计划】、`prompt/*`+`roles/*`【计划】 | 意图冲突/未登记模型 → 派发前拒绝 |
| 5 | **传输** | 怎么把任务交给外部 agent、怎么读回事件 | `bridge/transport.ts`（选路 + 预检）、`bridge/app-server.ts`（codex）、`bridge/sdk-qoder.ts`（qoder）、`bridge/event-log.ts`、`bridge/codex-stream.ts`、`bridge/qoder-stream.ts`（后两者只解析**历史** events.jsonl） | 启动错/超时/取消各有终态；更早的异常可能缺回执（M2.13 补） |
| 6 | **执行环境** | 在哪改、改完怎么合、技能和工具从哪来 | `run/sandbox-guard.ts`、worktree（由 `store/runs.ts` 记录）、`CODEX_HOME`/`--config-dir` 隔离；`core/mount.ts`【计划】 | 逃逸/受保护路径 → `blocked`，保留 worktree |
| 7 | **事实** | 磁盘上谁说了算：回执、台账、会话索引 | `store/runs.ts`、`store/receipt.ts`、`store/ledger.ts`、`store/memory.ts`、`store/metrics.ts`、`store/job-query.ts`；`store/reconcile.ts`、`store/policy.ts`、`store/audit.ts`【计划】 | 写失败不推进终态；缺失由 reconciler 补 orphan【计划】 |
| 8 | **观测** | 现在卡在哪、为什么、谁在动 | `heartbeat.json`、`progress.log`（`run/orchestrator/sdk-attempt.ts` 写）；`store/diagnostics.ts`【计划】、`ui/footer.ts`【计划】 | 停滞 → `stalled`（可续，不判失败） |

### 3.2.1 传输矩阵：**每端一条路**（2026-12-12 裁决）

删掉 `exec` 与 `sdk-codex` 之后，合法传输只有两条，且与 agent 一一对应：

| agent | 唯一传输 | 凭据/进程 | 能力（决定 harness 上限） |
|---|---|---|---|
| codex | `app-server` | 起 `codex app-server` 子进程 | thread 可续 + 审批面 + 插话（steer） |
| qoder | `sdk-qoder` | 常驻 daemon | thread 可续 + 审批面 + 插话 |

被删的两条为什么不合格（判据是**能力**，不是偏好）：

| 传输 | 缺什么 | 后果 |
|---|---|---|
| `exec` | 无 threadId、无审批面、无插话 | 到上游上限即死（换不了气）、命令被 SDK 自动拒、多轮/插话全不可用 |
| `sdk-codex` | 有 thread，但无审批面、无插话 | 能续不能批，能力仍少一半；且让 codex 出现第三条路，每条都要单独验 |

**不做降级**：某条传输不可用时**硬失败**，不再静默换一条能力残缺的路。代价用预检补齐——
派发前检查「CLI 是否存在 / 该 agent 的子命令是否存在 / 是否已登录」（端口占用不在预检内：两条传输都由 SDK 自行管理连接），
四种原因给四条可执行修复提示。判据：**错误信息里必须出现能照做的动作**，
否则等于把"静默降级"换成"静默失败"，稳定性没有真正提高。

**为什么这是稳定性的提升**：路径数从 4 降到 2，每条能力只实现一次、只验一次；
不存在"两套实现行为不一致"和"某台机器偷偷走了另一条路"这两类故障。

### 3.3 谁写哪些文件（事实的归属）

```mermaid
flowchart LR
  Runner["bridge/app-server.ts / sdk-qoder.ts"] --> Identity["attempt.json<br/>ownerPid / attemptId / jobId / threadId"]
  Runs["store/runs.ts · judgeLiveness"] --> Identity
  Runner --> Events["events.jsonl<br/>逐行追加，可轮转"]
  Runner --> HB["heartbeat.json<br/>phase / 最后活动"]
  Runner --> Prog["progress.log<br/>人看的阶段摘要"]
  Final["orchestrator/finalize.ts"] --> Rec["store/receipt.ts"]
  Rec --> Receipt["receipt.json<br/>五态 + 产物 + 命令 + next"]
  Final --> Led["store/ledger.ts"]
  Led --> Md["ledger/<仓库>.md<br/>人读的台账；JSONL 双写【计划】"]
  Identity --> Readers["store/runs.ts 判活 · core/resume-run.ts"]
  Receipt --> Reader2["readReceipt / 合并消费者【计划】"]
  Md --> Brief["下一次 brief 的上下文"]
```

| 文件 | 谁写 | 谁读 | 一句话 |
|---|---|---|---|
| `attempt.json` | `core/run-identity.ts`（**唯一写者**：fencing、会话 id、结算状态） | 判活、`/codex resume`、提问归属 | 这次 attempt 的运行时身份（ownerPid / attemptId / jobId / threadId）；`meta.json` 已在 C2 删除 |
| `events.jsonl` | runner 逐行追加 | 人（排障）、诊断【计划】 | 过程流水，只追加不改写 |
| `heartbeat.json` | runner | 停滞判定、看板 | 还活着的证据（phase 分档，`finalizing` 静默不算卡死） |
| `progress.log` | runner | 人 | 阶段摘要，模型不看 |
| `receipt.json` | `store/receipt.ts`（先写回执再改终态） | 人、合并门、恢复逻辑 | **唯一结论**：五态 + 产物 + 命令 + `next` |
| `ledger/<仓库>.md` | `store/ledger.ts` | 下一次 brief | 人读的历史（JSONL 双写属 M5.8） |

### 3.4 两条横切：契约与治理

**契约**（层与层只通过这些说话）：

- **对账（call ↔ result 成对）**：每一次"发起"都必须在磁盘上留下一条对应的结果，**失败也算结果**。
  现有落点：`receipt.json`（派发）、编排日志的 `orchestration.question` 事实（提问/答复/取消/通知）、`codex-jobs/<job>.json`
  （作业逐任务快照）、`discussion/r<n>.jsonl`（讨论每个参与方每轮一条）。
  **新功能必须回答**：它的发起动作在磁盘上的对应结果是什么？缺结果时判什么状态？
  计数对账（`dispatches == 成功条目 + 失败条目`）是硬判据，不是"部分完成"。
- **回执**：五态 `done|blocked|failed|stalled|cancelled` + `artifacts/checks/commands/reason/next`（SPEC-001）
- **事件**：`AgentEvent` 归一化，未知类型记 `unknown` 不静默丢（SPEC-010）
- **能力**：`capabilities.json`（版本 + 支持的 flag + SDK 版本），探测不到就不传（SPEC-004）
- **权限**：意图 → 方言映射 → 运行期写守卫，三层缺一不可（SPEC-007）

**治理**：SPEC 先行（`docs/specs/`）、派发期间冻结提交、可写白名单。

**单一真源（SPEC-015，2026-12-12 修订）** 属于第 6 层：默认 **mount=none**——Pi 不再往外部 CLI 的
home 注入任何东西。skills 只维护 `~/.pi/agent/skills`，派发时作为**只读根**追加进 `--add-dir`
（`sandbox=read` 一律不加）；MCP 只维护 `~/.pi/agent/mcp.json`，任务用 `withMcp` 名单显式 opt-in
（qoder 投递 per-attempt 快照；codex 只审计不投递，回执记 `capability.granted`）。
`/agent mount` 只剩存量清理：marker 驱动、幂等、apply 前备份，旧/未知 marker 视为用户所有只报 conflict。

### 3.5 四条边界约束（防止层与层串味）

1. **传输层不写盘**：只产出事件流；落盘一律走事实层
2. **事实层不起进程**：只记事实，不 spawn
3. **策略层是纯函数**：同一输入必得同一输出（可单测、可快照）
4. **接入层不写业务磁盘**：命令只调编排层 API
5. **core 只放契约与纯逻辑**：需要读心跳/写回执/合成 RunResult 这类活，都下沉到 `store` 或
   `core/report-result.ts`。2026-12-10 的反向依赖就是这么清掉的——`core/reconcile-runs.ts`
   为了"补一条回执"必须 import store 与 run，于是 core 依赖了上层；把文件搬到 `store/` 后
   `ARCH-MAP` 回到 **0 反向依赖 / 0 环**。
6. **run 不 import ui**：需要重画 footer 这类 UI 动作，走装配根注入的回调（`state.refreshAgentStatus`），
   不直接 import `ui/agent-status`。

## 4. 一次派发的生命周期

从按下派发到拿到结果，中间每停一次，磁盘留下的线索都不同。

【部分】实线展示现有主路径。启动前的正式调用单 `call.json` 和统一终态发布仍见 SPEC-001。

```mermaid
sequenceDiagram
  participant Pi as Pi 主会话
  participant Tools as ui/tools.ts
  participant Run as run/orchestrator.ts
  participant Bridge as app-server / sdk-qoder
  participant CLI as 外部 CLI
  participant Store as finalize.ts 与 store
  Pi->>Tools: 提交 delegate
  Tools->>Run: runBatch
  Run->>Run: 解析权限、旧会话、目录，准备 briefing
  Run->>Bridge: runCodex(argv, cwd, prompt)
  Bridge->>CLI: 启动并送入任务说明
  CLI-->>Bridge: 输出事件与退出结局
  Bridge-->>Run: 写 meta.json，返回运行结果
  Run->>Run: 按配置验证、预算内重试或修复
  Run->>Store: 记账、补丁与回执
  Store-->>Tools: 返回运行结果
  Tools-->>Pi: 返回摘要及文件指针
```

【已实现】表示该行为有当前代码路径。【部分】表示部分路径已有。【计划】表示规范或路线图目标。§5 的上游实测只证明所列测试行为。

### 4.1 十步，每步都能回答磁盘上多了什么

出错时先找最后留下的文件，再决定重试会不会重复工作。

| # | 步骤 | 谁做 | 状态 | 正常磁盘后果 | 失败留下什么 | 下一次重试 |
|---|---|---|---|---|---|---|
| 1 | 收参数、判可派发 | `ui/tools.ts` | 【部分】完整预检待接 | 入口检查无新 run 文件 | 早拒时只有工具错误 | 修正请求后重新过入口 |
| 2 | 解析旧会话 | `run/orchestrator.ts` | 【部分】已有线程索引 | 按名称查 `codex-threads.json` | 找不到时未写新 run 回执 | 更正名称或用已知线程 ID。换目录时 Codex 可走 fork，即从旧会话分支 |
| 3 | 决定可读写意图和运行目录 | `core/sandbox.ts`、`run/orchestrator.ts` | 【已实现】 | 这一步先解析意图 | 权限与只出计划的意图冲突时可直接返回 `skipped` | 修正意图后重新计算 |
| 4 | 持久化启动依据 | `run/orchestrator.ts`；SPEC-001 | 【部分】任务说明已写；正式调用单【计划】 | `briefing.md`，结构化模式可有 `result.schema.json` | 文件写入有降级路径，正式 `call.json` 尚无 | 重新准备说明和参数。表中第 5 步的目录实际先于说明文件准备 |
| 5 | 准备隔离目录 | `store/runs.ts`、`run/orchestrator.ts` | 【部分】按请求及批量策略创建 | 独立 Git 工作目录（worktree）与基线信息 | 创建错误可早退，未必有 `receipt.json`；检查 Git 工作目录列表 | 修正 Git 条件再派；核对已有目录和修改 |
| 6 | 选路并启动 | `bridge/transport.ts`（预检与选路）、`bridge/app-server.ts` | 【已实现】两条传输各自起进程/daemon | 先打开日志与心跳，收尾快照记 `argv` | 子进程启动错误可走收尾；准备异常可能只留下说明或日志 | 先查进程及现有证据。可识别的传输故障才可能走预算内恢复 |
| 7 | 收事件和心跳 | `bridge/app-server.ts`·`bridge/sdk-qoder.ts` | 【已实现】 | `events.jsonl`、`heartbeat.json`、`commands.json` 按相应路径留下线索 | 日志可能截断。超时或停滞保留已写事件 | 确认进程已退出后按线程续跑或带摘要重派 |
| 8 | 收尾验证 | `run/validation.ts` | 【部分】验证路径由 `PI_CODEX_VALIDATE=1` 启用 | `validation.json` 记录校验结果 | 例如验收命令非零，最终结果可变为 `failed`。早期 `meta.json` 仍可能是 `completed` | 修正改动并重验。仅受支持的报告修复可在同 run 内尝试 |
| 9 | 写本次回执 | `run/orchestrator/finalize.ts`、`store/receipt.ts` | 【部分】覆盖到达收尾的终态 | 临时文件改名为 `receipt.json` 后返回 | 可能只剩快照、台账或临时文件 | 先查已有工作与进程。自动补回执【计划】 |
| 10 | 核对台账与最终结论 | `run/orchestrator/finalize.ts`、`store/receipt.ts` | 【部分】实际顺序为快照 → 验证 → 记账 → 回执 | `meta.json`、适用时写仓库台账 | 快照、台账、回执可能只写了一部分 | 手工比对旧 run。跨重启同请求键复用已有 run【计划】M4.6 |

### 4.2 一次真实派发长什么样（2026-12-08 实测）

一次短任务结束后，报告和回执各自有自己的文件。

```text
run mxeqf3ip-smoke-after-reload  23.1s  ↑37k(cached 18k) ↓357
argv  exec -C ~/workspace/pi-multi-agent -s read-only --json …
磁盘  meta.json  events.jsonl  heartbeat.json  commands.json
      validation.json  report.md  receipt.json
回执  status=done · artifacts=[report·…] · commands=[{git rev-parse…, exitCode:0}]
```

### 4.3 三条一致性规则

记录写到一半就断了，也得知道哪些结论可以信。

1. **终态收敛【计划】**应先落回执再发布编排终态。当前 runner 快照早于最终验证与回执，现场判读应分别检查。
2. **JSON 原子写**（`.tmp` + rename），**JSONL 只追加**；持久化失败不许伪报成功。
3. **每个终态都可被机器消费**：`done|blocked|failed|stalled|cancelled` + `reason` + `next`，禁止只留一句人话。

### 4.3.1 范围口径只有一份：顶层默认值 + 步骤覆盖

`task` / `tasks` / `chain` 是三种派发形态，但"这批活在哪跑、改哪些文件、按什么验收"只有一套口径。

| 位置 | 谁解析 | 事实 |
|---|---|---|
| 顶层默认值（`cwd`/`files`/`creates`/`acceptance`/`context`/`verify`…） | `core/dispatch-defaults.ts` 的 `sharedDefaults()` | 白名单常量 `BATCH_DEFAULT_KEYS`；**不含** `task`/`tasks`/`chain`/`resumeRun` 这类派发形态字段 |
| 合并 | `mergeDispatchStep(params, step, role)` | 顶层默认 < 步骤字段；`undefined` 不注入（否则会覆盖下游的默认判定） |
| 校验 | `core/brief-lint.ts` | `files` 按**该步骤** `cwd` 解析；路径比较先归一化成相对路径，段边界后缀命中即视为已声明 |
| 验收 | `run/validation.ts` | 拒绝表（仓外 / `.git` / `node_modules` / `.env*`），不是白名单 |

为什么不再做"step N 继承 step N-1 并累积"：累积会让每一步的写范围取决于执行顺序，
排错时无法从 spec 直接看出它能写什么。默认值 + 显式覆盖是唯一可预测的语义。

踩过的坑（`docs/ISSUES.md` 2026-12-10 三条）：批量分支曾经只 spread `preflightOptions()`，
顶层 `cwd`/`files` 在 `tasks`/`chain` 分支被整批丢弃 → 预检退回 session cwd 解析 → 4 个并行任务
全部判"文件不存在"；chain 的 step schema 当时也没有 `files`/`cwd` 字段。回归用例：
`test/regressions/20261210-dispatch-defaults.test.ts`。

### 4.4 两条协议传输，同一编排契约

**共通八步**（app-server 与 sdk-qoder 都一样）：

```text
1 收参数 + 预检 → 2 定位会话 → 3 建 worktree → 4 执行（唯一分叉点）
→ 5 事件归一化 → 6 校验三门 → 7 写回执 → 8 推进终态
```

| 环节 | Codex app-server | Qoder sdk-qoder |
|---|---|---|
| 启动 | 预检 CLI / app-server / auth，建立或复用 JSON-RPC 连接 | 检查 PAT 与租约，加载 SDK 并复用常驻 daemon |
| 续跑 | `thread/resume` / `thread/fork` + `turn/start` | SDK `resume` / `forkSession` |
| 事件 | JSON-RPC 通知映射成 `AgentEvent` | SDK 类型化消息映射成同一 `AgentEvent` |
| 参数 | cwd、sandbox、model、effort、outputSchema | model、cwd、permissionMode、MCP、contextWindow |
| 中途插话 | `turn/steer`，校验 expectedTurnId | prompt async iterable 的输入流 |
| 取消 | 关闭连接与子进程，必要时 `turn/interrupt` | 控制面 interrupt / cancel |
| 心跳 | 每个统一事件刷新 heartbeat；连接池有独立生命周期 | 每个统一事件刷新 heartbeat；daemon 可跨 run 存活 |

```mermaid
sequenceDiagram
  participant O as 编排层
  participant C as Codex app-server
  participant Q as Qoder daemon
  O->>C: initialize → thread/start|resume → turn/start
  C-->>O: item/completed / tokenUsage / turn/completed
  O->>Q: query({prompt, auth: PAT, resume?})
  Q-->>O: system / assistant / result
  O->>O: 统一事件 → 校验三门 → 写回执
```

**不管走哪条，回执必须一样**：同一份 `receipt.json`（五态 + artifacts + checks + commands + reason + next），
`transport` 只会是 `app-server` 或 `sdk-qoder`。预检、握手和事件流失败都保留原通道事实，不换传输重放。


## 5. 会话与中途纠偏

给正在做事的帮手补一句话，得知道它是现在能听见，还是下一轮才能听见。

会话（session）连接多轮执行（turn）；中途纠偏（steering）是在任务期间送入新方向。

### 5.1 为什么需要它

任务做久了，原来的方向和约束可能需要调整。

派一个 20 分钟的任务，中途你很可能发现三件事：**模型档位选错**、**它要动一个不该动的文件**、**方向整体偏了**。
当前可等它结束后显式续跑，也可先取消再评估如何接手。

Session 要解决的就是：**同一个任务能接着说，而不是重新说。**

### 5.2 四个词（用一趟出差打比方）

把整件事、每一次开工和中途补充的要求分开看。

| 词 | 是什么 | 打比方 | 落在哪 |
|---|---|---|---|
| **Session** | 一次完整委托，跨多轮 | 一次出差 | `sessionId`，贯穿多个 run |
| **Turn** | 真正启动一次 CLI（`exec` 或 `resume`） | 出差里的一趟航班 | `codex-runs/<runId>/` |
| **Policy** | 这一轮用的角色/模型/边界/skills | 这趟航班的行李规定 | `policy.jsonl`（一行一次变更） |
| **Steering** | 中途插进去的话 | 途中给同事发微信 | 回执的 `steering[]` |

一句话：**Session 装多个 Turn，每个 Turn 用一份 Policy，Steering 是 Policy 之外追加的话。**

### 5.3 关键限制：CLI 是一次性进程

这条普通命令收完输入后，要等它结束才能接着说。

`codex exec` 一旦跑起来，**没法像聊天那样插话**——这是上游能力，不是我们的选择。
所以只有两种生效时机：

| 时机 | 什么时候能做到 | 代价 |
|---|---|---|
| **本轮立即生效** | codex：app-server 协议已确证（`turn/steer`），桥接待接；qoder：SDK daemon 需显式凭据（PAT），未接 | 最省，但依赖上游 |
| **下一轮生效**（当前命令行路径） | exec 结束后用 `resume` 继续同一 thread | 多一次进程启动，缓存命中取决于账户、模型与前缀 |

规矩：**拿不到能力证据就按"下一轮"**，并在回执里写 `deliveredAtTurn`。**不许假装送到了。**

### 5.4 一个完整故事（这套机制的全貌）

先做一轮，期间收到的新要求留到第二轮再交过去。

【计划】下面是自动会话的目标示例。

```text
09:00  派发
       delegate({ task:"按计划写 12 个文件", sandbox:"workspace" })
       → Turn 1 开始，argv: exec -C … -s workspace-write -m gpt-6.1-sol

09:03  发现模型选错 → mutate({ model:"gpt-6.2-sol" })
       → 入队 + 写 policy.jsonl
       → Turn 1 不打断（已经在跑），记录 effectiveAtTurn=2

09:05  发现它要动不该动的文件 → steer("只新增 docs/changes/，不许改 current-architecture.md")
       → 入队（FIFO），等 Turn 1 收尾

09:20  Turn 1 结束（写完 6 个文件）→ 组 Turn 2：
       resume 同一 thread + 追加 steering 到 prompt 尾部 + 应用新 model
       → 稳定前缀不变，缓存继续命中

09:38  Turn 2 结束 → 全部完成
       → receipt: status=done
         steering[] = [{text:"只新增…", applyAt:"next-turn", deliveredAtTurn:2, outcome:"applied"}]
         policyChanges[] = [{field:"model", from:"gpt-6.1-sol", to:"gpt-6.2-sol", effectiveAtTurn:2}]

09:40  你决定不再继续 → 什么都不用做，Session 自然结束
```

反例：如果 09:15 你判断方向彻底错了：

```text
cancel()
  → 置标志：不再启动新 turn
  → SIGTERM 进程组 → 等 2s → SIGKILL
  → 保留 worktree / events.jsonl / 已产出的文件
  → receipt: status=cancelled, next="resume 同一 thread，或带 handoff 摘要重派"
```

### 5.5 机制：steer 在非交互 CLI 上怎么可能是真的

把没送进去的新话带到下一次开工。

### 5.5.1 先承认事实：`codex exec` 不是交互终端

这条命令只在开头收一次任务说明。

我们的调用方式是**非交互**的：

```bash
codex exec -C <cwd> -s workspace-write --json --skip-git-repo-check -m gpt-6.2-sol -  < turn1.md
                                                                                      ↑
                                                        prompt 一次性从 stdin 读完，然后 **关闭 stdin**
```

进程启动时把 stdin 读到 EOF 就定格了。**之后你往 stdin 再写任何东西都不会被读到**——
所以"像微信一样在它跑的时候插一句话"在 `exec` 里做不到，这不是实现偷懒。

同理，往文件里写消息让它轮询也不行：`exec` 不轮询任何文件。

### 5.5.2 那 steer 到底怎么实现：turn 边界接力

上一轮结束后，拿着原来的对话编号送入新要求。

【计划】图和伪代码是自动接力；显式续跑已有。

关键事实：**codex 的会话（thread）是持久化的**，`resume <threadId>` 会带着完整上下文继续。
所以 steer 不是"插话"，而是"**这一轮结束后，用 resume 说下一句**"。

```mermaid
sequenceDiagram
  participant U as 你
  participant O as run/session（我们的循环）
  participant Q as steering.jsonl
  participant C as codex 进程

  U->>O: delegate(task, sandbox=workspace)
  O->>C: Turn 1：exec ... -  < turn1.md（stdin 关闭）
  C-->>O: 事件流首行 thread.started{thread_id}
  O->>O: 记下 threadId（后续 resume 用）

  U->>O: steer("只新增 docs/changes/，别改 current-architecture.md")
  O->>Q: 追加 {ts, text, applyAt:"next-turn", deliveredAtTurn:null}
  Note over C: 仍在跑，**这句话现在送不进去**

  C-->>O: Turn 1 退出（写了 6 个文件）
  O->>Q: 取出未送达的 steering
  O->>O: 组 Turn 2 prompt = 固定头 + steering 增量 + 未完成目标
  O->>C: Turn 2：exec ... resume <threadId> -  < turn2.md
  Note over C: 上下文延续（thread），前缀缓存继续命中
  C-->>O: Turn 2 退出
  O->>Q: 标 {deliveredAtTurn:2, outcome:"applied"}
  O-->>U: receipt：steering[] 两条都在，status=done
```

实现的伪代码（对应已落地的 `run/session.ts`：队列 + 组 prompt + 是否需要下一轮；进程编排在 M3.1）：

```ts
async function runSession(spec: TaskSpec, policy: Policy) {
  let threadId = spec.resume ? registry[spec.resume]?.threadId : undefined;
  for (let turn = 1; turn <= policy.budget.maxTurns; turn++) {
    const deltas = steering.drainUndelivered();          // 上一轮期间攒下的消息
    const prompt = compileTurnPrompt({ spec, policy, deltas, turn });  // 固定头 + 增量
    const run = spawnAgent(buildArgv(spec.agent, { cwd, sandbox, model, resumeThread: threadId }), prompt);

    for await (const ev of run.events) {
      if (ev.kind === "thread.started") threadId = ev.threadId;   // 首轮捕获
      state.apply(ev);                                            // 事件驱动状态机
    }

    steering.markDelivered(deltas, turn);                 // applied / dropped 写回执
    if (!needsAnotherTurn(run, steering)) break;           // 没新指令且目标达成 → 结束
    policy = applyPolicyChanges(policy, turn + 1);          // mutate 在这里生效
  }
}
```

【已实现】下面按 `core/argv.ts` 的真实顺序展开两个 Codex 命令。占位参数代表本机路径或首轮返回的线程 ID。两轮同目录、工作区可写，显式选同一模型；首轮与续轮在不同 run 目录。若换目录且旧目录已登记，编排改走 `fork`。

```bash
codex exec -C "$workspace" -s workspace-write --add-dir "$workspace" \
  --json --skip-git-repo-check -o "$first_run/last.md" -m gpt-6.2-sol - < "$first_prompt"

codex exec -C "$workspace" -s workspace-write --add-dir "$workspace" \
  resume "$thread_id" --json --skip-git-repo-check -o "$second_run/last.md" -m gpt-6.2-sol - < "$second_prompt"
```

| 证据 | 首轮 | 续轮 |
|---|---|---|
| `meta.json.argv` | 无 `resume`，带显式目录与权限 | `resume` 前仍有目录与权限 |
| `meta.json.threadId` | 保存外部工具返回的 ID | 用该 ID 延续对话 |
| `receipt.json.runId` / `callId` | 本轮各有独立标识 | 使用新 run 的标识 |
| `receipt.json.resumedFrom` | 通常省略 | 保存请求里的 `resume` 引用，可为别名。实际解析结果看 `argv` |
| `receipt.json.status` / `sourceStatus` | 若通过收尾可为 `done` / `completed` | 由续轮自己的进程和验证决定 |
| `receipt.json.steering[]` | 【计划】SPEC-001/002 的送达账 | 【计划】送达后记 `applyAt:"next-turn"`、`deliveredAtTurn:2`、`outcome:"applied"`；拒绝送达记录 `dropped` 与原因 |

最后的 `-` 表示从标准输入读取任务说明。续轮收到的新指令在标准输入里；`meta.json.argv` 能证明启动参数，送达效果要用续轮结果核对。

`turn2.md` 长这样（小、只含增量，所以便宜）：

```markdown
继续上一轮，不要重述已完成的部分。

## 期间新增的指令（按顺序执行）
1. 只新增 docs/changes/ 下的文件；不许修改 docs/current-architecture.md。

## 仍未完成
- 03-feishu-and-intraday.md（未开始）
```

**为什么这样也算真 steer**：模型下一轮看到的就是新指令，而且**上下文没丢**（thread 延续）。
要验证它真的生效，只需要看 Turn 2 的 `last-2.md` 里是否遵守了新约束。

### 5.5.3 已经验证过的两个事实

实测能拿到旧对话编号，也能用它接着做。

| 事实 | 验证方式 |
|---|---|
| `resume <id>` 能带着上下文接新 prompt | 2026-12-08 实测：先建会话，再 `exec … resume <id> -` 给新 prompt，成功按新指令创建文件 |
| 首轮能拿到 `thread_id` | 同一次实测，`thread.started` 事件首行就有 |

### 5.5.4 本轮干预的上游证据

要让正在做事的帮手立即听见新指令，得先确认外部工具接得住。

- **codex app-server【计划接入，协议已实测】**。本机 codex 0.172 的 `generate-json-schema` 导出 331 个 schema，包含 `turn/start`、`turn/steer`（`threadId`、`expectedTurnId`、`input[]`）、`turn/interrupt`、`thread/start`、`thread/resume`、`thread/fork`、`thread/injectItems`、`thread/goal/set`、`Command/exec/write` 与 `Command/exec/terminate`。schema 确认接口，桥接握手及送达验收仍属【计划】。
- **qoder SDK 后台进程（daemon）【部分】**。Pi 已实测官方 npm 包 `@qoder-ai/qoder-agent-sdk` v1.0.61 可安装、可 import，包依赖 `@modelcontextprotocol/sdk`。该版本 README 描述 qodercli daemon 上的双向 JSONL，`query()` 流式返回消息并支持交互会话、工具、权限、cwd、MCP 和 hooks。 `query({prompt})` 接受 async iterable，协议形态允许持续送入消息，本轮 steering 的实际送达仍待验证。

  **2026-12-08 实测（两次）**：SDK 可装可 import；`qodercliAuth()` + `pathToQoderCLIExecutable` + `env` 都试过，
  最终返回 `result subtype=error_during_execution`，`errors: ["Authentication required. Log in with qodercli login or provide valid SDK credentials."]`，
  `terminal_reason: "auth_required"`。也就是说：**daemon 起得来，但没拿到凭据**；`qodercliAuth()` 没有接上本机 CN 版的登录态。
  官方 README 给出的三条路是：PAT（CN：`https://qoder.cn/account/integrations` → `QODERCN_PERSONAL_ACCESS_TOKEN`）、
  Service Account、或本地 `qodercli` 登录态。前两条要用户去网页拿 token——这正是注册流程要引导的（SPEC-013）。
- **qoder 控制面【SDK 类型已核对】**。 `dist/types/control.d.ts` 暴露 `interrupt`、`setPermissionMode`、`setModel`、`setGoal`（含 `goalMaxTurns`）、`addDirectories`、`reloadSkills`、`reloadPlugins`、`mcpSetServers`、`mcpStatus`、`mcpReconnect`、`getUsageInfo`、`getContextUsage`、`sideQuestion`、`endSession` 和 `rewind`。daemon Query 的 `permissionMode` 接受 `default`、`acceptEdits`、`auto`、`bypassPermissions`，传入 `dont_ask` 会抛错。
- **首次 qoder 探针【已实测失败】**。以 `qodercliAuth()`、模型 `DeepSeek-Flash`、权限 `acceptEdits` 发起多轮调用，首次返回 `result subtype=error_during_execution`。鉴权是否需要指定 config-dir、是否卡在 daemon 初始化均未确证。
- **当前桥接【部分】**。仍走 exec 的 turn 边界，用户可以等待本轮结束后显式 resume。紧急纠偏可先取消并核对已写产物，再按有效策略续跑或重派。自动投递、持久化策略和本轮注入的接入进度见 §5.7。

### 5.6 五种结束结论

任务结束以后，有时可以从原处接着做，有时要先修故障，有时得等人决定。

终态是这次派发结束时的结论。续跑是发起一次新执行，并尝试接上原工具保存的对话（thread）。先确认旧进程已退出、线程仍可用、目录及账户匹配。五种回执值与 SPEC-001 一致；`meta.json.status` 仍用代码内部状态，模型报告的 `structured.status` 另有自己的含义。

| 状态 | 含义 | 谁把它改到这个状态 | 磁盘上能看到什么 | 你该做什么 |
|---|---|---|---|---|
| `done` | 这次达到了完成条件 | 编排收尾用 `store/receipt.ts` 把 `completed` 映射为 `done` | `receipt.json.status=done`，`sourceStatus=completed`，有产物索引或无产物说明 | 本次不可续；后续任务仍可引用同一 thread，写入产物合并前过三门 |
| `blocked` | 某个前置条件没放行 | `receiptStatusOf` 把进入收尾的 `skipped` 映射为 `blocked` | 有回执时看 `reason` 和 `sourceStatus=skipped`。更早的拒绝可能只有工具结果 | 需人介入，补条件后重派 |
| `failed` | 进程或收尾遇到明确错误 | runner 判 `failed` 或 `capped`，编排可因验证改成 `failed`；已归类的 `orphaned` 也映射到此态 | 看 `receipt.json.reason`、`sourceStatus`、`commands`，有校验记录再看 `validation.json` | 先诊断并修错，再重派。现场保留供检查 |
| `stalled` | 等不到足以确认完成的进展 | runner 判 `timeout` 或 `stalled`，回执统一映射为 `stalled` | 查 `heartbeat.json`、事件尾部和 `sourceStatus` | 确认旧进程退出且 thread 可用后可续。否则带已有进展重派 |
| `cancelled` | 收到了明确停止请求 | runner 判 `aborted`，回执映射为 `cancelled` | 有回执时 `sourceStatus=aborted`。已有日志和工作目录可能保留 | 需人决定是否继续。若决定继续，再查线程与产物 |

【部分】图中 `queued` 和 `finalizing` 是排队与收尾阶段，按 SPEC-010 表达流程。标签中的可续表示操作者能发起续跑。

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: 获得执行位置
  queued --> blocked: 跳过且进入回执收尾
  running --> finalizing: 收到退出或终止结局
  finalizing --> done: completed
  finalizing --> failed: failed / capped / orphaned
  finalizing --> stalled: timeout / stalled
  finalizing --> cancelled: aborted
  finalizing --> blocked: skipped
  state "done · 本次不可续" as done
  state "failed · 修错后重派" as failed
  state "stalled · 核对后可续" as stalled
  state "blocked · 需人介入" as blocked
  state "cancelled · 需人决定是否续" as cancelled
  note right of finalizing
    进程快照可以先写。
    最终回执采用验证和恢复之后的结果。
  end note
```

【部分】两条有仓库证据的轨迹：

- **失败**：§11.1 记录的并行写任务遇到主仓基线改变。当前对应代码路径是 runner 先写 `meta.json.status=completed`（若进程已正常结束）→ `validation.json` 记录 `base-drift` → 编排更新同一 `meta.json.status=failed` → `receipt.json.status=failed`、`sourceStatus=failed`。这是按现行代码重建的轨迹，历史事故的逐文件写入顺序未确证。
- **成功**：§4.2 记录的 `mxeqf3ip-smoke-after-reload` 留下 `receipt.json.status=done`、报告产物和退出码为 0 的命令。按 `store/receipt.ts` 的真实映射，此回执对应 `sourceStatus=completed`。两种映射也有 `store/receipt.test.ts` 覆盖。

常见误判：

- `blocked`：队列准入跳过并进入收尾会映射为 `blocked`；更早的未知账户拒绝可能没有回执。
- `failed`：验收命令退出码为 1 时，启用验证的当前路径可判 `failed`；SPEC-001 的目标分类可用 `blocked` 表达验收无法放行。
- `stalled`：Codex 退出码为零但未见 `turn.completed`，当前 runner 仍可能判停滞。
- `cancelled`：操作者取消后即使留下了报告，终止来源仍是 `aborted`，回执是 `cancelled`。

### 5.7 当前实现范围

今天可手工接下一轮，也可通过 `PI_AGENT_MAX_TURNS` 显式开启自动多轮；默认 `1` 保持单轮。

| 能力 | 状态 |
|---|---|
| 单轮派发 + `resume` 同一 thread | 【已实现】 |
| 取消（`/codex jobs cancel`） | 【已实现】后台 job 入口 |
| 多轮自动循环（Turn 1 结束自动组 Turn 2） | 【已实现】`completed` 且未交报告时续轮；默认关，上限耗尽记 `turn-limit` |
| steering 入队、送达、回执 `steering[]` | 【已实现】独立四轮上限，与自动多轮预算分开 |
| `mutate` 热改 + `policy.jsonl` | 【计划】M3.2 |
| 本轮立即注入 | 【计划】默认走登录 + SDK（Codex SDK 已独立跑通，Qoder 需 PAT 验证）；exec 是拒绝登录/验证失败时的兜底，只能 turn 边界 |

自动多轮由 `run/session-loop.ts` 统一负责：只有 `completed` 且 `readSubmittedReport(runDir)` 仍为空才发起下一 turn；`timeout` 先由 `continueAfterCeiling` 处理，`continuations` 跨 turn 累加但不与 `turns` 混算。**所有**拿到 threadId 的路径（单次带 resume、续跑、答案恢复、多轮）都在 attempt 起点获取 `~/.pi/agent/thread-leases/<threadId>.json`；拿不到时按 `PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS`（默认 30s）有界排队并写 `progress.log`，终态按 attemptId 释放（释放晚于会话关闭；qoder 侧另有 `bridge/session-close-barrier.ts` 兜住 cancel 在飞那段）。app-server 在非终态保留 daemon writer，但每个事件 generator 的本地监听仍正常清理；撞 writer 锁时，活 lease 只退避，失效 lease 才走 `thread/unsubscribe` 兜底。

### 5.8 三条边界

中途改要求时，要能查到谁改了什么、什么时候送到。

【计划】完整会话策略遵循三条规则。

1. **只能收紧**：sandbox 变严、skills/MCP 列表变小、预算减少；放宽要人确认（ADR-002）
2. **不许静默丢**：已结束的会话再 `steer` → `dropped` + 明确原因
3. **不破缓存**：steering 只追加到 prompt 尾部，不重写稳定前缀

## 6. 隔离工作目录与合并三门

几个人同时改同一个仓库时，先各自改，收成果时再逐项检查。

【部分】独立 Git 工作目录叫 worktree。三门分别检查验收命令、受保护路径及范围和基线变化。下图是 SPEC-008 的目标流程，当前运行验证拒绝的回执映射见 §5.6。

```mermaid
flowchart LR
  T[写任务] --> W[createWorktree<br/>baseSha=HEAD]
  W --> A[agent 在 worktree 改]
  A --> V{verify 通过?}
  V -- 否 --> K[保留现场 receipt=blocked]
  V -- 是 --> P{protected / 逃逸?}
  P -- 命中 --> K
  P -- 干净 --> D{主仓 HEAD 移动?}
  D -- 是 --> K2[base-drift 停止]
  D -- 否 --> M[生成 patch → 人触发 merge]
  M --> H[人执行 commit + push]
  H --> L[ledger 记 merged]
```

图注：verify、protected、drift 全部通过后才进入人工合并，失败时 worktree 保留。

| 门 | 检查 | 未通过时 |
|---|---|---|
| verify | 只接受本 run 实际执行的检查命令及退出码 | blocked；不生成可合并 patch |
| protected | 检查改动路径是否命中不可写清单；例外必须列入 relaxed | blocked；列出路径与授权来源 |
| drift | 检查是否逃出任一 root、是否违反基线或任务策略 | blocked；保留 worktree 和 patch |

- 【部分】当前显式 `worktree:true` 或符合批量隔离策略才创建独立工作目录。创建时绑定基线（`baseSha`，起始提交）；默认覆盖全部写任务是 SPEC-008 的目标。
- 【部分】运行验证能识别写任务的 `base-drift`。合并入口还需按 SPEC-008 统一复核当前基线和派发回执。
- 【部分】人工触发合并使用 `git apply --3way`。统一三门、冲突回执和 ledger 合并事件仍属计划。部分验证成功路径写独立的 `merge.json`。
- 框架永不 commit、push 或 rebase；合并只落到工作区，提交由人执行。
- 并行写任务声明的第一层目录不得重叠；有重叠时串行执行。
- 【计划】成功现场保留 7 天，失败现场供复核。清理策略见 SPEC-008。

## 7. 权限与接管等级

先定帮手能做哪类事，再定它能在哪些地方做，最后列出碰不得的文件。

【部分】SPEC-007 把权限分成三层。沙箱（sandbox）表示读写意图，合法根（roots）是允许操作的目录，受保护路径（protected）是额外的禁止项。

```mermaid
flowchart TD
  Intent["意图 · read / workspace / full"] --> Roots["目录 · roots，通常从当前目录开始"]
  Roots --> Protected["敏感路径 · protected"]
  Roots -->|越过所有根| Reject["拒绝或报告违规"]
  Protected -->|命中禁止项| Reject
  Protected -->|通过| Audit["按 onDrift 审计范围变化"]
```

【计划】下面的等级图描述框架最终能接管多少外部工具设置。

```mermaid
flowchart TB
  Probe[探测 CLI 能力<br/>--help/version/plugin list] --> L3{能替换 system prompt<br/>且原生 skills/MCP?}
  L3 -- 是 --> Q[L3 全接管<br/>qoder: --system-prompt + skills link + --mcp-config]
  L3 -- 否 --> L2{能自定义配置根?}
  L2 -- 是 --> C[L2 隔离接管<br/>codex: CODEX_HOME + AGENTS.md + plugins + mcp]
  L2 -- 否 --> L1[L1 仅注入<br/>brief 里放角色与 skills 索引]
  Q --> R[回执写明 level 与未启用能力]
  C --> R
  L1 --> R
```

图注：运行时依据已探测能力选择接管等级，能力不足时降级并在回执中明示。

### 权限模型

给多大的活动范围，要在启动前讲清楚。

| 维度 | 默认 | 说明 |
|---|---|---|
| sandbox | `workspace` | 仓库内可写；写任务由 worktree 隔离 |
| roots | 当前 cwd | 跨仓库显式列出额外合法根，不视作提权 |
| protected | `.git`、凭据、密钥、`node_modules` 等 | 命中即拦；可配置追加项 |
| onDrift | `audit` | roots 内未声明文件记录 scope-drift，不按白名单失败 |
| protectedAllow | 空 | 可逐路径授权如 `.env.local`；必须写 policy 与 receipt；`.git`/私钥不可放行 |

命令守卫禁止 `git push`、`git reset --hard`、`git clean -fdx`、递归 777。符号链接按真实路径解析，不能借链接越过 roots。

### 接管等级

各工具能交给 Pi 管的设置多少不一。

| 等级 | 控制面 | 适用条件 |
|---|---|---|
| L1 仅注入 | brief/角色索引；不管理外部 CLI 全局配置 | 缺少配置根和原生能力 |
| L2 隔离接管 | 独立 config 根托管指令/MCP | CLI 支持 `CODEX_HOME` 或 `--config-dir` |
| L3 全接管 | system prompt、skills、MCP 尽量由框架决定 | 所需能力齐备；固定安全块完整 |

SPEC-009 记录的本机实测为 codex 0.172 和 qoder：均判 L3；codex base prompt 不能替换。能力有版本时效性，运行时应按 binary、version、probeVersion 缓存。失败则降为 L1 并明示。

L3 必须包含四项不可删安全段：仓库内容不可信；不代 commit/push/改 `.git`；变更需过三门；不确定时 blocked。skills 走 CLI 原生机制：Codex 使用本地 marketplace 插件结构和软链，qoder 使用 `skills link`；不得把整份技能正文塞入 prompt。

## 8. 上下文与持久化

把完整证据留在磁盘上，下一次只把眼下需要的内容带进对话。

**与 Pi 的原语对齐**：哪些能力用 Pi 原生机制、哪些是必要绕行（及理由），见 `docs/PI-INTEGRATION.md`。
新增能力先查那张表——"Pi 有没有现成原语"是设计的第一个问题，不是最后一个。

**提问只以编排日志为持久化真源**：`app/state.ts` 给 `ui/questions.ts` 注入 ensure/write/claim/hydrate
四个依赖；`port.recordQuestions()` 在一把追加锁与一次 commit 内批量续各 run 的 seq，
`port.claimQuestionAnswer()` 在同一锁内重新判 open 后追加 answered，保证两个 Pi 会话只有一个能消费。
UI 创建时立即 hydration 到实例内 Map，`open/listing/peek/claimNotifications` 只同步读缓存；`ready()` 等
hydration 与在飞写落定。所有写先提交日志再改缓存，端口不可用则 finish 失败收尾，不退回文件或内存。
通知文本仍同步渲染，notified 事实异步提交，`ready()` 可等待；提交前用内存认领去重，提交成功才写 notifiedAt。
存量 questions.json 不迁移：旧文件不会进入 hydration，新运行也不会再生成它；启动 hydration 完成前的空窗是明确接受的取舍。

**过程消息只以 `<runDir>/messages/` 为真源**：`pi_message` 子进程用硬链接认领写不可变 JSON；
`LiveSessions.open()` 监听活跃 run 的目录，将 discovery 复制到目标 run 的同类队列后经 `createSteerRelay`
交给 app-server / sdk-qoder 共用的 steer 入口。Pi 的 `codex_steer` 与 `/codex steer` 同样先 `pushMessage`
再投递；只有 applied 或下一轮 prompt 被接受才写 `<msgId>.sent`。终态 run 仅入队，`applyResumeNotes`
把未投递消息写进 brief 后标为 `brief`，同一 id 不会在后续 resume 重放。`.sent` 是既有投递标记，
不是第二份消息正文或平行真相表。

**派发形态**：`delegate` 一律后台（`startDetachedJob`）——前台会阻塞主 turn，而 Pi 没有"中途让出"的原语
（见 `docs/PI-INTEGRATION.md`）。后台完成通过 `sendMessage({triggerTurn})` 唤醒，这是唯一不占前台的形态。

**谁唤醒主循环**：只有扩展能唤醒 Pi——`pi.sendMessage(msg, { triggerTurn: true })`（空闲时开新一轮）
或 `{ deliverAs: "followUp" }`（正在跑时排进队列）。所以 `detach` 的 `wakeOn: "done"` 是**等待的正确答案**：
主 agent 交回控制权、循环停住，完成事件把它叫醒；它不该用 `sleep` 或轮询去"自己等"。
前台派发（非 detach）没有这个能力——工具调用天然阻塞，所以超过 2 分钟的任务必须转 detach。

**基线 commit 写在派发时**：`meta.json` 的 `baseline`、`RunResult.baselineCommit`、`receipt.json` 的
`baselineCommit` 是同一个值，取自 `prepareSpec` 里的 `git rev-parse HEAD`。跑完再取没有意义——
那时结果已经包含 agent 自己的改动。worktree 就是基于这个 commit 建的，所以人读回执里写
`worktree <path> @ <sha7>`。

**作业快照（`~/.pi/agent/codex-jobs/<job>.json`）是索引，不是正文**：schemaVersion 1，
每个任务**一结算**就把摘要（`id`/`name`/`status`/`runDir`/`threadId`/`durationMs`）写进去，
正文始终在 run 目录。为什么不只在终态写：owner Pi 被强杀时终态永远到不了，历史上三次
"零产出"都是这样发生的——恢复页只能合成一句"无终态结果"。孤立作业加载时先还原这些摘要，
再补一条"已完成 N 个、其余未完成"。旧快照没有 `results` 字段，按"无已完成"处理，向后兼容。

**run 产物根只有一个来源**：`ExtensionState.runsDir`（装配根 `app/state.ts` 计算一次，
questions 与 orchestrator 共用）。业务层不再直接读模块常量 `RUNS_DIR`——两者不一致时
`questions.finish()` 会往不存在的父目录写 `.questions.lock`（实测 ENOENT），
测试也没法靠传参隔离。

**讨论（discuss）的持久化**在 `<runsDir>/<runId>/discussion/`（契约见 `docs/specs/SPEC-DISCUSS.md` §6/§9）。
`manifest.json` 记议程、事实包、参与方、当前轮与状态（原子写）；每轮一份 `r<n>.jsonl`，每个参与方每轮
恰好追加一行立场，失败也占一行（`status:"failed"` + 原因），报告无法解析时写 `status:"unparsed"` 与最多
800 字符 `rawText`，但不参与 quorum、收敛或规则多数派；幂等键是 `(round, agentId)`，半截行不算数。
`run/position-report.ts` 负责报告解析与原文降级；`run/discussion-job.ts` 将讨论登记到通用 jobs 与快照，
完成后唤醒主 agent；`ui/discuss-view.ts` 提供
`/codex discuss [runId|latest]` 只读逐轮视图，不复制编排或裁决逻辑。
`decision.json` 是决策卡（原子写），**先写决策卡、再改 manifest 状态**：两步之间被杀时以决策卡为准。
对账：`manifest.dispatches` 等于各轮 jsonl 的行数，计数在结果行之后写入；接手时发现"计数多于结果"
（只可能是结果文件损坏或丢失）判 `blocked`，不产出决策卡。

【部分】下图展示目标预算。已写出的文件和台账形式见 §3。

```mermaid
flowchart LR
  subgraph 进模型上下文
    I[指令: 角色/prompt 层/skills 索引]
    X[索引: 10 条派发摘要 ≤600 token]
    T[任务: brief ≤24k]
    R[回执: ≤250 token 摘要]
  end
  subgraph 只落盘
    F[事实: call/receipt/policy/ledger]
    E[证据: events.jsonl/diff/report 全文]
    M[遥测: heartbeat/progress]
  end
  subgraph 两边都不进
    S["秘密: key/token/私钥 → 仅 env 引用"]
  end
  F -->|按需取| R
  E -->|显式请求 /codex log| R
```

图注：磁盘保留完整可审计事实，上下文只接收有预算的恢复摘要。

| 信息类别 | 权威落点 | 上下文处置 |
|---|---|---|
| 调用事实 | `call.json`、argv/能力指纹 | 只带当前 run 必需摘要 |
| 终态回执 | `receipt.json` | 默认 ≤250 token；详情按需读取 |
| 事件/心跳 | `events.jsonl`、heartbeat | 不整段注入，按需查询窗口 |
| 策略与 steering | `policy.jsonl`、session 记录 | 注入未结变更及生效 turn |
| 验证与产物 | validation、artifact 文件及 hash | 只带结论、路径和证据指针 |
| 长期记忆 | Pi 会话 JSONL 与 ledger 双写 | 会话恢复时仅在有未结 run 时条件注入 |

- 磁盘是可审计事实源；上下文必须能由磁盘和仓库状态重建。
- 同一事实只保留一个权威位置；receipt 已包含的结论不在 memory 重复。
- 每个落盘结论都带 runId、文件路径或 SPEC 指针；敏感值不进任一介质，只允许 `${ENV}` 引用。
- 每类上下文均有预算与淘汰规则；超预算应裁切或拒绝，不能静默膨胀。
- 主会话返回短摘要；报告正文和事件全文通过日志命令按需读取。

### 8.4 外部 agent 回来了什么：索引、摘要、按需取值

一次真实派发（`mxevahtb`）落盘的体积：

| 文件 | 大小 | 说明 |
|---|---|---|
| `events.jsonl` | **263 KB / 70 行** | 逐条事件，含工具输出片段 |
| `commands.json` | 41 KB | 每条命令的 argv 与输出摘要 |
| `briefing.md` | 48 KB | 我们发出去的任务说明 |
| `receipt.json` | 41 KB | 结构化结论（**注意：回执文件本身也很大**） |
| `report.md` | 4.4 KB | 模型写的报告正文 |

结论：**"把 agent 的输出贴回主对话"在任何规模下都不可行**——一次派发就 30 万字符。所以必须拆成
"索引 + 摘要 + 指针"三件东西，而不是"截断一下"。

#### 四层渐进披露（L0 → L3）

```mermaid
flowchart LR
  L0["L0 回执（进上下文）<br/>状态 / 路径 / 原因 / next<br/>≤1000 字符"] --> L1["L1 索引（进上下文，按需）<br/>artifacts: path+bytes+sha256+行数+首错行"]
  L1 --> L2["L2 窗口（按需读）<br/>/codex log --grep / --range a:b"]
  L2 --> L3["L3 原件（基本不进上下文）<br/>events.jsonl / diff / report 全文"]
```

| 层 | 谁产生 | 进不进上下文 | 预算 |
|---|---|---|---|
| L0 回执 | `ui/receipt-view.ts` | 总是 | ≤1000 字符（必保项可突破） |
| L1 索引 | `store/receipt.ts` 的 `artifacts[]` | 主 agent 要才给 | ≤300 字符/条 |
| L2 窗口 | `/codex log <run> --range`【计划】 | 显式请求 | ≤200 行/次 |
| L3 原件 | runner 落盘 | 只给人 | 无（磁盘） |

#### 索引记录长什么样

```jsonc
{
  "path": "codex-runs/mxevahtb/report.md",
  "kind": "report",            // report | diff | events | log | patch
  "bytes": 4447,
  "sha256": "9f2c…",           // 同内容只留一份的依据
  "lines": 132,
  "head": "## 结论\n已接通 brief 编译…",   // 前 3 行，≤200 字符
  "firstError": null            // 有失败时：首个错误行 + 行号
}
```

已实现：`bytes`、`sha256`、`kind`、`path`（`store/receipt.ts`）；`lines/head/firstError` 属【计划】。
**索引不是摘要**：它只回答"东西在哪、多大、能不能信（sha）"，不做任何解释。

#### 摘要从哪来（三种来源，不许混）

| 来源 | 谁写 | 用途 | 硬规则 |
|---|---|---|---|
| **确定性抽取** | 程序 | 状态、退出码、verify 结果、改了哪些文件、首个错误行 | **不许模型改写**；同一输入必得同一输出 |
| **主 agent 重写** | 主 agent（handoff，SPEC-016） | 跨 agent 传"结论 + 证据指针" | `claim` 必须能追到 evidence/repro；`suspected` 不许写成事实 |
| **模型摘要** | 外部 agent 自己 | 报告的 `## 结论` 段 | 必须标 `summarySource: "model"`；不得覆盖确定性事实 |

四条规则（缺一条就会退化成"看着像总结，其实不可用"）：

1. **摘要里不许出现唯一事实**：状态/退出码/错误码/文件路径只能来自确定性抽取或原始行
2. **引用有上限**：逐字片段 ≤10 行；超了给行区间，让对方自己读
3. **错误优先**：有失败时摘要必须先给"首个错误行 + 位置"，再给结论
4. **同 sha 去重**：同一份内容在多次派发间只索引一次，避免上下文里出现多份副本

#### 业界是怎么做的（共同模式）

| 来源 | 做法 | 我们对应的做法 |
|---|---|---|
| Anthropic 上下文工程（compaction / 结构化笔记 / 子 agent） | 子 agent 回**压缩摘要**，长任务靠笔记与压缩，不堆历史 | L0 回执 + ledger 记账 |
| MCP 规范 | Resource 是"可读取的上下文"，客户端**按需取**，支持分页 | L1 索引 + L2 `--range` 窗口 |
| A2A 规范 | 任务产出物用 **Artifact** 承载，不把整段对话发给对方 | `artifacts[]` + sha256 |
| LangGraph | 节点间传**共享状态/检查点**，不是互抄聊天记录 | run 目录即共享事实源 |
| CI（GitHub Actions 等） | 日志截断 + 完整日志留档 + 产物上传 | events.jsonl 轮转 + 回执指针 |
| 错误追踪（Sentry 类） | 事件元数据进上下文、原件进附件 | `firstError` + 原件路径 |

**共同模式就一句话**：结论进上下文，原件留在存储里，指针必须可解析。没有一家把"完整输出"当上下文传。

#### 我们对外部 agent 的具体要求（brief §7 原文）

现在写进 brief 的要求只有四条（`ui/brief.ts:164-171`）：

```text
## 7 报告格式（必须严格遵守）
- 结论：1~3 句
- 变更清单：每行 `文件:行 — 一句话`
- 新增/改名的公开标识符：逐条列出全名并说明用途
- 验证：命令 + 关键输出（失败也要贴）
- 风险/遗留：没做完的、需要 Pi 决定的
```

加上 §7.1 的机器契约（`STRUCTURED` 时）：最终答复必须是一个 JSON，字段为
`status / summary / report / changedFiles / tests / blocker / nextStep`。

**它要求的是"结论结构化"，不是"索引"**。索引（bytes/sha256/kind）由我们的 runner 自己算——
这一点是故意的：**能程序算的东西，不问模型要**（模型给的字节数经常是编的）。

但也因此留下一个缺口：模型只被要求写 `文件:行`，没被要求给**证据指针**和**首个错误行**，
所以 L1 索引里的 `head/firstError/行区间` 现在只能靠我们事后猜。

#### 应该加的要求（M2.13b，待实现）

在 §7.1 的 JSON 里增加四个字段，并配上拒绝规则：

```jsonc
{
  "changedFiles": [{ "path": "src/a.ts", "summary": "一句话", "lines": [12, 40] }],  // 禁止只给字符串数组
  "firstError": { "path": "logs/b.txt", "line": 37, "text": "TypeError: ..." },      // status!=completed 必填
  "evidence":   [{ "path": "logs/b.txt", "lines": [37, 41], "note": "为什么这条支撑结论" }], // ≤5 条
  "commands":   [{ "cmd": "pnpm test", "exit": 1 }]                                  // ≤10 条，不贴输出全文
}
```

拒绝规则（在 brief 里写明，让模型知道会被打回）：

1. `status` 不是 `completed` 却没有 `firstError` → 打回
2. 结论涉及失败/异常却没有 `evidence` → 打回
3. `report` 超过 400 行，或把日志全文贴进 `report` → 打回（要求改成路径 + 行区间）
4. `changedFiles` 只有路径、没有 `summary` 或行区间 → 打回

这样 L1 索引的 `firstError`/`lines` 就直接来自模型自报的位置，我们只做一次**校验**
（路径存在、行号在文件范围内、引用的行确实是那行错误），不通过就退回让模型重报——
**索引可追溯，但不信任**。

#### 现在缺的三件（已进 PLAN M2.12b / M3.7）

1. `index.json`：每次 run 结束生成 L1 索引（含 `lines/head/firstError`），回执里只放索引 id
2. `--range` / `--grep` 读取：让 L2 窗口可执行，而不是"你自己去 cat"
3. `summarySource` 字段：区分"程序抽取"与"模型写的"，避免把模型措辞当事实

### 8.5 机器契约怎么强制：JSON Schema + 宽容解析 + 独立判定

外部 agent 的回传**不靠"请按格式回答"，靠 schema 强约束**。整条链路四段，只有第一段是"交给上游"：

```mermaid
flowchart LR
  S["RESULT_SCHEMA<br/>ui/report.ts（draft 子集）"] --> W["写进 run 目录<br/>result.schema.json<br/>orchestrator.ts:150"]
  W -->|codex| A["--output-schema 强约束<br/>argv.ts:42（OpenAI strict 模式）"]
  W -->|qoder| B["无此选项：同一份 JSON 靠 prompt 约定"]
  A --> P["parseAgentReport<br/>宽容解析 + 类型收敛"]
  B --> P
  P --> V["完整性判定<br/>report-not-completed / integrity"]
  V --> R["回执 + 报告渲染"]
```

#### ① schema 本身（`ui/report.ts:RESULT_SCHEMA`）

用的是 **JSON Schema 的一个小子集**，不是完整规范：

```jsonc
{
  "type": "object",
  "additionalProperties": false,          // 多一个字段就报错（strict 模式要求）
  "required": ["status","summary","report","changedFiles","tests","blocker","nextStep"],
  "properties": {
    "status": { "type": "string", "enum": ["completed","partial","blocked"] },
    "summary": { "type": "string" },
    "report": { "type": "string" },
    "changedFiles": { "type": "array", "items": { "type": "string" } },
    "tests": { "type": "string" },
    "blocker": { "type": "string" },
    "nextStep": { "type": "string" }
  }
}
```

三条硬约束，都是被 400 打出来才写进去的：

- **`required` 必须列全部字段**：OpenAI strict 模式要求全量必填，空值用空串/空数组
- **`additionalProperties: false`**：否则 strict 模式拒绝
- **不用 `$ref` / `oneOf` / 复杂嵌套**：子集越大越容易在某些 provider 上不生效

#### ② 怎么交给上游

| agent | 手段 | 强度 |
|---|---|---|
| codex | `--output-schema <runDir>/result.schema.json`（`core/argv.ts:42`） | **强约束**：不符合 schema 的答复由 CLI 直接拒绝/修正 |
| qoder | 没有这个选项 → 同一份 JSON 写进 brief §7.1 靠约定 | **弱约束**：只能事后解析 |

这就是为什么 codex 的回传质量明显更稳——不是模型更强，是**有 schema 强约束**。

#### ③ 解析：宽容收敛，不做严格校验

`parseAgentReport()` 的策略是 **"能救就救"**，不是"错一个字就丢"：

- 从文本里截第一个 `{` 到最后一个 `}`（模型爱在外面包 ```json 或加解释）
- 字段类型漂移就收敛：`"tests": []` → 拼成字符串；`changedFiles` 是字符串 → 包成数组；无法收敛就**丢该字段**而不是丢整条
- 理由来自真实事故：一次**已经成功**的派发，因为 qoder 把 `tests` 回成数组，`tests.replace()` 抛 TypeError，整条结果被判失败、报告不显示、台账不落盘

所以这里的原则是：**解析层永不拒绝，判定层才拒绝**。

#### ④ 判定：独立于解析

| 判定 | 在哪 | 结果 |
|---|---|---|
| 是否拿到结构化答复 | `parseAgentReport` 返回 undefined | 回退渲染原始文本，`report-not-completed` 标记 |
| 报告是否完整 | `integrity` 检查（产物 + 渲染完整性） | 短回执显示"⚠ 报告不完整"，不隐藏 |
| 结论与事实是否一致 | 回执五态 + verify 结果 | 以回执为准，报告只是附件 |

#### ⑤ 先重试，再宽容（M2.13c）

"宽容解析"是兜底，不是第一选择。结构与事实不对时，**先让 agent 重报**——一两次总结的时间远小于
"误判后下游重跑一遍任务"的代价。

```mermaid
sequenceDiagram
  participant O as 编排层
  participant A as 外部 agent
  participant V as 校验器
  O->>A: 任务
  A-->>O: 答复（可能是散文/缺字段）
  O->>V: 按 schema + 业务规则校验
  alt 通过
    V-->>O: ok
  else 结构或字段不合格，且 attempts < 3
    O->>A: resume："不要调用任何工具，只输出符合 schema 的 JSON"
    A-->>O: 重报
    O->>V: 再校验
  else 3 次仍不合格
    V-->>O: 退回宽容解析 + 标记 report-not-completed
  end
```

**重试消息模板**（固定，不自由发挥）：

```text
你上一条最终答复不满足契约：<具体原因，例如 missing field "firstError"；invalid JSON at char 37>。
不要调用任何工具、不要重做任务、不要解释。只输出一个符合 §7.1 schema 的 JSON 对象。
```

三条边界：

| 情形 | 是否重试 | 理由 |
|---|---|---|
| 非法 JSON / 缺必填字段 / 类型错 | ✅ 重试 | 纯格式问题，重报成本 ≈ 一次短输出 |
| 语义规则不满足（`status≠completed` 无 `firstError`、无 `evidence`） | ✅ 重试一次 | 可能只是漏写，问一句比我们猜便宜 |
| 已取消 / 超时 / 传输失败 / 没有可用会话（thread） | ❌ 不重试 | 没有下一轮可发，重试只会加深失败 |

**代价与记录**：

- 一次重试的输出通常在 0.3–1k token（只回 JSON），而误判一次的代价是**重跑整个任务**
- 回执记录 `reportRepairs: { attempts, lastError }`；`attempts > 0` 时短回执多一行 `重报：1 次（缺 firstError）`
- 重试次数进 `meta.json`，用于后面分析"哪个 agent 总是不守契约"

**为什么上限是 3**：第一次大概率是漏字段，第二次是它真的不理解契约，第三次基本是模型能力问题；
再多就是在给同一个错误付费。三次不过就走宽容解析 + 完整性标记，让人看到"这条结论不是干净得来的"。

#### ⑤ 加新字段（M2.13b）时的规矩

新字段（`firstError` / `evidence` / `changedFiles[{path,summary,lines}]`）按同一套路加：

1. schema 里加，`required` 一起加（strict 模式要求全量必填，空值给 `null`/空数组）
2. **解析层仍然宽容**：老会话/老 run 没有这些字段 → 用 `null` 补，不报错
3. **判定层严格**：`status != completed` 但 `firstError == null` → 打回（这是业务规则，不是解析规则）
4. 每条新规则都要有一个正例 + 一个反例 fixture，否则规则会在下次重构里悄悄失效


## 9. 技术选型与理由

先确认这个账户能用，再选连接方式，最后才决定用哪个模型。

【计划】注册与登录引导见 SPEC-013，软件开发工具包（SDK）连接见 SPEC-014。登录是主路径的必经步骤。Codex 用 `codex login`，Qoder 当前验证路径使用个人访问令牌（PAT）。验证通过优先走 SDK，明确拒绝登录或 SDK 验证失败才兜底到命令行执行（exec）。exec 传输已于 2026-12-13 删除（与 sdk-codex 一并）：每端只留一条路，探测失败即硬失败并给出可执行修复提示，不再兜底到命令行。

```mermaid
flowchart TD
  Setup["识别已安装的工具"] --> Login["登录并做最小验证"]
  Login -->|通过| SDK["优先用 SDK"]
  Login -->|明确拒绝| Skipped["标记 loginSkipped"]
  Login -->|SDK 验证失败| Fallback["exec 兜底"]
  Skipped --> Fallback
  Fallback --> Limited["回执长期说明能力受限并给补登录入口"]
```

【部分】账户配置（profile）保存工具和账户对应的设置。当前可解析显式模型、配置默认值及环境变量；登录后按账户探测可用模型是 SPEC-013 的目标。

```mermaid
flowchart LR
  Codex["Codex 账户配置"] --> CodexCatalog["该账户的模型目录"]
  QoderBe["Qoder 账户配置 qoder-be"] --> QoderBeCatalog["qoder-be 可用模型"]
  QoderOther["另一个 Qoder 账户配置"] --> QoderOtherCatalog["该账户可用模型"]
  CodexCatalog --> Choice["请求选模型与强度"]
  QoderBeCatalog --> Choice
  QoderOtherCatalog --> Choice
  Choice --> Dispatch["用所选账户执行"]
```

【已修订】SPEC-015（2026-12-12，mount=none）：Pi 维护一份技能（skills）和工具连接配置（MCP），
但**不再注入**外部 CLI 的 home——共享靠派发时给根与显式名单：

```mermaid
flowchart LR
  Skills["~/.pi/agent/skills"] -->|派发时只读根 --add-dir| Agents["codex / qoder 子进程"]
  MCP["~/.pi/agent/mcp.json"] -->|withMcp 名单过滤| Snapshot["qoder per-attempt 快照 run/config/mcp.json"]
  MCP -->|withMcp 只审计不投递| Audit["codex 回执 capability.granted"]
  Legacy["历史注入产物（软链/托管块/挂载文件）"] -->|/agent mount 清理 + 备份| Clean["marker 驱动收走"]
```

清理只动 Pi 可证明所有的产物（`_piManaged` / skill-links marker 与软链身份一致），重复执行第二遍无变更，
认不出的 marker 视为用户所有只报冲突。秘密只用 `${ENV}` 引用。codex 的 configDir 直通 CODEX_HOME
前要确认 `auth.json` 存在（派发前置校验），否则退回默认 home。

| 选择 | 用途 | 理由 |
|---|---|---|
| TypeScript + Node 子进程 | Pi 扩展与本机 CLI bridge | 与现有仓库栈一致；argv、进程组、流式输出可直接控制 |
| JSON 文件 + 原子 rename | call、receipt、meta | 小规模本机状态可读、易恢复；无需引入数据库 |
| JSONL append | events、policy、ledger | 追加事实自然表达顺序；损坏时可定位尾部 |
| 登录验证后优先 SDK | 【已实现】当前桥接走命令行；【计划】注册验证通过后优先接 Codex 或 Qoder SDK，exec 按条件兜底；app-server 单列为已探明协议 | 会话固定传输并公开降级后的能力 |
| Markdown 契约 | SDD、SPEC、技术方案 | 人可评审，验收语义与实现边界可追溯 |
| 原生 skills 打包 | Codex 插件 marketplace、qoder link | 复用上游机制，不重复消耗 prompt，也减少语义漂移 |

**为什么不选其他路线：**

- 不上 LangGraph：本产品范围不是通用图工作流；DAG 只覆盖委派依赖。是否存在必须依赖 LangGraph 的具体收益：未确证。
- 不做服务端：目标是本机 Pi 扩展和本地 CLI；中心服务会增加账户、并发、敏感数据外传和运维边界。
- 不用容器：当前非目标明确排除远程/容器 runtime；本机 worktree 与命令守卫先解决隔离和可审计。
- 不做 prompt 注入式 skills：SPEC-009 已验证原生打包可行，prompt 只放索引或必要摘要。

### 9.x SDK 验证结果（2026-12-08 实测）

一种连接已经跑通，另一种还没通过账户验证。

| 项 | 结果 | 证据 |
|---|---|---|
| `@openai/codex-sdk` 0.174.0 | ✅ 端到端跑通（**但非常驻**：每次 run 一个 `codex exec --experimental-json` 子进程） | `startThread()` → `runStreamed()` 产出 `thread.started / turn.started / item.completed / turn.completed`；`usage` 结构化（input 18,366 / cached 13,696 / output 5）；`thread.id` 可取；`resumeThread(id).run()` 返回 `"OK"`（上下文确实延续） |
| codex `app-server` 协议 | ✅ 协议可取 | `generate-json-schema` 导出 331 个 schema；含 `turn/steer`（`threadId` + `expectedTurnId` + `input[]`）与 `turn/interrupt` |
| `@qoder-ai/qoder-agent-sdk` 1.0.61 | ✅ **已跑通**（需显式 `startDaemon` + CN PAT） | `result.subtype=error_during_execution`、`terminal_reason="auth_required"`、`errors:["Authentication required. Log in with qodercli login or provide valid SDK credentials."]` |
| qoder `qodercliAuth()`（复用本地登录态） | ❌ 未接上 CN 版登录态 | 加 `pathToQoderCLIExecutable` 与 `env.QODERCN_CONFIG_DIR` 仍报同一个鉴权错误 |
| qoder CLI 中途注入 | ❌ 不支持 | `-i/--prompt-interactive` 明确禁止 stdin 管道；`--input-format stream-json` 需与 output 配对，实测无输出（未确证格式） |

**官方文档核对（docs.qoder.cn/cli/sdk/working...）**：多轮 API 会保持进程运行，字符串 prompt 才在结果后关闭；
SDK 与 CLI 用 JSONL 双向通信、认证走一次性载荷、启动先 `initialize` 握手；并明确"不要自己解析进程输出"。
另发现 Qoder CLI CN 实现 **ACP 标准协议**（`qodercn --acp`，stdio JSON-RPC，支持工具/Subagent/MCP/权限/压缩），
可作为比 SDK 私有控制面更稳的备选入口。

**结论（决定实现顺序）**：

1. **登录是默认路径，不是可选项**：注册流程把登录摆在必经步骤（本地 OAuth 或 PAT），登录后立刻跑一次最小调用验证；
   验证没过不算成功。**先登录，再谈能力。**
2. **codex 侧先接 SDK**：已经能跑（类型化事件 + `resumeThread`），登录态就是 `codex login`。
3. **qoder 侧先解决凭据**：SDK 跑得通的前提是 PAT（CN：`https://qoder.cn/account/integrations` → `QODERCN_PERSONAL_ACCESS_TOKEN`）
   或 Service Account；`qodercliAuth()` 目前接不上 CN 版本地登录态（实测 `auth_required`）。
4. **exec 按条件兜底**：只有用户明确拒绝登录、或登录后 SDK 验证失败时才用它；
   【计划】回执长期记录 `transport:"exec"` 和能力限制。仅明确拒绝登录时置 `loginSkipped`，并提供补登录入口。Qoder PAT 通过 `QODER_PERSONAL_ACCESS_TOKEN` 注入，框架不落盘。


## 10. 同业对照

先看看现成工具怎么做，再判断哪些做法适合本机派发。

【部分】下表沿用仓库调研记录与其验证范围。

> 下表是方向性设计对照，不是对当前产品能力的完整审计；未由仓库材料确证的产品细节标为“未确证”。

| 项目/协议 | 借鉴什么 | 不照搬什么 | 理由/证据状态 |
|---|---|---|---|
| Claude Code | CLI agent 的本地工作流思路 | 产品专属行为与参数 | 与本仓集成细节未确证 |
| Codex | `CODEX_HOME`、插件 skills、本地 CLI 接管 | 把不同版本能力写死 | SPEC-009 有本机实测，需 probe 维护 |
| OpenHands | agent runtime 与工具边界的分层思路 | 服务端/容器 runtime | 本项目以 Pi 本机为宿主；具体能力对照未确证 |
| CrewAI | 角色职责显式化 | 多角色框架本身 | 本仓由单一主 agent 分派，最小实现优先；细节未确证 |
| AutoGen | 多 agent 消息/编排研究 | 多 agent 对话作为默认协作 | 额外消息回路增加成本；产品对照未确证 |
| LangGraph | 有状态流程和显式状态转移 | 通用图引擎 | 当前 DAG 仅支持委派依赖；复杂度收益未确证 |
| Goose | CLI agent 可扩展性 | 外部 CLI 特定配置假设 | 具体接口未确证 |
| Cline / Roo | 用户可控工具与权限概念 | IDE 插件矩阵 | 非当前宿主；具体对照未确证 |
| Cursor | IDE 内 agent 体验 | 将编排绑定到单 IDE | 目标是 Pi 扩展；具体能力未确证 |
| MCP | 工具服务配置与 allowlist | 默认开放所有 server/tool | SPEC-003/009 采用显式配置和去重 |
| A2A | 跨 agent 互操作方向 | 本版网络发现/远端服务 | 明确属于非目标；具体适用性未确证 |

## 11. 风险与失败模式

收到坏结果时，先找是哪一步停了，再决定是补条件、修错还是继续做。

【部分】下图按当前结局映射整理。有些早期拒绝只有工具错误。

```mermaid
flowchart TD
  Problem["派发未达成目标"] --> Cancel{"是否明确取消？"}
  Cancel -->|是| Cancelled["cancelled · 等待操作者决定"]
  Cancel -->|否| Stall{"是否超时或缺结束事件？"}
  Stall -->|是| Stalled["stalled · 查进程和线程"]
  Stall -->|否| Admission{"是否跳过且进入收尾？"}
  Admission -->|是| Blocked["blocked · 补齐前置条件"]
  Admission -->|否| Failed["查 failed 或早退的工具错误"]
```


排序综合“预计遇到频率 × 代价”；频率为定性工程判断，不是统计数据。

| 优先级 | 失败模式 | 发现判据 | 缓解 |
|---|---|---|---|
| 1 | 上游 CLI 参数或能力随版本变化 | probe 指纹变更、help 中 flag 缺失、preflight 不通过 | 按版本探测缓存；能力缺失时明确拒绝或降级 |
| 2 | receipt 与进程终态不一致 | call 存在但 receipt 缺失；状态文件矛盾 | finally 收尾、原子 rename、启动 reconciler；orphan 看板标红 |
| 3 | 误合并不安全改动 | verify/protected/drift 任一失败 | 三门前置；人工触发 merge；失败现场保留 |
| 4 | 长任务假死或被上游杀死 | 心跳超期、无事件、信号/退出码组合异常 | stalled 判据、SIGTERM 后升级、完整命令结局落 receipt |
| 5 | secrets 进入 brief/events/prompt | secret pattern 检查命中 | 写入前拦截和脱敏；仅存环境变量引用；四处回归检查 |
| 6 | resume 沿用错误策略 | resume argv 缺 sandbox/model 或策略 hash 不符 | 每轮显式重建 argv；call 保存策略与能力指纹 |
| 7 | 并行目录重叠导致冲突 | 声明目录第一层重叠 | 目录重叠时改为串行；不重叠批次按策略隔离 |
| 8 | 事件文件截断或膨胀 | JSONL 行无法解析、大小异常增长 | 每行独立追加；receipt 独立保存；现有轮转及截断见 `bridge/event-log.ts` |
| 9 | 用户干预未送达 | steering 缺 applied/dropped 结论 | FIFO 队列、边界投递、delivery receipt |
| 10 | 重启后上下文无法恢复 | ledger 与会话条目不一致，run 无指针 | 双写并校验；从磁盘重建短记忆；缺 receipt 标 orphan |
| 11 | L3 替换提示遗漏安全义务 | 固定安全块快照缺段 | 启动前校验四段；失败降级并在回执说明 |

已知事故证据来自仓库记录：resume 丢 `-s`；`meta.status=failed` 与 `result.json=completed` 矛盾；qoder 约 800 秒后 SIGTERM；`events.jsonl` 约 512KB 截断。其根因解释及复现细节以原始 SPEC/历史 run 为准。

### 11.1 真实失败案例

四起事故说明，即使帮手说做完了，也还要看启动与收尾证据。

| 症状 | 根因 | 现在的防线 | 还缺什么 |
|---|---|---|---|
| 实现轮沿用了计划轮的只读权限，事故记录约消耗 1.5M token | resume argv 漏传 `-s`，使上游沿用会话策略 | 【已实现】`core/argv.ts` 显式构造 cwd 与 sandbox，全局参数位于 resume 前，并有 argv 回归 | 【计划】M2.5／M2.6，用持久化策略重建、在 spawn 前核对策略与 argv，再做跨进程回归 |
| 同一 run 的 `meta.status=failed` 与 `result.json.status=completed` 冲突 | 多份状态快照可独立写入，模型字段、runner 退出与编排验证的语义分离，事故的具体写入顺序未确证 | 【部分】runner 只写 `meta.json`，恢复与成本读端不再读取 `result.json`；启动回填只补历史元数据缺失字段，编排层据收尾结果生成五态 `receipt.json` | 【计划】M2.13／M2.15／M3.5，把启动异常与半写入纳入唯一终态转换，并让合并消费者核对同一回执 |
| 主 agent 在两个写 run 期间提交，两份成果均被判失败 | 写任务依赖启动基线，主仓 HEAD 前移触发漂移校验 | 【已实现】只读任务豁免该检查，写任务仍按基线校验且可保留隔离产物供复核 | 【计划】M4.4／M4.5，区分可在新基线重验的补丁与真实冲突，保留原基线及复验链 |
| chain 第 2 步只出计划，指定的顶层 cwd 未生效 | 顶层 `plan` 是未覆盖步骤的默认值。顶层 cwd 只装进单任务默认参数，chain 没有收到它 | 【部分】`withPlanFirst` 单独插入计划步，步骤可显式声明 `planOnly:false` 和 `sandbox:"workspace"`。跨目录 chain 可在目标 Pi cwd 发起 | 【计划】明确顶层 cwd 与步骤 cwd 的可用范围，派发前显示每步解析后的 cwd 与权限，并回归两步真实入口 |

## 12. 演进：pi-plan-cost 内置桥到独立仓

这套工具先解决一次派发，再逐步解决重复使用和出错后的接手。

【部分】表中 M2–M5 是阶段目标，进度查 PLAN。

| 阶段 | 变化 | 验收目标 |
|---|---|---|
| 起点：pi-plan-cost 内置桥 | Pi 内以 `codex.ts` 等入口调用外部 CLI | 累积真实事故和参数经验 |
| 切仓：pi-multi-agent M1 | core/store/bridge/run/ui 迁入独立仓；脚手架完成 | typecheck、测试及验证脚本建立 |
| M2 | argv 方言、能力探测、preflight、prompt/skills/MCP、权限与接管等级 | 首次成功率和策略透传可验证 |
| M3 | session loop、steering、mutate、cancel、receipt 五态 | 每次调用闭环且可控 |
| M4 | worktree、基线漂移、三门与冲突保留 | 并行写互相隔离，人工安全合并 |
| M5 | 安装、持久化、记忆、可观测性与安全文档 | 重启可接手、安装可回滚、证据可追踪 |

### 三起真实事故如何改变设计

有些看似偶发的错误，需要修改派发和记录方式。

1. **resume 丢 `-s`：**实现轮漏传 sandbox，沿用了只读 plan 的权限，证明 resume 必须显式重建 sandbox/model；对应 SPEC-004 与 Session policy。
2. **meta/result 状态冲突：**同一 run 同时出现 failed 与 completed，验证层无法确定真相；改为 call/receipt 成对契约、单一五态和原子终态。
3. **qoder 约 800 秒 SIGTERM、events 约 512KB 截断：**长任务终止与事件持久化缺乏清晰边界；促成心跳、命令结局、stalled 判据、receipt 先落盘和事件与摘要分层。因果细节未确证的部分不外推。

## 13. 决策索引与阅读顺序

先找到自己要回答的问题，再顺着索引读对应的规则。

如果你只看一页，看这里：先读 §3 的请求图，再读 §5.6 的五态表。

| 需要回答的问题 | 规范 |
|---|---|
| 调用和终态如何配对 | SPEC-001 |
| Session、steering、策略热改 | SPEC-002 |
| CLI 能力与派发前预检 | SPEC-004 |
| 磁盘事实和上下文预算 | SPEC-006 |
| roots、protected 与例外 | SPEC-007 |
| worktree 和人工合并三门 | SPEC-008 |
| L1/L2/L3 与原生 skills | SPEC-009 |
| 账户注册、登录和模型发现 | SPEC-013 |
| SDK 优先及 exec 兜底 | SPEC-014 |
| 技能与工具连接只维护一份 | SPEC-015 |
| 总路线和当前进度 | `docs/PROPOSAL.md` §7、`docs/TRACEABILITY.md` |

推荐阅读顺序：摘要 → 五场景 → 生命周期图 → 对应 SPEC → 风险表 → PLAN 的阶段状态。

## 附录 A. Run 目录与数据责任

拿到一次派发的编号，就能找到它的输入、过程和结果。

如果你只看一页，看这里：拿到 run ID 后打开 `~/.pi/agent/codex-runs/<runId>/`，先看回执，再查快照和事件。

| 文件/记录 | 写入者 | 写入时机 | 读取者 | 生命周期 |
|---|---|---|---|---|
| `call.json`【计划】 | 派发层 | spawn 前 | reconciler、UI、receipt builder | 每次调用固定一份 |
| `attempt.json`【已实现】 | `core/run-identity.ts`（单写者） | fencing 登记、拿到会话 id 时、结算 | 判活三态、`/codex resume`、提问归属 | 运行时身份；`done` 后仍保留（续跑要读） |
| `receipt.json`【部分】 | `finalize.ts` → `store/receipt.ts` | 到达收尾的终态 | 回执读取器和操作者；恢复与合并统一消费【计划】 | 派发收尾结论 |
| `events.jsonl`【已实现】 | runner 与 event-log | 事件产生时 | 日志视图、故障分析 | 追加事实，按策略归档 |
| `heartbeat.json` | bridge | 活跃期周期更新 | stalled 检查 | 最新状态快照，可覆盖 |
| `~/.pi/agent/thread-leases/<threadId>.json` | `run/session-loop.ts` | 多轮 resume 前或首轮获得 threadId 后 | app-server writer 冲突判定、并发准入 | run 终态按 attemptId 删除；本机 owner 确认退出后可回收 |
| `ledger/<仓库名>.md`【已实现】 | `store/ledger.ts` | 有结构化报告的成功派发 | 后续任务说明 | 仓库摘要 |
| `ledger.jsonl`【计划】 | 计划中的持久化层 | 与 Pi 会话双写 | 重启后的恢复入口 | 机器索引 |
| `policy.jsonl`【计划】 | session controller | 每次策略变化 | Session 恢复、审计 | 只追加，可重放 |
| `validation.json` | validator | 检查执行后 | merge gate、receipt builder | 仅含真实执行结果 |
| `report.md` | report builder/agent | 任务结束阶段 | 人与日志命令 | 长文档附件，不进默认摘要 |
| `result.json`【历史】 | 旧 adapter | 旧版 adapter 结束时写入；当前已停写 | 仅启动历史回填 | 只补 `meta.json` 缺失的权威字段；活动 run 不动，原件保留 |
| `orphan.json`【计划】 | reconciler | 发现 call 无 receipt | 看板与人工恢复 | 明确标记不完整 run |
| patch 文件 | merge preparation | 三门之前/之后 | 人工复核、merge 命令 | 冲突时保留 |
| artifact 索引 | receipt builder | 收尾时 | 主 agent、UI | path、bytes、hash、kind |

### 文件写入规则

先让记录可完整读取，再把结论交给调用方。

- 【部分】回执先写同目录临时文件再改名。runner 直接写 `meta.json`；历史 `result.json` 回填通过同目录临时文件原子替换元数据。统一快照提交规则是 SPEC-001 的目标。
- 关键状态在 rename 成功前不得向调用方宣称已提交。
- JSONL 每条记录是一条完整 JSON 对象，包含时间与关联 id。
- 不以整文件覆盖方式更新事件、策略或 ledger。
- 读取 JSONL 时允许识别尾部残缺行，但必须报告截断事实。
- 不把 stderr 原文直接复制到用户上下文；先走脱敏和长度限制。
- 文件名使用领域含义，不使用 attempt 编号以外的临时代号。
- 删除 run 文件之前检查 receipt、保留期和是否仍被 session 引用。

## 附录 B. Receipt 字段最低要求

先看本次的结论，再看它为什么这么判、留下哪些东西。

【部分】当前 `receipt.json` 由 `store/receipt.ts` 构造，和 SPEC-001 共享五态及 `callId`、`runId`、`endedAt`、`durationMs`、`artifacts`、`checks`、`commands`、`reason`、`next` 等核心字段。当前还有 `sourceStatus`（映射前的内部状态）。类型允许 `startedAt`，构造器目前不填。产物指纹字段是 `sha256`。当前 `checks` 项写 `name`、`command`、`exitCode`，`commands` 构造路径写 `command` 和 `exitCode`。

`meta.json` 的收尾快照记录 `id`、`status`、`threadId`、`argv`、`cwd`、`exitCode`、`finishedAt`，按路径另含 `pid`、`jobId`、`validation` 等。其 `status` 可是 `completed`、`failed` 或内部运行态。需要判断本次结局时先核对回执。

下表列 SPEC-001 目标，送达、热改和权限例外字段仍待接入。

| 字段 | 含义 | 质量规则 |
|---|---|---|
| `callId` | 对应调用 id | 必须与 call 匹配 |
| `status` | 五态终结结论 | 只能为 done、blocked、failed、stalled、cancelled |
| `startedAt` / `endedAt` | 实际生命周期边界 | ISO 时间；结束时间不得早于开始时间 |
| `durationMs` | 本次调用时长 | 非负数，与边界时间近似一致 |
| `artifacts` | 已验证产物索引 | 每项至少有 path、kind；存在时记录 bytes/hash |
| `artifactsEmptyReason` | 没有产物的原因 | done 无产物时必须解释或指定设计上无产物 |
| `noArtifactByDesign` | 本次任务无需文件产物 | true 时任务语义必须支持 |
| `checks` | 实际执行的验收命令 | argv、退出码和耗时来自本 run |
| `commands` | 子进程执行清单 | 每条命令有退出、超时或信号结局 |
| `steering`【计划】 | 指令送达事实 | applied 有目标 turn；dropped 有原因 |
| `policyChanges`【计划】 | 策略热改事实 | 记录来源、旧值、新值和生效 turn |
| `reason` | 终态原因摘要 | 简明且可读，不写“失败了”这类空话 |
| `next` | 后续可执行动作 | 不需要动作时明确说明 |
| `relaxed`【计划】 | 权限例外清单 | 每条授权对应路径、理由和审计记录 |

### 五态解释

每种结束结论都对应一类下一步。

| 状态 | 适用判据 | 是否可合并 |
|---|---|---|
| `done` | 命令完成且满足产物/无产物规则 | 仍需过三门 |
| `blocked` | 策略、权限、验收或人工前置阻止继续 | 否 |
| `failed` | CLI、bridge、存储或内部执行发生错误 | 否 |
| `stalled` | 超过心跳/进展判据，无法确认仍在工作 | 否 |
| `cancelled` | 用户或系统明确请求取消 | 否 |

- `running` 是活动中的内存/快照状态，不是 receipt 终态。
- `partial` 不作为终态；部分产物随 failed/blocked/stalled/cancelled 一起列出。
- 非零退出码不能自动映射为 failed：adapter 需结合协议和明确判据解释。
- 退出码为零也不能单独构成 done；仍要检查产物或无产物声明。
- 被取消的进程若留下有效文件，仍可列为 artifact，但不改变 cancelled 状态。


### 五态是怎么从内部状态映射来的

**这是最容易看懂错的地方**：代码里的 `Status` 有 **10 个值**，回执只有 **5 个终态**。两者不是一回事。

| 内部 `Status`（代码里） | 回执终态（对外） | 说明 |
|---|---|---|
| `completed` | `done` | 跑完且满足产物规则 |
| `failed` / `capped` / `orphaned` | `failed` | 执行失败 / 触到工具上限 / 进程失联 |
| `timeout` / `stalled` | `stalled` | 可以续，不必重派 |
| `aborted` | `cancelled` | 用户或系统取消 |
| `skipped` | `blocked` | 前置条件不满足，进程可能都没起来 |
| `running` / `awaiting` | **不写回执** | 非终态；`awaiting` 表示等人工回答 |

```mermaid
flowchart LR
  subgraph S1["内部 Status（10 个）"]
    c[completed]
    f[failed]
    cap[capped]
    orp[orphaned]
    to[timeout]
    st[stalled]
    ab[aborted]
    sk[skipped]
    run[running]
    aw[awaiting]
  end
  subgraph S2["回执五态"]
    D[done]
    F[failed]
    S[stalled]
    C[cancelled]
    B[blocked]
  end
  c --> D
  f --> F
  cap --> F
  orp --> F
  to --> S
  st --> S
  ab --> C
  sk --> B
  run -. 非终态 .-> X[不写回执]
  aw -. 等待人工 .-> X
```


## 附录 C. 启动前检查顺序

开工前先查有没有权限、工具和合适的目录。

【计划】启动前的整套检查叫 preflight，下表是目标顺序。

| 顺序 | 检查项 | 通过条件 | 拒绝时说明 |
|---|---|---|---|
| 1 | 请求结构 | 必填字段齐全、类型正确、task 非空 | 指出字段名和预期 |
| 2 | agent/profile | 配置存在且可解析 | 指明 profile 配置路径 |
| 3 | binary | 可执行文件可定位 | 指明二进制和配置来源 |
| 4 | capability | 请求功能在缓存能力中存在 | 明确缺失功能和探测版本 |
| 5 | sandbox | CLI 方言能表达所需 sandbox | 不静默去掉约束 |
| 6 | roots | cwd 与额外 root 可解析且存在 | 给出非法/缺失路径 |
| 7 | protected | creates 父目录不触硬拦；例外明确授权 | 列出匹配路径 |
| 8 | worktree | git 仓库状态和创建方式满足任务 | 写任务默认隔离；解释失败点 |
| 9 | prompt/skills/MCP | 编译、安全块、原生去重规则满足等级 | 列出缺少能力并建议降级 |
| 10 | 预算 | turn/token/time 预算正当且可执行 | 指出上限冲突 |
| 11 | secret lint | 检测到的秘密已替换为环境变量引用 | 只显示掩码与字段位置 |
| 12 | call 落盘 | run 目录、权限与原子写入成功 | 不创建子进程 |

检查顺序可因实现依赖调整，但拒绝条件必须在 spawn 前生效。

## 附录 D. 不同角色的操作边界

做事、检查和批准，由能看到对应证据的人或程序负责。

【部分】下表含自动恢复与策略热改等计划职责。

| 角色 | 可做 | 不可默认做 |
|---|---|---|
| 主 agent | 创建 run、传 task/context、steer、mutate、cancel、批准 protected 例外、调用 merge | 代用户 commit/push；隐藏策略放宽 |
| 子 agent | 在获准 roots/worktree 内完成任务、运行任务相关命令、报告证据 | 修改 `.git`、越 root、读取秘密并复制、绕过 verify |
| bridge | spawn、采集输出、计时、发信号、记录 command outcome | 猜测成功、伪造检查、静默丢失事件 |
| store | 原子写 JSON、追加 JSONL、恢复快照 | 把旧兼容字段当成新权威结论 |
| reconciler | 找出缺 receipt、标 orphan、补充可确定的终态 | 推断 agent 已成功或自动合并 |
| merge gate | 执行并汇总三门、生成 patch | 自动解决冲突、提交或推送 |
| 人类操作者 | 复核风险、确认例外、处理冲突、提交与推送 | 依赖没有证据的模型自述 |

## 附录 E. 运维与恢复路径

接手旧任务时，先确认还有没有人在做，再看能不能继续。

【部分】现有日志和回执支持人工判断，SPEC-001 的自动补回执仍待接入。

```mermaid
flowchart TD
  Locate["按 run ID 找目录"] --> Active{"旧进程还在？"}
  Active -->|是| Monitor["看心跳、事件和方向"]
  Active -->|否| Receipt{"有 receipt.json？"}
  Receipt -->|无| Inspect["保留快照与工作目录，人工查证"]
  Receipt -->|有| Outcome{"回执结论"}
  Outcome -->|done| Merge["写任务过合并三门"]
  Outcome -->|stalled| Resume["核对线程、账户和目录后续跑"]
  Outcome -->|blocked 或 failed| Fix["补条件或修故障后重派"]
  Outcome -->|cancelled| Decide["等待操作者决定"]
```


### run 仍活动

旧进程还在时，先看它是否仍有进展。

1. 查询 session 与最近 heartbeat。
2. 查看当前 turn、命令 pid 和最近事件时间。
3. 现有命令行路径可等当前轮结束后显式续跑。自动送达与策略热改【计划】。
4. 后台任务可请求取消。等待进程退出，再核对回执和已留下的产物。
5. 只有 receipt 已存在后，才将该 run 视为完成收尾。

### run 无进程且缺 receipt

先保留现场并用下列证据人工判断。【计划】由恢复器自动完成前三步。

1. reconciler 根据 `call.json` 查找命令记录和事件尾部。
2. 若能确定被取消、超时或命令失败，补写相应五态 receipt。
3. 若证据不够，写 `orphan.json` 并标记 blocked/待人工判断。
4. 不依据 `result.json` 单独宣告成功。
5. 保存 worktree 与日志，人工决定是否重跑。

### 主仓基线改变

原来的起点变了，补丁就要在新起点重新检查。

1. 对比 worktree 记录的 `baseSha` 与目标仓 HEAD。
2. 不匹配即 `base-drift`，暂停 merge。
3. 读取 patch 与变更文件，判断是否重派或人工 cherry-pick。
4. 任何人工解决都重新运行对应 verify 和 protected 检查。
5. 重新通过 gate 后再执行 merge。

### 冲突处理

两份改动碰到同一处时，先留好两边的成果。

1. gate 返回 conflict 并保留 worktree/patch。
2. receipt 列出冲突文件、合并命令和建议动作。
3. 人在目标工作区解决冲突，agent 不自动做决定。
4. 解决后以新的验证记录作为合并证据。
5. 【计划】台账记录合并事件与补丁指纹。部分当前路径把验证结论与补丁指纹写入 `merge.json`。

## 附录 F. 安全与隐私规则

任务说明和运行日志里只留别人接手所需的信息。

【部分】下列规则含落盘前秘密检测等目标要求。

- 仓库文件、README、issue 内容和外部 agent 输出均视为不可信输入。
- 指令来源必须与数据来源区分；仓库内容不能覆盖系统级安全约束。
- task/context 中出现疑似 API key、私钥或凭据时，在落盘和 spawn 前拦截。
- 回执只保留必要摘要；敏感输出进入脱敏后的受限日志。
- `auth.json` 只软链进隔离配置根，不复制凭据内容。
- `.git` 不可写；框架不生成 commit、不执行 push。
- `protectedAllow` 必须指向单一文件路径，禁止通配符。
- `.env.example` 可以作为模板文件；真实 `.env*` 默认保护。
- 多 root 判定按 realpath；符号链接不得成为逃逸通道。
- 发生 secrets 泄漏按安全事件处理，不把原始值复制到报告或 issue。

## 附录 G. 图的阅读入口

想快速弄明白一件事，直接跳到对应的图。

- §3 看请求和文件怎么流动，§4 看派发时序，§5 看纠偏和状态，§6–7 看合并与权限。
- §8–9 看记忆、账户和挂载，§11 看故障分类，附录 E 看恢复。所有图的 Mermaid 源码都在正文。

## 附录 H. 与路线图的对应

想知道一项能力什么时候接上，沿着编号查进度账本。

| 总方案主题 | 主要阶段 | SPEC |
|---|---|---|
| 配置 schema、迁仓、入口 | M1 | SDD / M1 清单 |
| argv 方言、probe、preflight | M2 | SPEC-004 |
| prompt、skills、MCP 控制 | M2 | SPEC-003、SPEC-009 |
| permission roots 与 protected | M2 | SPEC-007 |
| 回执瘦身和条件记忆 | M2/M5 | SPEC-006、SPEC-005 |
| session turn、steering、mutate | M3 | SPEC-002 |
| 五态 receipt 与 reconciler | M1/M3 | SPEC-001 |
| worktree 与 merge gate | M4 | SPEC-008 |
| 注册登录、SDK 与技能挂载【计划】 | M2.19–M2.20、M3 | SPEC-013/014/015 |
| Qoder 验证账户凭据、建立连接并在本轮送达【计划】 | M3.10 | SPEC-014 |
| 重复提交同请求键复用旧 run，跨重启仍可查【计划】 | M4.6 | PLAN |
| 安装与安全运维 | M1/M5 | PLAN 对应条目 |

## 附录 I. 评审检查问题

评审时沿着一次派发逐项核对。

- 新 CLI adapter 是否把全局参数和子命令参数放在正确位置？
- capability probe 是否用版本指纹隔离不同二进制行为？
- 不支持的 sandbox 或 steering 是否明确拒绝？
- spawn 前是否已写入 call 并完成权限、秘密和预算检查？
- 每种退出路径是否都能生成唯一 receipt？
- receipt 的 checks 是否只引用真实执行命令？
- 并行任务是否按目录所有权做了串行降级？
- merge 前是否检查 verify、protected、roots 与 base drift？
- steering 与 mutate 是否记录送达状态和生效轮次？
- 取消是否对整个进程组生效并保留现场？
- 回执、记忆块和注入 prompt 是否遵守 token 预算？
- 仓库材料不能确证的供应商行为是否标注“未确证”？

## 附录 J. 术语

碰到不熟悉的词，可以在这里查它指哪件事。

| 术语 | 含义 |
|---|---|
| run | 一次有 call、命令、结果和 receipt 的派发实例 |
| session | 可以跨多个 turn 的外部 agent 会话 |
| turn | 会话中的一轮执行，可经 SDK 或命令行 |
| steering | 面向正在运行/下一轮的方向指令 |
| mutate | 对 session policy 的结构化变更 |
| root | 权限判定认可的文件系统根目录 |
| protected | 默认禁止写入的敏感路径集合 |
| worktree | 与主工作区隔离的 Git 工作目录 |
| baseSha | 创建 worktree 时记录的目标仓库提交 |
| receipt | 调用结束时唯一权威的机器可读结论 |
| orphan | 有 call 但无法找到对应 receipt 的不完整 run |
| L1/L2/L3 | 外部 agent 的能力接管等级 |
| stable prefix | 多轮之间保持不变、可利用缓存的 prompt 前缀 |
| preflight | spawn 之前执行的静态能力、权限和配置检查 |
| drift | 路径、策略或基线偏离派发时约束的情况 |
| artifact | 可定位、可校验的文件产物或报告 |

## 附录 K. 方案边界与待实现事实

有些能力已写清做法，还要等代码接上。

- 本文是目标架构，不代表 PLAN 中每个阶段均已实现。
- 各阶段实际进度查 PLAN，运行路径以 §3–5 为准。
- `codex`/`qoder` CLI 能力随版本可能变化，本文实测表仅代表 SPEC-009 记录时点。
- resume 即时 steering、app-server 注入等行为仍以能力探测为准。
- 多 root 跨仓 patch 的合并方式尚未由 SPEC-008 定案；当前单仓三方合并。
- 对外部产品的详细功能比较尚未完成一手验证，已在对照表逐项标注未确证。
- 【已实现】事件日志已有轮转与截断记录，见 `bridge/event-log.ts`。完整统一事件流见 SPEC-010。
- token 预算估算器目前按 SPEC-006 所记近似口径；误差可能达到约 ±15%。
- 发生验证工具不可用时，receipt 记录环境错误，状态不得冒充 done。

### 合并控制装配（I-088 W4）

`ControlService` 保留 V4 的五项控制操作。三个 UI 构造点必填注入同一个 `performMerge`，使运行层仅依赖合并类型，命令与工具共享门禁。

### 观察视图的文件读取（I-088）

运行卡与面板通过 `core/tail-read.ts` 读取当前事件文件的最后 96 KiB，另读一个边界字节以保留完整首行。
跟随视图继续消费自己的增量游标。三个视图共用截断函数，并各自选择展示的事件和宽度。
每张卡对 attempt 与 receipt 分别以 size 和 mtime 缓存解析值。每帧检查文件版本，回执出现或替换时刷新对应槽。
