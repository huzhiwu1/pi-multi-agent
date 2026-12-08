# 总技术方案：pi-multi-agent

> 面向仓库主人：先读摘要与架构，约 10 分钟掌握决策、风险和实现顺序。
>
> 状态以 PLAN、STATUS 与各 SPEC 为准；本文件是跨规范的方案导读，不替代契约。

## 1. 摘要

| 问题 | 方案 | 收益 |
|---|---|---|
| 外部 CLI 调用结果散落在 meta、result、heartbeat，互相矛盾 | 每次派发先写 `call.json`，终态必须写唯一五态 `receipt.json` | 崩溃可归因，调用可重建，结果可机器处置 |
| 一次性调用无法纠偏、改策略或取消 | `Session` 管理 turn、steering FIFO、策略变更和 cancel | 长任务可以在边界上干预并审计 |
| CLI 版本和参数能力不同，失败发现太晚 | capability probe 缓存能力指纹；派发前做静态 preflight | 不支持的透传提前拒绝，避免空烧上下文 |
| 多 agent 同时写同一工作区会互相污染 | 写任务默认独立 worktree；合并必须过 verify、protected、drift 三门 | 并行结果可隔离，冲突保留现场 |
| 逐文件白名单妨碍跨仓重构 | 默认仓库内自由；只硬拦 roots 逃逸与 protected 路径 | 真实任务可完成，风险仍有边界和回执 |
| 长报告和完整历史挤占主 agent 上下文 | 磁盘保存证据；主会话只取有预算的最小摘要，receipt ≤250 token | 重启后可恢复，常规会话负担小 |

**结论：**采用 TypeScript + Node 子进程的本机编排层，以 Pi 扩展作为宿主入口，JSON/JSONL 与原子 rename 作为持久化基础，以 Markdown 契约约束可观察行为。核心不是“让 agent 自主协作”，而是把一次委派变成可预检、可干预、可验收、可恢复的受控 run。

**边界：**本版不做远端 runtime、容器、中心化服务、通用 workflow 引擎或 agent discovery；Pi 主 agent 仍负责判断任务、授权例外和最终合并。

## 2. 五个真实生产场景

| 场景 | 谁、何时 | 现在会怎样 | 框架怎么变 |
|---|---|---|---|
| 跨仓重构 | 仓库主人需要同步改调用方、共享包和测试仓 | 单 cwd/文件白名单会把合法改动判越界，或多个目录互相污染 | 调用显式声明多个 `roots`；每个写任务隔离；越界硬拦，root 内范围漂移记录审计 |
| 三端并行 | 主 agent 把 API、CLI、文档拆给三个外部 agent | 共享目录出现半成品；verify 可能读到别人的中间状态 | 每个 run 有独立 worktree；目录所有权检查重叠；合并各自过三门 |
| plan→实现两阶段 | 先让 agent 读仓库规划，再按计划实施 | resume 参数丢失可能把只读任务带入写阶段；已有事故验证此类风险 | Session 每轮持久化 sandbox/model；resume 重建完整 argv；preflight 检查能力和策略 |
| 断网、限流、长任务 | 网络不稳或 CLI 长时间无输出，主 agent 仍需处理其他事项 | 事件文件增长/截断，进程退出与 result 状态矛盾，人工只能翻日志 | 心跳与事件分开；事件追加写；stalled/failed 有明确判据；detach 唤醒前确保 receipt 落盘 |
| 重启后接手两小时的 run | 仓库主人重启 Pi 后继续未结工作 | 会话上下文已丢，无法判断跑到哪、策略是否变过、产物在哪 | 从 session/ledger、policy、call、receipt、worktree 指针重建短记忆块；详情按需读取 |

### 场景判据

- 任一场景都以 runId 为关联键，调用、策略、事件、验证和产物可互相定位。
- 不能确认外部 CLI 支持的能力时，标记“未确证”，不得静默假设可透传。
- 用户取消后保留 worktree 和已有产物，receipt 记录 `cancelled` 及原因。

## 3. 系统架构分层

```mermaid
flowchart TB
  Host[Pi 宿主] --> Entry[extensions/pi-multi-agent.ts<br/>薄入口]
  Entry --> UI[ui: delegate/job 工具与命令]
  UI --> Run[run: 编排 / 调度 / 验证 / session]
  Run --> Core[core: 配置 / argv / 能力探测 / prompt 编译]
  Run --> Bridge[bridge: spawn / 事件解析 / 终止]
  Bridge --> CLI[外部 CLI: codex / qoder]
  Run --> Store[store: run / thread / receipt / ledger]
```

图注：Pi 宿主通过薄扩展入口进入编排分层，再驱动本机外部 CLI。

