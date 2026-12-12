# PROPOSAL-V5：多 agent 协同开发框架的技术方案（不含代码）

> 状态：提案，未实现。本文只描述**问题、判据、目标形态、迁移路线**，不写代码，也不改任何契约。
> 前置：`docs/ARCHITECTURE-V4.md`（六条不变量）、`docs/TECHNICAL-DESIGN.md`（跨规范导读）、`docs/ISSUES.md`（54 条实测）。
> 证据来源：两轮只读侦察（派发链路 / 状态与观测）+ 一轮业界网络侦察（每条论断带 URL）+ 本机复核（关键断言用 `grep`/`sed` 逐条对齐过，复核命令见 §4.10）。

---

## 0 这份文档怎么读

| 你想知道 | 读 |
|---|---|
| 结论是什么、要不要动架构 | §1（一页） |
| 我们现在到底什么水平 | §2 现状基线 |
| 业界到底怎么做、谁是共识谁在争 | §3 |
| 哪些地方真该改、凭什么判 | §4 差距表（每条带 `path:line`） |
| 改成什么样 | §5 目标形态 |
| 关键取舍怎么定的 | §6 裁决记录 |
| 怎么改、改坏了怎么退 | §7 迁移路线 |
| 哪些明确不做 | §8 |
| 怎么证明改对了 | §9 度量与验收 |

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

### 4.4 复核方式（谁都能重跑）

```bash
grep -rn "bridge/adapters" extensions --include=*.ts | grep -v "^extensions/multi-agent/bridge/adapters/"  # 空 = 零引用
grep -rn "runTransport" extensions --include=*.ts | wc -l                                                # 1 = 只有定义
sed -n '216,262p' extensions/multi-agent/run/runner-settlement.ts                                        # 终态直写 meta+result
grep -n "awaiting\|questions" extensions/multi-agent/store/reconcile-runs.ts                              # 空 = 不认 awaiting
sed -n '341,369p' extensions/multi-agent/run/orchestrator.ts                                             # 四条早退不落回执
grep -rn '=== *"qoder" *? *"qoder" *: *"codex"' extensions --include=*.ts | wc -l                         # 9 处二值归一
sed -n '130,140p' extensions/multi-agent/run/leases.ts                                                   # 固定 2 slot
sed -n '44,52p' extensions/multi-agent/run/dag.ts                                                        # DAG 强制只读
```---

## 5 目标形态 V5

### 5.1 分层（改完之后的调用方向，单向）

```
┌───────────────────────────────────────────────────────────┐
│ Pi 主 agent（工具/命令只是薄适配：取 ctx → 调 → 渲染）      │
└───────────────────────────┬───────────────────────────────┘
                            ▼
┌───────────────────────────────────────────────────────────┐
│ dispatch/plan.ts   planDispatch(...)   ★ 纯函数，无 IO      │
│   → { ok, specs[], warnings[], concurrency, refusal }      │
└───────────────────────────┬───────────────────────────────┘
                            ▼
┌───────────────────────────────────────────────────────────┐
│ run/attempt.ts     相位状态机（唯一业务流程）               │
│   prepared → fenced → admitted → launched → settled        │
│   settle() 是终态唯一出口（含 skip / refusal / awaiting）   │
└───────────────────────────┬───────────────────────────────┘
                            ▼ 查注册表，不写 if/else
┌──────────────────────┬────────────────────────────────────┐
│ agents/registry.ts   │ transports/registry.ts              │
│ AgentDialect 能力位   │ TransportAdapter 能力位+失败分类      │
└──────────────────────┴────────────────────────────────────┘
                            ▼
┌───────────────────────────────────────────────────────────┐
│ bridge/  IO 层：spawn / stream / pool / steer / git        │
└───────────────────────────┬───────────────────────────────┘
                            ▼
┌───────────────────────────────────────────────────────────┐
│ store/   单写点持久化（receipt 唯一终态）+ journal 顺序证据  │
│ views/   只读派生（footer / board / metrics / log）        │
└───────────────────────────────────────────────────────────┘
```

