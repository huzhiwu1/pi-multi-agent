# PROPOSAL-V5：多 agent 协同开发框架的技术方案（不含代码）

> **⚠ 历史文档，已合并进 [`PROPOSAL.md`](PROPOSAL.md)，不再更新。** 修改请只改 `PROPOSAL.md`。
>
> 状态：**历史**（已合并）。**§5（目标架构）与 §7（迁移路线）已被 [`PROPOSAL-V6`](PROPOSAL-V6.md) 取代**——
> 原因是 V6 改为「日志即真相」（直接建在 Pi 的 `pi-durable` 原语上），而 V5 是「多文件 + 单写点」。
> V5 的 §1–§4（现状基线 / 业界基线 / 结构债 / 能力缺口）仍然有效，V6 不重复。
> 本文只描述**问题、判据、目标形态、迁移路线**，不写代码，也不改任何契约。
> 前置：`docs/ARCHITECTURE-V4.md`（六条不变量）、`docs/TECHNICAL-DESIGN.md`（跨规范导读）、`docs/ISSUES.md`（54 条实测）。
> 证据来源：两轮只读侦察（派发链路 / 状态与观测）+ 一轮业界网络侦察（每条论断带 URL）+ 本机复核（关键断言用 `grep`/`sed` 逐条对齐过，复核命令见 §4.10）。

---

### 0.1 人话版：这堆东西到底在说什么

**我们的处境。** Pi 是主对话，它自己不干活，把活外包给本机的"工人"：codex 和 qoder。你说"把首页改一下、顺手补测试"，它派一个工人去干，干完交回一张**回执**（这句话结论 + 结果文件在哪），全文留在磁盘上，不往对话里塞——这样对话不被淹，你也不失去控制。

**现在的第一个毛病：同一个意思，代码里有好几套写法。**
"这次活到底成没成"这件事，磁盘上有 **4 个地方各写一遍**，谁也没规定以谁为准；"把活交给工人"这件事，有一份**写好的新代码没人调用**（死在那里），真正在跑的是另一段又长又乱的 if-else。后果很具体：改一处得同时改三四处，漏一处不报错、只是行为不对——这类 bug 最难查。

**第二个毛病：出了事找不回来。**
工人干到一半，Pi 进程没了（关终端、重启电脑），这次活就没了着落：有的情况磁盘上一个字都没留下，有的情况会被下一次启动**误判成失败**——明明工人只是在等你回答一个问题。相当于寄快递不给单号。

**第三个毛病：加个人很难。**
想接第三个工人（比如 claude CLI），实测要改 **18 个文件、55 处**。代码里到处写"如果是 qoder 就……否则当 codex"，漏改的地方不报错，只会把新工人当 codex 用。加一种新的"送货方式"同样要改 17 处。

**解法：把"决定"和"干活"分开，把"结局"收到一个地方写，把"进行到第几步"记在纸上。**

- **决定**派什么活、给谁、同时几件、要不要隔离 → 抽成一个**不看磁盘、不碰界面**的纯函数，能单独测。
- **工人**和**送货方式**各写一个文件、登记到一张表：加人 = 加一个文件 + 登记一行。
- 一次活的**结局**只允许一个地方写（回执）；**走到第几步**（我们叫"相位"）写进一个只追加的记事本，重启后照着它接着走。
- 恢复时**不重跑**：工人干过的事不能假装没干过（会重复改代码、重复花钱），靠"有没有留下痕迹"判断。

**为什么不做更"先进"的那套。** 业界有把整个流程做成"可重放"的（Temporal 那类）。但工人干活这步本质**不可重放**——模型每次想的不一样。所以正确分层是：外面的流程可以接着走，里面工人那一步不能重来。这也是 Anthropic / Temporal / LangGraph 文档里一致的结论（原文摘录在 §3）。

### 0.2 术语表（看不懂就查这里）

| 词 | 说人话 | 类比 |
|---|---|---|
| **run** | 一次派活；一个活 = 磁盘上一个文件夹 | 一张工单 |
| **回执 receipt** | 干完交回的那张单：成没成、结果在哪 | 快递签收单 |
| **终态** | 这件事彻底结束了（成功 / 失败 / 取消） | 结案 |
| **相位 phase** | 这件事走到第几步 | 外卖的"已下单→已接单→配送中→已送达" |
| **状态机** | 规定"只能从这步走到那步、不许跳步"的规则表 | 快递轨迹 |
| **DAG** | 有先后依赖的一组活：谁的活要等谁的活干完 | 装修工序：水电→瓦工→木工 |
| **worktree** | 给每个工人单独一份代码副本，改完再合回来 | 每人一张草稿纸，最后誊到一起 |
| **传输 transport** | 怎么把活交到工人手上（命令行 / 常驻连接 / 官方 SDK） | 快递、闪送、自己去取 |
| **steering** | 活干着的时候追一句"改个方向" | 打电话补充要求 |
| **handoff** | 工人甲把结论交给工人乙（只给结论 + 证据，不转贴全文） | 交接班记录 |
| **fencing** | 防止两个人同时改同一份东西的门禁 | 更衣室门锁 |
| **lease** | 占坑凭证：我占了 2 个坑中的一个，别人别进来 | 停车位 |
| **journal** | 只追加的记事本，记"走到第几步" | 行车记录仪 |
| **reducer** | 把一串流水事件算成一个结论的纯函数 | 流水账汇总成余额 |
| **注册表 registry** | 一张"有哪些工人 / 送货方式、各自会什么"的表 | 通讯录 |
| **能力位 capability** | 某个工人会不会这件事（能输出结构化报告？能读仓外文件？能开浏览器？） | 简历的技能栏 |
| **契约** | 两边约好的输入输出形状，谁都不许偷偷改 | 接口协议 |
| **不变量** | 永远必须成立的规矩（如"结局只能写一次"） | 交规 |
| **幂等** | 同一件事做两遍，结果跟做一遍一样 | 电梯按钮按两次不会来两部 |
| **幂等键** | 用来认出"这是同一件事"的编号 | 订单号 |
| **durability** | 进程或机器没了，活还能接着走 | 断点续传 |
| **对账 reconcile** | 事后核对：发起的和留下结果的能不能一一对上 | 收银对账 |
| **detach（后台派发）** | 派出去不占着你，干完叫你 | 下单后去干别的，好了通知你 |
| **profile** | 同一个工人的不同账号 / 模型档位 | 不同手机号 |
| **死代码** | 写完没人调用的代码 | 后备箱里从没装过的备胎 |
| **A2A / MCP / OTel** | 三个业界标准：agent 之间怎么说话 / agent 怎么用工具 / 观测字段怎么命名 | 普通话、插座标准、度量衡 |

---

## 0 这份文档怎么读

| 你想知道 | 读 |
|---|---|
| 结论是什么、要不要动架构 | §1（一页） |
| 我们现在到底什么水平 | §2 现状基线 |
| 业界到底怎么做、谁是共识谁在争 | §3 |
| 哪些地方真该改、凭什么判 | §4 差距表（每条带 `path:line`） |
| 改成什么样 | §5 目标架构（七层分层图 / 模块清单 / 依赖图 / 能力位 / 四个决策模块契约 / 相位状态机 / 派发时序 / 事实流） |
| 关键取舍怎么定的 | §6 裁决记录 |
| 怎么改、改坏了怎么退 | §7 迁移路线 |
| 哪些明确不做 | §8 |
| 怎么证明改对了 | §9 度量与验收 |
| **看不懂术语（相位 / DAG / 回执 / 幂等…）** | **§0.1 人话版 + §0.2 术语表** |
| 现在到底长什么样 | §5.0 现状三张对照图 |
| **想自己核对数字（不信表格）** | §4.4：9 条断言 → 命令 → 本仓实测输出 |

---

## 1 结论摘要

### 1.1 五条核心判断