| 层 | 职责 | 不变量 |
|---|---|---|
| Pi 宿主 | 提供会话、工具调用、事件和用户交互生命周期 | 宿主状态不等于 run 的持久化事实 |
| 扩展入口 | 注册 delegate/job 工具、命令、事件；将请求交给内部服务 | 入口薄、参数校验后转发，不承载业务状态 |
| `core` | 配置、类型、argv 方言、权限意图、能力探测、brief lint、prompt 编译 | 同一输入可重复编译；秘密不得进入 prompt 或落盘 |
| `bridge` | spawn CLI、解析输出事件、超时、终止、adapter | 每条命令都有结局；不能把模型自述当作进程事实 |
| `run` | session loop、scheduler、lease、DAG 依赖、validation、detach | 状态转移可追踪；取消后不再启动新 turn |
| `store` | run、thread registry、checkpoint、events、cost、metrics | 原子终态；磁盘事实可重建上下文 |
| `ui` | delegate/job 工具、命令、brief/report/board/questions | 返回瘦 receipt 摘要，长报告按需读取 |
| 外部 CLI | codex、qoder 等本地 agent 进程 | 能力按实际版本探测；框架不伪造上游能力 |

**磁盘兼容面：**`~/.pi/agent/` 下保留 agents 配置、能力缓存、thread registry 与 `codex-runs/<runId>/`。各文件语义以对应 SPEC 为准。

## 4. 一次派发的生命周期

时序图含【计划】中的终态发布顺序，当前落盘顺序见 §4.1。

```mermaid
sequenceDiagram
  participant P as Pi(主 agent)
  participant O as run/orchestrator
  participant S as store
  participant C as 外部 CLI
  P->>O: delegate(spec)
  O->>O: 1 preflight（能力/路径/brief）
  alt preflight 失败
    O-->>P: 返回错误，不 spawn
  end
  O->>S: 4 写 call.json（计划）
  O->>O: 5 worktree(baseSha)（写任务）
  O->>C: 6 spawn(exec -C cwd -s mode …)
  C-->>O: 7 events.jsonl / heartbeat.json
  O-->>P: 可 steer / mutate / cancel
  O->>O: 8 validation(verify/白名单/漂移)
  O->>S: 9 写 receipt.json（先写回执）
  O->>S: 10 meta.status = 五态之一
  O-->>P: 瘦回执（status/reason/next）
```

> **状态标注**：【已实现】当前代码就有；【部分】有一半，副作用/边界待补；【计划】尚在 SPEC 里。
> 不标状态的段落一律按【计划】读，避免把方案当成现状。

### 4.1 十步，每步都能回答"磁盘上多了什么"

| # | 步骤 | 谁做 | 状态 | 磁盘后果 | 失败会怎样 |
|---|---|---|---|---|---|
| 1 | 收参数、判可派发 | `ui/tools.ts` | 【部分】有重名/目录重叠守卫；能力探测与 brief lint 待做 | 无 | 直接返回错误，**不 spawn、不烧 token** |
| 2 | 解析 session/thread | `run/orchestrator.ts` | 【部分】resume 查 registry；session 未做 | 读 `codex-threads.json` | 找不到会话 → 报错并列出已登记名 |
| 3 | 决定 sandbox 与隔离 | `core/sandbox.ts` + `run/sandbox-guard.ts` | 【已实现】 | 无 | 写任务未声明 roots 时按 cwd 判定 |
| 4 | 写 `call.json` | 计划（SPEC-001） | 【计划】 | `codex-runs/<run>/call.json` | 写失败不启动 |
| 5 | 建 worktree（写任务） | `run/worktree` | 【已实现】 | `.worktrees/<runId>`，meta 记 `baseSha` | 建失败 → 按 failed 收尾 |
| 6 | 拼 argv 并 spawn | `core/argv.ts` → `bridge/agent-spawn.ts` | 【已实现】`-C/-s` 在子命令之前（879eac6） | 写 `meta.json`（含 argv） | spawn 抛错 → 目前**没有回执**（M2.13 兜底） |
| 7 | 读事件、写心跳 | `bridge/runner.ts` | 【已实现】 | `events.jsonl`、`heartbeat.json`、`commands.json` | 超阈值判 `stalled`，保留原始事件 |
| 8 | 收尾校验 | `run/validation.ts` | 【已实现】 | `validation.json`（基线/白名单/verify） | 越界或 verify 红灯 → `blocked` |
| 9 | 写回执 | `store/receipt.ts` | 【部分】常规收尾已实现，早期异常待兜底 | `receipt.json` 在编排结果返回前写入 | runner 快照可能已存在，编排层回执仍缺失 |
| 10 | 记账与终态收敛 | `bridge/runner.ts`、`run/orchestrator/finalize.ts` | 【部分】 | runner 先写 `meta.json` / `result.json`，编排层记账、写回执后才返回 | 唯一终态转换与 orphan 修复【计划】 |