对照现状的三处位移：

| 现在 | 之后 | 位移性质 |
|---|---|---|
| 决策在 `ui/tools.ts`（269 行），执行在 `run/` | 决策在 `dispatch/plan.ts`（纯函数），执行在 `run/attempt.ts` | 把决策从接入层搬到可测层 |
| 传输选择 = `sdk-attempt.ts` if/else；`adapters/*` 死代码 | 传输 = 注册表遍历 + 能力打分；**只有一份实现** | 删除并存的两套 |
| 终态 = 4 个写点 | 终态 = `settle()` 一个出口 | 收敛写路径 |

### 5.2 三个注册表（各自"加文件 + 注册一行"）

**① `AgentDialect`（一个外部 agent 一个文件）**

```ts
interface AgentDialect {
  name: AgentName;
  bin: { candidates: string[]; envOverride?: string };
  configDir: { envName: string; mountRequired: boolean };
  argv: (spec: LaunchSpec) => string[];          // 方言收在这里
  parse: (line: string, ctx: ParseCtx) => AgentEvent[];
  models: { source: "cli-catalog" | "config" | "none"; catalogRoot?: string };
  exit: { ok: number[]; authHint: number[] };
  capabilities: {
    structured: boolean; maxTools: boolean; contextWindow: boolean;
    readOutsideCwd: boolean; steer: boolean; resume: boolean;
    browser: boolean; deploy: boolean; network: boolean;
  };
}
```

判据：`grep -c '"codex"'` 在生产代码里**不再出现**（现状 109 处）；新增第三个 agent 的 diff **≤ 3 个文件**（新增 dialect + 两处注册）。`x === "qoder" ? "qoder" : "codex"` 这类二值归一全部变成 `assertKnownAgent()`（未知即报错，不静默降级）。

**② `TransportAdapter`（一个传输一个文件，复用已被设计好的 `RunHandle`）**

```ts
interface TransportAdapter {
  name: TransportName;                            // 由注册表 key 派生，不再手写联合
  capabilities: { canSteer; canResume; canDetach; enforcesTextOnly; limits?: { maxTools? } };
  probe(ctx): Promise<boolean>;                   // 有缓存上限（修 S7）
  execute(params): Promise<RunHandle>;            // meta / stream / steer / close
  classifyFailure(e): { retryable: boolean; mayHaveRun: boolean; reason: string };
}
```

`TransportName` 从注册表 key 派生，`schema enum` / 回执字段 / `bridge-events` 全部由它生成（消掉 6+ 份联合）。**回退语义（含 `mayHaveRun` 幂等判据）只写在 `classifyFailure` 一处**，不再散在 `sdk-attempt.ts:155-163`。

`bridge/adapters/*` 的去向：**接线，不删除设计**。它已有 `RunHandle` 与三个实现骨架，缺的只是注册与调用方；把它接上并删掉 `sdk-attempt.ts` 的三分支，比保留两套便宜。

**③ `AgentEvent → AttemptPhase` 单 reducer**

已有 `bridge/state-machine.ts:34 consumeAgentEvents`（AgentEvent → receipt 形状）。**它只服务 SDK 三传输**，exec 路径在 `runner-settlement.finishRun` 自己算一遍。改成：两条路径共用这一个 reducer，exec 的事件流由 `codex-stream.ts` / `qoder-stream.ts` 产出（已有），SDK 的由 adapter 产出。

### 5.3 不变量 v2（V4 六条 → 八条，两条升级）