**J1 · 当前主要成本不是"功能不够"，而是"同一语义有多条实现"。**
一次 run 的终态有 **4 个写点、4 套字段集合、两种写风格**（`runner-settlement.ts:220-262` 直写 `meta+result` → `result-post.ts:58` 原子覆盖 `meta` → `finalize.ts:43` 写 `receipt` → `receipt.ts:256/287` skip 路径）；传输有 **2 套实现**（`bridge/adapters/*` 已设计好但零引用零测试，活的是 `sdk-attempt.ts:281-355` 的 if/else）；传输名字面量有 **6+ 份互不同步的联合**；状态有 **3 套词汇**（内部 `Status` 11 值 / 回执 5 态 / `AgentReport` 4 值）。每加一个能力，并存的实现就多一条，改动成本随并存数相乘——这是越迭代越慢的根因，不是行数。

**J2 · 派发决策长在接入层，导致"加一个 agent"的代价是 O(所有层)。**
`ui/tools.ts:71-339`（269 行）里做路由、profile 轮转、preferred 救回、plan-first、DAG 预检、handoff 预检、会话预算、brief lint、写串行化、额度探测、前台/后台；`core/{routing,dispatch-defaults,chain-plan,dispatch-guard}.ts` 四个**写得干净的纯函数**只是被它调用。实测加一个 agent 需改 **18 个文件**；生产代码里 `"codex"` 出现 **109** 处、`"qoder"` **77** 处，其中 `x === "qoder" ? "qoder" : "codex"` 这种二值归一 **9 处**会把第三个 agent 静默当成 codex（不报错）。

**J3 · 恢复语义不成体系，而且违反自己定的硬判据。**
- `awaiting` 不写回执（`receipt.ts:70-88` 映射为 `undefined`）；`reconcile-runs.ts` 全文**没有任何 `awaiting` / `questions` 分支** → Pi 重启后，>10min 的待答 run 会被判 `failed`，问题作废；再叠加 `runs.ts:212-272` 的 30 天 prune，未回答的提问连同目录一起消失。
- `orchestrator.ts:341-369` 四条早退（steer 超限 / bridge 不健康 / agents.json 错 / prepareSpec 失败）**直接 `skipResult` 不落盘**——只有空 brief 那条会 `recordSkippedReceipt`。这违反仓库自己的判据"发起↔结果成对，失败也有回执"。

**J4 · 质量闸对三类 bug 系统性失明**（不是不够多，是类型不对）。
852 个测试全绿的前提下：相位映射按错误字段写（`event.type` vs `kind`）活过多轮；额度分类四轮全绿、真机全红（测试喂 `feedback:{quotaExhausted:true}` 而不是原始报错文本）；跨传输差异（I-014/I-015/I-024/I-028/I-033）全靠真机发现；环境类（I-005 daemon 泄漏 3.7GB、I-008 WSL 重启、I-012 旧 CLI 静默回退）`smoke.sh` 完全覆盖不到。`verify-by-name` 只比对失败**用例名**，锁不住"同一输入在三条传输上落盘字段一致"。

**J5 · 与业界比，我们的位置是"机制都有、语义不统一"。**
| 议题 | 业界稳定做法 | 我们 |
|---|---|---|
| 编排拓扑 | 单 agent → 固定 workflow → orchestrator-workers → handoff 逐级选择 | 已有 `task`/`tasks`/`chain`/DAG/handoff/discuss，但 DAG 强制全只读（`dag.ts:49-50`：`P0 DAG requires all tasks sandbox=read without worktree`）→ **并行写无法用 DAG 表达** |
| 上下文传递 | 独立上下文回摘要 / handoff 带过滤 / 大产物落盘只传指针 | 指针化已做到，`context-pack` 有；缺"按角色选择共享粒度"（reviewer 该干净、writer 该带意图） |
| 写隔离与合并 | worktree + 文件所有权 + reducer/单写者 | worktree 有，但 `useWorktree = !serialize && writers > 1 && isGitRepo`（`orchestrator.ts:645`）→ 两进程各派 1 个写任务时**既没 worktree 也没锁** |
| 可观测 | trace/span 贯穿 agent→model→tool→handoff，稳定关联 ID + usage | 有 events/heartbeat/log/metrics，但写点不在唯一漏斗（SPEC-OBSERVABILITY §3.2 说在 `event-log.ts`，实际在 `bridge/runner.ts:168`），且 usage 不进回执 |
| 恢复与幂等 | 持久任务身份 + 确认输入输出 + 幂等键 + 版本兼容 | checkpoint 有、`mayHaveRun` 闸门有（`sdk-attempt.ts:155-163`），但无统一幂等键、无相位状态机、detach 靠 owner 进程内的 `AbortController` |
| 协议互操作 | MCP（agent↔工具）/ A2A（agent↔agent） | 只用 MCP 做外部挂载，内部契约自研；A2A 的 Task 状态机与 Artifact 模型没借 |

### 1.2 先给三个"做"、三个"不做"

**要做（本提案范围）**

| # | 动作 | 一句话理由 |
|---|---|---|
| A1 | **双注册表**：`AgentDialect`（agent 能力位）+ `TransportAdapter`（传输能力位 + 失败分类），删掉现存的死适配器与 if/else 双实现 | 把 J1、J2 的"O(所有层)"降回"加一个文件 + 注册一行" |
| A2 | **单写点终态 + 单 reducer**：`event → Status` 收敛一处，终态只由一个出口写盘；skip/拒绝也是终态，`awaiting` **是非终态**（不伪造回执） | 把 4 个写点、3 套词汇压成 1+1，顺带自动关闭 J3 的跨传输缺口 |
| A3 | **`planDispatch` 决策层**：把 `ui/tools.ts` 269 行里的决策连同并发/隔离策略抽成纯函数，输出 `specs + warnings + concurrency + refusal` | 让"什么时候必须隔离"成为一处可测判据，而不是散在两个常量里 |

**不做（明确非目标，理由见 §8）**

| # | 不做 | 一句话理由 |
|---|---|---|
| N1 | worker ↔ worker 直连消息 | 与"主 agent 是裁判"的产品口径冲突；需要消息通道 + 幂等 + 审计三件套，收益未证 |
| N2 | Temporal 式全量确定性重放 | 单机 CLI、无服务端；证据只支持"需要某种 durability"，不支持"必须重放" |
| N3 | 把 A2A 当内部线上协议 | A2A 解决 wire/schema 互操作，不解决任务分解、语义冲突、合并与评测；自研编排的内部契约借它的**状态机与 Artifact 模型**即可 |

---

## 2 现状基线（量化，2026-12-12）

| 维度 | 现状 |
|---|---|
| 生产代码 | TS 25 981 行；`core 11 286 · ui 10 438 · bridge 6 530 · store 4 817` + `run/`、`app/` |
| 测试 | 852 个用例；`test/` 下 15 个文件 + `test/regressions/` 15 个（`<日期>-<一句话>.test.ts`）；其余 colocated |
| 规模债 | >450 行 11 个文件；最大 `run/orchestrator.ts` 659、`core/types.ts` 555、`sdk-attempt.ts` / `sdk-qoder.ts` / `app-server.ts` 各 516、`ui/tools.ts` 516 |
| 架构闸 | `arch-map.mjs`：128 文件 / 0 反向依赖 / 0 目录环（这条是真的，值得保住） |
| 文档 | 18 份 SPEC、6 份设计/规范文档（8 405 行）、54 条 ISSUES（1 910 行）、`DEVLOG` 1 816 行 |
| 单次派发落盘 | 每 run 目录 12 类文件：`meta/result/receipt/identity/heartbeat/checkpoint/questions/attempts/events.jsonl/bridge-events.jsonl/merge.json/progress.log` |
| 状态词汇 | 内部 `Status`(11) → 回执终态(5) → `AgentReport.status`(4) → `Job.status`(派生) |
| 终态写点 | 4（`runner-settlement` / `result-post` / `finalize` / `receipt` skip 路径） |
| 传输声明 | 6+ 处独立字面量联合（4 值 ×3、3 值 `EventTransport`、2 值若干） |
| 死代码 | `bridge/adapters/*`（4 文件，零引用零测试）、`bridge/transport.ts:193 runTransport`（零调用方） |
| 并发上限 | 进程内自适应（`min(2,ceiling)` 起步，连续 10 次干净 +1，429 减半）；跨进程租约**固定 2 slot**（`leases.ts:136`，注释写明"客户端本地限额不同也不能超卖"），且**默认关闭**（`agents.json.sharedLeases`） |

---