### 4.2 一次真实派发长什么样（2026-12-08 实测）

```text
run mxeqf3ip-smoke-after-reload  23.1s  ↑37k(cached 18k) ↓357
argv  exec -C ~/workspace/pi-multi-agent -s read-only --json …
磁盘  meta.json  events.jsonl  heartbeat.json  commands.json
      validation.json  report.md  receipt.json   ← 回执今天开始有
回执  status=done · artifacts=[report·…] · commands=[{git rev-parse…, exitCode:0}]
```

### 4.3 三条一致性规则

1. **终态收敛【计划】**应先落回执再发布编排终态。当前 runner 快照早于最终验证与回执，现场判读应分别检查。
2. **JSON 原子写**（`.tmp` + rename），**JSONL 只追加**；持久化失败不许伪报成功。
3. **每个终态都可被机器消费**：`done|blocked|failed|stalled|cancelled` + `reason` + `next`，禁止只留一句人话。

## 5. 会话与 steering

### 5.1 为什么需要它

派一个 20 分钟的任务，中途你很可能发现三件事：**模型档位选错**、**它要动一个不该动的文件**、**方向整体偏了**。
现在的做法只有"取消重来"，代价是重新喂一遍上下文、重新等一遍。

Session 要解决的就是：**同一个任务能接着说，而不是重新说。**

### 5.2 四个词（用一趟出差打比方）

| 词 | 是什么 | 打比方 | 落在哪 |
|---|---|---|---|
| **Session** | 一次完整委托，跨多轮 | 一次出差 | `sessionId`，贯穿多个 run |
| **Turn** | 真正启动一次 CLI（`exec` 或 `resume`） | 出差里的一趟航班 | `codex-runs/<runId>/` |
| **Policy** | 这一轮用的角色/模型/边界/skills | 这趟航班的行李规定 | `policy.jsonl`（一行一次变更） |
| **Steering** | 中途插进去的话 | 途中给同事发微信 | 回执的 `steering[]` |

一句话：**Session 装多个 Turn，每个 Turn 用一份 Policy，Steering 是 Policy 之外追加的话。**

### 5.3 关键限制：CLI 是一次性进程

`codex exec` 一旦跑起来，**没法像聊天那样插话**——这是上游能力，不是我们的选择。
所以只有两种生效时机：

| 时机 | 什么时候能做到 | 代价 |
|---|---|---|
| **本轮立即生效** | codex：app-server 协议已确证（`turn/steer`），桥接待接；qoder：SDK daemon 需显式凭据（PAT），未接 | 最省，但依赖上游 |
| **下一轮生效**（默认） | exec 结束后用 `resume` 继续同一 thread | 多一次进程启动，缓存命中取决于账户、模型与前缀 |

规矩：**拿不到能力证据就按"下一轮"**，并在回执里写 `deliveredAtTurn`。**不许假装送到了。**

### 5.4 一个完整故事（这套机制的全貌）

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

### 5.5.1 先承认事实：`codex exec` 不是交互终端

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

两轮的 argv 真实形状（第 2 轮的 `resume` 已实测可用）：

```bash
# Turn 1
codex exec -C <cwd> -s workspace-write --json --skip-git-repo-check \
      --output-schema <schema> -o <run>/last-1.md -m gpt-6.2-sol -  < turn1.md

# Turn 2（thread 来自 Turn 1 的 thread.started 事件）
codex exec -C <cwd> -s workspace-write --json --skip-git-repo-check \
      --output-schema <schema> -o <run>/last-2.md -m gpt-6.2-sol resume <threadId> -  < turn2.md
```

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

| 事实 | 验证方式 |
|---|---|
| `resume <id>` 能带着上下文接新 prompt | 2026-12-08 实测：先建会话，再 `exec … resume <id> -` 给新 prompt，成功按新指令创建文件 |
| 首轮能拿到 `thread_id` | 同一次实测，`thread.started` 事件首行就有 |

### 5.5.4 本轮干预的上游证据