| # | 不变量 | 与 V4 的差别 |
|---|---|---|
| ① | 单一业务写路径 | 加强：终态只由 `settle()` 写；其它模块**不许**写 status |
| ② | 全操作边界证据 | 加强：**拒绝也是终态**，回执带 `refusalStage`（preflight/fence/config/quota/steer） |
| ③ | 资源发现 + fencing | 不变 |
| ④ | 版本化契约探测 | 加强：未知能力默认**不可用**（现在 `explicitly unknown` 仍可能被当成可用） |
| ⑤ | 终态对账 | 加强：对账判据改成**「要么有终态回执，要么可被证明在飞」**（journal 最后相位 + 未答 `questions.json` + 活 pid/lease）；`awaiting` 是**非终态**，靠 `questions.json` 表达，不伪造回执 |
| ⑥ | 机器执行授权 | 加强：能力位（browser/deploy/network/writeRoots）代替散文 brief |
| ⑦ | **不可重放单元 + 可验证足迹**（新增） | 一次 agent 执行不可重放；恢复时**不重跑**，靠足迹（git status/diff、产物 sha256、journal）判定"是否已发生" |
| ⑧ | **单向派生**（新增） | board/footer/metrics/log 只读派生，不写状态；观测写点只在唯一漏斗 |

### 5.4 数据契约（终态单写点）

| 文件 | 谁写 | 内容 | 生命周期 |
|---|---|---|---|
| `receipt.json` | **只有 `settle()`** | `schemaVersion` + 终态（`done/blocked/failed/stalled/cancelled`，**不含 awaiting**）+ `usage/credits` + `attempt` + `artifacts[]`（含 sha256）+ `verify` + `refusalStage?` + 指针（report/briefing） | 一次 run 一份，幂等重写 |
| `meta.json` | 只有 `prepareRunDir()` 一次 + 只读后续 | 身份（runId/attemptId/ownerPid）、argv、configDir、cwd、leaseId、`schemaVersion` | 写一次；**不再写 status** |
| `journal.jsonl` | append-only | 相位转移（`prepared/fenced/admitted/launched/awaiting/settled`）+ 边界证据（spawn/connect/report/steer/cancel/merge/answer） | 崩溃后可重放到最后相位 |
| `result.json` | 退役 | — | 兼容期一版：读到旧格式时派生 receipt（D4 已裁决"严格 v2，无兼容层"，这里给**读兼容一版**并登记日落） |
| `questions.json` | 提问/回答 | 待答问题与状态 | `awaiting` 的**唯一事实源**；对账与 prune 都读它 |

**为什么 `awaiting` 不进回执**（这条是第一轮讨论里被推翻的草案写法，记录理由）：

- A2A 里 `input-required` / `auth-required` 也是**非终态**，终态只有 `completed/failed/canceled/rejected`；强行给 `awaiting` 造一个回执，会让"回执=这件事结束了"这个语义失效。
- "需要人回答"这个事实已有承载：`questions.json`（含 `questionId`/`revision`）+ `meta`/journal 的相位。回执不该当它的第二份拷贝。
- 真正要修的是**对账**：`reconcile-runs.ts` 现在既不认 `awaiting` 也不读 `questions.json`，于是把待答 run 猜成 `failed`（§4.1 S2/J3）。改成"未答问题 ⇒ 保持 awaiting，心跳陈旧只作卡住线索"即可，不必新增终态。

**代价与对策**：`awaiting` 期间磁盘上没有终态回执，于是"发起↔结果成对"要靠对账证明"它在飞"。这条判据必须显式化（journal 最后相位 + 未答问题 + 活 pid/lease），否则就退化成"看不见的 run"。

### 5.5 相位状态机（把 S4 的闭包状态搬到磁盘）

```
prepared ──fence──► fenced ──admit──► admitted ──launch──► launched ──settle──► settled
                                   └─refuse──────────────────────────────────► settled(refusal)
settled ──retry(可修复码)──► admitted（新 attemptId，幂等键不变）
settled ──finalize──► 终态回执 + 足迹校验
```

规则（每条都能被一条用例锁住）：

1. **相位只前进，不回退**；跳步即报错（这是 SPEC-010 已声明的不变量，现在没落地）。
2. **副作用只发生在 `launched` 之后**（spawn 是 `admitted → launched` 的唯一动作）。
3. **恢复 = 重放 journal 到最后一个相位，再决定后续动作**，绝不重跑已 `launched` 的 attempt：
   - 最后相位 `prepared`/`fenced` → 可安全重派（副作用未发生）
   - 最后相位 `launched` 且足迹存在 → `settled(failed, reason: "interrupted after launch")`，产物**保留并报"未完成"**
   - 最后相位 `launched` 且足迹不存在 → 可重派，但要带"上次可能空跑"的告警进回执