## 3 业界基线（每条带出处，来自本轮实际抓取）

### 3.1 相对有共识的六条（多来源在机制上互相印证）

1. **先证明复杂度有收益**：从单调用/固定 workflow 起步，只有更简单的方案不足才加自治与 agent 数，并预设停止条件、预算与沙箱测试 —— [Anthropic · Building effective agents](https://www.anthropic.com/research/building-effective-agents)
2. **任务交接是契约，不是自然语言黑箱**：目标/输出格式/工具来源/边界不清会导致重复与遗漏 —— [Anthropic · multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)、[OpenAI Handoffs](https://openai.github.io/openai-agents-python/handoffs/)（`input_filter` 控制共享范围）
3. **副作用前要有确定性闸门**：blocking guardrail 能在 agent 启动前拦住 token/tool 副作用，而默认并行 guardrail 可能已经执行了工具 —— [OpenAI Guardrails](https://openai.github.io/openai-agents-python/guardrails/)
4. **写隔离与合并规则必须显式**：同文件并行写会覆盖；共享状态要有 reducer；并行决策需要有人综合 —— [Claude Agent Teams](https://code.claude.com/docs/en/agent-teams)、[LangGraph Graph API](https://docs.langchain.com/oss/python/langgraph/graph-api)、[Cognition · Don't build multi-agents](https://cognition.com/blog/dont-build-multi-agents)
5. **可观测要贯穿 agent→model→tool→handoff**，带稳定关联 ID / 耗时 / 用量 / 错误；只留最终文本定位不了动态决策失败 —— [OpenAI Tracing](https://openai.github.io/openai-agents-python/tracing/)、[OTel GenAI agent spans](https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md)
6. **恢复必须考虑重复副作用**：超时/崩溃 ≠ 外部动作没发生 —— [Temporal Activity](https://docs.temporal.io/activity-definition)（"Activities may be executed multiple times"）、[LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)（"The node restarts from the beginning of the node ... when resumed"）

### 3.2 仍在争的五点（别把某一方当定论）

1. 多 agent 是否优于**同预算的强单 agent**（Anthropic 广度研究正例 vs Cognition 并行写代码反例；token 与模型选择是强混杂变量）
2. 共享全部轨迹 vs 干净上下文（执行者需要决策，reviewer 反而受益于少上下文）
3. 同步 barrier vs 异步互相 steering（简单但慢 / 并行但一致性成本高）
4. 多 agent 写生产代码的可扩展上限（SWE-Debate 的正例有可验证测试与静态图管线；真实软件还有难自动验证的人类品味）
5. LLM/agent judge 能否独立当质量门（可行，但偏差/污染/跨域泛化未解，生产实践仍保留人工）

### 3.3 标准：能借什么、不能替代什么

| 标准 | 可借 | 借不了（谁来做） |
|---|---|---|
| A2A | Agent Card = 能力/传输/安全清单；Task 状态机（submitted/working/input-required/auth-required/completed/failed/canceled/rejected）；Artifact；`taskId`/`contextId`/`messageId` 关联 | 不是 DAG 调度器、不是 worktree 合并器、不是重放引擎、不是评测器；`SendMessage` 只是 "MAY" 幂等 |
| MCP | initialize 版本/capability 协商；stdio + Streamable HTTP；工具 JSON Schema；资源 URI/模板；协议错误 vs `isError` 区分 | agent↔工具边界，不定义 agent 拓扑、任务合并、长期恢复、终局质量 |
| OTel GenAI | `invoke_agent` / `invoke_workflow` / `execute_tool` / `plan` span 命名；agent/conversation ID；usage/error/duration；大内容 Opt-In 外部引用 | **Status: Development**，不能当冻结契约；不是事实数据库，也不判对错 |

**对我们的直接含义**：内部契约（回执、事件、相位）可以**照 A2A Task 状态机与 OTel span 命名设计**，但不要为了"标准化"把线上协议搬到本机进程之间——那会引入一层没有第二个实现方的兼容负担。

---

## 4 差距表

### 4.1 结构债（S 系列，改架构才有解）

| # | 问题 | 证据 | 为什么是结构问题 |
|---|---|---|---|
| S1 | 传输两套实现并存 | `bridge/adapters/*`（零引用零测试，`types.ts:5-8` 注释自述"writer 锁修了 3 轮，每次都忘了同步改另一处"）vs `sdk-attempt.ts:281-355` if/else；`transport.ts:193 runTransport` 零调用方 | 同一语义两条实现 = 每次修回退/超时要修两遍；漏一遍就是静默 bug |
| S2 | 终态 4 写点 / 3 套词汇 | `runner-settlement.ts:220-262`、`result-post.ts:58`、`finalize.ts:43-44`、`receipt.ts:256/287`；`receipt.ts:70-88`、`metrics.ts:100-102`、`reconcile-runs.ts:125`、`runs.ts:29-49` | 恢复/成本/看板/合并门各读不同文件，字段集合 exec 17 个、SDK 11 个 → "同一 run 在两条传输下磁盘形状不同" |
| S3 | 决策在接入层 | `ui/tools.ts:71-339`（269 行）+ `core/{routing,dispatch-defaults,chain-plan,dispatch-guard}` 仅被它调用 | 策略不可单测（要 mock `ExtensionAPI`/`ctx`/`pi`）；加 agent 要动 UI |
| S4 | 闭包状态机 | `orchestrator.ts:333-580` `spawnOne` 248 行三层嵌套，6 个可变闭包变量（budget/prompt/didStart/attemptCount/modelFallback），重试靠 `setPrompt` 反向改上层变量 | 状态不在类型也不在磁盘 → 崩溃后无法从磁盘重建"到哪一步了"；没有可测接缝 |
| S5 | 隐式顺序依赖 | `sdk-attempt.ts:226` 必须在 `:499` 前（注释 `:222-224` 记录过真实事故：标错 bridgeError → 上层回退 exec → 已执行过的任务重跑 → 双倍额度）、`prepareSpawnPhase` 242→248→250、`finalize` 43 在 48 前 | 顺序只靠注释维持，重排即静默出错，且后果是烧钱级 |
| S6 | 并发/隔离两套控制互不协商 | `leases.ts:136` 固定 2 slot vs `scheduler.ts:231 setMaxParallel` vs `orchestrator.ts:646` limit；`useWorktree` 只在 `writers>1` 时成立；`queue-lock` 只保护 merge | 退化输入可复现：`sharedLeases + parallel>2` → 2 槽撞满 → 排队 300s → queue-timeout；两进程各 1 个写任务 → 同 cwd 无锁互写 |
| S7 | 模块级无界缓存 | `transport.ts:70-85` `appServerProbe: Map<string, Promise<boolean>>` 键含 bin+cwd，只删失败项 | 违反仓库自己的规则（"模块级缓存必须有上限并带不会无限长的用例"） |
| S8 | 心跳写点不在唯一漏斗 | `bridge/runner.ts:168` 经 hooks → `heartbeat.ts phaseForEvent`；`event-log.ts` 无 `beat` 调用；相位只有 spawn/thinking/tool/finalizing/ended，缺 `queued`/`awaiting` | 新传输不会自动获得心跳；等回答期间 footer 显示"在收尾"（相位错） |

### 4.2 能力缺口（C 系列，产品边界问题，不是 bug）

| # | 缺口 | 证据 | 判断 |
|---|---|---|---|
| C1 | 并行写无法用 DAG 表达 | `dag.ts:49-50` 强制全 `sandbox=read` 且禁 worktree | 这是**设计约束还是遗留**要先裁决；若是遗留，"多 agent 并行写"这个卖点在最结构化的拓扑里不可用 |
| C2 | 结构化 blocker 与"待确认问题" | I-041；`questions.json` 有，但 `awaiting` 不进回执、reconciler 不认 | 已经有一半机制，缺"终态包含 awaiting"这一步 |
| C3 | 浏览器句柄 / 登录态 | I-036/I-046/I-050/I-051/I-052 | 是**能力面**问题：只读沙箱里点不了按钮，验收退化成"看渲染"。要么给浏览器能力位，要么明确写"这类任务不外派" |
| C4 | 部署 / E2E / 数据清理权限 | I-043/I-044/I-048 | 同上：外派 agent 的 E2E 结论天然打折，需要"能力声明 + 显式授权 + 审计"三件套，而不是散文 brief |
| C5 | 跨仓 / 跨工作区全量验证 | I-045；`roots` 已支持但"一次性全量验证入口"没有 | 单仓 valid 已够用，跨仓是**新增契约** |
| C6 | 任务看板只读半成品 | I-040；`ui/board.ts` + `/codex tasks` 已有，但读文件渲染而非订阅 `lifecycle-bus` | 不是"缺功能"，是"观测口径分裂"（S8 的延伸） |

### 4.3 与业界的偏离（D 系列）

| # | 我们 | 业界 | 影响 |
|---|---|---|---|
| D1 | 上下文共享粒度固定（brief + files + handoff） | 按角色选择（reviewer 干净、writer 带意图） | reviewer 被 brief 内容锚定；Cognition 2026 报告的"干净上下文 reviewer"优势拿不到 |
| D2 | 幂等键零散（`mayHaveRun`、`creates` 残留判据、attemptId） | 统一幂等键贯穿 activity/task | 恢复时"是否重复执行"靠逐处判断，漏一处就是双倍额度或重复副作用 |
| D3 | 只有"主 agent 裁判"一种仲裁 | 单写者（Cognition）/ 共享板（Claude teams，实验且默认关闭）/ reducer（LangGraph） | 我们的选择是**可辩护的**（符合"主 agent 是裁判"），但缺"共享板"这条低成本协作路径（`three-way` 中继仍是 3-4 轮） |
| D4 | 相位/事件自研词表 | OTel GenAI `invoke_agent`/`execute_tool`/`plan` | 以后接任何观测后端都要再翻译一次；现在对齐成本最低（还没人依赖我们的字段名） |

### 4.4 怎么自己复核（断言 ↔ 命令 ↔ 实测输出）

> **这一节故意不是图。** 它是"证据复现清单"：给要核对的人**粘贴即跑**。图的职责在 §5.0（现在长什么样）。
> 每条都能在 10 秒内跑完，最后一列是 2026-12-12 在本仓的**实测输出**——不是"我认为应该是"。

| # | 断言（人话） | 命令 | 实测输出（本仓） | 对应 |
|---|---|---|---|---|
| 1 | 那套写好的"传输适配器"没有任何地方调用 | `grep -rn "bridge/adapters" extensions --include=*.ts \| grep -v "^extensions/multi-agent/bridge/adapters/" \| wc -l` | `0`（零引用） | S1 |
| 2 | 另一个"统一入口"函数也没人调 | `grep -rn "runTransport" extensions --include=*.ts \| wc -l` | `1`（只有定义行） | S1 |
| 3 | 结局是**直接覆盖写**，不是原子写 | `sed -n '216,222p' extensions/multi-agent/run/runner-settlement.ts` | `function writeRunReceipts(...)`，随后 `writeFileSync` 直写 `meta.json` + `result.json` | S2 |
| 4 | 对账逻辑里**根本不认**"在等你回答" | `grep -c "awaiting\|questions" extensions/multi-agent/store/reconcile-runs.ts` | `0` | S2 / J3 |
| 5 | 拒绝类派发**不落回执**，直接返回 | `sed -n '341,344p' extensions/multi-agent/run/orchestrator.ts` | `return skipResult(...)`（steer 超限 / bridge 不健康两条） | S2 |
| 6 | "不是 qoder 就当 codex"这种写法有多少处 | `grep -rn '=== *"qoder" *? *"qoder" *: *"codex"' extensions --include=*.ts \| wc -l` | `9` | S3 / J2 |
| 7 | 跨进程只允许 **2 个**同时跑 | `sed -n '135,137p' extensions/multi-agent/run/leases.ts` | 注释 `Fixed shared ceiling of two` + `for (let slot = 0; slot < 2; slot++)` | S6 |
| 8 | 有依赖的任务图**只能只读**，不能并行写 | `sed -n '49,51p' extensions/multi-agent/run/dag.ts` | `P0 DAG requires all tasks sandbox=read without worktree` | C1 |
| 9 | agent 名字被写死多少处（加人的成本） | `grep -rn '"codex"' extensions --include=*.ts \| grep -v '\.test\.ts' \| wc -l`（qoder 同理） | `codex=109` / `qoder=77` | S3 / J2 |

**一次跑完**（把 9 条拼成一段，输出应与上表数字一致）：

```bash
grep -rn "bridge/adapters" extensions --include=*.ts | grep -v "^extensions/multi-agent/bridge/adapters/" | wc -l   # 0
grep -rn "runTransport" extensions --include=*.ts | wc -l                                                          # 1
grep -c "awaiting\|questions" extensions/multi-agent/store/reconcile-runs.ts                                       # 0
grep -rn '=== *"qoder" *? *"qoder" *: *"codex"' extensions --include=*.ts | wc -l                                   # 9
grep -rn '"codex"' extensions --include=*.ts | grep -v '\.test\.ts' | wc -l                                        # 109
```

任何一行给你不同的数字，说明**这条断言已经过期**——先按 `docs/ISSUE-WORKFLOW.md` 复核代码，再改本文，别直接相信表格。

---

## 5 目标架构

> 本节回答三件事：**分几层、每层只允许干什么**；**决策集中在哪四个模块**；**一次派发与一次恢复在进程和磁盘上留下什么**。
> 图按布局预算画（每图 ≤9 节点 / ≤12 边 / 1–2 个焦点）：图负责"长什么样"，文字负责"为什么"。

### 5.0 先看现在长什么样（三张对照图）

> 人话：这三张图分别回答"现在派活的链路长什么样""现在结局被写在哪几处""要挪哪三处"。看不懂细节就看方框里的中文注释，代码路径是给改代码的人核对用的。

**现状 1 · 派活的链路**：最要命的是中间两个巨函数，以及两个**从来没被调用过**的模块。

```mermaid
flowchart TD
  A["delegate() 工具入口"] --> B["ui/tools.ts:71-339<br/>269 行：路由 / 轮转 / plan-first / 额度 / 前后台"]
  B --> C["spawnOne 248 行三层闭包<br/>6 个可变状态既不在类型里也不在磁盘上"]
  C --> D{"sdk-attempt.ts:281-355<br/>if (是 codex 还是 qoder)"}
  D --> E["exec"]
  D --> F["app-server"]
  D --> G["sdk-qoder"]
  subgraph dead["死代码：写好了但没有任何地方调用"]
    H["bridge/adapters/* 4 个文件<br/>零引用、零测试"]
    I["transport.ts:193 runTransport<br/>零调用方"]
  end
```

**现状 2 · 结局被写在哪**：同一个"成没成"，四个地方写，两种写法（直写 / 原子写），读的人还各读各的。

```mermaid
flowchart LR
  S1["① runner-settlement.ts:220<br/>直接覆盖写"] --> M["meta.json"]
  S1 --> R["result.json"]
  S2["② result-post.ts:58<br/>原子写，再覆盖一遍"] --> M
  S3["③ finalize.ts:43"] --> C["receipt.json"]
  S4["④ receipt.ts:256/287<br/>跳过 / 拒绝路径"] --> M
  S4 --> C
  M --> READ["恢复 / 统计 / 对账<br/>各读各的 → 结论可能打架"]
  R --> READ
  C --> READ
```

**要挪的三处**（左=现在，右=改完）：

```mermaid
flowchart LR
  subgraph now["现在"]
    N1["决定写在界面层<br/>ui/tools.ts 269 行"]
    N2["传输一个 if/else + 一份死代码"]
    N3["结局 4 个写点、3 套说法"]
  end
  subgraph next["改完"]
    T1["dispatch/plan.ts<br/>纯函数，能单测"]
    T2["transports/ 注册表<br/>一份实现，加传输=加文件"]
    T3["settle() 单写点<br/>+ journal 记事本"]
  end
  N1 --> T1
  N2 --> T2
  N3 --> T3
```

### 5.1 分层：七层，依赖单向向下

> 人话：**上面只能叫下面干活，下面不许反过来指挥上面**。★ 的两层是这次要新加的。

```mermaid
flowchart TD
  L1["L1 接入 ui/ · 工具与命令（薄适配，只取 ctx / 调 / 渲染）"]
  L2["L2 决策 dispatch/ · planDispatch + decideConcurrency（纯函数，零 IO）★"]
  L3["L3 编排 run/ · attempt 相位机 + settle 唯一终态出口 ★"]
  L4["L4 适配 agents/ + transports/ · 双注册表（能力位 + 失败分类）"]
  L5["L5 IO bridge/ · spawn / stream / pool / steer / git"]
  L6["L6 存储 store/ · receipt 单写点 + journal 顺序证据"]
  L7["L7 视图 views/ · footer / board / metrics / log（只读派生）"]
  L1 --> L2 --> L3 --> L4 --> L5 --> L6
  L7 --> L6
```

| 层 | 只允许 | 禁止 | 现状谁在干 |
|---|---|---|---|
| L1 接入 | 解析参数、取 `ctx`、渲染结果 | 任何策略判断（选 agent / 算并发 / 判隔离） | `ui/tools.ts:71-339` **在干策略** |
| L2 决策 | 纯函数：输入快照 → 输出计划；返回 `refusal` 而非抛错 | 读磁盘、写磁盘、拿 `ctx` | 决策散在 L1；`core/{routing,dispatch-defaults,chain-plan,dispatch-guard}` 只是被调用的碎片 |
| L3 编排 | 相位推进、重试、结算；**唯一允许决定终态** | 拼 argv（L4 的活）、直接 `writeFileSync` status（L6 的活） | `run/orchestrator.ts:333-580` 三层闭包一次干完 |
| L4 适配 | 方言与传输能力、`probe`、`execute`、`classifyFailure` | 决定要不要回退（L3 的活）、写回执 | `sdk-attempt.ts:281-355` if/else；`bridge/adapters/*` 零引用 |
| L5 IO | 起进程、读流、池化、发信号、git | 解释业务状态 | 边界清楚，保留 |
| L6 存储 | 单写点持久化 + journal append | 做业务判断、发事件 | 4 个终态写点 |
| L7 视图 | 读（文件或 `lifecycle-bus`）→ 渲染 | 写任何状态 | `board`/`footer` 各自 `readFileSync` |

### 5.2 模块清单（目标形态，逐个文件）

> 人话：改完以后每个文件只干一件事；最后一列写清楚"这活现在是哪个文件在干"。

| 层 | 模块 | 文件（目标） | 唯一职责 | 契约 | 现状路径 |
|---|---|---|---|---|---|
| L2 | 派发计划 | `dispatch/plan.ts` | 路由 / profile 轮转 / preferred 救回 / plan-first / DAG 预检 / 会话预算 / brief lint / 前后台 → `specs` 或 `refusal` | `PlanInput → PlanResult` | `ui/tools.ts:71-339` |
| L2 | 并发与隔离判据 | `dispatch/concurrency.ts` | `writers/git/lease/ceiling` → `limit + isolation + lockKey + queueCap` | `ConcurrencyInput → Concurrency` | `orchestrator.ts:645` + `leases.ts:136` + `scheduler.ts:231` 三处各算 |
| L3 | 相位机 | `run/attempt.ts` | `prepared→fenced→admitted→launched→settled`；重试生成新 `attemptId` | `AttemptSpec → TerminalFacts` | `orchestrator.ts:333-580` |
| L3 | 结算 | `run/settle.ts` | **终态唯一出口**：拒绝 / 跳过 / 完成 / 等待中 都从这里过 | `TerminalFacts → Receipt` | `runner-settlement.ts:216`、`result-post.ts:58`、`finalize.ts:43`、`receipt.ts:256` |
| L3 | 对账 | `run/reconcile.ts` | 重启后判定「已结账 / 在飞 / 可重派」 | `RunDir → Reconciled` | `store/reconcile-runs.ts`（不认 awaiting） |
| L4 | 事件归约 | `bridge/state-machine.ts` | `AgentEvent[] → Outcome(status/usage/commands/anomalies)`；**exec 与 SDK 共用** | `AsyncIterable<AgentEvent> → Outcome` | 已存在，只服务 SDK 三传输 |
| L4 | agent 方言注册表 | `agents/registry.ts` + `agents/{codex,qoder}.ts` | bin 候选 / configDir / argv / parser / 模型来源 / 退出码 / 能力位 | `AgentName → Dialect` | 散在 18 个文件、~55 处 |
| L4 | 传输注册表 | `transports/registry.ts` + `transports/{exec,app-server,sdk-codex,sdk-qoder}.ts` | `capabilities` / `probe` / `execute→RunHandle` / `classifyFailure` | `TransportName → Adapter` | `bridge/adapters/*`（死）+ `sdk-attempt.ts`（活） |
| L5 | 进程与流 | `bridge/{agent-spawn,runner,codex-stream,qoder-stream,app-server-pool,live-sessions}.ts` | IO | 不变 | 不变 |
| L6 | 回执 | `store/receipt.ts` | `Receipt` 类型 + 读写 + `ReceiptStatus` 单一来源 | — | 已是，但被 4 处绕开 |
| L6 | 顺序证据 | `store/journal.ts`（新） | append-only 相位与边界证据 | `JournalEvent → void` | 现在是 `meta.json` 混装 + `events.jsonl` 只记流事件 |
| L7 | 视图 | `ui/{board,log-view,receipt-view,job-tool}.ts` + footer | 只读派生 | — | 直读文件 |

### 5.3 依赖方向（机器可判）

> 人话：箭头只能往下走。规则不是靠 code review 记住的，`arch-map.mjs` 会数反向依赖，必须是 0。

```mermaid
graph TD
  ui["ui/ 接入"] --> dispatch["dispatch/ 决策"]
  dispatch --> run["run/ 编排"]
  run --> agents["agents/ 方言"]
  run --> transports["transports/ 传输"]
  transports --> bridge["bridge/ IO"]
  run --> store["store/ 存储"]
  bridge --> store
  views["ui/ 视图"] --> store
```

三条硬规则（都能被 `node scripts/arch-map.mjs` 判）：

1. **只向下**：`ui → dispatch → run → {agents,transports} → bridge → store`；反向依赖数必须保持 **0**（当前 128 文件 / 0 反向 / 0 目录环，这条是真资产，别弄丢）。
2. **`core/` 只出不进**：只放纯类型与纯函数，谁都可以 import 它，它不 import 任何人。
3. **视图只能读**：`ui/board`、footer、metrics、log 不许写状态；状态写入只有 `run/settle.ts` 一条路径。

### 5.4 能力模型（把散文变成能力位）

> 人话：**"能不能干"要写成机器能查的表，不能靠提示词里写"请勿点击按钮"**。表里没有的能力，一律当不能。

| 能力位 | 谁声明 | 谁消费 | 缺失/拒绝时 | 现状 |
|---|---|---|---|---|
| `structured`（结构化报告） | dialect | `resolveRunSpec` | 降级为文本 + 回执标注 | 有（`orchestrator.ts:222`） |
| `maxTools` | dialect + adapter | 派发前 | 拒绝（不是静默不限） | 有，但两处各写 |
| `contextWindow` | dialect | brief 预算 | 截断 + 告警 | 有 |
| `readOutsideCwd` | dialect | brief 渲染 | 改指针 + 告警 | 有，但是 `agent !== "qoder"` 的**隐式**写法 |
| `steer` / `resume` | adapter | 会话循环 | 拒发 steer / 新会话 | 有，散在 `fallbackReason` |
| `canDetach` | adapter | 后台派发 | 转前台 + 说明 | 有 |
| `enforcesTextOnly` | adapter | 问答传输白名单 | 拒绝该传输接问题 | 有（`sdk-attempt.ts:130`） |
| `browser` / `deploy` / `network` | dialect + 派单显式授权 | 派发前闸门 + 审计 | **拒绝派发**（现状：靠散文 brief 写"别点按钮"） | **缺**（I-036/043/046/051） |
| `writeRoots` | 派单 + 配置合并 | 路径策略 | 越界判逃逸 | 有（`roots`） |

判据：**任何"某类任务能不能做"的问题，答案必须在表里，不允许靠提示词约束**（`docs/QUALITY.md` 的"散文不是安全边界"）。

### 5.5 四个关键决策模块

> 人话：这四个模块只做判断、不动手（不读盘、不写盘），所以每条判断都能用一句代码测出来，不用真跑一个工人。

四个模块的共同点：**纯输入 → 纯输出，副作用在调用方**，所以每条判据都能用一个不启动子进程的用例锁住。

**① `planDispatch(input, deps) → { ok, specs, warnings, concurrency } | { ok: false, refusal }`**
- 输入是快照（`agentsConfig` / `routing` / `quotaSnapshot` / `recentRuns` / `parallelBudget`），不是 `ctx`。
- 拦住的历史 bug：派发形态互斥（`task`/`tasks`/`chain` 同时给）、`resumeRun` 被 `routing.enforce` 误拒（I-029）、`preferRescue` 与轮转的先后、`creates` 命中残留（I-032）。
- 测试接缝：六组合用例（`routing.enforce` / `preferRescue` / `rotate` / `planFirst` / `writers>1` / `leaseSlots<parallel`）。

**② `decideConcurrency(input) → { limit, isolation, lockKey?, queueCap }`**
- 把"什么时候必须隔离"变成下面这张表，而不是 `orchestrator.ts:645` 与 `leases.ts:136` 各说一半。

| 输入（几个写任务 / 是不是 git 仓 / 有没有别的 Pi 在跑） | 结论 | 现在会怎样 |
|---|---|---|
| 写任务 ≥2 且是 git 仓 | 每个任务单独 worktree，并发取 `min(本地上限, 租约槽位)` | 一样，但上限在两处各算一遍 |
| 写任务 ≥1 且**不是** git 仓 | 共用工作区 + 跨进程锁（按 仓库+目录 上锁） | **没锁**，两个实例会互相踩 |
| 写任务 =1，但别的 Pi 正在同一目录写 | 强制开 worktree | **不开**，直接同目录写 |
| 开了跨进程租约且并发 > 槽位数（固定 2） | 排队（不是直接失败） | 槽满 → 排 300s → 超时失败 |
| 租约文件写不进去（磁盘满 / 权限） | 这一条跳过并记异常 | 整个调度器停机，所有排队任务全部失败 |

- 拦住：`sharedLeases + parallel>2` → 2 槽撞满 → 排队 300s 超时；两进程各 1 写任务 → 同 cwd 无锁互写。

**③ `adapter.classifyFailure(e) → { retryable, mayHaveRun, reason }`**
- 回退语义（含 `mayHaveRun` 幂等判据）只有这一处；`sdk-attempt.ts:155-163` 那份并进来。
- 拦住：标错 `bridgeError` → 上层回退 exec → 已执行过的任务重跑 → 双倍额度（`sdk-attempt.ts:222-224` 记的真实事故）。

**④ `reduce(events)` + `settle(facts)` — 一个算状态，一个落终态**
- `reduce` 是纯函数（现成 `consumAgentEvents` 就是），exec 与 SDK 共用。
- `settle` 是**唯一**写终态的地方：完成 / 失败 / 跳过 / 拒绝 / 在飞，全从这一个出口过。
- 拦住：跨传输落盘不一致（exec 17 字段 vs SDK 11 字段）、拒绝无回执、`questions.finish` 在两条传输由不同层调用（`orchestrator.ts:493` vs `runner-settlement.ts:104`）。

### 5.6 相位状态机：一次活走到第几步

> 人话：一次活只有这几步，**不许跳步**；每一步都记在磁盘上，进程没了也知道停在哪。`awaiting` 是"在等你回答"，**不算失败**。

```mermaid
stateDiagram-v2
  [*] --> prepared
  prepared --> fenced: fence（attemptId + lease）
  prepared --> settled: preflight 拒绝（refusalStage）
  fenced --> admitted: 并发/额度准入
  fenced --> settled: 准入拒绝（refusalStage）
  admitted --> launched: spawn（副作用只从这里开始）
  launched --> awaiting: agent 提问（非终态）
  awaiting --> launched: 收到回答/取消
  launched --> settled: 终态事件
  settled --> admitted: 可修复码 → 新 attemptId
  settled --> [*]
```

| 最后相位（崩溃后） | 恢复动作 | 为什么 |
|---|---|---|
| `prepared` / `fenced` | 可安全重派 | 副作用还没发生 |
| `admitted` | 重派 + 记「可能空跑」告警 | spawn 与「已 spawn」之间是唯一窄窗口 |
| `launched` + 足迹存在（git diff / 产物 sha256） | `settled(failed, interrupted after launch)`，**保留产物** | 已发生的事不能假装没发生；重跑会重复副作用 |
| `launched` + 无足迹 | 重派 + 告警 | 大概率没跑起来 |
| `awaiting`（未答问题仍在） | 保持 `awaiting`，**不判 failed** | A2A 的 `input-required` 也是非终态 |

**为什么"不重放"**：一次 agent 执行是**不可重放单元**（模型内部决策无法确定性重现）。Temporal 语义里对应的正是 Activity——"可能被执行多次，成功上报前崩溃会重试"（[Temporal](https://docs.temporal.io/activity-definition)）。所以正确分层是：**编排可续（相位 + journal），单元不可重放（幂等键 + 足迹检测）**，不需要 replay 引擎。

### 5.7 派一次活的时序

> 人话：谁先说话、谁后说话。上半 branch 是"预检没过直接拒"，下半是"正常干完"。

```mermaid
sequenceDiagram
  participant Pi as Pi 主 agent
  participant Plan as planDispatch
  participant At as attempt
  participant Ad as adapter
  participant St as store
  Pi->>Plan: delegate(参数)
  alt 预检拒绝
    Plan-->>Pi: refusal{stage}
    Plan->>St: settle(refusal) → receipt
  else 通过
    Plan-->>Pi: specs + concurrency
    Pi->>At: runBatch(specs)
    At->>St: journal(prepared→fenced→admitted)
    At->>Ad: execute(launch)
    Ad-->>At: AgentEvent 流
    At->>At: reduce(events) → Outcome
    At->>St: settle → receipt.json（唯一终态）
    St-->>Pi: 回执指针（≤1000 字）
  end
```

### 5.8 事实怎么变成文件

> 人话：工人的一串动作 → 算出一个结论 → 只由一个出口写盘。别的模块不许写结局。

```mermaid
flowchart LR
  E["AgentEvent 流"] --> R["reduce() 纯函数"]
  R --> F["TerminalFacts"]
  F --> S["settle() 唯一出口"]
  S --> RC["receipt.json 终态"]
  S --> J["journal.jsonl 顺序"]
  S --> M["meta.json 身份"]
  RC --> V["视图 / 对账 / 合并门"]
  J --> V
```

| 文件 | 谁写 | 内容 | 生命周期 |
|---|---|---|---|
| `receipt.json` | **只有 `settle()`** | `schemaVersion` + 终态（`done/blocked/failed/stalled/cancelled`，**不含 awaiting**）+ `usage/credits` + `attempt` + `artifacts[]`（含 sha256）+ `verify` + `refusalStage?` + 指针 | 一次 run 一份，幂等重写 |
| `meta.json` | 只有 `prepareRunDir()` 一次 | 身份（`runId/attemptId/ownerPid`）、`argv`、`configDir`、`cwd`、`leaseId`、`schemaVersion` | 写一次；**不再写 status** |
| `journal.jsonl` | append-only | 相位转移 + 边界证据（spawn/connect/report/steer/cancel/merge/answer） | 崩溃后可重放到最后相位 |
| `questions.json` | 提问 / 回答 | 待答问题与 `questionId/revision` | `awaiting` 的**唯一事实源** |
| `result.json` | 退役 | — | 读兼容一版，然后删（`DEVLOG` 记日落） |

**为什么 `awaiting` 不进回执**（第一轮讨论推翻了我的草案，理由留档）：

- A2A 里 `input-required` / `auth-required` 是**非终态**，终态只有 `completed/failed/canceled/rejected`；给 `awaiting` 造回执会让"回执=这件事结束了"失效。
- "需要人回答"已有承载：`questions.json` + journal 相位；回执不该当它的第二份拷贝。
- 真正要修的是**对账**：`reconcile-runs.ts` 现在既不认 `awaiting` 也不读 `questions.json`，于是把待答 run 猜成 `failed`。改成"未答问题 ⇒ 保持 awaiting，心跳陈旧只作卡住线索"即可。
- 代价：awaiting 期间没有终态回执，所以「发起↔结果成对」要靠对账证明**它在飞**（journal 相位 + 未答问题 + 活 pid/lease）。这条判据必须显式，否则退化成"看不见的 run"。

### 5.9 观测与质量闸

**观测**

1. 相位映射与 `beat()` 移进 `event-log.writeRunEvent`（唯一漏斗）——现在写在 `bridge/runner.ts:168`，新传输不会自动获得心跳。
2. 补两档相位：`queued`（排队）、`awaiting`（等回答）。现在等回答停在 `finalizing`，footer 显示"在收尾"——**用户可见的错误信息**。
3. `usage/credits` 进回执（现在得从 `meta/result/attempts` 三文件拼）。
4. 命名对齐 OTel GenAI（`invoke_agent` / `execute_tool` / `plan` + usage/duration/error），**不引入 OTel SDK**，只借命名——以后接任何观测后端不用再翻译一次。

**质量闸（从"数量"升级到"类型"）**

| 闸 | 现在 | 加什么 |
|---|---|---|
| 对账 | `verify-by-name` | 发起 N 次 ⇒ 磁盘 N 条 receipt（含拒绝/跳过）；少一条即失败 |
| 跨传输 | 无 | 同 fixture 三传输落盘字段集合相同（固定时钟与 ID，`deepStrictEqual` 精确键集合） |
| 故障注入 | 无 | `launched` 后 `kill -9` → 恢复出 `failed(interrupted)` 且产物保留；journal 半行不崩 |
| 分类判定 | 喂合成 `feedback`（反例） | 原始报错文本 + 反向断言（普通失败不能判成额度类） |
| baseline 准入 | 靠注释自证 | 连续两次全量红自动剔除；解析到 0 个失败名但汇总行有失败 → exit 2 |

### 5.10 不变量 v2（V4 六条 → 八条）

| # | 不变量 | 与 V4 的差别 |
|---|---|---|
| ① | 单一业务写路径 | 加强：终态只由 `settle()` 写，其它模块不许写 status |
| ② | 全操作边界证据 | 加强：**拒绝也是终态**，回执带 `refusalStage` |
| ③ | 资源发现 + fencing | 不变 |
| ④ | 版本化契约探测 | 加强：能力未知默认**不可用** |
| ⑤ | 终态对账 | 加强：判据是「要么有终态回执，要么可被证明在飞」；`awaiting` 是非终态 |
| ⑥ | 机器执行授权 | 加强：能力位（browser/deploy/network/writeRoots）代替散文 brief |
| ⑦ | **不可重放单元 + 可验证足迹**（新） | 一次 agent 执行不可重放；恢复不重跑，靠 footprint 判定"是否已发生" |
| ⑧ | **单向派生**（新） | 视图只读；观测写点只在唯一漏斗 |

---

## 6 裁决记录（含被推翻的侦察结论）

| # | 议题 | 裁决 | 理由 | 备选为什么不用 |
|---|---|---|---|---|
| R1 | 终态真源形态 | **A+**：`receipt.json` 唯一终态 + `meta.json` 只存身份 + `journal.jsonl` 存顺序证据 + `result.json` 退役 | 24 个 store 读点，迁移面越小越好；顺序信息用 append-only journal 补，不必把全部视图改成派生 | **B（event sourcing）**：收益是视图一致，但成本是 24 个读点全改 + 两套读法并存期；**C（单 receipt 全家桶）**：回执会退化成全量快照，与"回执=结论、≤1000 字"的产品口径冲突 |
| R2 | durability 强度 | **A+**：不引入重放；补相位状态机 + 统一幂等键 + 足迹检测 | 一次 agent 执行**不可重放**（模型内部决策无法确定性重现），重放引擎对它没有意义；需要的是"不可重放单元 + 可续编排" | **C（Temporal/Restate）**：要求服务端与数据库，违反单机 CLI 部署；**B（自研完整事件历史+重放）**：把成本花在不可能确定性的单元上 |
| R3 | 传输实现 | **接线 `adapters/*` 并删 if/else**，传输名从注册表 key 派生 | 设计已存在且更完整（`RunHandle` 有 steer/close 语义），重写比接线贵 | 保留两套 = 每次修回退语义修两遍（已经发生过） |
| R4 | worker 协作 | **不做直连消息；上"共享板"**：run 目录内 `board.jsonl` append-only，worker 可读可追加事实，**主 agent 仍是唯一裁判** | Cognition 的"单写者 + 干净 reviewer"与我们的产品口径一致；共享板把"三端中继 3-4 轮"降到 1 轮，且不引入消息通道/审计三件套 | worker↔worker 直连需要幂等 + 审计 + 仲裁，收益未证（`ARCHITECTURE-V4 §9.3` 已记同样判断） |
| R5 | A2A/MCP 定位 | **内部契约借语义，不上 wire**：Task 状态机词表、Artifact 模型、`contextId` 概念进回执与事件；MCP 只用于外部工具挂载 | 本机进程间没有第二个实现方，上 wire 只增加兼容负担 | 把 A2A 当传输会多一层序列化与版本协商，换不到任何互操作收益 |

**被推翻的侦察结论（记录，防止带进方案）**

- 侦察 B 的 F11 称"awaiting run 会被 30 天 prune 删除"。复核 `runs.ts:236-249`：**prune 会保留 `running/enqueued/awaiting`**，条件是 `sharedLeases === true` 或 `meta.leaseId` 存在。所以准确表述是"**豁免条件挂在配置与 leaseId 上，而不是挂在 awaiting 本身**"——开了 `sharedLeases` 的人受保护，单机默认配置下不受保护。结论方向不变（awaiting 需要一等保护），但证据要改。

### 6.1 讨论输入（谁提了什么，以及为什么没形成共识）

三个讨论 run（每个 2 方 × 2 轮，模型两两不同）**全部降级**，原因是两类格式失败，不是判断失败：

| run | 议题 | 存活方 | 失败方 | 失败原因 |
|---|---|---|---|---|
| `99b360e5` | 持久化形态 | — | qoder-be / qoder-fe | 事实包 id 大小写：引用 `e1` 而事实包是 `E1` → 全体判 failed（已记 **I-055**） |
| `ac3eaf5a` | 持久化形态（重跑，id 改小写） | qoder-fe → **A** | qoder-be | 未输出带 `claim` 的立场 JSON |
| `c5b06e90` | durability 强度 | qoder-agent → **A** | qoder-fe | 同上 |

存活方的**实质性贡献**（已并入 §5.4、§7、§10）：

1. `awaiting` 不伪造终态回执，而以 `questions.json` 为待答事实 → 改掉了草案的写法（§5.4）。
2. **迁移顺序**：必须先把早退路径全部接入唯一结算出口，再把读者切到 receipt；否则切换后这些 run 会被"统一误判为无终态"。
3. **回滚成本点**：一旦停写旧字段并切完读者，旧代码不能直接降级 → 需要可重复执行的回填迁移（现在最贵的回滚点就在这里）。
4. 跨传输用例的具体断言：固定 fixture + 固定时钟/ID，比对 `receipt.json` 的**精确键集合**（`deepStrictEqual`）、`meta.json` 无 `status`、`result.json` 不存在、`finalize` 重跑幂等。
5. 最大未验证风险：「清单外的隐式读者」。用全量读写引用清单 + 跨版本真实 run 目录样本证伪；只要有一个 run 只能靠 `meta.status`/`result.json` 才能判定，方案即被证伪。

---

## 7 迁移路线（4 批，每批独立可回滚）

```mermaid
gantt
  title 四批迁移与闸门（每批一个提交，独立回滚）
  dateFormat YYYY-MM-DD
  axisFormat %m-%d
  section 结构
  B1 注册表（不加行为）        :b1, 2026-12-15, 5d
  B2a 拒绝终态              :b2a, after b1, 2d
  B2b 终态单写点 + journal   :b2b, after b2a, 4d
  B2c 退役 result.json + 回填 :b2c, after b2b, 3d
  section 决策与观测
  B3 planDispatch 决策层     :b3, after b2c, 4d
  B4 观测漏斗 + 四道新闸     :b4, after b3, 5d
```

时间只表示**依赖顺序与相对体量**，不是承诺日期；任一批中止就停在原地，不往后推。

| 批 | 内容 | 验收（真跑） | 回滚 | 中止条件 |
|---|---|---|---|---|
| **B1 注册表** | `AgentDialect` / `TransportAdapter` 注册表；接线 `adapters/*`；删 `sdk-attempt.ts` 三分支与 `transport.ts:193 runTransport`；`TransportName` 单一来源 | `grep -c '"codex"'`（生产）从 109 → ≤10；加一个 stub dialect 只改 2 个文件；三传输各自既有用例全绿 | `PI_MULTI_AGENT_TRANSPORT=legacy` | 任一传输在真机上出现新失败名 → 停 |
| **B2a 拒绝终态** | 四条早退（`orchestrator.ts:341-369`）无条件走唯一结算出口，回执带 `refusalStage`；`prepareSpec` 失败也有回执 | 对账用例：5 类拒绝各一条回执 | 开关回退到旧 `skipResult` | 任一类拒绝仍无回执 → 停 |
| **B2b 终态单写点** | `settle()` 唯一出口；`meta` 去 `status`；`journal.jsonl`；reconciler 认 `awaiting`/`questions`；读者切到 receipt 优先 | 跨传输落盘一致性用例；`kill -9` 注入用例；在飞判据用例 | 保留 `result.json` 写一版（开关） | 出现"同一 run 两份矛盾终态" → 停 |
| **B2c 退役旧文件** | 停写 `result.json`；存量 run 回填迁移（可重复执行）；删旧读法 | 旧 run 目录样本（含 v1 格式）能正确判定终态 | **最贵的一个回滚点**（停写后旧代码不能直接降级） | 样本里出现任一无法判定的 run → 停并补迁移 |
| **B3 决策层** | `planDispatch` 纯函数 + `decideConcurrency`；`ui/tools.ts` 降到 <60 行 | `planDispatch` 六组合用例（routing.enforce / preferRescue / rotate / planFirst / writers>1 / leaseSlots<parallel） | 保留旧 `execute` 一版，开关切换 | 出现"同一参数集两种决策" → 停 |
| **B4 观测与闸门** | 相位进唯一漏斗；补 `queued/awaiting`；usage 进回执；board/footer 订阅；对账/跨传输/故障注入/baseline 准入 | 四个新闸全绿；`verify-by-name` 新增失败 = 0 | 各闸独立开关 | 任一闸出现 flaky 且无法定位 → 该闸退回观察 |

**批间硬规则**：每批一个提交；`pnpm run check:fast` → `verify-by-name`（新增失败 0）→ `smoke.sh` → CI 绿；`docs/DEVLOG.md` 与 `docs/TRACEABILITY.md` 同批更新；每批结束重跑 `arch-map.mjs` 确认仍是 0 反向依赖。

---

## 8 非目标（含理由）

| 不做 | 理由 |
|---|---|
| worker ↔ worker 直连消息 | 与"主 agent 是裁判"冲突；需要通道 + 幂等 + 审计三件套，收益未证（R4 用共享板替代） |
| Temporal 式确定性重放 | 单元不可重放；单机无服务端（R2） |
| A2A 当内部 wire 协议 | 无第二个实现方，只有兼容负担（R5） |
| 多租户 / 服务器化 | 本框架的前提是"一个 Pi 在前台，agent 是本机进程" |
| 自动合并（无需人确认） | merge-gate 目前 fail-closed；自动合并的风险由每台机器承担，不能进默认值 |
| 为 DAG 加"并行写" | 先裁决 `dag.ts:49-50` 是设计约束还是遗留（C1）；裁决前不动，避免在错误前提下重构 |
| 浏览器/部署能力的完整实现 | 本提案只给**能力位与授权契约**；具体实现另立 SPEC（C3/C4 是能力面问题，不是编排结构问题） |

---

## 9 风险（含"哪些还只是推断"）

| # | 风险 | 类型 | 证伪/缓解 |
|---|---|---|---|
| X1 | `adapters/*` 接线后行为与现 if/else 不完全等价 | 实测风险 | B1 前先补三条传输的"同 fixture 同结果"对照用例，再切；不绿不回退 |
| X2 | `awaiting` 成为回执终态后，所有消费方（`runs.ts`/`metrics.ts`/`job-record.ts`/`termination.ts`）都要认它 | 契约扩散 | 用类型强制（`ReceiptStatus` 加一值 → tsc 报出全部漏改点），不靠 grep |
| X3 | journal 与 receipt 双真源（顺序 vs 终态）可能再次分裂 | 结构风险 | 定死：**终态只认 receipt，顺序只认 journal**；两者不一致由对账报"anomaly"而不是互相覆盖 |
| X4 | 侦察 B 的 F4（awaiting 被误关）与 F11 部分为推理链结论，未实机复现 | 未验证 | B2 前按 ISSUES 流程落一条最小复现（改系统时间/改心跳 + questions.json 存在），红了再修 |
| X5 | `planDispatch` 抽取会改默认行为（preferred 救回与轮转的先后） | 行为风险 | 抽之前先给现 `ui/tools.ts` 的行为写"黄金用例"（输入 → specs 快照），抽完对比快照 |
| X6 | DAG 与写任务互斥（C1）若被判定为遗留，B3 的 `decideConcurrency` 要再接一条 DAG 路径 | 范围风险 | 先裁决 C1 再排期；未裁决前 B3 只覆盖 `task/tasks/chain` |

---

## 10 度量：怎么证明"改好了"（不是"改完了"）

| 指标 | 现在 | 目标 | 怎么量 |
|---|---|---|---|
| 加一个 agent 的 diff | 18 文件 / ≥55 处 | ≤3 文件 | `git diff --stat` + `grep '"codex"'` 计数 |
| 加一个传输的 diff | ≥17 处 | ≤2 文件（新增 adapter + 注册） | 同上 |
| 终态写点 | 4 | 1 | 静态断言用例（`grep -c writeFileSync.*status` 之类的机器判据） |
| 三传输落盘字段差异 | exec 17 / SDK 11 | 0（字段集合相同） | 跨传输一致性用例 |
| detach 零产出 | 三次复现（I-024/028） | 0；即使 owner 退出也产出 `failed(interrupted)` 回执 | 故障注入用例 + 真机 kill |
| 拒绝类派发有回执 | 1/5（只有空 brief） | 5/5，带 `refusalStage` | 对账用例（N 发起 ⇒ N 回执） |
| 在飞 run 可被证明 | 无判据（awaiting 被当 failed） | 100%：每个无回执的 run 都能给出「journal 相位 + 未答问题/活 pid」证据 | 对账用例（造一个 awaiting run → 重启 → 仍是 awaiting） |
| 分类类 bug 的真机复发 | 4 轮全绿真机红 | 0（原始输入 + 反向断言进回归库） | `test/regressions/` 新增条目 |
| 与 Pi 的耦合面 | 待测 | 不增加（`docs/PI-INTEGRATION.md` 表不新增绕行项） | review |

---

## 11 产品视角（每条改动都要能回答四问）

| 问题 | 答案 |
|---|---|
| **服务谁** | 所有把 Pi 当主控台、把 codex/qoder 当执行手的人。本轮不引入任何"某台机器才成立"的事实（账户数、模型名、路径都不进默认值） |
| **默认值对没配置的人是否安全** | 全部改动默认生效但**不改变选路默认值**（routing/rotate 不动）；写隔离的加强只会在"有冲突风险"时触发额外 worktree，代价是多一次 `git worktree add`（毫秒级） |
| **代价谁承担** | 常规单次派发：多一次 journal append（<1ms）与一个 `receipt` 字段；没有额外模型调用。跨传输一致性用例会让测试时间 +10s 左右 |
| **换台机器还成立吗** | 无数据库、无服务端、无外网依赖；`Windows` 用 `rename`/`wx` 的等价实现（已有 `atomic-write.ts`）；未装 codex 时注册表只剩 qoder，`assertKnownAgent` 会明确拒绝而不是静默降级 |