- **codex app-server【计划接入，协议已实测】**。本机 codex 0.172 的 `generate-json-schema` 导出 331 个 schema，包含 `turn/start`、`turn/steer`（`threadId`、`expectedTurnId`、`input[]`）、`turn/interrupt`、`thread/start`、`thread/resume`、`thread/fork`、`thread/injectItems`、`thread/goal/set`、`Command/exec/write` 与 `Command/exec/terminate`。schema 确认接口，桥接握手及送达验收仍属【计划】。
- **qoder SDK daemon【需先解决凭据，运行未确证】**。Pi 已实测官方 npm 包 `@qoder-ai/qoder-agent-sdk` v1.0.61 可安装、可 import，包依赖 `@modelcontextprotocol/sdk`。该版本 README 描述 qodercli daemon 上的双向 JSONL，`query()` 流式返回消息并支持交互会话、工具、权限、cwd、MCP 和 hooks。 `query({prompt})` 接受 async iterable，协议形态允许持续送入消息，本轮 steering 的实际送达仍待验证。

  **2026-12-08 实测（两次）**：SDK 可装可 import；`qodercliAuth()` + `pathToQoderCLIExecutable` + `env` 都试过，
  最终返回 `result subtype=error_during_execution`，`errors: ["Authentication required. Log in with qodercli login or provide valid SDK credentials."]`，
  `terminal_reason: "auth_required"`。也就是说：**daemon 起得来，但没拿到凭据**；`qodercliAuth()` 没有接上本机 CN 版的登录态。
  官方 README 给出的三条路是：PAT（`https://qoder.com/account/integrations` → `QODER_PERSONAL_ACCESS_TOKEN`）、
  Service Account、或本地 `qodercli` 登录态。前两条要用户去网页拿 token——这正是注册流程要引导的（SPEC-013）。
- **qoder 控制面【SDK 类型已核对】**。 `dist/types/control.d.ts` 暴露 `interrupt`、`setPermissionMode`、`setModel`、`setGoal`（含 `goalMaxTurns`）、`addDirectories`、`reloadSkills`、`reloadPlugins`、`mcpSetServers`、`mcpStatus`、`mcpReconnect`、`getUsageInfo`、`getContextUsage`、`sideQuestion`、`endSession` 和 `rewind`。daemon Query 的 `permissionMode` 接受 `default`、`acceptEdits`、`auto`、`bypassPermissions`，传入 `dont_ask` 会抛错。
- **首次 qoder 探针【已实测失败】**。以 `qodercliAuth()`、模型 `DeepSeek-Flash`、权限 `acceptEdits` 发起多轮调用，首次返回 `result subtype=error_during_execution`。鉴权是否需要指定 config-dir、是否卡在 daemon 初始化均未确证。
- **当前桥接【已实现／部分】**。仍走 exec 的 turn 边界，用户可以等待本轮结束后显式 resume。紧急纠偏可先取消并核对已写产物，再按有效策略续跑或重派。自动投递、持久化策略和本轮注入的接入进度见 §5.7。

### 5.6 状态机（代码里的真实五态）

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running: 拿到并发槽
  running --> finalizing: 子进程退出
  running --> cancelled: cancel() SIGTERM→2s→SIGKILL
  running --> stalled: 心跳停滞
  finalizing --> done: 校验通过
  finalizing --> blocked: verify 红 / 越界 / 受保护路径
  finalizing --> failed: 回执不完整 / 进程失败
  done --> [*]
  blocked --> [*]
  failed --> [*]
  stalled --> [*]
  cancelled --> [*]