4. `attemptId` 每次唯一（已有 `prepareAttemptId`），**幂等键 = `runId:attemptId`**，进 journal 与回执。

### 5.6 并发与隔离：一处判据（治 S6）

```ts
decideConcurrency({ writers, gitRepo, sharedLeases, localCeiling, leaseSlots })
  → { limit, isolation: "worktree-per-run" | "shared-with-lock" | "none", lockKey?, queueCap }
```

规则（写成判据，不写成注释）：

| 输入 | 结论 | 现在的行为 |
|---|---|---|
| `writers >= 2` 且 git 仓库 | `worktree-per-run`，`limit = min(localCeiling, leaseSlots)` | 相同，但 `limit` 在两处各算一遍 |
| `writers >= 1` 且非 git 仓库 | `shared-with-lock`（`repo+cwd` 为 key 的跨进程锁） | **无锁**，多实例同 cwd 互写 |
| `writers == 1` 且存在其它活 lease 指向同一 repo+cwd | 强制 `worktree-per-run` | **不开 worktree** |
| `sharedLeases=true` 且 `parallel > leaseSlots` | 排队（不是 queue-full）；`queueCap` 与 `leaseSlots` 一起决定 | 2 槽撞满 → 排队 300s → queue-timeout |
| 租约写盘失败 | 该条跳过并记 `boundary-anomaly`，**不停机** | `scheduler.stop()` → 所有排队任务 reject |

### 5.7 观测

1. **唯一漏斗**：相位映射与 `beat()` 移进 `event-log.writeRunEvent`（兑现 SPEC-OBSERVABILITY §3.2 的承诺；现在写在 `bridge/runner.ts:168`，新传输不会自动获得心跳）。
2. **补两档相位**：`queued`（调度排队）、`awaiting`（等回答）。现在等回答期间停在 `finalizing`，footer 显示"在收尾"——这是**用户可见的错误信息**。
3. **`usage/credits` 进回执**：现在只能从 `meta/result/attempts` 三文件拼（`metrics.ts:136-169`），缺 usage 不报警。
4. **命名对齐 OTel GenAI**：`invoke_agent`（一次派发）/ `execute_tool`（工具调用）/ `plan`（计划提交），字段用 OTel 的 `agent id`、`conversation id`、`usage`。**不引入 OTel SDK**，只借命名与字段——这样以后接任何后端不用再翻译一次（OTel GenAI 仍是 Development，不承诺冻结）。
5. **视图只读**：`board`/`footer`/`log-view` 改为订阅 `lifecycle-bus`，不再各自 `readFileSync`（现在 `lifecycle-bus` 只有 `finalize.ts:48` 一个发射点）。

### 5.8 质量闸：从"数量"升级到"类型"

| 闸 | 现在 | 加什么 |
|---|---|---|
| 对账 | 有 `verify-by-name` | **发起 N 次 ⇒ 磁盘 N 条 receipt**（含拒绝/跳过）；少一条即失败 |
| 跨传输 | 无 | 同一 fixture 在 exec / app-server / sdk-qoder 三条路径落盘**字段集合相同**（现在 exec 17 字段、SDK 11 字段） |
| 故障注入 | 无 | `kill -9` 在 `launched` 后 → 恢复出 `failed(interrupted)` 且产物保留；删 receipt → 对账能重建；journal 半行 → 不崩 |
| 分类判定 | 喂合成 feedback（**反例**，见 AGENTS） | 原始报错文本 + 反向断言（普通失败不能被判成额度类） |
| baseline 准入 | 靠注释自证 | 连续两次全量红自动剔除；`verify-by-name` 解析到 0 个失败名但汇总行有失败 → exit 2（防假绿灯） |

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