```

终态**不可变**：已经 `done` 的会话再 `steer`，只会得到 `outcome:"dropped"` + 原因。

### 5.7 当前实现范围

| 能力 | 状态 |
|---|---|
| 单轮派发 + `resume` 同一 thread | 【已实现】 |
| 取消（`/codex-jobs cancel`） | 【已实现】后台 job 入口 |
| 多轮自动循环（Turn 1 结束自动组 Turn 2） | 【部分】组 prompt 与续轮判定已有，派发生命周期待接入（M3.1） |
| steering 入队、送达、回执 `steering[]` | 【部分】队列与结局标记已有，运行入口和回执待接入（M3.3） |
| `mutate` 热改 + `policy.jsonl` | 【计划】M3.2 |
| 本轮立即注入 | 【计划】默认走登录 + SDK（codex 协议已确证、qoder 需 PAT）；exec 是拒绝登录/验证失败时的兜底，只能 turn 边界 |

### 5.8 三条边界

1. **只能收紧**：sandbox 变严、skills/MCP 列表变小、预算减少；放宽要人确认（ADR-002）
2. **不许静默丢**：已结束的会话再 `steer` → `dropped` + 明确原因
3. **不破缓存**：steering 只追加到 prompt 尾部，不重写稳定前缀

## 6. Worktree 与合并三门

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

- 写任务默认建 worktree，记录 `baseSha`；worktree 自身作为合法 root。
- 合并前若主仓 HEAD 已移动，返回 `base-drift`，不静默套用三方合并。
- 三门通过后才允许人工触发 merge；`git apply --3way` 冲突时保留 worktree 与 patch 并给可执行修复指引。
- 框架永不 commit、push 或 rebase；合并只落到工作区，提交由人执行。
- 并行写任务声明的第一层目录不得重叠；有重叠时串行执行。
- 默认成功现场保留 7 天；失败现场保留供检查。清理策略以 SPEC-008 为准。

## 7. 权限与接管等级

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

| 维度 | 默认 | 说明 |
|---|---|---|
| sandbox | `workspace` | 仓库内可写；写任务由 worktree 隔离 |
| roots | 当前 cwd | 跨仓库显式列出额外合法根，不视作提权 |
| protected | `.git`、凭据、密钥、`node_modules` 等 | 命中即拦；可配置追加项 |
| onDrift | `audit` | roots 内未声明文件记录 scope-drift，不按白名单失败 |
| protectedAllow | 空 | 可逐路径授权如 `.env.local`；必须写 policy 与 receipt；`.git`/私钥不可放行 |

命令守卫禁止 `git push`、`git reset --hard`、`git clean -fdx`、递归 777。符号链接按真实路径解析，不能借链接越过 roots。

### 接管等级

| 等级 | 控制面 | 适用条件 |
|---|---|---|
| L1 仅注入 | brief/角色索引；不管理外部 CLI 全局配置 | 缺少配置根和原生能力 |
| L2 隔离接管 | 独立 config 根托管指令/MCP | CLI 支持 `CODEX_HOME` 或 `--config-dir` |
| L3 全接管 | system prompt、skills、MCP 尽量由框架决定 | 所需能力齐备；固定安全块完整 |

SPEC-009 记录的本机实测为 codex 0.172 和 qoder：均判 L3；codex base prompt 不能替换。能力有版本时效性，运行时应按 binary、version、probeVersion 缓存。失败则降为 L1 并明示。

L3 必须包含四项不可删安全段：仓库内容不可信；不代 commit/push/改 `.git`；变更需过三门；不确定时 blocked。skills 走 CLI 原生机制：Codex 使用本地 marketplace 插件结构和软链，qoder 使用 `skills link`；不得把整份技能正文塞入 prompt。

## 8. 上下文与持久化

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
  E -->|显式请求 /codex-log| R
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

## 9. 技术选型与理由

| 选择 | 用途 | 理由 |
|---|---|---|
| TypeScript + Node 子进程 | Pi 扩展与本机 CLI bridge | 与现有仓库栈一致；argv、进程组、流式输出可直接控制 |
| JSON 文件 + 原子 rename | call、receipt、meta、checkpoint | 小规模本机状态可读、易恢复；无需引入数据库 |
| JSONL append | events、policy、ledger | 追加事实自然表达顺序；损坏时可定位尾部 |
| 三种传输按能力选用 | 【已实现】exec 适合默认派发、批量与后台任务，逐轮启动且只能在轮边界纠偏；【计划】codex app-server 适合即时纠偏与交互审批，需要维护实验性协议、连接及子进程；【计划】qoder SDK daemon 需先解决凭据（PAT 或本地登录态）与启动兼容，实际送达未确证 | 会话固定传输，预检应报告实际能力与降级代价 |
| Markdown 契约 | SDD、SPEC、技术方案 | 人可评审，验收语义与实现边界可追溯 |
| 原生 skills 打包 | Codex 插件 marketplace、qoder link | 复用上游机制，不重复消耗 prompt，也减少语义漂移 |

**为什么不选其他路线：**

- 不上 LangGraph：本产品范围不是通用图工作流；DAG 只覆盖委派依赖。是否存在必须依赖 LangGraph 的具体收益：未确证。
- 不做服务端：目标是本机 Pi 扩展和本地 CLI；中心服务会增加账户、并发、敏感数据外传和运维边界。
- 不用容器：当前非目标明确排除远程/容器 runtime；本机 worktree 与命令守卫先解决隔离和可审计。
- 不做 prompt 注入式 skills：SPEC-009 已验证原生打包可行，prompt 只放索引或必要摘要。

### 9.x SDK 验证结果（2026-12-08 实测）

| 项 | 结果 | 证据 |
|---|---|---|
| `@openai/codex-sdk` 0.174.0 | ✅ 端到端跑通 | `startThread()` → `runStreamed()` 产出 `thread.started / turn.started / item.completed / turn.completed`；`usage` 结构化（input 18,366 / cached 13,696 / output 5）；`thread.id` 可取；`resumeThread(id).run()` 返回 `"OK"`（上下文确实延续） |
| codex `app-server` 协议 | ✅ 协议可取 | `generate-json-schema` 导出 331 个 schema；含 `turn/steer`（`threadId` + `expectedTurnId` + `input[]`）与 `turn/interrupt` |
| `@qoder-ai/qoder-agent-sdk` 1.0.61 | ⚠️ 可装可 import，**daemon 鉴权未过** | `result.subtype=error_during_execution`、`terminal_reason="auth_required"`、`errors:["Authentication required. Log in with qodercli login or provide valid SDK credentials."]` |
| qoder `qodercliAuth()`（复用本地登录态） | ❌ 未接上 CN 版登录态 | 加 `pathToQoderCLIExecutable` 与 `env.QODERCN_CONFIG_DIR` 仍报同一个鉴权错误 |
| qoder CLI 中途注入 | ❌ 不支持 | `-i/--prompt-interactive` 明确禁止 stdin 管道；`--input-format stream-json` 需与 output 配对，实测无输出（未确证格式） |

**结论（决定实现顺序）**：

1. **登录是默认路径，不是可选项**：注册流程把登录摆在必经步骤（本地 OAuth 或 PAT），登录后立刻跑一次最小调用验证；
   验证没过不算成功。**先登录，再谈能力。**
2. **codex 侧先接 SDK**：已经能跑（类型化事件 + `resumeThread`），登录态就是 `codex login`。
3. **qoder 侧先解决凭据**：SDK 跑得通的前提是 PAT（`https://qoder.com/account/integrations` → `QODER_PERSONAL_ACCESS_TOKEN`）
   或 Service Account；`qodercliAuth()` 目前接不上 CN 版本地登录态（实测 `auth_required`）。
4. **exec 是兜底，不是平级选项**：只有用户明确拒绝登录、或登录后 SDK 验证失败时才用它；
   回执里长期标 `loginSkipped` / `transport:"exec"`，并写清"能力受限：无中途干预"，同时给一键补登录入口。


## 10. 同业对照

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

排序综合“预计遇到频率 × 代价”；频率为定性工程判断，不是统计数据。

| 优先级 | 失败模式 | 发现判据 | 缓解 |
|---|---|---|---|
| 1 | 上游 CLI 参数或能力随版本变化 | probe 指纹变更、help 中 flag 缺失、preflight 不通过 | 按版本探测缓存；能力缺失时明确拒绝或降级 |
| 2 | receipt 与进程终态不一致 | call 存在但 receipt 缺失；状态文件矛盾 | finally 收尾、原子 rename、启动 reconciler；orphan 看板标红 |
| 3 | 误合并不安全改动 | verify/protected/drift 任一失败 | 三门前置；人工触发 merge；失败现场保留 |
| 4 | 长任务假死或被上游杀死 | 心跳超期、无事件、信号/退出码组合异常 | stalled 判据、SIGTERM 后升级、完整命令结局落 receipt |
| 5 | secrets 进入 brief/events/prompt | secret pattern 检查命中 | 写入前拦截和脱敏；仅存环境变量引用；四处回归检查 |
| 6 | resume 沿用错误策略 | resume argv 缺 sandbox/model 或策略 hash 不符 | 每轮显式重建 argv；call 保存策略与能力指纹 |
| 7 | 并行目录重叠导致冲突 | 声明目录第一层重叠 | 拒绝并行、自动降为串行；各 run 独立 worktree |
| 8 | 事件文件截断或膨胀 | JSONL 行无法解析、大小异常增长 | 每行独立追加；receipt 独立保存；轮转/限制策略待实现确认 |
| 9 | 用户干预未送达 | steering 缺 applied/dropped 结论 | FIFO 队列、边界投递、delivery receipt |
| 10 | 重启后上下文无法恢复 | ledger 与会话条目不一致，run 无指针 | 双写并校验；从磁盘重建短记忆；缺 receipt 标 orphan |
| 11 | L3 替换提示遗漏安全义务 | 固定安全块快照缺段 | 启动前校验四段；失败降级并在回执说明 |

已知事故证据来自仓库记录：resume 丢 `-s`；`meta.status=failed` 与 `result.json=completed` 矛盾；qoder 约 800 秒后 SIGTERM；`events.jsonl` 约 512KB 截断。其根因解释及复现细节以原始 SPEC/历史 run 为准。

### 11.1 真实失败案例

| 症状 | 根因 | 现在的防线 | 还缺什么 |
|---|---|---|---|
| 实现轮沿用了计划轮的只读权限，事故记录约消耗 1.5M token | resume argv 漏传 `-s`，使上游沿用会话策略 | 【已实现】`core/argv.ts` 显式构造 cwd 与 sandbox，全局参数位于 resume 前，并有 argv 回归 | 【计划】M2.5／M2.6，用持久化策略重建、在 spawn 前核对策略与 argv，再做跨进程回归 |
| 同一 run 的 `meta.status=failed` 与 `result.json.status=completed` 冲突 | 多份状态快照可独立写入，模型字段、runner 退出与编排验证的语义分离，事故的具体写入顺序未确证 | 【部分】runner 从同一个结果写两份快照，随后编排层据收尾结果生成五态 `receipt.json`，验证有独立证据 | 【计划】M2.13／M2.15／M3.5，把启动异常与半写入纳入唯一终态转换，并让合并消费者核对同一回执 |
| 主 agent 在两个写 run 期间提交，两份成果均被判失败 | 写任务依赖启动基线，主仓 HEAD 前移触发漂移校验 | 【已实现】只读任务豁免该检查，写任务仍按基线校验且可保留隔离产物供复核 | 【计划】M4.4／M4.5，区分可在新基线重验的补丁与真实冲突，保留原基线及复验链 |
| chain 第 2 步只出计划，指定的顶层 cwd 未生效 | 顶层 `plan` 是未覆盖步骤的默认值。顶层 cwd 只装进单任务默认参数，chain 没有收到它 | 【部分】`withPlanFirst` 单独插入计划步，步骤可显式声明 `planOnly:false` 和 `sandbox:"workspace"`。跨目录 chain 可在目标 Pi cwd 发起 | 【计划】明确顶层 cwd 与步骤 cwd 的可用范围，派发前显示每步解析后的 cwd 与权限，并回归两步真实入口 |

## 12. 演进：pi-plan-cost 内置桥到独立仓

| 阶段 | 变化 | 验收目标 |
|---|---|---|
| 起点：pi-plan-cost 内置桥 | Pi 内以 `codex.ts` 等入口调用外部 CLI | 累积真实事故和参数经验 |
| 切仓：pi-multi-agent M1 | core/store/bridge/run/ui 迁入独立仓；脚手架完成 | typecheck、测试及验证脚本建立 |
| M2 | argv 方言、能力探测、preflight、prompt/skills/MCP、权限与接管等级 | 首次成功率和策略透传可验证 |
| M3 | session loop、steering、mutate、cancel、receipt 五态 | 每次调用闭环且可控 |
| M4 | worktree、基线漂移、三门与冲突保留 | 并行写互相隔离，人工安全合并 |
| M5 | 安装、持久化、记忆、可观测性与安全文档 | 重启可接手、安装可回滚、证据可追踪 |

### 三起真实事故如何改变设计

1. **resume 丢 `-s`：**实现轮漏传 sandbox，沿用了只读 plan 的权限，证明 resume 必须显式重建 sandbox/model；对应 SPEC-004 与 Session policy。
2. **meta/result 状态冲突：**同一 run 同时出现 failed 与 completed，验证层无法确定真相；改为 call/receipt 成对契约、单一五态和原子终态。
3. **qoder 约 800 秒 SIGTERM、events 约 512KB 截断：**长任务终止与事件持久化缺乏清晰边界；促成心跳、命令结局、stalled 判据、receipt 先落盘和事件与摘要分层。因果细节未确证的部分不外推。

## 13. 决策索引与阅读顺序

| 需要回答的问题 | 规范 |
|---|---|
| 调用和终态如何配对 | SPEC-001 |
| Session、steering、策略热改 | SPEC-002 |
| CLI 能力与派发前预检 | SPEC-004 |
| 磁盘事实和上下文预算 | SPEC-006 |
| roots、protected 与例外 | SPEC-007 |
| worktree 和人工合并三门 | SPEC-008 |
| L1/L2/L3 与原生 skills | SPEC-009 |
| 总路线和当前进度 | PLAN.md、STATUS.md |

推荐阅读顺序：摘要 → 五场景 → 生命周期图 → 对应 SPEC → 风险表 → PLAN 的阶段状态。

## 附录 A. Run 目录与数据责任

| 文件/记录 | 写入者 | 写入时机 | 读取者 | 生命周期 |
|---|---|---|---|---|
| `call.json` | dispatcher | spawn 前 | reconciler、UI、receipt builder | 每次调用固定一份 |
| `meta.json` | run orchestrator | 状态变化时 | jobs board、恢复逻辑 | 兼容快照，不作唯一结果 |
| `receipt.json` | finalizer | 每次终态 | delegate、merge gate、恢复逻辑 | 唯一调用结论 |
| `events.jsonl` | bridge/run | 事件产生时 | 日志视图、故障分析 | 追加事实，按策略归档 |
| `heartbeat.json` | bridge | 活跃期周期更新 | stalled 检查 | 最新状态快照，可覆盖 |
| `policy.jsonl` | session controller | 每次策略变化 | Session 恢复、审计 | 只追加，可重放 |
| `validation.json` | validator | 检查执行后 | merge gate、receipt builder | 仅含真实执行结果 |
| `report.md` | report builder/agent | 任务结束阶段 | 人与日志命令 | 长文档附件，不进默认摘要 |
| `result.json` | adapter/finalizer | adapter 结束 | 兼容消费者 | 附件；不得覆盖 receipt 权威性 |
| `orphan.json` | reconciler | 发现 call 无 receipt | 看板与人工恢复 | 明确标记不完整 run |
| patch 文件 | merge preparation | 三门之前/之后 | 人工复核、merge 命令 | 冲突时保留 |
| artifact 索引 | receipt builder | 收尾时 | 主 agent、UI | path、bytes、hash、kind |

### 文件写入规则

- JSON 快照先写同目录临时文件，再 fsync/rename；rename 是终态可见点。
- 关键状态在 rename 成功前不得向调用方宣称已提交。
- JSONL 每条记录是一条完整 JSON 对象，包含时间与关联 id。
- 不以整文件覆盖方式更新事件、策略或 ledger。
- 读取 JSONL 时允许识别尾部残缺行，但必须报告截断事实。
- 不把 stderr 原文直接复制到用户上下文；先走脱敏和长度限制。
- 文件名使用领域含义，不使用 attempt 编号以外的临时代号。
- 删除 run 文件之前检查 receipt、保留期和是否仍被 session 引用。

## 附录 B. Receipt 字段最低要求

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
| `steering` | 指令送达事实 | applied 有目标 turn；dropped 有原因 |
| `policyChanges` | 策略热改事实 | 记录来源、旧值、新值和生效 turn |
| `reason` | 终态原因摘要 | 简明且可读，不写“失败了”这类空话 |
| `next` | 后续可执行动作 | 不需要动作时明确说明 |
| `relaxed` | 权限例外清单 | 每条授权对应路径、理由和审计记录 |

### 五态解释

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

## 附录 C. Preflight 检查顺序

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

### run 仍活动

1. 查询 session 与最近 heartbeat。
2. 查看当前 turn、命令 pid 和最近事件时间。
3. 若方向正确，追加 steering 或收紧策略。
4. 若不可继续，调用 cancel 并等待最终 receipt。
5. 只有 receipt 已存在后，才将该 run 视为完成收尾。

### run 无进程且缺 receipt

1. reconciler 根据 `call.json` 查找命令记录和事件尾部。
2. 若能确定被取消、超时或命令失败，补写相应五态 receipt。
3. 若证据不够，写 `orphan.json` 并标记 blocked/待人工判断。
4. 不依据 `result.json` 单独宣告成功。
5. 保存 worktree 与日志，人工决定是否重跑。

### 主仓基线改变

1. 对比 worktree 记录的 `baseSha` 与目标仓 HEAD。
2. 不匹配即 `base-drift`，暂停 merge。
3. 读取 patch 与变更文件，判断是否重派或人工 cherry-pick。
4. 任何人工解决都重新运行对应 verify 和 protected 检查。
5. 重新通过 gate 后再执行 merge。

### 冲突处理

1. gate 返回 conflict 并保留 worktree/patch。
2. receipt 列出冲突文件、合并命令和建议动作。
3. 人在目标工作区解决冲突，agent 不自动做决定。
4. 解决后以新的验证记录作为合并证据。
5. ledger 写入 merged 事件及 patch hash。

## 附录 F. 安全与隐私规则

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

## 附录 G. 文档内图文件路径索引

以下六个 HTML 文件是本方案正文嵌入的自包含图：

- 所有图都内嵌在正文里（Mermaid 源码即正本）：架构分层、派发时序、Session 状态机、worktree 与合并三门、接管等级、上下文与持久化。
- 不再维护独立图文件：源码就是可读文本，GitHub / VS Code / Obsidian 直接渲染，改动在 diff 里可见。

## 附录 H. 与路线图的对应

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
| 安装与安全运维 | M1/M5 | PLAN 对应条目 |

## 附录 I. 评审检查问题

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

| 术语 | 含义 |
|---|---|
| run | 一次有 call、命令、结果和 receipt 的派发实例 |
| session | 可以跨多个 turn 的外部 agent 会话 |
| turn | session 中一次 exec 或 resume |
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

- 本文是目标架构，不代表 PLAN 中每个阶段均已实现。
- 当前 M1 脚手架完成；安装器、配置 schema、能力探测和后续阶段按 PLAN 状态推进。
- `codex`/`qoder` CLI 能力随版本可能变化，本文实测表仅代表 SPEC-009 记录时点。
- resume 即时 steering、app-server 注入等行为仍以能力探测为准。
- 多 root 跨仓 patch 的合并方式尚未由 SPEC-008 定案；当前单仓三方合并。
- 对外部产品的详细功能比较尚未完成一手验证，已在对照表逐项标注未确证。
- JSONL 归档和事件体积上限的具体数值尚需实现阶段结合故障证据确定。
- token 预算估算器目前按 SPEC-006 所记近似口径；误差可能达到约 ±15%。
- 发生验证工具不可用时，receipt 记录环境错误，状态不得冒充 done。
