# 多 agent 编排：现状诊断与目标架构（单一事实源）

> 状态：**提案，未实现**。本文件由 `PROPOSAL-V5` 与 `PROPOSAL-V6` 合并而成（V5 = 诊断 + 多文件方案，
> V6 = 日志即真相方案）。合并原则：**诊断保留原样，目标架构以 V6 为准，V5 中与"日志即真相"正交的部分
> （依赖方向、决策层、相位机、能力位、迁移门禁）全部承接**。
> 本文只描述问题、判据、目标形态、迁移路线；不写代码，不改契约。

**怎么读**：完全不懂术语 → §0.1 + §0.2；只想知道"要不要动" → §1；想自己核对数字 → §4.4；
想看改成什么样 → §5（12 张图）；关心取舍 → §6；准备动手 → §7。

---

## 0 人话版

### 0.1 这堆东西到底在说什么

**处境。** Pi 是主对话，它自己不干活，把活外包给本机的"工人"：codex 和 qoder。你说"把首页改一下、顺手补测试"，
它派一个工人去干，干完交回一张**回执**（一句话结论 + 结果文件在哪），全文留在磁盘上，不往对话里塞——
这样对话不被淹，你也不失去控制。

**毛病一：同一个意思，代码里有好几套写法。**
"这次活到底成没成"，磁盘上有 **4 个地方各写一遍**，谁也没规定以谁为准；"把活交给工人"有份**写好的新代码
没人调用**（死在那里），真正在跑的是另一段又长又乱的 if-else。改一处得同时改三四处，漏一处不报错、只是
行为不对——这类 bug 最难查。

**毛病二：出了事找不回来。**
工人干到一半，Pi 进程没了（关终端、重启电脑），这次活就没了着落：有的情况磁盘一个字没留，有的情况会被
下一次启动**误判成失败**——明明工人只是在等你回答一个问题。相当于寄快递不给单号。

**毛病三：加个人很难。**
想接第三个工人（比如 claude CLI），实测要改 **18 个文件、55 处**。代码里到处写"如果是 qoder 就……否则当
codex"，漏改的地方不报错，只会把新工人当 codex 用。加一种"送货方式"同样要改 17 处。

**解法：只写一份日志，其余全是"从日志算出来的视图"。**
这份日志不是我们发明的——Pi 已经有一个包 `@earendil-works/pi-durable`：它规定对话、模型轮次、工具调用、
**你自己的状态**都**先落存储再展示**；进程死了，重开存储接着走。Pi 自己的 subagent 就建在它上面。

- **决定**（派什么、给谁、同时几件、要不要隔离）抽成不看磁盘、不碰界面的纯函数，能单独测；
- **工人**和**送货方式**各写一个文件登记到表：加人 = 加文件 + 登记一行；
- 一次活的**结局**只允许一个地方写（终态任务记录）；**走到第几步**记在只追加的日志里，重启照着走；
- 恢复时**不重跑**：工人干过的事不能假装没干过（会重复改代码、重复花钱），靠"有没有留下痕迹"判断。

### 0.2 术语表（看不懂就查这里）

| 词 | 说人话 | 类比 |
|---|---|---|
| **run** | 一次派活；一个活 = 磁盘上一个文件夹 | 一张工单 |
| **回执** | 干完交回的那张单：成没成、结果在哪 | 快递签收单 |
| **entry（日志条目）** | 一件发生过的事，写完不能改；一次派发 = 很多条 | 行车记录仪的一帧 |
| **task（任务）** | 有状态的活：等外部结果时停着，结果回来接着走，最后落在终态 | 一张带状态的工单 |
| **相位 phase** | 这件事走到第几步 | 外卖"已下单→已接单→配送中→已送达" |
| **effect sandwich** | 先记"我要干了"→ 再干 → 再记"干完了/干到哪" | 出门前发消息、回来再发一条 |
| **worktree** | 给每个工人单独一份代码副本，改完合回来 | 每人一张草稿纸，最后誊一起 |
| **steering** | 活干着的时候追一句"改个方向" | 打电话补充要求 |
| **handoff** | 工人甲把结论交给工人乙（只给结论 + 证据） | 交接班记录 |
| **DAG** | 有先后依赖的一组活 | 装修：水电→瓦工→木工 |
| **幂等 / 幂等键** | 做两遍结果跟一遍一样 / 用来认出"同一件事"的编号 | 电梯按钮 / 订单号 |
| **durability** | 进程或机器没了，活还能接着走 | 断点续传 |
| **对账** | 事后核对：发起的和留下结果的能不能一一对上 | 收银对账 |
| **死代码** | 写完没人调用的代码 | 后备箱里从没装过的备胎 |
| **A2A / MCP / OTel** | agent 之间怎么说话 / agent 怎么用工具 / 观测字段怎么命名 | 普通话 / 插座标准 / 度量衡 |

---

## 1 结论摘要

### 1.1 五条判断

**J1 · 主要成本不是"功能不够"，是"同一语义有多条实现"。**
一次 run 的终态有 **4 个写点、4 套字段集合、两种写风格**（`runner-settlement.ts:220-262` 直写 `meta+result`
→ `result-post.ts:58` 原子覆盖 `meta` → `finalize.ts:43` 写 `receipt` → `receipt.ts:256/287` skip 路径）；
传输有 **2 套实现**（`bridge/adapters/*` 已设计好但零引用零测试，活的是 `sdk-attempt.ts:281-355` 的 if/else）；
传输名字面量有 **6+ 份互不同步的联合**；状态有 **3 套词汇**。每加一个能力，并存的实现多一条，改动成本随
并存数相乘——这是越迭代越慢的根因，不是行数。

**J2 · 派发决策长在接入层，"加一个 agent"的代价是 O(所有层)。**
`ui/tools.ts:71-339`（269 行）做路由 / 轮转 / plan-first / DAG 预检 / 预算 / 额度 / 前后台；
`core/{routing,dispatch-defaults,chain-plan,dispatch-guard}` 四个**干净的纯函数**只是被它调用。
加一个 agent 需改 **18 个文件**；生产代码 `"codex"` 出现 **109** 处、`"qoder"` **77** 处，其中
`x === "qoder" ? "qoder" : "codex"` 这种二值归一 **9 处**会把第三个 agent 静默当成 codex。

**J3 · 恢复语义不成体系，且违反自己定的硬判据。**
`awaiting` 不写回执（`receipt.ts:70-88` 映射为 `undefined`）；`reconcile-runs.ts` 全文**没有任何
`awaiting`/`questions` 分支** → Pi 重启后待答 run 会被判 `failed`，问题作废；`orchestrator.ts:341-369`
四条早退（steer 超限 / bridge 不健康 / agents.json 错 / prepare 失败）**直接 `skipResult` 不落盘**。

**J4 · 质量闸对三类 bug 系统性失明**（不是不够多，是类型不对）。
852 测试全绿下：相位映射按错误字段写活过多轮；额度分类四轮全绿真机全红（喂合成 `feedback` 而非原始报错）；
跨传输差异（I-014/015/024/028/033）全靠真机发现；环境类（daemon 泄漏 3.7GB、WSL 重启）`smoke.sh` 覆盖不到。

**J5 · 与业界比，机制都有、语义不统一。**
编排拓扑有 5 种但 DAG 强制只读（`dag.ts:49-50`）；写隔离有 worktree 但 `writers<=1` 时既无 worktree 也无锁；
可观测有事件/心跳/日志/成本但写点不在唯一漏斗且 usage 不进回执；恢复有 checkpoint 与零散幂等键但无统一键；
MCP 只用于外部挂载，内部契约自研。

### 1.2 三条要做、三条不做

| 要做 | 一句话理由 |
|---|---|
| **A1 日志即真相**：一份 append-only 记录 + 全派生视图，建在 Pi 的 `pi-durable` 上 | 把 4 个终态写点、20+ 文件压成 1 条写路径 |
| **A2 原语 + 组合**：7 个原子能力，`task/tasks/chain/dag/discuss` 只是排列 | 能力单一、复杂动作靠组合，不再"每个功能一条新路径" |
| **A3 决策层外置**：`planDispatch` / `decideConcurrency` 纯函数，不写日志 | 起 task 就要 commit，所以判断必须在日志之外，才能单测 |

| 不做 | 一句话理由 |
|---|---|
| N1 worker↔worker 直连 | 与"主 agent 是裁判"冲突；共享板由 `document` 免费提供（§6.5） |
| N2 Temporal 式确定性重放 | 工人这步不可重放；用 effect sandwich 覆盖崩溃语义即可 |
| N3 A2A 当内部 wire 协议 | 无第二个实现方；只借它的非终态语义与 Artifact 模型 |

---

## 2 现状基线

| 维度 | 现状 |
|---|---|
| 生产代码 | TS 25 981 行；`core 11 286 · ui 10 438 · bridge 6 530 · store 4 817` + `run/`、`app/` |
| 测试 | 852 用例；`test/` 15 个文件 + `test/regressions/` 15 个；其余 colocated |
| 规模债 | >450 行 11 个文件（最大 `run/orchestrator.ts` 659、`core/types.ts` 555、`sdk-attempt.ts`/`sdk-qoder.ts`/`app-server.ts` 各 516） |
| 架构闸 | `arch-map.mjs`：128 文件 / 0 反向依赖 / 0 目录环（真资产，别弄丢） |
| 单次派发落盘 | **20+ 个文件**：`meta/result/receipt/identity/heartbeat/checkpoint/questions/attempts/attempt/bridge-events/events/boundary-events/progress/report/last/response/commands/validation/messages/merge…` |
| 状态词汇 | 内部 `Status`(11) → 回执终态(5) → `AgentReport`(4) → `Job`(派生) |
| 终态写点 | **4**（`runner-settlement` / `result-post` / `finalize` / `receipt` skip 路径） |
| 死代码 | `bridge/adapters/*`（4 文件，零引用零测试）、`transport.ts:193 runTransport`（零调用方） |
| 并发上限 | 进程内自适应（`min(2,ceiling)` 起步）；跨进程租约**固定 2 slot**（`leases.ts:136`）且**默认关闭** |

### 2.1 同一事实有多少份（侦察实测）

| 重复最严重 | 谁写 | 谁是事实 |
|---|---|---|
| 终态 | `meta.json`（直写 + 再原子覆盖）、`result.json`、`receipt.json`、job 快照 | **四份，谁都不算准** |
| attempt | `attempts.json`（从 `bridge-events.jsonl` 收集）+ `attempt.json` | 纯派生 + 运行语义混在一起 |
| 过程 | `events.jsonl`（上游原始）、`bridge-events.jsonl`（归一化）、`progress.log`（人读）、`boundary-events.jsonl` | 同一过程四种格式 |
| 最新值 | `heartbeat.json`、`checkpoint.json` | 都是事件的**覆盖写投影** |

### 2.2 我们压住了外部 agent 的哪些原生能力

| 压制 | 位置 | 判定 |
|---|---|---|
| 强制报告 JSON schema + `submit_report` 唯一通道 | `core/report.ts:29-50`、`run/brief.ts:224` | **拦对**（I-003 散文重报 3 次仍失败） |
| repair 轮零副作用（有工具调用就杀、强制只读） | `bridge/runner.ts:121`、`orchestrator.ts:408-409` | 拦对（I-007 修复动过工作区） |
| 审批一刀切 `-a never` / `approvalPolicy:"never"` | `core/argv.ts:49`、`app-server.ts:355` | 拦对（无审批面时工具全拒） |
| 沙箱收窄 + 只读 roots 守卫 | `core/argv.ts:52-66` | 拦对（loopback 被禁的 25 个假回归） |
| 单 turn：turn 完即 `thread/unsubscribe` | `app-server.ts:351,415,378` | 拦对（同 thread 双 writer 会撞） |
| **SDK 缺能力 → 强制回退 exec** | `sdk-attempt.ts:47-71` | **存疑**：等于换 harness，同一任务两条通道行为不一致 |
| **`pi_message` 仿造工具** | `bridge/report-mcp.ts:79-104` | **存疑**：历史上从未挂上过；原语的 Submission 才是正解 |
| **exec / qoder 无 steering 通道** | 只有 app-server 的 `turn/steer` | **拦错了**：插话变成"只有常驻模式才有" |

---

## 3 业界基线

### 3.1 相对有共识的六条（多来源在机制上互相印证）

1. **先证明复杂度有收益**：从单调用/固定 workflow 起步，预设停止条件、预算与沙箱 —— [Anthropic](https://www.anthropic.com/research/building-effective-agents)
2. **任务交接是契约，不是自然语言黑箱** —— [Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)、[OpenAI Handoffs](https://openai.github.io/openai-agents-python/handoffs/)
3. **副作用前要有确定性闸门** —— [OpenAI Guardrails](https://openai.github.io/openai-agents-python/guardrails/)
4. **写隔离与合并规则必须显式** —— [Claude Agent Teams](https://code.claude.com/docs/en/agent-teams)、[LangGraph](https://docs.langchain.com/oss/python/langgraph/graph-api)、[Cognition](https://cognition.com/blog/dont-build-multi-agents)
5. **可观测贯穿 agent→model→tool→handoff** —— [OpenAI Tracing](https://openai.github.io/openai-agents-python/tracing/)、[OTel GenAI](https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md)
6. **恢复必须考虑重复副作用** —— [Temporal](https://docs.temporal.io/activity-definition)、[LangGraph Interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts)

### 3.2 仍在争的五点（别把某一方当定论）

多 agent vs 同预算强单 agent；共享全部轨迹 vs 干净上下文；同步 barrier vs 异步互相 steering；
多 agent 写生产代码的上限；LLM/agent judge 能否独立当质量门。

### 3.3 Pi 自己已经有两个现成件（这是本方案的地基）

**① `session.jsonl`：Pi 主会话的持久化**（`core/session-manager.ts`）

| 机制 | 做法 | 出处 |
|---|---|---|
| 一条会话一个文件 | 首行 header（`version/id/timestamp/cwd/parentSession`） | `:43-50,1080` |
| 条目 | **11 种 type**；公共字段仅 `type/id/parentId/timestamp`，**无 seq** | `:55-60,183-194` |
| 写 | `appendFileSync` 追一行；**无 fsync**；坏行跳过、坏尾补 `\n` 自愈 | `:1187,646-668` |
| 派生 | 上下文/成本/名称/标签/分支**全部读时现算**，无第二真相文件 | `:476-583`、`usage-totals.ts:61-80` |
| 压缩 | 追加一条 compaction entry（带 `firstKeptEntryId` + system prompt 快照），旧内容永不删 | `:1261-1287` |
| 分支 | `branch()` 只移动内存 leaf 指针，新枝由后续 append 自然形成 | `:1579-1584` |

**② `@earendil-works/pi-durable`：把上面这套做成了库**

> "Conversations, model turns, tool calls, and your own state are committed to storage **before anything is shown**.
> If the process dies mid-turn, reopening the storage picks the work up where it stopped." —— `packages/durable/README.md`

它规定的八条不变量里四条正是我们要的（`docs/spec.md:46-79`）：一次 commit 原子 / 所有可见进度必然持久 /
**外部副作用不在事务内** / entry 与 ID 不可变。现成件：

| 件 | 作用 | 对我们的意义 |
|---|---|---|
| `defineTask`（`spec.md:1767-1800`） | 自定义任务：`pending/running/waiting/completing/terminal`，`waiting{on:[TaskId]}` + `JoinPolicy` | 一次派发 = 一个 task；「等谁」天然表达 chain/dag |
| terminal task record（`:1935-1966`） | 终态即持久回执，一次性写"终态 + 结果 entry + 退文档 + 结 submissions" | **回执不用我们造** |
| Submissions / Inbox（`:2245-2295`） | `steer`/`followUp` 排队，`requestId` 去重，四态 `placed/queued/done/unanswered` | 解决"投递静默丢失" |
| Documents（Chord） | 可变状态 = 日志上的 delta + 定期 base | 看板/footer 从它读 |
| JSONL backend（`:4914-4960`） | `main.jsonl` + sidecar，先写 sidecar 再写 marker；坏尾恢复；`fsync` 可选 | 落地形态 |
| 官方先例 | Pi 自己的 subagent：`createConversation(owned by task)` + `submit({requestId})` + `wait()` + 读 answer entry | `experimental/durable/subagent.ts:33-53` |

---

## 4 差距表

### 4.1 结构债（S 系列）

| # | 问题 | 证据 | 为什么是结构问题 |
|---|---|---|---|
| S1 | 传输两套实现并存 | `bridge/adapters/*`（零引用零测试，`types.ts:5-8` 自述"每次都忘了同步改另一处"）vs `sdk-attempt.ts:281-355` | 同一语义两条实现，修一处漏一处就是静默 bug |
| S2 | 终态 4 写点 / 3 套词汇 | `runner-settlement.ts:220-262`、`result-post.ts:58`、`finalize.ts:43-44`、`receipt.ts:256/287` | 恢复/成本/看板/合并门各读不同文件，exec 17 字段 vs SDK 11 字段 |
| S3 | 决策在接入层 | `ui/tools.ts:71-339`（269 行） | 策略不可单测（要 mock `ExtensionAPI/ctx/pi`） |
| S4 | 闭包状态机 | `orchestrator.ts:333-580` `spawnOne` 248 行三层嵌套，6 个可变闭包变量 | 状态不在类型也不在磁盘 → 崩溃后无法重建"到哪一步" |
| S5 | 隐式顺序依赖 | `sdk-attempt.ts:226` 必须在 `:499` 前（注释记过真实事故：标错 bridgeError → 回退 exec → 重跑 → 双倍额度） | 顺序只靠注释维持，重排即静默出错 |
| S6 | 并发/隔离两套控制互不协商 | `leases.ts:136` 固定 2 slot vs `scheduler.ts:231` vs `orchestrator.ts:646`；`useWorktree` 只在 `writers>1` | 2 槽撞满 → 排 300s 超时；两进程各 1 写任务 → 同 cwd 无锁互写 |
| S7 | 模块级无界缓存 | `transport.ts:70-85` `appServerProbe: Map`（键含 bin+cwd，只删失败项） | 违反仓库自己的规则（缓存必须有上限） |
| S8 | 心跳写点不在唯一漏斗 | `bridge/runner.ts:168`；`event-log.ts` 无 `beat`；相位缺 `queued/awaiting` | 新传输不会自动获得心跳；等回答时 footer 显示"在收尾" |

### 4.2 能力缺口（C 系列，产品边界问题，不是 bug）

| # | 缺口 | 处置 |
|---|---|---|
| C1 | DAG 强制全只读（`dag.ts:49-50`），并行写不可表达 | **本方案变可解**：task 的 `waiting{on}` + 各自 worktree ⇒ 并行写与 DAG 不再互斥 |
| C2 | 结构化 blocker / 待答问题 | 由 `submission/inbox` 承载；`awaiting` 是 task 的非终态 |
| C3 | 浏览器句柄 / 登录态（I-036/046/050/051/052） | 能力位 `capabilities.browser` + 显式授权 + 审计事件；本方案只给位，不实现驱动 |
| C4 | 部署 / E2E / 数据清理权限（I-043/044/048） | 同 C3（`capabilities.deploy`）。判据：散文不是授权，授权必须是一条被 commit 的事件 |
| C5 | 跨仓 / 跨工作区全量验证（I-045） | 保留 `roots`；验证输出记"路径 + sha"，不复制正文 |
| C6 | 任务看板只读半成品（I-040） | 改为 `document` + `watch`：订阅已提交投影，不再各读各的文件 |

### 4.3 与业界的偏离（D 系列）

| # | 我们 | 业界 | 影响 |
|---|---|---|---|
| D1 | 上下文共享粒度固定 | 按角色选择（reviewer 干净、writer 带意图） | reviewer 被 brief 锚定 |
| D2 | 幂等键零散（`mayHaveRun` / `creates` / `attemptId`） | 统一幂等键贯穿 | 恢复时"是否重复执行"靠逐处判断 |
| D3 | 只有"主 agent 裁判"一种仲裁 | 单写者 / 共享板 / reducer | 选择可辩护，但缺低成本协作路径 |
| D4 | 相位/事件自研词表 | OTel GenAI `invoke_agent`/`execute_tool` | 以后接观测后端要再翻译一次 |

### 4.4 怎么自己复核（断言 ↔ 命令 ↔ 实测输出）

> 这一节故意不是图：它是"证据复现清单"，粘贴即跑。最后列是 2026-12-12 在本仓的**实测输出**。

| # | 断言（人话） | 命令 | 实测 | 对应 |
|---|---|---|---|---|
| 1 | 那套写好的"传输适配器"没有任何地方调用 | `grep -rn "bridge/adapters" extensions --include=*.ts \| grep -v "^extensions/multi-agent/bridge/adapters/" \| wc -l` | `0` | S1 |
| 2 | 另一个"统一入口"函数也没人调 | `grep -rn "runTransport" extensions --include=*.ts \| wc -l` | `1`（只有定义行） | S1 |
| 3 | 结局是直接覆盖写，不是原子写 | `sed -n '216,222p' extensions/multi-agent/run/runner-settlement.ts` | `writeRunReceipts(...)` + `writeFileSync` | S2 |
| 4 | 对账逻辑根本不认"在等你回答" | `grep -c "awaiting\|questions" extensions/multi-agent/store/reconcile-runs.ts` | `0` | S2 / J3 |
| 5 | 拒绝类派发不落回执 | `sed -n '341,344p' extensions/multi-agent/run/orchestrator.ts` | `return skipResult(...)` | S2 |
| 6 | "不是 qoder 就当 codex"有多少处 | `grep -rn '=== *"qoder" *? *"qoder" *: *"codex"' extensions --include=*.ts \| wc -l` | `9` | S3 / J2 |
| 7 | 跨进程只允许 2 个同时跑 | `sed -n '135,137p' extensions/multi-agent/run/leases.ts` | `for (let slot = 0; slot < 2; slot++)` | S6 |
| 8 | 有依赖的任务图只能只读 | `sed -n '49,51p' extensions/multi-agent/run/dag.ts` | `P0 DAG requires all tasks sandbox=read without worktree` | C1 |
| 9 | agent 名字写死多少处 | `grep -rn '"codex"' extensions --include=*.ts \| grep -v '\.test\.ts' \| wc -l` | `codex=109` / `qoder=77` | S3 / J2 |

任何一行数字对不上，说明**这条断言已过期**——先按 `docs/ISSUE-WORKFLOW.md` 复核代码，再改文档。

---

## 5 目标架构

### 5.0 先看现在长什么样（三张对照图）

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

**现状 2 · 结局被写在哪**：同一个"成没成"，四个地方写，两种写法，读的人各读各的。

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

### 5.1 全景：三段边界，各管各的

```mermaid
flowchart LR
  subgraph YOU["① 你 + Pi 主 agent"]
    direction TB
    H["人：说需求 / 拍板 / 回答"]
    P["Pi 主 agent：delegate / steer / answer / merge"]
  end
  subgraph US["② 我们 = 编排层（程序保证稳定性）"]
    direction TB
    PR["原子原语<br/>spawn · watch · deliver · ask · cancel · snapshot · merge"]
    SS["Session（唯一真相）<br/>一次 commit 原子写"]
    DV["派生视图<br/>回执 · 看板 · footer · 成本"]
  end
  subgraph THEM["③ 外部 agent 自己的 harness（自由度归它）"]
    direction TB
    AG["它自己的模型与循环"]
    TL["它自己的工具 / MCP / skills / 审批"]
    SESS["它自己的会话与 resume"]
  end
  H --> P
  P -->|"派单：指针 + 能力位（不写散文约束）"| PR
  PR -->|"起进程 / 投递 / 中断"| AG
  AG -->|"结构化事件流（它的原生格式）"| PR
  PR -->|"commit(entry / task 相位)"| SS
  SS -->|"fold()"| DV
  DV -->|"一行状态 / 回执指针"| P
  AG -.->|"我们只观察，不接管"| TL
  AG -.-> SESS
```

**读法**：中间 ② 是我们唯一拥有的部分；③ 里的一切我们**只读不接管**；① 永远只看到"一行状态 + 一个指针"。
虚线表示"存在但我们不干预"。

### 5.2 唯一写入口：所有事实只有一条路进存储

```mermaid
flowchart TD
  E1["外部 agent 事件"] --> Q["归一化成 entry / 相位"]
  E2["我们的动作<br/>spawn · deliver · cancel · merge"] --> Q
  E3["人的回答 / 裁决"] --> Q
  Q --> TX["commit(tx)<br/>一次原子写"]
  TX --> ST[("Session 存储<br/>main.jsonl + sidecar")]
  ST --> FD["fold() 纯函数"]
  FD --> V1["回执 render"]
  FD --> V2["看板 / footer"]
  FD --> V3["成本 / 统计"]
  FD --> V4["恢复：重开接着走"]
  ART["产物：报告正文 / 补丁 / 验证输出"] -.->|"唯一允许旁路：不可重建"| DISK[("run 目录")]
```

**规矩**：主干只有一条（`commit`）。旁路只有一类——**不可重建的产物**（报告正文、补丁、日志原件），
它们以"路径 + sha256 + 偏移量"记进日志，自身不进事务。

### 5.3 派生：删得掉，能重建

```mermaid
flowchart LR
  L[("logs: entries + task 记录")] --> F["fold(state)"]
  F --> S["state<br/>相位 · 用量 · 产物 · 待答"]
  S --> R1["回执（terminal task 的 render）"]
  S --> R2["看板 / footer（document watch）"]
  S --> R3["成本 / 统计"]
  S --> R4["恢复：从最后相位续跑"]
  R1 -.->|"随时可删可重算"| L
```

### 5.4 原子原语 + 组合（复杂动作不是新代码，是排列）

```mermaid
flowchart TB
  subgraph PRIM["原子原语（每个只做一件事）"]
    direction LR
    p1["spawn<br/>起进程/连接"]
    p2["watch<br/>事件流归一化"]
    p3["deliver<br/>投递 + 回执"]
    p4["ask<br/>提问/等待回答"]
    p5["cancel<br/>结束"]
    p6["snapshot<br/>足迹（git/sha）"]
    p7["merge<br/>合入补丁"]
  end
  subgraph COMP["组合动作 = 原语的排列"]
    direction TB
    c1["task = spawn → watch → (deliver*) → snapshot → settle"]
    c2["tasks = N × task + 并发/隔离策略"]
    c3["chain = task₁ 终态 → task₂（带指针）"]
    c4["dag = task 的 waiting{on} 依赖图"]
    c5["discuss = N × task(轮1) → fold → N × task(轮2) → 裁决"]
  end
  PRIM --> COMP
```

**判据**：新增"复杂动作"只许写"原语怎么排"，不许新增原语；新增原语必须回答"哪个组合现在做不到"。

### 5.4.1 加一个 agent / 加一种送货方式：具体怎么加（答 J2 / 毛病 3）

现状**不是"难在没设计"，而是"设计散在 18 个文件里"**——加一个 agent 实测要改：

| 现在必须改的地方 | 文件:行 |
|---|---|
| agent 名联合 | `core/types.ts` |
| 默认 profile / bin 候选名 / env 变量 / 模型来源文案（8 处） | `core/agents-config.ts:161,181,255,260,270,351,357,375` |
| argv 构造 | `core/argv.ts:12` |
| skills 目录布局 / MCP 挂载 | `core/mount.ts:123,330` |
| 清单根目录 / 枚举方式 | `core/native-inventory.ts:67,71` |
| 能力探测子命令 | `core/capabilities.ts:158-159` |
| 控制级别判据 | `core/control.ts:14` |
| cwd 外文件告警 | `core/brief-lint.ts:268` |
| **二值归一** `x === "qoder" ? "qoder" : "codex"`（9 处） | `core/resume-run.ts:81`、`run/orchestrator.ts:239`、`ui/agent-status.ts:195,250`、`ui/agent-commands.ts:54,288`、`ui/tools.ts:431`、`ui/commands.ts:68`、`run/brief.ts:157` |
| 传输解析分支 | `bridge/transport.ts:161-167` |
| stream parser 选择 / bin 缺失文案 / `CODEX_HOME` | `bridge/runner.ts:171,179,210,216-217` |
| 退出码语义（completed vs stalled） | `bridge/termination.ts:135`（`exit.agent !== "codex"`） |
| **编排层（最多，11 处）** | `run/orchestrator.ts:182,211,215,222,223,239,377,396,397,421,460` |
| policies / brief / validation / report / settlement | `run/orchestrator/policies.ts:40`、`run/brief.ts:93,125,157`、`run/validation.ts:279`、`run/report.ts:96`、`run/runner-settlement.ts:189` |
| 成本统计 | `store/metrics.ts:149` |
| UI（8 个文件） | `ui/{agent-status,agent-commands,setup,commands,mount-command,capability-facts,model-flow,account-config}.ts` |

**目标：加一个 agent = 新建 1 个文件 + 注册 1 行。**

```
agents/
  registry.ts     ← 注册表：name → Dialect。只此一处 assertKnownAgent(name)
  codex.ts        ← codex 的全部方言（argv / env / parser / 退出码 / 模型来源 / 能力位）
  qoder.ts        ← qoder 的全部方言
  claude.ts       ← 新增时只写这一个文件
```

```ts
interface AgentDialect {
  name: AgentName;
  bin: { candidates: string[]; envOverride?: string };
  argv: (spec: LaunchSpec) => string[];          // 方言收在这里（含 sandbox / approval / add-dir）
  env?: (spec: LaunchSpec) => Record<string, string>;
  parse: (line: string, ctx: ParseCtx) => AgentEvent[];
  configDir: { envName: string; mountRequired: boolean };
  models: { source: "cli-catalog" | "config" | "none"; catalogRoot?: string };
  exit: { ok: number[]; authHint: number[] };    // 谁算完成、谁算 stalled
  capabilities: { structured; maxTools; contextWindow; readOutsideCwd; steer; resume; browser; deploy; network };
}
```

**加 claude 时实际要写的**：`agents/claude.ts`（约 60–120 行）+ `registry.ts` 一行。生产路径**不再改**上述 18 个文件。
**必须一起做的两件小事**（诚实计入成本）：`/agent setup` 菜单加一行、README 能力表加一行——都是数据行，不是逻辑。

**加一种"送货方式"**同理：

```
transports/
  registry.ts     ← name → Adapter；TransportName 由 key 派生（消掉 6+ 份手写联合）
  exec.ts  app-server.ts  sdk-codex.ts  sdk-qoder.ts
```
`capabilities`（`canSteer/canResume/canDetach/enforcesTextOnly/limits`）+ `classifyFailure` 是唯一判据；
编排层只认 `adapter.execute()` 与 `AgentEvent`，**不再出现 `if (transport === ...)`**。

**哪些仍然改不动（别过度承诺）**：真实差异（**审批面有无**、沙箱语义、原生 resume 的字段名）是外部事实，
只能进"能力位 + adapter 实现"；能力位为 false 时组合动作要**跳过并说明**，而不是假装能做。
判据：加 claude 后跑一遍六组合用例（`routing.enforce` / `preferRescue` / `rotate` / `planFirst` / `writers>1` / `leaseSlots<parallel`），全绿才算接完。

### 5.5 决策住在哪：`planDispatch` / `decideConcurrency` 仍然要活着

"日志即真相"只解决**记录**，不解决**判断**。两个纯函数位置不变，只是输出物变了：

| 模块 | 输入 | 输出 | 与日志的关系 |
|---|---|---|---|
| `planDispatch` | 配置快照 + 路由 + 额度 + 最近 run | `specs[]` / `warnings[]` / `refusal` | **不写日志**；结果作为 task 输入被 commit |
| `decideConcurrency` | `writers / git / lease / ceiling` | `limit / isolation / lockKey / queueCap` | 同上；隔离策略挂在 task 输入上 |

**为什么不能塞进 task**：决策要能**不启动任何进程**就被单测（六组合用例），而 task 是持久对象、起 task 就要
commit。所以固定顺序：**先纯函数决策，再落成一条 task 输入**。

### 5.6 相位状态机（映射到原语的 task 相位）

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
| `admitted` | 重派 + 记"可能空跑"告警 | spawn 与"已 spawn"之间是唯一窄窗口 |
| `launched` + 足迹存在（git diff / 产物 sha256） | `settled(failed, interrupted after launch)`，**保留产物** | 已发生的事不能假装没发生 |
| `launched` + 无足迹 | 重派 + 告警 | 大概率没跑起来 |
| `awaiting`（未答问题仍在） | 保持 `awaiting`，**不判 failed** | A2A 的 `input-required` 也是非终态 |

对应关系：`prepared/fenced/admitted` ≈ 原语的 `pending`；`launched` ≈ `running`；`awaiting` ≈ `waiting`；
`settled` ≈ `completing/terminal`。**为什么"不重放"**：一次 agent 执行是不可重放单元（模型内部决策无法确定性
重现）；Temporal 语义里对应的正是 Activity——"可能被执行多次"（[Temporal](https://docs.temporal.io/activity-definition)）。
所以正确分层是：**编排可续（task 相位 + 日志），单元不可重放（幂等键 + 足迹检测）**。

### 5.7 一次派发：时序 + 每个箭头写什么日志

```mermaid
sequenceDiagram
  participant Pi as Pi 主 agent
  participant Or as 编排（Session）
  participant Ad as 适配器（codex/qoder）
  participant Ag as 外部 agent
  Pi->>Or: delegate(指针 + 能力位)
  Or->>Or: commit：task=pending（输入 entry）
  Or->>Ad: spawn(briefing 指针)
  Or->>Or: commit：task=running，相位=launched（含 pid/argv）
  Ad->>Ag: 起子进程 / 建连接
  Ag-->>Ad: 事件流（工具/消息/用量/提问）
  Ad-->>Or: 归一化成 entry
  Or->>Or: commit：entry（批量窗口）＋ document 更新
  Note over Or,Ag: 三明治：intent 已落盘<br/>所以崩溃后知道“可能已执行过”
  Ag-->>Ad: 终态（完成/失败/要人回答）
  Ad-->>Or: 终态事实 + 足迹（git/sha）
  Or->>Or: commit：terminal task（＝回执）＋ 结掉 submissions
  Or-->>Pi: 回执指针（≤1000 字）
```

### 5.8 投递可靠性：谁都不能静默丢

```mermaid
stateDiagram-v2
  [*] --> placed: 边界放入（requestId 去重）
  placed --> queued: 对方正在跑
  placed --> sent: 空闲，立即投
  queued --> sent: 下一轮开始
  sent --> acked: 观测到对方消费（事件/回答）
  sent --> retried: 超时未确认
  retried --> acked: 重试成功
  retried --> dropped: 超过上限 → 写进回执
  acked --> [*]
  dropped --> [*]
```

**规矩**：`sent / acked / retried / dropped` **四个都进日志**。现状是静默丢弃（`live-sessions` 只做一次尝试），
于是"我明明插话了但它没收到"无法事后证明。

### 5.9 依赖方向（机器可判）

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

1. **只向下**：`ui → dispatch → run → {agents,transports} → bridge → store`；反向依赖必须 **0**（当前 128 文件 / 0 反向 / 0 环）。
2. **`core/` 只出不进**：只放纯类型与纯函数。
3. **视图只能读**：board / footer / metrics / log 不许写状态；写入只有 `commit` 一条路径。

### 5.10 文件布局：现状（20+）→ 目标

| 现状 | 目标 | 处置 |
|---|---|---|
| `meta.json`、`result.json`、`receipt.json`、job 快照 | task 记录 + 回执 render | **删**（回执按需 render） |
| `events.jsonl`、`bridge-events.jsonl`、`boundary-events.jsonl`、`progress.log` | 一份 entries（+ 原始流 sidecar） | **合并** |
| `heartbeat.json`、`checkpoint.json` | `fold()` 最新值（document） | **删** |
| `attempts.json`、`attempt.json` | task 记录 + fencing 字段 | **删** |
| `threads.json`（跨 run） | 扫日志 + 索引（resume 用） | 降级为 cache |
| `questions.json`、`messages/*` | Submission/Inbox | **删** |
| `briefing.md` | 产物（agent 要读） | **留** |
| 报告正文 / `commands.json` / `validation*` | 唯一权威正文 + 指针 | **留其一，其余删** |
| `changes.patch`、`worktree` | 产物 | **留** |
| skills/MCP 注入（`marketplace.json` 软链、qoder `run/config/mcp.json`） | **不注入**：只给只读根 + 显式 opt-in（§6.9） | **删注入逻辑**，保留 dry-run 与存量清理 |

### 5.11 观测与质量闸

相位映射与心跳**进同一条 commit 流**（不再有 `heartbeat.json` 覆盖写）；`queued/awaiting` 两档保留；
`usage` 随 terminal task 一起落（不再从三个文件拼）。质量闸四项：对账（N 发起 ⇒ N 终态）、跨传输字段一致、
`kill -9` 故障注入、分类判定用原始输入 + 反向断言。

### 5.12 八条不变量（保护不能丢）

| # | 不变量 | 靠什么保证 |
|---|---|---|
| ① | 单一业务写路径 | 唯一 `commit(tx)`；终态只由 terminal task 记录表达 |
| ② | 全操作边界证据 | 每个动作都是一条 entry（拒绝也写，带 `refusalStage`） |
| ③ | 资源发现 + fencing | task `ownership` + `abortRequested` + attempt 指纹 |
| ④ | 版本化契约探测 | task `version` + `migrate()`；传输能力位由 probe 填 |
| ⑤ | 终态对账 | "要么有 terminal task，要么可被证明在飞（running/waiting + 未答 submission）" |
| ⑥ | 机器执行授权 | 能力位 + 授权事件（不靠散文） |
| ⑦ | 不可重放单元 + 足迹 | effect sandwich + `snapshot` 原语 |
| ⑧ | 单向派生 | `fold()` 与 document watch；视图不写状态 |

---

### 5.13 场景推演（代码 + 时序 + 结论）

> 每个场景三件套：**时序图**（谁在什么时刻写日志）、**关键代码**（不是最终实现，是接口怎么用）、
> **结论**（结构上已解决 / 需补契约 / 仍是环境事实）。
> 代码用的都是原语的真实签名（`PhaseHandler` = `(task, runtime, ctx) => Promise<void>`，`runtime.commit` 返回下一相位）。

#### 5.13.0 通用骨架：一次派发就是一个 task（**API 已按 `pi-durable` 真实签名修正**）

```mermaid
sequenceDiagram
  participant Pi as Pi 主 agent
  participant At as dispatch task
  participant St as 日志(commit)
  participant Ad as adapter
  participant Ag as 外部 agent
  Pi->>At: 派发（输入 entry）
  At->>St: ① prepared：意图 + argv 落盘
  At->>St: ② 相位 launched（恢复点在这里）
  At->>Ad: spawn
  Ad->>Ag: 起进程
  Ag-->>Ad: 事件流
  Ad-->>At: 归一化事件
  At->>St: 进度：窗口批量（200ms/32 条）
  Ag-->>Ad: 终态 + 足迹
  Ad-->>At: 终态事实
  At->>St: ③ terminal task（＝回执，一次写完）
  Note over At,St: 崩在 ② 之后 ⇒ 恢复时知“可能已执行过”<br/>崩在 ② 之前 ⇒ 可安全重派
```

```ts
// orchestration/dispatch-task.ts —— 真实 API：tx.appendEntry(token, conversationId, draft)
// runtime.commit 必须返回 NextTaskState（{status:"running",checkpoint} | waiting | completing | terminal）
import { defineTask, type TaskRuntime, type RunningTask } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord";

type State =
	| { phase: "prepared"; attemptId: string }
	| { phase: "launched"; attemptId: string; pid?: number }
	| { phase: "awaiting"; attemptId: string; questionId: string }
	| { phase: "settled"; attemptId: string };

export const Dispatch = defineTask<DispatchInput, State, DispatchResult>({
	name: "dispatch",
	version: 1,
	initial: (input) => ({ phase: "prepared", attemptId: newAttemptId() }),

	phases: {
		// ① 先落「我打算干什么」——此后崩溃，恢复时知道意图已存在
		prepared: async (task: RunningTask<DispatchInput, State, DispatchResult>, rt: TaskRuntime<DispatchInput, State, DispatchResult>, ctx: Context) => {
			const argv = dialect(task.input.agent).argv(task.input);
			// 意图 + 相位在同一个 commit 里落盘：不是两次写
			await rt.commit(async (tx, cur) => {
				await tx.appendEntry(BriefEntry, rt.conversationId, {
					runId: task.input.runId, briefRef: task.input.briefRef, argv,
				});
				return { status: "running", checkpoint: { phase: "launched", attemptId: cur.checkpoint.attemptId } };
			}, ctx);
		},

		// ② 起进程：外部副作用不在事务里（invariant 4）；相位已在上一 commit 落盘
		launched: async (task, rt, ctx) => {
			const handle = await spawnExternal(task.input);            // 我们自己的原语
			await rt.commit(async (tx, cur) => {
				await tx.appendEntry(LaunchedEntry, rt.conversationId, { pid: handle.pid });
				return { status: "running", checkpoint: { ...cur.checkpoint, pid: handle.pid } };
			}, ctx);

			for await (const ev of watch(handle)) {
				if (ev.kind === "question") {
					const q = await placeQuestion(rt, ev);                 // 我们自己的 message ledger
					await rt.commit(async (tx, cur) => {
						await tx.appendEntry(QuestionEntry, rt.conversationId, { questionId: q.id, text: ev.text });
						return { status: "running", checkpoint: { phase: "awaiting", attemptId: cur.checkpoint.attemptId, questionId: q.id } };
					}, ctx);
					return;
				}
				buffer.push(toEntry(ev));                                  // 进度：窗口批量
				if (buffer.ready()) await flushBuffer(rt, ctx);
			}

			const outcome = await foldOutcome(task.input.runId);           // 我们自己的 reducer（包内无通用 fold）
			await rt.commit(async (tx) => ({
				status: "completing",
				outcome: { status: "completed", result: toDispatchResult(outcome) },   // 终态＝回执
			}), ctx);
		},

		// ③ 等回答：awaiting 是**非终态**；恢复后仍是 awaiting，不判失败
		awaiting: async (task, rt, ctx) => {
			const answer = await waitForAnswer(task.state.questionId, ctx);  // 我们自己的等待
			await rt.commit(async (tx, cur) => {
				await tx.appendEntry(AnswerEntry, rt.conversationId, { questionId: task.state.questionId, answer });
				return { status: "running", checkpoint: { phase: "launched", attemptId: cur.checkpoint.attemptId } };
			}, ctx);
		},

		// ④ **不能空实现**：无 durable progress 的 handler 会被 scheduler 判 faulted
		settled: async (task, rt, ctx) => {
			await rt.commit(async () => ({ status: "completed", result: toDispatchResult(await foldOutcome(task.input.runId)) }), ctx);
		},
	},

	abort: async (task, rt, ctx) => {
		await killIfRunning(task.input.runId);
		await rt.commit(async () => ({ status: "aborted", reason: "caller-cancel" }), ctx);
	},
});
```

**port 名字 ↔ 上游真实 API 的映射（评审实测：`open(paused)/inspectLive()/recover()` 上游并不存在）**

| 我们的 port | 上游真实入口 | 语义 |
|---|---|---|
| `open({paused:true})` | `Harness.open(storage, {models, registry}, ctx)` | 打开即 `scheduling="paused"`；内部 `openTasks()` 会把幸存 `running` 改成 `pending` |
| `inspectLive()` | `await harness.inspect(ctx)` | 返回 `{scheduling, tasks, submissions}`（`scheduling` 三态：paused/running/closing） |
| `recover()` | **我们自己写的**（读 `inspect()` 结果 + 足迹判定） | 上游只提供状态，不提供恢复策略 |
| `resume()` | `harness.resume()` | 启用调度；之前调用才会"抢跑" |
| `getRun/scanRuns/waitForRun/scanEvents/watchRuns` | **我们自己的**（基于 `scanEntries`/`watchTaskGraph` 组合） | 上游零命中这些名字，别当成现成 API |

**三条与评审对齐的实现约束**：

1. **恢复顺序必须是 `open({paused:true}) → inspectLive() → recover() → resume()`**（名字是我们的，映射见上表）。
   重开时 `Harness.open` 内部的 `openTasks()` 会把"幸存 running"改成 `pending` 并按相位重进 handler，
   如果先 `resume()` 再 `recover()`，**自动重跑会抢在足迹判定之前** → 重复执行。
2. **`createTask(task, input, options)` 的参数顺序**是 `(definition, input, options)`，options 里给 `ownership`。
3. **`inspect()` 返回 `{scheduling, tasks, submissions}`**，task 记录在每项的 `.record` 字段，不是直接数组。

#### 5.13.1 场景：两个写任务并行 + worktree + 冲突

```mermaid
sequenceDiagram
  participant Pi as Pi 主 agent
  participant Pl as planDispatch(纯函数)
  participant At as tasks × 2
  participant G as git
  participant St as 日志
  Pi->>Pl: 两个写任务
  Pl-->>Pi: specs + concurrency{isolation:worktree-per-run, limit:2}
  Pi->>At: 创建 2 个 task（输入含 isolation）
  At->>G: 各自 worktree add
  At->>At: 各自跑自己的 agent
  At->>St: 各自 terminal（含 changes.patch 指针）
  Pi->>St: 读两个终态 + 足迹
  Pi->>G: merge（queue-lock 串行）
  G-->>Pi: 冲突 / 成功（都写进 entry）
```

```ts
// 决策在日志之外（纯函数），结果作为 task 输入被 commit
const plan = planDispatch(params, deps);
const conc = decideConcurrency({
	writers: plan.specs.filter((s) => s.sandbox !== "read").length,
	gitRepo: isGitRepo(baseCwd),
	sharedLeases: cfg.sharedLeases === true,
	localCeiling: cfg.parallel,
	leaseSlots: readLeaseSlots(),          // ← 从租约目录读，不再写死 2（G13）
	otherLiveLeases: scanLiveLeases(baseCwd), // ← 同 repo+cwd 的活租约（G13）
});

await session.commit(async (tx) => {
	for (const spec of plan.specs) {
		// 真实签名：(definition, input, options)，ownership 必填
		await tx.createTask(Dispatch, { ...spec, worktree: conc.isolation === "worktree-per-run" }, {
			ownership: { kind: "conversation" },
		});
	}
}, ctx);
```

#### 5.13.2 场景：detach 作业，owner Pi 退出

```mermaid
sequenceDiagram
  participant O as 旧 Pi（owner）
  participant St as 日志
  participant A as 外部 agent
  participant N as 新 Pi
  O->>St: task 相位 launched + pid
  O-)A: detach 起进程（不阻塞 owner）
  O--xO: owner 进程退出（关终端）
  Note over A: agent 继续跑（进程组独立）
  N->>St: 打开存储，扫非终态 task
  alt 相位 launched 且足迹存在
    N->>St: settle(failed, interrupted-after-launch) + 保留产物
  else 相位 launched 且无足迹
    N->>St: settle(failed, interrupted) 或重派
  end
```

```ts
// 关键：所有者的死亡不等于任务的死亡。任务状态在日志里，不在 owner 进程内。
// 新 Pi 启动时：
const open = await Harness.open(storage, deps, ctx);
for (const t of await open.inspect()) {
	if (t.kind !== "dispatch" || t.state.status === "terminal") continue;
	// 相位 launched ⇒ 可能已执行过：不重跑，先看足迹
	if (t.state.checkpoint.phase === "launched") {
		const fp = await snapshot(workspaceOf(t));          // git status / 产物 sha256
		await open.commit((tx) => settleTerminal(tx, fp ? { status: "failed", error: { code: "interrupted-after-launch" } } : { status: "failed", error: { code: "interrupted" } }), ctx);
	}
	// 相位 prepared ⇒ 副作用未发生，可安全重派
}
```

**结论**：现状 I-024/I-028（owner 退出后零产出，三次复现）在结构上不可能再发生——
任务的相位与终态都在存储里，与 owner 进程无关。**残留的风险**：`spawnExternal` 的进程本身可能变成孤儿，
所以 `snapshot` 必须能发现"进程还在但不归我管"（用 pid + 启动指纹，保留现有 `run-identity`）。

#### 5.13.3 场景：`kill -9` 落在 `launched`（已起进程、未写终态）

```mermaid
flowchart TD
  K["kill -9 或断电"] --> R["新进程打开存储"]
  R --> F["fold(runId)：从 entries 现算相位"]
  F --> P{"最后相位？"}
  P -->|prepared / fenced| S1["安全重派（副作用未发生）"]
  P -->|launched + 足迹存在| S2["settle(failed, interrupted-after-launch)<br/>保留产物"]
  P -->|launched + 无足迹| S3["重派 + 记“可能空跑”告警"]
  P -->|awaiting + 未答问题| S4["保持 awaiting（不判失败）"]
  P -->|terminal| S5["什么都不做"]
  S1 --> W["写终态回执（唯一出口）"]
  S2 --> W
  S3 --> W
```

```ts
// 恢复路径只有一条：fold 到最后一个相位，再按相位表决定动作（§5.6 的表）
const state = await fold(runId);                 // 纯函数，从 entries 现算
switch (state.phase) {
	case "prepared":
	case "fenced":
		return resumeTask(runId);                // 安全重派
	case "launched": {
		const fp = await snapshot(state.workspace);
		return settleTerminal(runId, fp
			? { status: "failed", error: { code: "interrupted-after-launch" }, artifacts: fp.artifacts }
			: { status: "failed", error: { code: "interrupted" } });
	}
	case "awaiting":
		return stayAwaiting(runId, state.questionId);  // 不判失败
	default:
		return;                                  // terminal：什么都不做
	}
}
```

**结论**：崩溃后的行为由**相位**决定，不由"猜"决定。窗口内（≤200ms）的进度细节会丢，
但终态、相位、投递结果不丢——这三样才是"能不能正确恢复"的依据。

#### 5.13.4 场景：agent 提问 → Pi 重启 → 人回答

```mermaid
sequenceDiagram
  participant Ag as 外部 agent
  participant At as task
  participant St as 日志/Inbox
  participant H as 人（或 Pi）
  Ag->>At: 提问事件
  At->>St: 提问 entry + submission(placed)
  At->>St: 相位 → awaiting（非终态）
  Note over At,St: Pi 在这里重启
  H->>St: 回答（requestId 去重）
  St-->>At: 恢复后仍是 awaiting，等到回答
  At->>Ag: 注入回答（下一轮输入）
  At->>St: 相位 → launched
  Ag-->>At: 终态
  At->>St: terminal（回执）
```

```ts
// 提问/回答走**我们自己的 message ledger**（task 级 entries + document）。
// 不能用 pi-durable 的高层 Conversation.submit：那条路会启动 Pi 内部的 pi.generation
// （submissions.ts:188-205，且只有 pi.generation 能拥有 pi.live.run），对外部 CLI 不成立。
await rt.commit(async (tx, cur) => {
	await tx.appendEntry(QuestionEntry, rt.conversationId, {
		questionId, attemptId: cur.checkpoint.attemptId, text: ev.text,
		requestId: `q:${cur.checkpoint.attemptId}`,      // 去重键由我们维护
	});
	return { status: "running", checkpoint: { phase: "awaiting", attemptId: cur.checkpoint.attemptId, questionId } };
}, ctx);

// 回答：同一个 requestId 只接受一次；重复投递写成同一条 entry 的幂等 no-op
const accepted = await acceptAnswer({ questionId, answer, requestId: `a:${questionId}` });
if (!accepted) throw new Error("duplicate answer or question already expired");
```

**结论**：现状"awaiting 不写回执 + 对账不认 awaiting + 30 天被 prune"三件事叠加导致的"问题静默作废"
在结构上被拆掉：待答事实在 Inbox，task 停在 `waiting`，对账判据是"有未答 submission 就算在飞"。

#### 5.13.5 场景：steer 投出去，对方没消费

```mermaid
stateDiagram-v2
  [*] --> placed: deliver(requestId)
  placed --> queued: 对方在跑（带 expiresAt）
  placed --> sent: 空闲，立即投
  queued --> sent: 下一轮开始
  sent --> acked: 观测到消费
  sent --> retried: nextAttemptAt 到期（从日志算，不靠内存 timer）
  retried --> acked
  retried --> dropped: 超过上限
  queued --> dropped: expiresAt 过期
  acked --> [*]
  dropped --> [*]
  Note right of retried: 崩溃期间也不静默：<br/>重开后扫“sent 且已过期”生成 retried
```

```ts
// 六态是**我们自己的投递账本**（document + entries），不是 pi-durable 的 submission 状态。
// 上游真实状态只有 queued/placed/done/unanswered（types.ts:370-448），且高层 submit 会启动内部 generation。
const d = await beginDelivery({ runId, content: patch, requestId: `steer:${runId}:${seq}`, expiresAt: now + 10 * 60_000 });
await appendDelivery(rt, ctx, { deliveryId: d.id, state: "sent", nextAttemptAt: now + 30_000 });

// 到期检查从**日志**算，不靠内存 timer：重开后扫到过期记录即生成 retried
const resumed = await scanDeliveries({ state: "sent", dueBefore: now });
for (const x of resumed) await appendDelivery(rt, ctx, { deliveryId: x.id, state: "retried", attempt: x.attempt + 1 });

// 两档 ack：协议层「内容已进入对方输入」vs 观测层「随后看到对方消费」
await appendDelivery(rt, ctx, { deliveryId: d.id, state: "acked", ackKind: "protocol", deliveredAtTurn: turn });
```

**结论**：现状"静默丢弃无法事后证明"变成"四态可查、`dropped` 进回执"。
**需补契约**：exec / qoder 目前**没有 steering 通道**，所以对它们只能"排队到下一轮"（`queued`），
不能假装 `sent`——这条要在能力位里写死（`capabilities.steer=false` 时 `deliver` 只能 `queued`）。

#### 5.13.6 场景：首装、未登录、模型被服务端拒

```mermaid
sequenceDiagram
  participant Pi as Pi 主 agent
  participant Ad as adapter.probe
  participant St as 日志
  participant U as 用户
  Pi->>Ad: 探测（登录 / 模型目录 / SDK 可用）
  alt 探测失败
    Ad-->>Pi: {ok:false, reason}
    Pi->>St: settle(failed, refusalStage=preflight)  ← 拒绝也是终态
    St-->>U: 回执：原因 + 下一步（登录命令）
  else 探测通过
    Ad-->>Pi: {ok:true, capabilities}
    Pi->>St: 继续派发
  end
```

```ts
// 派发前先探测（能力位由 probe 填），探测失败也是终态，带 refusalStage
const probe = await adapter.probe(ctx);            // 未登录/无 PAT/模型目录拒绝 → false
if (!probe.ok) {
	await dispatchTask(input);
	await session.commit((tx) => settleTerminal(tx, {
		status: "failed",
		error: { code: "refusal", stage: "preflight", detail: probe.reason },  // ← 拒绝也是终态
	}), ctx);
	return;
}
```

**结论**：拒绝类派发第一次有了回执（现状 5 类拒绝里只有"空 brief"落盘）。
**仍是环境事实**：模型被服务端拒（I-011/I-014）我们改不了，只能"把它变成一条带 `refusalStage` 的终态"，
而不是"卡在 running 里让人猜"。

#### 5.13.7 通信组 9 个场景的推演结论（`sim-comms`）

| # | 场景 | 新架构下的结果 | 遗留问题 |
|---|---|---|---|
| 1 | 提问 → 回答 → 继续 | 提问/回答都是 entry，相位 `launched→awaiting→launched` | 回答已 commit、投递前崩溃：**恢复表没有"该重发"的规则** |
| 2 | 提问后重启 → 仍 awaiting | 不判 failed（对账判据：有未答 submission 即在飞） | **awaiting + 进程已死**没有重连路径（exec 的 resume 回不到同一等待循环）；`unanswered` 无超时 |
| 3 | steer 超限 / 不消费 | `dropped` 进回执 | **重试定时器若在内存里，崩溃期间就是静默窗口**；`queued` 无 TTL；8 条/4 轮上限在新架构没有位置 |
| 4 | 降级到 exec 后 steer | 能力位为 false 时只能 `queued` | **运行中能力位变化不落 entry** → 用户看到 sent，实际只能排下轮 |
| 5 | discuss 两方 → 裁决 | 立场/失败方可追溯（`2ae296cc` 有真实先例） | **"存活方不足"的分支与裁决 entry 类型未定义** |
| 6 | 跨端中继（FE 问、BE 答） | 两跳各自有 deliver 状态机 | **中继不是原语也不是组合**，全靠主 agent 现场编排；第二跳没有归因链 |
| 7 | handoff | 指针进 brief 可证 | **方案里没有 handoff 小节**（只有术语表与业界基线各一处） |
| 8 | cancel 三时机 | `abortRequested` → 终态，intent 落盘 | 相位图缺 `placed→dropped` 边；cancel 边不全 |
| 9 | 完成唤醒 Pi | `followUp` 送达即 Pi 已读 | **"终态已 commit 但唤醒未发出"的补发逻辑未写** |

**架构层无法消除的一条**：`acked` 只能定义为"内容已进入对方下一次输入"，
**不能**证明"对方读懂并采纳"。exec/qoder 尤其如此（只能证明文本进了下一轮 argv）。
所以回执里要写 `deliveredAtTurn`，把"送到第几轮"写清楚，而不是暗示"它照做了"。

#### 5.13.8 推演暴露的缺口与补法（`sim-comms` 部分，已并入方案）

| # | 缺口 | 补法（契约） | 落在 |
|---|---|---|---|
| G1 | 重试定时器靠内存 → 崩溃期间静默 | delivery entry 带 `nextAttemptAt`；重开后扫"未终结且已过期"的记录生成 `retried`。**定时器是日志的函数，不是内存对象** | §5.8 |
| G2 | `queued` 无 TTL | 带 `expiresAt`（默认 4 轮或 10 分钟）；过期 → `dropped(reason:"queued-expired")` 并进回执 | §5.8 |
| G3 | `unanswered` 无超时/接手 | 带 `remindAt`；过期写 `question.expired` entry，回执标"待答已过期"，**仍不判 failed**（与 awaiting 非终态一致） | §5.8 |
| G4 | awaiting + 进程已死 | 恢复表加一行：保持 awaiting；回答后若 `capabilities.resume=false`，**新建 attempt**（新 id）并把回答作为首轮输入，回执记 `resumedAs:"new-attempt"` | §5.6 |
| G5 | steer 8 条/4 轮上限没位置 | 作为 `deliver` 的拒绝路径：`refusalStage:"steer-limit"`，写 entry + 回执 | §5.8 / §6.4 |
| G6 | 运行中能力位变化不留痕 | 新增 `capability.changed{before,after,reason}` entry；回执带 `effectiveCapabilities` | §5.11 |
| G7 | "存活方不足"分支未定义 | 三档：`≥2 存活`→第二轮；`1 存活`→直接进裁决并标 `degraded`；`0`→自愈重派一次，仍失败则终态 `failed(no-participant)` | §5.4 |
| G8 | 裁决 entry 未定义 | `decision.recorded{decision,rationale[],disagreements[],flipConditions[]}`；未落盘 = 讨论未结束（task 仍 `waiting`） | §5.4 |
| G9 | 跨端中继不是组合 | 升为组合动作 `relay`（不新增原语）：`ask(FE) → task(BE) → deliver(FE)`，两跳用 `relayId` 串起来 | §5.4 |
| G10 | handoff 无设计小节 | 升为 entry：`handoff.created{claim,evidence[],doNot[],confidence}`；文件只是产物 | §5.4 |
| G11 | 唤醒补发未写 | 终态 commit 后单独记 `notify.pending`；重开时补发，发出后记 `notify.sent` | §5.11 |
| G12 | **两套投递词汇**（Inbox 四态 vs §5.8 六态） | 定死一份：`placed/queued/sent/acked/retried/dropped` 为唯一词汇；Inbox 的 `done` 映射为 `acked`，`unanswered` 映射为"未终结 + 待回答" | §5.8 |

---

#### 5.13.9 派发/并发组 10 个场景（`sim-dispatch`）

| # | 场景 | 新架构下 | 遗留 |
|---|---|---|---|
| 1 | 单任务三传输成功 | 同一 `spawn` 原语 + 能力位；终态唯一 terminal task | 能力位要逐传输 probe 填，B1 前是空白 |
| 2 | 两个写任务并行 | `isolation=worktree-per-run` 显式落进 task 输入；`merge` 是原语 + 审计 entry | 冲突解决没有原语，交主 agent/人裁决 |
| 3 | DAG 全写任务 | `waiting{on:[父id]}` 天然表达依赖；崩溃后从 waiting 续 | 跨节点基线漂移要统一用 `snapshot` 口径 |
| 4 | chain（A 结论喂 B） | B 只拿指针；A 在 `awaiting` 时 B 保持 waiting，不判失败 | A 用散文报告时，B 能否消费取决于产物可读性 |
| 5 | detach（owner 退出） | 记录连续：重开后 fold 续、终态可判定 | **执行不连续**：现状 detach 是 in-process promise（`detach-job.ts:104`），owner 死则编排死。见 G23 |
| 6 | 两个 Pi 写同一 repo | `lockKey` 位给了，但**没有跨进程协商协议** | 见 G13：必须补"两实例怎么合出一个全局隔离决定" |
| 7 | 租约槽满/排队 | 排队是 `pending` 相位，`fold()` 能显示"还要等多久" | 2 slot 固定上限是否可配 = 产品裁决；租约默认关闭需明确 |
| 8 | `kill -9` 落在五相位 | 按 §5.6 的相位表逐条有恢复动作 | `admitted` 窄窗口（spawn 与"已 spawn"之间）无法消除，只能告警 |
| 9 | flush 窗口内崩溃 | 丢 ≤1 个窗口的进度细节，终态/相位/投递结果不丢 | sidecar 偏移与 entry 的对应关系要定义（G17） |
| 10 | worktree 残留 / creates 命中 | 残留检测进 `snapshot`，命中旧文件是"已存在"而非"残留" | 需要一条"旧进程仍在写盘"的判据——fencing 能判出，不能阻止 |

**场景 6 展开：两个 Pi 实例各派 1 个写任务（新架构必须回答的跨进程问题）**

```mermaid
sequenceDiagram
  participant A as Pi 实例 A
  participant B as Pi 实例 B
  participant L as 租约目录
  participant G as git / cwd
  A->>L: acquire(slot) —— scope=hash(host,repo,quotaGroup)
  B->>L: acquire(slot) —— 两个 slot 都还空着
  Note over A,B: 各自 writers=1 ⇒ 各自算出“不需要 worktree”<br/>两边都不知道对方要写同一个 cwd
  A->>G: 直写
  B->>G: 直写（互踩）
  Note over A,G: 修法：decideConcurrency 读“同 repo+cwd 的活 lease + 写锁”，<br/>把 isolation 升级为 worktree-per-run 或串行
```

**场景 3 展开：DAG 里全是写任务（现状禁止，本方案允许）**

```mermaid
flowchart LR
  T1["task A<br/>pending"] -->|terminal| T2["task B<br/>waiting{on:A}"]
  T1 -->|terminal| T3["task C<br/>waiting{on:A}"]
  T2 -->|terminal| T4["task D<br/>waiting{on:B,C}"]
  T2 -.->|"各自 worktree"| W2["worktree B"]
  T3 -.-> W3["worktree C"]
  W2 --> M["merge 原语（串行，queue-lock）"]
  W3 --> M
```

#### 5.13.10 环境/能力组 10 个场景（`sim-env`）

| # | 场景 | 新架构可程序化的部分 | 仍是环境事实 |
|---|---|---|---|
| 1 | 首装未登录 | refusal 终态 + 0 spawn + 能力留痕 | 登录与模型权限不能由配置推断 |
| 2 | 额度耗尽 | 原始分类、不重试、冷却持久化 | 余额/reset 查询能力因厂商而异 |
| 3 | 模型被服务端拒（I-011/014） | 传输级分类 + **实际模型写进回执** | bin/缓存/网络/账号目录 |
| 4 | 浏览器 E2E | 授权事件 + 动作/证据对账 | 登录态与平台行为；没有执行代理就只能审计 |
| 5 | 部署/数据清理 | scoped 授权 + 结果绑定 | 上游权限、删除 API、发布延迟 |
| 6 | 跨仓验证 | 每 root 证据 + 聚合对账 + 越界拒绝 | 工具链/分支/凭据；**没有全局原子性** |
| 7 | 合并门 | verify/drift/protected 三门 + 冲突保留 | git 冲突与 verify 自身可信度 |
| 8 | Windows / 非 git / 掉电 | 能力位拒绝 + durability 口径明示 | OS/FS/Git 能力；**跨平台承诺目前无证据** |
| 9 | 长报告/预算 | 指针 + sha + 回执与日志有界 | 模型限额、磁盘满；brief 可达性（G17） |
| 10 | 质量闸假绿 | 四闸（对账/跨传输/故障注入/原始分类） | 测试环境抖动 |

**场景 10 展开：我们自己的质量闸有一条 fail-open 路径**

```mermaid
flowchart TD
  R["跑测试 → 收集输出"] --> P{"找到用例汇总行？"}
  P -->|否| E2["exit 2（已实现）"]
  P -->|是| F{"解析到失败用例名？"}
  F -->|是| CMP["比对 baseline → 新增失败 exit 1"]
  F -->|**否**| N{"进程退出码 / signal 正常？"}
  N -->|正常| OK["exit 0"]
  N -->|**非零 / 被 signal**| BUG["❌ 仍 exit 0 —— 假绿灯（verify-by-name.mjs:43-51 不检查 run.status）"]
```

**结论**：B4 除四道新闸外，必须加一条"**验证器自验**"：无汇总 → exit 2；非零或 signal 且解析不到失败名 → exit 2；
汇总失败数与解析数不一致 → exit 2。

#### 5.13.11 推演挖出的缺口与补法（总表，全部并入本方案）

| # | 缺口 | 补法（契约） | 落在 | 来源 |
|---|---|---|---|---|
| G1 | 重试定时器靠内存 → 崩溃期间静默 | delivery entry 带 `nextAttemptAt`；重开后扫"未终结且已过期"生成 `retried`。**定时器是日志的函数** | §5.8 | comms |
| G2 | `queued` 无 TTL | 带 `expiresAt`（默认 4 轮或 10 分钟）→ 过期 `dropped(queued-expired)` | §5.8 | comms |
| G3 | `unanswered` 无超时 | 带 `remindAt` → 写 `question.expired`，回执标"待答已过期"，仍不判 failed | §5.8 | comms |
| G4 | awaiting + 进程已死 | 恢复表加一行；回答后若 `resume=false` 则**新建 attempt**并把回答作为首轮输入，回执记 `resumedAs` | §5.6 | comms |
| G5 | steer 8 条/4 轮上限没位置 | `deliver` 的拒绝路径：`refusalStage:"steer-limit"` | §5.8 | comms |
| G6 | 运行中能力位变化不留痕 | `capability.changed{before,after,reason}` entry + 回执 `effectiveCapabilities` | §5.11 | comms |
| G7 | discuss"存活方不足"无分支 | 三档：≥2 → 第二轮；1 → 直接裁决标 `degraded`；0 → 重派一次，仍 0 则 `failed(no-participant)` | §5.4 | comms |
| G8 | 裁决 entry 未定义 | `decision.recorded{decision,rationale[],disagreements[],flipConditions[]}`；未落盘＝讨论未结束 | §5.4 | comms |
| G9 | 跨端中继不是组合 | 升为组合动作 `relay`：`ask(FE) → task(BE) → deliver(FE)`，两跳用 `relayId` 串联 | §5.4 | comms |
| G10 | handoff 无设计小节 | 升为 entry：`handoff.created{claim,evidence[],doNot[],confidence}`；文件只是产物 | §5.4 | comms |
| G11 | 唤醒补发未写 | 终态后单独记 `notify.pending`，重开补发，发出后记 `notify.sent` | §5.11 | comms |
| G12 | 两套投递词汇 | 定死 `placed/queued/sent/acked/retried/dropped` 一套；Inbox `done`→`acked` | §5.8 | comms |
| **G13** | 两个 Pi 实例各派 1 写任务 → 各自 writers=1 → 同 cwd 无锁互写 | `decideConcurrency` 必须读"同 repo+cwd 的活 lease + 写锁"，把 isolation 升级为 worktree 或串行；**跨进程协商协议**写进 §5.5 | §5.5 | dispatch |
| **G14** | 日志即真相 vs 保留期/清理（I-009："历史变少"） | 必须定保留契约：`entries` 的保留期、归档（压缩为 snapshot entry）、"终态摘要永久保留"三档；**prune 不能删唯一真相** | §5.10 | bugmap |
| **G15** | 实际用的模型/二进制版本不进回执（I-012/016 静默回退） | 终态记录必须带 `actual:{binVersion,model,effort}`；与实际不一致时回执标 `modelFallback` | §5.11 | bugmap |
| **G16** | 质量闸 fail-open | 无汇总 / 非零或 signal 且解析不到失败名 / 数量不符 → 一律 exit 2；baseline 条目带 reason+owner+expires | §5.11 | env |
| **G17** | sidecar 偏移与 entry 的对应未定义；brief 可达性 | entry 记 `{sidecar,offset,length}`；brief 必须落在目标 agent 实际可读的 root/挂载内（或 stdin 递送） | §5.2 / §5.10 | dispatch / env |
| **G18** | 产物"完成协议"缺失 | 产物登记 `{bytes,sha256,complete}`；只对已截断文件重算 sha 不能算"完成" | §5.2 | env |
| **G19** | 磁盘容量/保留上限 | 与 G14 同一契约；写侧要有"容量不足 → 拒绝派发（refusal）"而不是写到一半 | §5.10 | env |
| **G20** | 混淆"授权事件"与"权限硬边界" | 回执与文档必须区分：`authorized`（记录谁批准）≠ `enforced`（程序能否真的挡住） | §6.1 | env |
| **G21** | 合并原子性 | 同仓 drift-check + apply 锁；apply 前后崩溃要幂等恢复（现有 `queue-lock` 扩到这个范围） | §5.4 merge | env |
| **G22** | 跨平台承诺无证据 | Windows / 非 git 写任务 / 掉电语义分别要有真机证据，否则 README 不许写"支持" | §8 | env |
| **G23** | detach 的**执行连续性**≠记录连续性 | 现状 detach 是 in-process promise（`detach-job.ts:104`）。日志只保证"记录不丢、终态可判"；要"owner 死后任务继续跑"必须引入**独立 supervisor 进程**。本次**不作为目标**，在 README 与回执里写明边界；supervisor 列为 B5 候选 | §6.1 / §8 | dispatch |
| **G24** | 能力位只给位不给驱动（浏览器/部署 14 条几乎没有改善） | 必须先裁决：`browser/deploy/db` 是否**必须经过编排代理**。若否，把"程序防越界"降级为"只审计"，不能两套口径并存 | §6.1 | bugmap |

---

## 6 自由度契约与裁决

### 5.14 存储层故障与一致性（评审新增；原方案把故障域从 per-run 收敛成了 per-storage）

一份日志即真相的代价：**故障域从"一个 run 目录坏了"变成"存储开不了 = 全部 run 停摆"**。
下表是必须写进方案的默认行为（评审指出原方案五种故障一种都没写）。

| 故障 | 现象 | 是否可用 | 允许重派吗 | 谁告警 |
|---|---|---|---|---|
| **open 失败**（sidecar 缺失 / 必需 confirmed 数据缺失） | `Harness.open` 抛错 | **只读降级**：能列出历史，不接新派发 | **禁止**（无法判定跑到哪一步） | 启动时一条醒目告警 + `PI_STORAGE_READONLY=1` 提示 |
| **poison**（append 不确定失败，如 ENOSPC 中途） | 后端整体不可用，必须重开（`storage.ts:91`） | 只读降级 | **禁止** | 同上；并记录"污染前最后一条 entry" |
| **ENOSPC（磁盘满）** | 写失败 → 若积压则 poison | 丢弃进度、保里程碑 → 拒绝新派发（`refusalStage:"disk-full"`） | 当前 run 禁止自动重派 | 容量阈值告警（见 §8 度量） |
| **sidecar 被外部删除** | open 失败 | 只读降级 | 禁止 | 明确提示"缺 `doc-*/task-*.jsonl`，请从备份恢复" |
| **存储目录整体被删** | 等同首装（空存储） | 可写 | **禁止自动重派**（可能重复执行已跑完的活） | 提示"历史整体缺失，疑似目录被删" |

**硬规矩（写进不变量）**：
1. **存储不可开时不许"假装首装"**——必须进只读模式并告警；"空存储"与"历史被删"要能区分（首装没有 `main.jsonl`，被删通常留下目录）。
2. **日志不完整时一律禁止重派**，落 `settled(failed, log-incomplete)`。理由：恢复动作完全由 fold 出的相位决定，
   phase 一旦被"猜错"，代价是把已执行的活再跑一遍（重复改代码 + 重复花钱）。

#### 5.14.1 日志必须带 `seq` 与缺口检测（现在没有，是危险源）

| 事实 | 后果 |
|---|---|
| 上游 entry **无 seq**（`session-manager.ts:55-60`） | 重排/重复/缺失**都不可检出**，fold 会给出"看起来合理"的相位 |
| 现网已经在产生重复行 | 实测 `~/.pi/agent/codex-runs/mxbymoq-dm-qa-excel-79cb87b8/events.jsonl:1-5` 同一行 `session.started` 连写 5 次 |
| 掉电可能让"已 ack 的尾部 commit"消失（`spec.md:4940-4942`，`fsync:false`） | 终态可能消失 ⇒ 恢复看到 `launched` ⇒ 若允许重派就会重复执行 |

**补法**：我们的 entry 信封加 `{seq, prevSeq}`（由我们自己维护，不改上游）；
读侧做三项校验——**单调递增、无缺口、无重复**；任一失败 → `log-incomplete` → 只读 + 禁止重派。

#### 5.14.2 写放大重算（按评审给的算式，含实测校准）

| 项 | 数字 | 说明 |
|---|---|---|
| entry 大小实测 | **70–130B** | 实测归一化 entry；原方案的 256B 偏保守 |
| marker | ~128B/commit | 一次 commit 一个 main marker |
| 单 agent（100 ev/s，200ms 窗口） | 100×130 + 5×128 ≈ **13.6KB/s** | 比原估算的 26KB/s 低一半 |
| 3 agent | ≈ **41KB/s** | |
| 8 小时工作日 | ≈ **1.2GB/天** | 24h 连续才是 3.5GB/天 |
| 7 天保留 | ≈ **8.4GB**（8h 模型） | 需配合 §5.14.3 的保留机制 |

**但主导项不是 entry，是 sidecar**（原方案没给预算）。二义必须裁决：
> **裁决：sidecar 只存"我们自己的里程碑快照与原始流的指针"，不复制外部 agent 的原始输出。**
> 我们记 `{source: "codex", path, offset, length}`，回放时回读第三方文件。
> 代价：可回放性依赖第三方保留期（与 §6.8.3 的"会话只存指针"同一类风险），**必须在回执里写"原件在对方目录"**。

#### 5.14.3 G14 拆成两条（否则保留期在所选后端上无法落地）

| 编号 | 契约 | 机制 |
|---|---|---|
| **G14a 保留期** | 终态摘要**永久**；进度 entries 保留 N 天（默认 7，可配） | **按天轮换 storage root**（`runs/<date>/main.jsonl`）；过期 root 只读归档、可整体删 |
| **G14b 主日志不可压缩** | 上游 `main.jsonl` 不压缩（`spec.md:4963-4964`） | 所以保留期只能靠**换 root**，不能靠原地压缩；同时终态摘要单独写一份 `archive/terminal.jsonl`（不受 root 轮换影响） |

**顺序问题（评审指出）**：写放大从 B1 就开始（B1 的压测门就是 3×100 ev/s），而保留期原来排在 B3。
→ **把 G14a 提前到 B1**，B1 验收加"连续写 1 小时后磁盘增量 ≤ 预算"。

#### 5.14.4 长跑退化清单（8 小时 / 200 次派发后）

| 结构 | 退化方式 | 补法 |
|---|---|---|
| 心跳（改成 document 后） | 每次心跳 = 一条 delta，无 base 节奏 ⇒ delta 链单调变长，footer 每次读 base + 全 tail | 定 base 节奏（如每 5 分钟或被读 20 次写一次 base） |
| `main.jsonl` | 不压缩；冷启动 `inspect()` 线性扫 | 与 G14a 的按天轮换一起解决；启动只扫当天 + 归档索引 |
| resume 索引 | "扫日志 + 索引"但谁建/何时失效/崩溃后怎么重建未定义 | 索引是可重建 cache：`{重建命令, 失效条件}` 写进契约 |
| lease 槽 | 固定 2 槽（`leases.ts:136`）+ `release()` 在 child 活着时直接 return（`:196`）⇒ 挂住的外部 agent 或永不终态的 awaiting 无限占槽 | ① awaiting **让位**：释放槽、保留 task 状态；② 运维级 `force-release`；③ 槽数可配（G13 已要求） |
| `.prepare-*` 目录 | mkdir 与 rename 之间被 kill -9 ⇒ 残留且无 GC | 启动时清理超时 `.prepare-*`（幂等） |
| 模块级无界缓存 | `appServerProbe: Map`（`transport.ts:70-85`）**五批内容里一次都没出现** | 补进 B1：换有上限 LRU + 一条"不会无限长"用例 |
| 非终态 task | awaiting + expired 都不判 failed ⇒ 只增不减 | 度量里加"非终态数量/最老 awaiting 年龄"，超阈值告警 |

---

### 5.15 多 Pi 会话：互不影响 + 重启可续（P3 定案）

**用户口径（原文）**：不做独立 supervisor；但**有多个 Pi 会话时，关掉其中一个不能影响其他 Pi 的任务**；
只处理被关掉那个会话自己的会话与外部 agent 任务；**重启后可以继续工作，而不是从头开始**。

#### 5.15.1 现状是坏的（三处，都有代码证据）

| 问题 | 证据 | 后果 |
|---|---|---|
| 启动对账会扫**所有** run | `store/reconcile-runs.ts:80,142`（`reconcileQuietly()` 在会话启动时跑） | 会话 B 启动时可能把会话 A 正在跑的 run 判成未结账 |
| 清理**不看 owner** | `store/runs.ts:236-242`：只有 `sharedLeases===true` 或 `meta.leaseId` 才保留活跃 run，否则按 mtime/KEEP_RUNS 直接删 | A 的 run 目录可能被 B 删掉（连带未回答的提问、未合并的补丁） |
| worktree 回收**不看 owner** | `core/worktree-reap.ts` 全文无 owner 判断 | 可能删掉别的会话正在用的 worktree |

#### 5.15.2 契约：会话级所有权（owner 过滤是硬规则）

```
OwnerScope = { hostname, ownerPid, ownerStart, sessionId }
```

| 资源 | 谁可写 | 跨会话 |
|---|---|---|
| run / task 相位 / 终态 | 只有 `ownerSessionId === 自己` | **只读** |
| worktree 回收、`.prepare-*` 清理、daemon 回收 | 只有自己创建的 | 只读 |
| prune（过期清理） | 只删自己的；别人的过期 run 由**它自己的会话**下次启动时删 | 不删 |
| 对账 reconcile | 只对账自己的 run | 不碰 |

**退出时只做三件事**（都限定 owner）：① 自己的 run 能结算的结算；② 不能结算的标 `orphaned(owner-exited)` 并**保留产物**；
③ 不 kill 任何不属于本次会话的进程组（现有 `sys.ts` 的 pgid 指纹校验继续用）。

**判据（可测）**：两个 Pi 会话 A/B，A 派任务 → 关掉 B → A 的任务不受影响；A 自己关闭 → 只有 A 的 run 被标 orphaned，B 的照旧。

#### 5.15.3 重启后"继续工作"到底继续什么

不能说"重启后一切从头开始"，也不能承诺"进程死了还继续跑"。**分三档，按证据自动选**：

| 重启时的状态 | 动作 | 用户看到 |
|---|---|---|
| 子进程**还活着**（detach，pid + 启动指纹匹配） | **接管（attach）**：继续读它的输出，不再重派 | 任务继续跑，进度继续涨；代价：接管后**不能再插话**（原管道已断） |
| 子进程已死，相位 `launched` 且有足迹 | `settled(failed, interrupted-after-launch)`，**产物保留** | "中断在第 N 步，产物在 X"，一条命令重派 |
| 子进程已死，相位 `prepared/fenced` | 直接重派（副作用未发生） | 无感续跑 |
| 相位 `awaiting`（问题未答） | 保持 awaiting | "等你回答第 3 个问题" |

**要做 attach，必须先改一处**：detach 任务的子进程输出目前走**管道**（owner 死即断），
改为**落文件**（`runs/<id>/agent-stream.jsonl`）+ 记 `{pid, startFingerprint, offset}`。
这样重启后能"接着读"，否则只能重派。这也是"不做 supervisor 也能执行连续"的唯一办法。

```mermaid
sequenceDiagram
  participant A as Pi 会话 A
  participant B as Pi 会话 B
  participant S as 存储(带 owner)
  participant G as 外部 agent 进程
  A->>S: 派发（owner=A）
  B->>S: 启动对账 —— 只看 owner=B 的 run
  Note over A,B: 关掉 B
  B-->>S: 只结算自己的；A 的 run 只读
  A->>A: 重启（新会话 A'）
  alt 子进程仍活（pid+指纹匹配）
    A->>G: attach：接着读 agent-stream.jsonl
    Note over A,G: 执行连续，但不能再插话
  else 子进程已死 + 相位 launched
    A->>S: settled(failed, interrupted-after-launch)，保留产物
  else 相位 prepared/fenced
    A->>S: 直接重派（无副作用）
  end
```

#### 5.15.4 代价

| 项 | 代价 |
|---|---|
| 输出落文件 | 每个 run 多一个文件（受 P2 的 7 天保留约束） |
| attach 后不能插话 | 明确写进回执：`steering: "unavailable-after-adopt"` |
| owner 过滤 | 每次清理多读一个 `meta.owner*` 字段（微秒级） |

---

### 6.1 什么交给 agent，什么由程序守

| 事项 | 交给谁 | 为什么 |
|---|---|---|
| 用什么工具、开多少、怎么组合 | **agent 自己** | 它自带 harness 比我们仿造得好；我们只记录事实 |
| 用哪些 MCP / skills | **agent 自己**（我们只做冲突检测与审计） | 现状已部分保留（`mount.ts`） |
| 会话怎么走、要不要 resume/fork | **agent 自己**（用它的原生 resume） | 我们只记指针（详见 §6.8.3） |
| 报告写成什么样 | **agent 自己**（散文也行） | 结构化只是加分项（§6.4） |
| **审批 / 沙箱升级** | **agent 提请求，策略引擎裁决** | 现状是硬拒（`-32601`），必须改成双向消息——详见 §6.8.1 |
| **一次派发干几轮** | **agent 自己**（多轮） | 现状是 turn 完就卸载 thread，详见 §6.8.2 |
| 进程/连接生命周期 | **程序** | 泄漏 3.7GB（I-005）、孤儿进程 |
| 投递是否送达 | **程序**（ack/retry/dropped 全留痕） | 模型无法自证收到 |
| 崩溃后到哪一步 | **程序**（日志 + 三明治） | 模型没有持久记忆 |
| 终态是什么 | **程序**（terminal task） | 唯一可信 |
| 是否越界（读仓外/写保护区/点浏览器） | **程序**（能力位 + 授权 + 审计） | 散文不是安全边界 |

**一句话**：**判断与创作归模型，记录与收口归程序。**

### 6.2 真相层：**C 混合**（语义用原语、外部进程适配与产物布局自己写、**storage 不自写**）

先纠正一处**我之前的错误结论**：我曾写"引 pi-durable 不增加传递依赖"，那是拿**本地 monorepo 的 1.1.0**
与 `coding-agent` 的依赖集比出来的，不成立。npm 上的实际差异：

| 版本 | 依赖 | 备注 |
|---|---|---|
| `1.1.0` | `chord ^1.1`、`pi-ai ^1.1`、`diff`、`typebox` | **与评审核过的本地源码同版本**；有 `./storage/jsonl/node` 入口 |
| `1.10.0` | 上述 + `photon`、**`pi-images`、`pi-schema`、`pi-codemode`、`pi-telemetry`** | 多 4 个重包 |

**结论：钉死 `1.1.0`（精确版本，不加 `^`）**。代价诚实写清：实际新增 `chord`、`pi-ai`、`diff` 三个包
（`typebox` 已是 devDependency），**不是"零新增"**。

| 面 | 归谁 | 具体 |
|---|---|---|
| `entry` / `task` / `submission` / `document` / terminal 回执 | **用原语**（import，不照 spec 重写） | 重写会与实现漂移 |
| 外部进程适配（spawn/watch/deliver/cancel/snapshot） | **我们写** | 原语只认模型轮次，不认外部 CLI |
| 产物布局（正文/补丁/验证输出/原始流 sidecar） | **我们写** | 只记"路径 + sha256 + 偏移"，不进事务 |
| storage 后端（marker 发布、坏尾恢复、sidecar 回收） | **用原语的 JSONL backend** | 自写等于重写 `spec.md:4914-4960`，且无第二使用方验证 |

**风险控制**：① `orchestration/port.ts` 端口隔离（它 breaking 只改一个文件）；② 版本钉死 + CI 跟版探测；
③ 只用记录面（`generation/compaction/tool rounds` 不用）。

**翻转条件**（任一成立就退回自写 storage）：后端不能指定落盘目录或不能与产物共存；跟版探测 breaking 且端口
吸收不了；压测 commit p99 持续超窗口。

### 6.3 提交粒度：里程碑立刻 commit + 进度窗口批量 + 原始流 sidecar

| 类别 | 粒度 | 例子 |
|---|---|---|
| 里程碑（决定能否正确恢复） | **立刻 commit，永不批量** | task 相位、提问/回答、终态、投递 ack/dropped、合并 |
| 进度细节 | 窗口批量（**200ms 或 32 条**） | 工具调用、消息增量、用量更新 |
| 原始上游字节 | sidecar 文件，不进事务 | 日志按"路径 + 偏移"记进 entry，可回放 |

**三条必须一起实现的细则**（缺一条"最多丢一个窗口"就不成立）：

1. **终态/取消/关闭/异常路径强制 flush** —— 否则丢的是尾部事实（工具结果、用量）。
2. **缓冲不得对外展示** —— footer/看板只渲染"已提交"投影；代价写清：**最坏落后 ≈ 700ms**，不假装实时。
3. **`fsync: false` 的口径** —— 保证**进程崩溃**一致，不保证掉电；README 与回执里要写明。

**容量预算**（100 条/秒、entry ≈256B、marker ≈128B）：200ms ≈ 20 条/批、约 5.1KiB、每秒 5 次 commit ≈ **26KB/s/agent**；
突发到 32 条提前提交。**待压测校准**，验收见 §7 B1。

**不变量在这里降低了一格（必须写明）**：从"所有可见进度必然持久" → **"所有可见相位必然持久；进度细节允许
一个窗口延迟，且必须能从 sidecar 补齐"**。

#### 投递语义必须明说（评审要求）

| 声明 | 取值 | 含义 |
|---|---|---|
| 投递保证 | **at-least-once** | 可能重复投递，不会静默丢失 |
| 去重 | **`requestId` 幂等** | 消费侧按 `requestId` 去重 ⇒ 效果上 effectively-once |
| `acked` 分两档 | `acked(protocol)`：内容已进入对方下一次输入；`acked(observed)`：随后观测到对方消费 | 前者我们**能证**，后者只能**推断** |
| `dropped` | 显式终止点（DLQ 语义） | 必须进回执，附原因与最后尝试时间 |
| 掉电口径 | `fsync:false` 只保证**进程崩溃**一致 | **不保证掉电**；README 与回执都要写 |

### 6.4 自由度边界：结构化报告从"硬门槛"降为"加分项"

| 改动 | 现状 | 改成 | 依据 |
|---|---|---|---|
| 报告格式 | JSON 不符就返工（≤3 次），repair 轮强制只读 | **散文也接受**；有结构化更好 | 返工改工作区（I-007）、烧额度（I-003） |
| 验收 | 看回执字段 | 看**产物 + 足迹**（git diff / sha / 验证输出） | 产物不会说谎 |
| 审批 | 一刀切替决 | 声明式策略 + 审计事件 | 无审批面时工具全拒是实测；但要留"当时什么策略" |
| 传输能力差异 | 缺能力 → 回退 exec | 声明能力位，由组合动作决定要不要换 | 回退等于换 harness，行为不一致 |

### 6.5 V5 遗留裁决的去向

| # | 裁决 | 状态 |
|---|---|---|
| R1 | 终态真源形态（V5：多文件单写点） | **被取代**：terminal task + `fold()` |
| R2 | durability（V5：不重放） | **强化而非推翻**：effect sandwich 就是"可续编排 + 不可重放单元"的原语实现 |
| R3 | 传输：接线 `adapters/*`、删 if/else | **保留**，且更彻底：差异进"能力位 + 失败分类" |
| R4 | worker 协作：不做直连，上"共享板" | **保留为待办**：`document` 天然就是共享板，建议 B3 后接上 |
| R5 | A2A/MCP：借语义不上 wire | **保留**：借的是"非终态 input-required"与 OTel span 命名 |

### 6.6 讨论输入

| run | 议题 | 结果 | 存活方 | 失败方与原因 |
|---|---|---|---|---|
| `2ae296cc` | 提交粒度 | **B（窗口批量）** | qoder-fe | qoder-agent：未输出带 `claim` 的立场 JSON（I-055） |
| `74f514ba` | 真相层依赖形态 | **C 混合**（一致同意，但理解不同） | qoder-be / qoder-agent | 无 |

`74f514ba` 的分歧与裁定：qoder-be 主张"storage 自己写以便保留目录布局"（用"指定目录 + 产物并存"满足即可，
不必重写协议）；qoder-agent 把 C 理解为"照 spec 自写语义层"并指出漂移风险（因此语义必须 import）。
两人的风险各自被吸收，最终口径即 §6.2。

### 6.7 产品四问（AGENTS.md 硬要求）

| 问题 | 答案 |
|---|---|
| **服务谁** | 所有把 Pi 当主控台、把外部 CLI 当执行手的人。不引入"某台机器才成立"的事实 |
| **默认值对没配置的人是否安全** | 安全：不改选路默认值；日志/派生是内部实现；结构化报告只是加分项 |
| **代价谁承担** | 常规单次派发多一次 commit（几百字节）+ 200ms 窗口批量写（≈26KB/s/agent）；**不用就不写** |
| **换台机器还成立吗** | 无服务端/DB/外网；后端是文件；Windows 走 Node 等价文件操作；缺 CLI 时能力位为 false，组合会跳过而非崩 |

---

### 6.8 能不能真发挥外部 agent 的 harness？逐项自评（含三处必须补的放开）

先给结论：**现在这一版只能发挥一半。**方案里"放开"的部分是真的（报告格式、仿造工具、工具/MCP），
但**最核心的三处仍是压着的**，而且其中两处是硬拒、不是折中。

| harness 能力 | 我们的现状（证据） | 方案原本写到的 | 判定 |
|---|---|---|---|
| 交付形态（自由文本 / 它自己的模板） | 强制 10 字段 JSON schema + `submit_report` 唯一通道（`core/report.ts:29-50`、`run/brief.ts:224`） | 降为加分项（§6.4） | ✅ **真放开** |
| 提问 / 澄清 | 我们**仿造**了 `pi_message` MCP 工具（`bridge/report-mcp.ts:79-104`） | 换成 Submission/Inbox（G10 前身） | ✅ **真放开**（且更强：`requestId` 去重） |
| 工具 / MCP | 默认合并保留；`PI_MULTI_AGENT_STRICT_MCP=1` 才屏蔽 | 归它（§6.1） | ✅ 放开 |
| resume / fork | 用它原生 RPC，但只当 token 存 | task 长驻 + 指针 | 🟡 **半**：没接它自己的 `session_index.jsonl` / `sessions/` |
| 扩展生态（hooks / plugins / skills / rules / memories） | 隔离 `CODEX_HOME`，部分覆盖 `config.toml` | 一句话"归它" | 🟡 **半**：介于"没覆盖"和"没接管"之间，**从未验证真实生效** |
| **审批与沙箱升级** | `approvalPolicy:"never"`（`app-server.ts:355`）；任何服务端请求一律回 `-32601 Unsupported server request`（`app-server.ts:177-180` 注释自认"no Pi approval handler"）；exec 侧 `-a never`（`argv.ts:49`） | §6.4 只说"声明式策略 + 审计事件" | ❌ **没放开（硬拒）** |
| **多轮连续作业** | 一次派发只开一个 turn，`turn/completed` 后立刻 `thread/unsubscribe`（`app-server.ts:351,415,378`；注释说"codex 对同 thread 只允许一个 ad-store writer"） | 未涉及 | ❌ **没放开**：agent 不能自己连续干几轮 |
| 它自己的会话事实 | 自建 `codex-runs/` + `threads` 注册表 | 指针 | 🟡 半：我们维护了"第二份会话目录" |

它自己的 harness 资产在本机是实打实存在的：`~/.codex/` 下有 `hooks.json`、`plugins/`、`skills/`、`rules/`、
`session_index.jsonl`、`sessions/`、`thread-writer-locks/`、`memories_*.sqlite`，`config.toml` 里有 **15 处
`approval_mode`**（逐工具审批）。也就是说：**它的 harness 比我们现在放开的丰富得多。**

#### 6.8.1 放开一：审批不再是"一律拒绝"，而是双向消息

```mermaid
flowchart LR
  subgraph AG["外部 agent（它自己的 harness）"]
    A1["要跑需批准的命令"]
    A2["想澄清 / 提问"]
  end
  subgraph US["我们（程序守边界）"]
    IB["Inbox（同一条通道）<br/>approval.request · question · steer"]
    PE["策略引擎<br/>allowlist / denylist / 默认拒绝"]
    AD["审计 entry<br/>谁批准了什么"]
  end
  H["人或 Pi 主 agent"]
  A1 -->|"approval.request"| IB
  A2 -->|"question"| IB
  IB --> PE
  PE -->|"allow / deny（自动）"| AD
  PE -->|"ask-human"| H
  H -->|"approval.response"| AD
  AD -->|"写回 agent"| AG
```

现状的后果很具体：agent 想装依赖、想读仓外文件、想跑带副作用的命令时，它**询问的通道被我们回了一个
JSON-RPC 错误**，于是只有两条路——失败，或者绕过（写脚本自己干）。它不是"没有审批能力"，是"问了没人接"。

**改成（契约）**：

> ⚠ 评审修正：**不能用 `InboxItem.mode:"approval"`**——上游 `mode` 是封闭联合 `steer|followUp|write`
> （`spec.md:2254-2256`），而且高层 `Conversation.submit` 会启动 Pi 内部的 `pi.generation`
> （`submissions.ts:188-205`），对**外部 CLI** 不成立。审批必须走**我们自己的 message ledger**（task 级 entries + document）。

```ts
// 我们自己的 approval 账本（不是 pi-durable 的 submission）
await rt.commit(async (tx, cur) => {
	await tx.appendEntry(ApprovalEntry, rt.conversationId, {
		approvalId: `ap:${threadId}:${reqId}`,
		request: { command, paths, risk, sandboxEscalation },
		state: "pending",
	});
	return { status: "running", checkpoint: cur.checkpoint };   // 审批不改变相位
}, ctx);

const verdict = policy.decide(req);        // "allow" | "deny" | "ask-human"（策略在程序侧）
await recordVerdict(rt, ctx, { approvalId, verdict, by: verdict === "ask-human" ? "human" : "policy" });
```

**逐传输能不能真双向（评审要求补表，否则就是"名义双向"）**

| 传输 | 通道 | 能否真回写 | 做不到时 |
|---|---|---|---|
| app-server | JSON-RPC 对称；`-32601` 只是我们没写 handler（`app-server.ts:177-180`） | **能**：实现 handler + 异步响应信封（方法名要按实际版本探测，不写死） | — |
| SDK（codex/qoder） | `canUseTool` 回调（进程内同步） | **能**，真双向 | — |
| MCP 侧 | `elicitation`（`2025-06-18` 规范） | 依赖对方实现了 MCP client 端 | 未验证 → 按 false 处理 |
| **exec** | 无中途通道（`SPEC-012:38-44`） | **不能** | `approvalResponse=false` → 直接 `deny(no-backchannel)` + 留痕，**不许假装问了** |

能力位：`capabilities.approvalResponse: boolean`。为 false 时，"放开审批"退化为"明确拒绝并说明"，
回执里写 `approval: {mode:"deny-no-backchannel"}`，不能写成"已询问"。

**starter allowlist（否则 deny-by-default 只是"问了必拒"）**：默认只放三类——
① 只读命令（`rg/ls/cat/git status/git diff`）；② 项目声明的构建与测试命令（`package.json` 里的 script 名）；③ `--version` 类探测。
其余一律 `ask-human`。**空 allowlist 等于没放开**，这条写进 README。

| 策略档 | 谁决定 | 什么时候用 |
|---|---|---|
| `allow` | 白名单（如只读命令、已验证的构建命令） | 高频、无副作用 |
| `deny` | 黑名单（`rm -rf`、写保护区、`git push`） | 一律拒绝并留痕 |
| `ask-human` | 人 / Pi 主 agent（经 `deliver` + `unanswered` 超时） | 其余 |

**必须同时有的三件**：① 四种结果（`allow/deny/timeout/expired`）全部进日志；② `approval` 的默认值
**不做命令分类器**（2026-12-12 裁决：分类器实测有 `git --output`、换行注入两处漏判，已从默认路径撤下）；③ 回执里写 `effectiveApprovalPolicy`，让人知道这次是"谁批的"。

#### 6.8.2 放开二：一个 run = 一个 thread 的多轮，退订只在终态

现状：turn 一完成就卸载 thread，理由是"同 thread 只允许一个 ad-store writer"。这是**用降低能力来绕开锁**。
正确做法：拿我们自己的 lease/fencing 保证"同一 thread 同一时刻只有一个 attempt"，跑完多轮再释放。

| 改动 | 现状 | 改成 |
|---|---|---|
| turn 数 | 一次派发一个 turn | 一个 run 多轮（agent 自己决定要不要继续） |
| steering | 多数情况下"排队到下一轮" | 真正的 `turn/steer`（本轮注入） |
| 释放时机 | `turn/completed` 立即 `unsubscribe` | run 终态后释放（`releaseWriter` 只在终态调用） |
| 冲突防护 | 靠退订 | 靠 lease + attemptId（`same thread ⇒ same attempt`） |

**代价要写在方案里**：常驻 thread 会占 daemon 内存/连接，必须配"空闲回收"（现有 `app-server-pool` 的
空闲关闭继续用），并接受"多轮 = 多花上下文"这个账。

#### 6.8.3 放开三：引用它自己的会话，而不是复制一份

现状：我们自建 `codex-runs/<run>`，再用 `threads.json` 存 `threadId`。
改成：`threadId` / `sessionId` 只存**指针**，恢复时用它自己的 `sessions/` 与 `session_index.jsonl`；
我们不再维护"第二份会话目录"，只记"这次 run 指向它的哪个会话"。

**为什么这很重要**：它的 resume / compaction / 历史检索都是围绕自己的 session 做的。
我们复制一份索引，就等于"用我们的记忆去猜它的记忆"——这也是 I-012/I-016（静默回退）难查的根因之一。

#### 6.8.4 放开的边界（放开 ≠ 不设防）

| 默认值 | 取值 | 为什么 |
|---|---|---|
| `approval.policy` | **`allow-all`（2026-12-12 用户裁决）** | 判断交回 agent 自己：它自带 `blocked`/提问通道，需要人拍板时会问 Pi。程序不再替你把关命令本身，但每条判定仍进 `approvalDecisions`、跑过的命令另有 `result.commands` 全量留痕。收回去：`=off`（全拒）或 `=allowlist`（三类白名单）。**默认值变更理由见 DEVLOG「裁决：allow-all 设为代码默认」** |
| `multiTurn.maxTurns` / `maxTokens` | 有上限（默认如 8 轮 / 预算） | 多轮 = 多花上下文；没有上限就是无底洞 |
| `home.mount` | `preserve`（保留用户 hooks/plugins/skills） | 只有显式 `strict` 才隔离；隔离要写明"会失去什么" |
| 审计 | 每次 approval / escalation 一条 entry | 没有审计的放开等于没放开 |

**风险**：放开审批后，"程序保证安全"这句话的含金量变了——它保证的是"**每条请求都有一次被拒绝的机会**"，
而不是"**命令不会造成损害**"。这句话必须写进 README，不能含糊。

#### 6.8.5 一句话回答"能不能发挥真实 harness"

> 报告形态、提问、工具/MCP：**能**（方案已放开）。
> 审批、多轮、会话事实：**现在不能，上面三处补上才能**——而这三处的零件方案里已经有了
> （Inbox/Submission 天然承载审批、task 天然长驻、指针天然引用），缺的是把它们写成契约而不是"以后再说"。

---

### 6.9 skills / MCP：砍掉"软链注入"，只留"发现 + 显式 opt-in + 给根"

**决策（2026-12-12，用户授权）**：把 SPEC-015 的"注入式挂载"降级为"只读发现 + 显式 opt-in"。
默认 `mount = none`：**不改外部 agent 的 home、不改它的配置**。

#### 6.9.1 为什么砍

| 理由 | 依据 |
|---|---|
| 与 §6.8 的"保留它自己的 habitat"自相矛盾 | 注入动作 = 往 `$CODEX_HOME` 里写 `marketplace.json` + 软链 `plugins/pi-bundle/skills/*` |
| 注入物正在自己消失 | 注入的 MCP 主要是 `report-mcp`（强制报告契约）与 `pi_message`（仿造提问），两者在 §6.4 下线后，注入清单只剩"共享几个 skill" |
| 成本压在热路径 | 每次派发都读 `marketplace.json` 决定用哪个 `CODEX_HOME`（`core/mount.ts:437` ← `run/orchestrator.ts:44`） |
| 有更便宜的等价手段 | codex 支持 `--add-dir`（`core/argv.ts:42,55` 已在用），把 `~/.pi/agent/skills` 作为**只读根**给出去即可，无需改配置 |

规模：`core/mount.ts` 477 + `core/mount.test.ts` 242 + `ui/mount-command.ts` 92 ≈ **811 行**，其中与"注入/清理/冲突"相关的占大头。

#### 6.9.2 改成什么

```mermaid
flowchart LR
  subgraph OLD["现在：注入（改它家）"]
    O1["Pi 的 skills"] -->|"软链"| O2["$CODEX_HOME/plugins/pi-bundle"]
    O3["Pi 的 MCP"] -->|"生成"| O4["run/config/mcp.json"]
  end
  subgraph NEW["改成：给根 + 显式声明（不改它家）"]
    N1["Pi 的 skills"] -->|"--add-dir 只读根"| N2["agent 自己的 harness"]
    N3["显式 --with-mcp x"] -->|"一条 entry 记审计"| N2
  end
```

| 能力 | 现状 | 改成 |
|---|---|---|
| 默认挂载 | 自动软链 skills + 生成 qoder `run/config/mcp.json` | **不挂**（`mount=none`） |
| 共享 skills | 软链进对方 home | **给根**：`--add-dir ~/.pi/agent/skills`（只读），不改对方配置 |
| 共享 MCP | 写进对方 config（含我们的 report MCP） | **显式 opt-in**：`--with-mcp <name>`，逐个声明 |
| 记录"给了它什么" | 无（挂载状态在对方 home 里） | 一条 entry：`capability.granted{mount:[skills…], mcp:[…]}`，回执显示 |
| 冲突检测 / marker 清理 | 有（踩过坑） | **保留**——但只在"显式 opt-in 挂载"与"存量清理"时使用 |
| dry-run 预览 | `/agent mount --dry-run` | **保留并提升为默认入口**：先看要改什么，再决定 |

#### 6.9.3 存量清理（不能只改文档）

已经挂过的用户，`$CODEX_HOME` 里有我们写的 `marketplace.json` 与 `pi-bundle` 软链。必须一次性卸干净，且**可回滚**：

1. 读 marker（现有 `planMarkedJson` 的标记），只删"我们写的块"，用户自己的条目原样保留；
2. 删除前把改动过的文件备份到 `<configDir>/backup-<ts>/`；
3. 卸载脚本幂等（跑两遍结果一致），跑完 `--dry-run` 必须显示"无待改"；
4. 回执/文档写明："本次升级会移除旧的 skills 注入，若你依赖它，请改用 `--with-skills` 显式声明"。

#### 6.9.4 代价与边界

- **放弃的便利**：不再是"Pi 装一次，所有 agent 都有"。每个 agent 要看它的 harness 是否支持额外根；不支持的，只能显式 opt-in。
- **承接的判断**：`SPEC-015` 的"单一真源"目标**保留**（Pi 侧仍是唯一维护点），变的是**投递方式**：从"改写对方配置"变成"给一个只读根/显式声明"。
- **必须同步的文档**：`README`（`/agent mount` 用法与默认值）、`docs/specs/SPEC-015-single-source-mount.md`（改结论）、`docs/PI-INTEGRATION.md`（挂载→给根的绕行说明）。

---

## 7 迁移路线（含"单向门"标注：不是每批都能回滚）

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

| 批 | 内容 | 验收（真跑） | 回滚 | 中止条件 |
|---|---|---|---|---|
| **B0 接原语** | 引入 `pi-durable` + `orchestration/port.ts`（`open(paused)→inspectLive()→recover()→resume()` 顺序）；跑通"假 task 落盘 + 重开续跑" | `kill -9` 后重开：**task 在 `pending`（不是 running）且 checkpoint 不变**；`recover()` 先于 `resume()` | 开关关掉即回旧路径 | 重开后相位错，或 scheduler 抢在 recover 前重跑 → 停 |
| **B1 派发改为 task** | 一次派发 = 一个自定义 task；外部 agent 作为外部副作用（三明治）；**同时双写**（写 entry 也写旧 meta/result）并落 **G14a 保留期契约**；修 `appServerProbe` 无界缓存 | ① 三传输同一输入 → 同一组 entry 形状；② **压测门**：3 并发 × 100 事件/秒，记录 entry/marker 字节、commit p50/p99、`kill -9` 丢失条数；p99 超窗口或已提交进度回退即不通过 | 旧派发保留一版（**双写是回滚前提**） | 压测不过，或连续写 1 小时磁盘增量超预算 → 停 |
| **B2 通信改 Submission** | 走**我们自己的消息账本**（不绑上游 Inbox：其 `mode` 是封闭联合、高层 `Conversation.submit` 会启动 Pi 内部 generation，对**外部 CLI** 不成立）；`requestId` 去重 | 投递丢失用例：对方不消费 → `dropped` 进回执 | 双写一版 | 出现"投递成功但无记录" → 停 |
| **B3 派生替换** | 回执/看板/footer/成本改 `fold()`；删 `meta/result/checkpoint/attempts/questions`（**heartbeat/attempt 属运行时状态，不删**——删 heartbeat 后崩溃的 run 永远补不上回执，见 `reconcile-runs.ts:103`；`attempt.json` 是 fencing 主状态）；补 G13 跨进程协商、G14 保留期契约、G15 实际模型入回执 | ① 删文件后视图数值不变；② **两个 Pi 各派 1 写任务不再互踩**；③ 保留期到期后终态摘要仍在 | 快照对比不过则回滚 | 任一数值变化或保留期删掉终态 → 停 |
| **B4 放开自由度 + 验证器自验 + 卸载注入** | ①去掉硬 schema 门槛与 `pi_message` 仿造工具；② **审批改双向消息**（§6.8.1）；③ **一 run 多轮**、退订只在终态（§6.8.2）；④ 会话只存指针（§6.8.3）；⑤ G16 验证器自验；⑥ 按 §6.9 停止注入并清理存量 | ① 真机 3 任务：格式漂移不再返工、插话三条传输可送达；② **agent 的 approval.request 能被允许/拒绝并留痕**；③ 一次派发内 agent 自己连做 ≥2 轮；④ 伪 runner 六种输出全部 fail-closed | 四个独立开关（`approvalPolicy` / `multiTurn` / `homeMount` / `mount`） | ①种伪输出仍 exit 0；②审批默认变成"放行"；③任一条退化为"静默拒绝" → 停 |

### 7.0.1 实现期的五处裁决（覆盖上文，2026-12-12）

> 按仓库规矩：**先改目标表再改代码**。以下每条都是"实测证伪了方案原文"，不是口味问题。

| # | 方案原文 | 实测事实 | 现行口径 |
|---|---|---|---|
| 1 | B3 删 `meta/result/heartbeat/checkpoint/attempts/questions` | 删 `heartbeat.json` → `reconcile-runs.ts:103` 拿不到心跳就 `skipped` → 崩溃的 run **永远补不上回执**；`attempt.json` 是 fencing 主状态（`core/run-identity.ts:74`） | 删 `result`（已完成）/`checkpoint`（已完成）/`attempts`（已完成）/`meta`/`questions`；**`heartbeat` 与 `attempt` 保留**，它们是运行时状态而非派生视图 |
| 2 | 审批默认 `deny-by-default + allowlist` | 用户裁决：不给外部 agent 设审批闸门（`allow-all` 已成为代码默认，`26b33e3`） | 默认 `allow-all`；`off`/`allowlist` 作为可选收紧 |
| 3 | 审批走策略引擎（allowlist/denylist/ask-human） | 分类器实测两处漏判（`git log --output=`、换行注入），且天然"要么放行危险命令、要么挡正常活儿" | **不做分类器**；全开 + 只接"咨询 Pi"通道（agent 自己 `blocked` → questions → Pi 作答）。分类器降级为 opt-in |
| 4 | B2「steer/ask/answer 全走 Inbox」 | 上游 `InboxItem.mode` 是封闭联合 `steer\|followUp\|write`；高层 `Conversation.submit` 会启动 Pi 内部 generation，对**外部 CLI** 不成立 | 走**我们自己的消息账本**：questions 契约/双写/对账/回填/快照读端已完成；剩写端异步化 + `requestId` 去重 + `dropped` 留痕 |
| 5 | 验收＝`check:fast`→`verify-by-name`→`smoke.sh` | ①`smoke` 命令数 26→**27**（新增 `/codex follow`）；②CI 跑 **Node 22**、本地 Node 24，`unref` 定时器让 `await` 在 22 下判"事件循环已空"（为此 CI 连红两天）；③本机 `/tmp` 一次会话被清 3 次，产物被清后用例会**悄悄变少不报错** | 三道闸 + **Node 22 与 24 双跑**；测试产物目录用 `~/.cache/pi-test-*`，**不用 `/tmp`**；另加一条硬约束：**qoder 上游每次会话约 800s 被 SIGTERM**，长任务靠 continuation 换气（`AGENT_MAX_CONTINUATIONS`，默认 6） |

**哪些是单向门（落盘后回不去，必须先做前置快照）**

| 批 | 性质 | 前置条件 |
|---|---|---|
| B0 / B1 / B2 | 可回滚（B1 靠双写） | — |
| **B2c 退役 `result.json` + 回填** | **单向门** | 先备份原件 + 回填脚本幂等可重跑 |
| **B3 删 meta/heartbeat/checkpoint/attempts/questions** | **单向门** | B0 之前的历史 run **只有这些文件**，删掉即永久不可读 → 必须先跑完回填 + 抽查 |
| **B4 里的"会话只存指针"、`homeMount` 改动** | **单向门** | 正文从此不在我们盘上，关掉开关也拿不回来；需保留"复制正文"开关一版 |

### 7.1 B1 文件级计划（真实派发双写；用户已定：存储根共用仓库作用域）

**裁决 D-A（2026-12-12，用户选 A）**：编排日志根按「主机 + 仓库（git common-dir）」共用，
同一仓库的多个 worktree / 多个 Pi 会话**指向同一目录**。理由：要的是"这个仓库发生过什么"；
并发安全由 `owner.lock` 兜住（第二个打开者降级只读，不写坏）。

| 步骤 | 改哪个文件 | 做什么 | 为什么是这个顺序 |
|---|---|---|---|
| **B1a 日志层（已落地，原计划写的是「ExternalDispatch 任务」，实现改为 journal）** | `orchestration/journal.ts`、`port.ts` | `orchestration.dispatch` entry 写 `intent`/`settled` 两条事实；`foldJournal()` 折回相位。**每个 run 一条 seq 链**（全量单链会让第二次派发被判 duplicate）；终态用类型强制必带 status，后到条目只留 anomaly 不改写 | 用任务承载"外部驱动"要另造一套等待语义（评审警告的两套状态）；日志层只追加事实，相位推进仍由既有编排决定 |
| **B1b 编排侧打点**（已落地，**只抄终态**） | `run/orchestrator/finalize.ts`、`orchestration/mirror.ts`（新） | `writeReceipt` 之后 `void mirrorSettled(...)`：best-effort，端口不在/只读/抛错只累加失败计数（命令里可见），不影响派发。**intent 打点推迟到 B2**：`run/orchestrator.ts` 已到行数上限（既有超限文件只减不增），而 B1 的对账门只需要终态；B2 接恢复（按相位判定）时必须补 intent，届时先把这个文件的行数降下来 | 现有 `receipt` 仍是唯一对外的终态来源；B1 只做"同一事实写第二处" |
| **B1c 对账用例（B1 的验收门）** | `orchestration/mirror.test.ts`（新） | 同一输入跑一次派发 → 断言 `receipt.status` 与端口里该 run 的终态**一致**；不一致即失败 | 没有这条用例，"双写"就是两套状态各说各话 |
| **B1d 失败可见** | `ui/orchestration-command.ts`、`core/types.ts` | 新增 `orchestrationMirrorFailures` 计数与最后一条错误；命令里显示"镜像失败 N 次（最后：…）" | 双写失败若静默，等于日志里悄悄少了一条事实 |

**B1 明确不做**：不改 `spawnOne` 的闭包结构（S4 留给 B3）、不动 `bridge/runner.ts`、
不让端口成为派发的前置条件（端口只读/关闭时派发照旧跑，只是没有第二份记录）。

**B1 的回滚**：端口侧改动都在 `orchestration/` 内；编排侧只有两处 `void mirror(...)` 调用，
删掉即恢复今天的行为（这也是为什么 B1 不动 orchestrator 的结构）。

**批间硬规则**：每批一个提交；`pnpm run check:fast` → `verify-by-name`（新增失败 0）→ `smoke.sh` → CI 绿；
`DEVLOG` 与 `TRACEABILITY` 同批更新；每批结束重跑 `arch-map.mjs` 确认 0 反向依赖。

---

## 8 非目标 / 风险 / 度量

**非目标**：worker↔worker 直连（共享板见 §6.5 R4）；A2A 当内部协议；服务端/多租户；自动合并；DAG 并行写
（本方案下可做，但先裁决再排期）。

| # | 风险 | 缓解 |
|---|---|---|
| X1 | `pi-durable` 标 Experimental，API 随版本变 | 端口隔离 + 版本钉死 + CI 跟版探测 |
| X2 | 提交粒度选错：写放大或丢进度 | 里程碑/进度分流 + 压测门（B1）+ 可回退到更小窗口 |
| X3 | 外部 agent 不是原语的模型，只能当"外部副作用" | 明确边界：我们只用记录面，不用它的 generation/compaction |
| X4 | 迁移期新旧读法并存 | B3 用"删文件后视图数值不变"做验收，出现第三套读法即停 |
| X5 | `fsync: false` 下掉电丢尾部 | 文档写明边界；关键场景可开 `fsync`（性能换安全） |

| 指标 | 现在 | 目标 | 怎么量 |
|---|---|---|---|
| 一次 run 的持久化文件数 | 20+ | ≤4（entries + 产物） | `ls` 一个真实 run 目录 |
| 同一事实的写点数 | 4（终态） | 1 | 静态断言用例 |
| 投递静默丢弃 | 不可观测 | 0（4 态全留痕） | 投递丢失用例 |
| 崩溃后可答"走到哪一步" | 部分 | 100% | `kill -9` 注入用例 |
| 加一个 agent / 传输的 diff | 18 文件 / 17 处 | ≤3 文件 | `git diff --stat` |
| **harness 能力利用率**（8 项） | 3 项放开 / 2 项半 / 3 项压着 | 6 项放开 / 2 项半（审批、多轮、会话指针对齐） | §6.8 的判定表逐项核对 |
| skills/MCP 挂载代码量 | 811 行（mount 477 + test 242 + command 92） | ≤300 行（只留发现/冲突/显式挂载/清理） | `wc -l` 三个文件 |
| 默认是否改外部 agent 的 home | 是 | **否** | `git diff` 后跑一次派发，检查 `$CODEX_HOME` 未变 |
| commit p99（3 并发 × 100 事件/s） | 未测 | ≤ 窗口（200ms） | 压测脚本 |
| 磁盘日增量（3 agent 持续写） | 未测 | ≤ 1.5GB/8h | `du` 采样 + 压测脚本 |
| 非终态 task 数量 / 最老 awaiting 年龄 | 不可见 | ≤10 / ≤24h，超阈值告警 | `fold` 聚合 + 看板 |
| lease 占用率 | 不可见 | <80%，满时排队而非静默超时 | 租约目录扫描 |

---

## 8.1 历史 bug 回归矩阵（84 条实测条目 → 新架构下会不会再现）

> 来源：`bug-regression-map` 对 `docs/ISSUES.md` 全部条目逐条映射。判定四档：
> **消除**（结构上不可能再发生）/ **缓解**（仍可能但能自动检出或自动恢复）/ **仍在**（本方案没碰）/ **新契约**（要加约定才防得住）。

### 8.1.1 分组统计

| 主题 | 条数 | 消除 | 缓解 | 仍在 | 新契约 | 剩余风险一句话 |
|---|---|---|---|---|---|---|
| A 格式回传 / 报告契约 | 10 | 7 | 1 | 1 | 1 | 放弃格式门槛后，"产物即验收"要求足迹可信 |
| B 进程 / 资源 / 宿主 | 7 | 1 | 4 | 2 | 0 | 宿主内存压力与 kill 语义完全在架构之外，只能检出 |
| C 额度与模型 | 9 | 1 | 5 | 1 | 2 | **最大盲区**：实际模型/版本不进回执 ⇒ 静默回退永远看不见 |
| D detach 与恢复 | 5 | 4 | 1 | 0 | 0 | 最完整；残留是 `admitted` 窄窗口只能告警 |
| E worktree 与隔离 | 6 | 3 | 3 | 0 | 0 | "旧进程还在写盘"能判出、不能阻止 |
| F 浏览器与平台 | 14 | 0 | 0 | 5 | 9 | 全是产品边界：只给能力位不给驱动 = 0 改善（G24） |
| G 工具入参 / 键位 / 派单口径 | 22 | 9 | 2 | 11 | 0 | 消除集中在"口径同源"；入参体验类一条没碰 |
| H 文档与闸门 / 测试基建 | 11 | 2 | 3 | 6 | 1 | **I-009 与真相层直接冲突**：日志即真相后 prune 会删唯一真相（G14） |
| **合计** | **84** | **24** | **20** | **22** | **14** | — |

### 8.1.2 关键条目（挑贵的）

| 条目 | 现象 | 判定 | 依据 |
|---|---|---|---|
| I-024 / I-028 | detach 在 owner 退出后零产出（三次复现） | **消除（记录面）/ 明确边界（执行面）** | 相位与终态在存储里，与 owner 无关；但"执行继续跑"需要独立 supervisor（G23） |
| job-running-658s | 状态骗人在跑，且无法取消 | **消除** | 相位由 entries 折叠，`abortRequested` 是 entry；不再有"另写的 status" |
| I-025 | 单写任务不打 worktree 却报 patch 路径 | **消除** | `isolation` 落进 task 输入，回执由终态记录派生，不再手拼字段 |
| partial 被判 failed | 人已回答却当失败，581 秒跑单作废 | **消除** | `awaiting` 是 task 非终态；对账判据改"有未答 submission 即在飞" |
| I-012 / I-016 | 旧 CLI 静默回退模型，看起来"exec 能用" | **新契约（G15）** | 终态必须带 `actual:{binVersion,model,effort}` |
| I-009 | run 只留 20 条/7 天，历史"变少" | **新契约（G14）** | 必须先定保留期/归档/终态摘要永久保留三档 |
| I-003 | 散文重报 3 次仍失败 | **消除** | 结构化降为加分项，验收看产物+足迹（§6.4） |
| I-007 | 格式修复动了工作区 | **消除** | 不再有 repair 轮次 |
| I-005 | daemon 泄漏 15 个 ≈3.7GB | **缓解** | 进程生命周期归程序（spawn 原语 + 登记），但宿主行为仍在架构外 |
| I-031 / I-033 | 残留污染 / 半成品无改动清单 | **缓解** | `snapshot` 足迹 + 终止时写 `changedFiles`；旧进程仍可能写盘 |
| verify-tmp | verify 依赖 /tmp venv，用例数 549→480 静默塌陷 | **仍在** | 属验收语义；G16 只治"假绿"，不治"用例数塌陷" |
| 沙箱 loopback | 沙箱禁 loopback，测试失败恒假阳性 | **仍在** | 外部 agent 自己的沙箱，我们只读不接管 |
| I-036~I-052（浏览器/平台 14 条） | 只读沙箱点不了按钮、登录态过期、重复调用拦截… | **0 消除 / 9 新契约** | 方案只给能力位与审计；**不裁决执行点就无改善**（G24） |
| I-055 | discuss 事实包 id 大小写 / 立场 JSON 格式失败 | **新契约** | 参与方失败要带格式纠正重试一次，不能整轮作废 |

### 8.1.3 如果只允许再做一件事

**先做 §7 的 B2「终态单写点 + journal」与 B3「fold 派生」**。

依据（按覆盖面，不看别的）：
1. 24 条"消除"里 **19 条**的机制都落在同一组：唯一 `commit` 写入口、`fold()` 派生、相位机 + 恢复表。跨 A/D/E/G/H 五个主题，没有别的单点改动能同时命中。
2. 它命中的是最贵的一类 bug：一次宿主退出 = 三个任务零产出（重派要重付整段前缀）、状态骗人在跑、悬空 patch 路径导致白跑一轮。
3. 它是其余改动的地基：能力位只有写进 entry 才有审计价值；"N 发起 ⇒ N 终态"只有单写点才可判定。

**次优（B2/B3 太重时）**：§6.4"结构化报告降为加分项"——改动最小，单独消除 A 组 7 条，立刻停止"格式失误 = 重派一轮"的额度失血；但不解决恢复与对账。

### 8.1.4 顺带发现的文档缺陷

`docs/ISSUES.md` 里 **I-030 缺 `## I-030` 标题**（正文在 919-927 行），按标题 grep 会漏掉它；
I-029 与 I-030 视觉相连。本轮已修正标题行。

---

#### 5.13.12 评审补的 5 个高频漏场景（原 29 个没覆盖）

| # | 场景 | 为什么高频 | 现在怎么答 |
|---|---|---|---|
| **M1** | agent 中途要装依赖（npm/pip/apt） | 实测最常见的卡点，写任务失败的首要原因 | 走 §6.8.1 审批：`approval.request` → starter allowlist（构建/测试命令放行，`npm install` 默认 `ask-human`）→ 批准后放行；**未批准不得绕过** |
| **M2** | verify 失败是环境而非代码（缺依赖/DB 未起/Node 版本） | 用户最常误判成"agent 写错了" | 验证输出记 `{path, sha, exitCode, firstErrorKind}`；`firstErrorKind` 区分 `env`（ECONNREFUSED/ENOENT/版本）与 `code`，**env 类不许自动返工** |
| **M3** | owner 还活着，用户问"跑到哪了" | detach 后最高频操作 | `fold(runId)` 出相位 + 最近里程碑；footer/看板读**已提交**投影（最坏落后 700ms），回执给指针不给正文 |
| **M4** | chain/DAG 单步失败只重试该步 | 全链重跑 = 双倍额度 | 每个节点是独立 task；重试 = 该 task 新 attemptId，父节点不再跑（`waiting{on}` 已 terminal 的不会重入） |
| **M5** | 多轮（§6.8.2）下 agent 自身上下文溢出 | 放开多轮后必然遇到 | 溢出归 agent 自己的 harness（它有自己的 compaction）；我们只做两件事：`maxTurns` 上限 + 溢出信号进日志（`kind:"context.overflow"`） |

**同时标注 3 个"占位而非推演"的场景**（评审指出）：`env#4 浏览器`、`env#8 Windows/非 git`、`G24`——
它们的答案是"不解决问题"，属产品边界（见 §9 待拍板），不能算作方案已覆盖。

---

## 9 待拍板清单（P1–P7：人话 + 场景 + 代价，你砍）

> **怎么用这张表**：每条只问一件事，你只需回答一个字母（或"按建议"）。选了之后我改方案与验收判据，不选的我就用建议值并在文档里标注"暂定"。
> 这些**不是技术难点**，是"我们对外承诺什么"——承诺多了做不完，承诺少了没人用。

| # | 一句话 | 选项 | 我的建议 | 阻塞 |
|---|---|---|---|---|
| P1 | agent 要开浏览器/部署/连库时，我们**拦**还是**只记账**？ | 代理执行 / 只审计 | 只读点击子集先做，其余只审计 | B4 |
| P2 | 日志留多久？ | 7 天 / 14 天 / 30 天 / 永久摘要 | 摘要永久 + 进度 14 天 | B1 |
| P3 | 关终端后，后台的活还继续跑吗？ | 承诺（做 supervisor）/ 不承诺 | 先不承诺，写清边界 | B4 |
| P4 | Windows、非 git 仓库算不算支持范围？ | in-scope / 不支持 | 不支持，README 写死 | B4 |
| P5 | 同时最多几个 agent 在跑？ | 固定 2 / 可配 | 可配，默认 2 | B3 |
| P6 | `delegate` 的参数与报错要不要改？ | 只改文案 / 改参数名 / 不改 | 只改文案与校验 | 无 |
| P7 | 两个 Pi 写同一 repo 怎么商量？ | 文件锁 / 轻量 registry / 中心服务 | 轻量 registry | B3 |

---

### P1 · 浏览器 / 部署 / 连库：**已定：只记账（审计），不代理执行**

**你的口径**：给外部 harness 足够自由度，否则发挥不了它的能力。

**落地改动**

| 项 | 变成 |
|---|---|
| 浏览器 / 部署 / DB / 删除类动作 | **只审计**：记录"谁在什么时候对什么做了什么"（能力位 + 审计 entry + 产物指针），**不代理执行、不担保结果** |
| 沙箱与 `roots` | **仍然强制**（这是我们自己设置的边界，与"代理执行"是两件事）：越界写仓外仍然拒绝 |
| README | 删掉"支持浏览器验收"的表述，改成"需要 agent 自带登录态；我们只记录它做了什么，不介入" |
| 回执 | 新增 `audit: {capability:"browser", observed:true, enforced:false}`——**明确写"未强制"**，不许暗示拦住过 |
| G24（14 条历史问题） | 结论改为"**不改善**，文档口径同步降级"，不再列为待补 |
| 自由度 | 放开：agent 用自己环境的凭据、自己的浏览器配置；我们不改它的 home（与 §6.9 一致） |

**唯一保留的强制点**：`writeRoots` / 保护区（写文件）——因为它是**我们替用户设的边界**，不是替 agent 决定它怎么干活。

---

### P2 · 日志保留：**已定：7 天**

| 项 | 取值 |
|---|---|
| 进度 entries / 事件流 / agent-stream | **7 天**（`PI_RETENTION_DAYS=7`，可配） |
| 机制 | 按天轮换 storage root（`runs/<date>/`），过期 root 整体归档删除；不是原地压缩（上游不支持） |
| 终态摘要 | **永久保留**（只有几 MB/千次派发）——**这一条是我加的，你可否决**：删掉的话"三周前那次派发成没成、产物在哪"就查不到了 |
| 磁盘 | 3 agent × 8h ≈ 8.4GB/7 天 |

---

### P3 · 关终端：**已定：不做 supervisor；但要满足三条**（详见 §5.15）

你的原话拆成三条硬要求，都写进 §5.15 了：

| 要求 | 落地 |
|---|---|
| 有多个 Pi 会话时，关掉一个不影响其他 | **owner 过滤**成硬规则：对账/清理/worktree 回收只碰自己的；现状三处是坏的（`prune` 不看 owner、worktree 回收不看 owner、启动对账扫全部） |
| 只处理被关掉那个 Pi 的会话与外部 agent 任务 | 退出时只做三件事（结算自己的 / 标 `orphaned(owner-exited)` 保留产物 / 不 kill 别人的进程组） |
| 重启后继续工作，不是从头开始 | 分三档：**子进程还活着 → attach 接管接着读**；死了且 `launched` → `interrupted` 保留产物；`prepared/fenced` → 直接重派 |

**为了"重启可续"必须改一处**：detach 的子进程输出目前走管道（owner 死即断），改为落文件
`runs/<id>/agent-stream.jsonl` + 记 `{pid, startFingerprint, offset}`。这样不装 supervisor 也能执行连续。
**代价**：attach 之后**不能再插话**（原管道已断），回执里写 `steering:"unavailable-after-adopt"`。

---

### P4 · Windows / 非 git：**我建议分成两件事，都不要砍**（待你确认）

**先纠一个前提**：这两件不是一回事。

| 场景 | 能不能用 | 现在为什么不支持 | 影响 |
|---|---|---|---|
| **非 git 目录**（数据/报表类、产物写 /tmp） | **能用**，单任务串行 | 没有 git 就没有 worktree，只能串行 + 跨进程锁 | 影响只有一个：**非 git 目录里不能并行写多个任务**。单任务、只读任务、产物写 /tmp 全都不受影响 |
| **Windows** | 大概率能加载，但关键路径不可靠 | ① 四道闸是 bash（`smoke.sh`）；② 进程组 `kill(-pgid)` 是 POSIX 语义；③ skills/`--add-dir` 用符号链接；④ 文件锁/rename 语义差异 | 影响：写任务隔离与"杀干净子进程"会退化或失效 → **可能留下孤儿进程改你的文件** |

**所以我的建议**：
1. **非 git 仓库：支持**（单任务 + 串行 + 锁），文档写清"不能并行写"。不需要你拍板，除非你要求"非 git 也能并行"（那要自己做目录级快照/回滚，成本高）。
2. **Windows：明确不支持（in-scope=否）**，README 写"Linux/macOS"。理由是②③④都要真机验证，成本远超收益。
3. 若你团队有 Windows 用户，我可以做一个**最小可用档**：`check:fast` 全 node 化 + pgid 换成 `tree-kill` + 符号链接改复制，**但不承诺写隔离**。

---

### P5 · 并发上限：**已定：可配，按任务与账户**

| 项 | 取值 |
|---|---|
| 默认 | 2（保守，与今天一致） |
| 可配 | `agents.json` 里 `concurrency.slots`，或环境变量 |
| 上限来源 | 账户数 × 每账户可并行数；**同一个账户也可以开多个会话跑不同任务**（你的要求） |
| 排队语义 | 槽满时**排队并显示"前面还有 N 个"**，不再 300s 静默超时失败 |
| 与 awaiting 的关系 | `awaiting` 在租约层**让位**（释放槽、保留 task 状态），否则两个提问就能把全站堵死 |

---

### P6 · `delegate` 参数与报错：影响很小（待你确认）

| 选项 | 影响面 |
|---|---|
| **只改文案与校验**（建议） | 零风险。具体改三处：① `creates` 命中已存在文件时，报错区分"上次残留"（附清理命令）与"你写错了"；② `files` 传目录自动展开（不再直接报错）；③ 仓外路径被拒时说明"用 `roots` 声明" |
| **改参数名 + 兼容别名** | 有成本：tool schema 变大（模型容易选错）、README/示例/用例要同步、旧的会话历史里出现旧名会报参数错 |
| 不改 | 上述摩擦每次派发都在（I-032/I-038 那类） |

**我的建议**：只改文案与校验；不改参数名。

---

### P7 · 两个 Pi 写同一 repo：影响详解（待你确认）

**现在到底怎么坏的**：`decideConcurrency` 的 `writers` 是**单实例局部计数**。A、B 各派 1 个写任务 → 各自算出
`writers=1` → 各自认为"不用 worktree" → 两个 agent 在同一个 checkout 里改文件。
`queue-lock` 只保护 merge，不保护派发；租约（`leases`）是"配额槽"，默认关闭，且只管总数不管"谁在写哪里"。

| 选项 | 延迟 | 能看到什么 | 跨机器 | 故障域 | 实现成本 |
|---|---|---|---|---|---|
| **① 文件锁**（按 `repo+cwd` 加锁） | 最低（微秒级） | 只能知道"有人在写"，不知道在写什么 | 单机 | 锁文件损坏 → 需人工清 | 小（半天） |
| **② 轻量 registry**（复用租约目录，写一条"活租约：repo+cwd+owner+任务摘要"） | 低（毫秒级，多一次目录读） | 能看到"B 正在改订单页"，可显示在 footer/看板 | 单机（同 host） | 目录不可写 → 降级为串行 | 中（1-2 天） |
| **③ 中心服务** | 高（网络） | 全局 | 跨机器 | 服务挂了全停 | 大（要运维） |

**我的建议**：②。具体行为：派发前读 registry → 若 `repo+cwd` 有别的活租约 → **升级成 worktree**（不是排队，
因为 worktree 才是隔离），并把这个决定写进回执（`isolation:"worktree", reason:"another-session-writing"`）。

**其他问题**：见 §11。

---

### 已经替你裁掉的（不需要回答）

| 项 | 结论 | 理由 |
|---|---|---|
| skills/MCP 软链注入 | **砍**（§6.9） | 使用率近零（`~/.pi/agent/mounts/` 为空），且与"保留它自己的 harness"矛盾 |
| 结构化报告 | 降为加分项（§6.4） | 返工循环会改工作区（I-007）、烧额度（I-003） |
| 审批默认值 | `deny-by-default` + starter allowlist（§6.8.1） | 空 allowlist = "问了必拒"，比不问更挫败 |
| pi-durable 版本 | 钉死 **1.1.0**（§6.2） | 与评审核过的源码同版本，且少 4 个重包 |

---

## 10 评审指出的三条"会变差的地方"（写进风险，不许装看不见）

| # | 变差点 | 为什么比以前差 | 缓解 |
|---|---|---|---|
| **Z1** | WSL 重启会静默吃掉尾部进度 | 现在 `heartbeat.json` 是覆盖写，重启后至少知道"最后活着的时间"；新方案 `fsync:false` + 窗口，掉电时尾部 entry 丢失且**无告警**，用户看到 `running` 实际已死 | ① 掉电口径写进 README/回执；② 恢复时若发现"最后 entry 早于进程启动时间"→ 判 `log-incomplete` 并告警；③ 提供 `fsync:true` 档（性能换安全） |
| **Z2** | 审批"问了必拒"比"不问"更挫败 | 现在 `-a never`，agent 知道不能问就自己想办法；新方案若 allowlist 为空，agent 会反复请求反复被拒，浪费轮次 | starter allowlist 默认值（§6.8.1）+ 连续 N 次被拒后**改走 ask-human**，不再重试 |
| **Z3** | `home.mount=preserve` 让 agent 自己的 hooks 与我们的策略打架 | agent 自己的 `hooks.json` / 15 处 `approval_mode` 可能 auto-approve，绕过 deny-by-default；用户不知道"谁批的" | ① 回执写 `effectiveApprovalPolicy` **与来源**（agent-hook / our-policy / human）；② 派发时探测并记录"哪些 hook 生效"；③ 提供 `strict` 模式一键隔离 |

---

## 11 我另外发现的问题（需要你知道或拍板）

> 按"会不会让用户踩坑"排序。前三条是**功能会坏**，中间三条是**语义要定**，后两条是**迁移风险**。

### 11.1 `fsync:false` 与"重启可续"（P3）直接冲突 —— 建议只对 detach 开 fsync

P3 要"重启后继续工作"，但默认后端 `fsync:false` **不保证掉电存活**（`spec.md:4940-4942`：已确认的尾部 commit 仍可能消失）。
WSL 重启（I-008 实测两次）等效掉电 → 你可能回来发现"连终态都没了"。

**建议**：`detach` 类任务默认 `fsync:true`（它们才是"关了终端还想续"的），前台任务保持 `fsync:false`。
代价：每次 commit 多一次 flush（毫秒级），只影响 detach 路径。**需要你确认**。

### 11.2 P1 选了"只审计"，但"装依赖"这类仓内命令仍需审批 —— 请确认分工

P1 的只审计针对**浏览器/部署/DB/删除**；但一个 agent 想让 `npm install` 装依赖，改的是**你的仓库**，
这类仍应走 §6.8.1 的审批（策略=构建/测试命令放行，`install` 默认问人）。两者不冲突，但要在 README 里写清：
**"改你仓库的动作我们会拦；动外部系统的动作我们只记账。"**

### 11.3 7 天保留会波及现有 199 个历史 run —— 迁移必须先归档

`~/.pi/agent/codex-runs` 下现在有 191+ 个历史 run（老布局：一人一目录）。改成"按天轮换 root + 7 天删"后，
**这些老 run 会被当成过期数据删掉**。而它们是 B0 之前唯一的历史（没有 entry 日志）。

**必须先做**：一次性把它们归档到 `archive/legacy/<date>/`（只读），归档索引进 `archive/index.jsonl`，
并在 B3 的单向门里列成前置条件。否则"删掉唯一副本"。

### 11.4 终态摘要"永久保留"是我加的 —— 要不要留？

7 天删进度、终态摘要永久（几 MB/千次）。不留的话，三周后你查不到"那次派发成没成、产物在哪"。
**留 = 我按现状做；不留 = 你说一声，我改成 7 天一起删。**

### 11.5 非 git 目录要不要支持"并行写"？

现在方案：非 git = 单任务串行（无 worktree，只加锁）。要并行写就得自己做"目录快照 + 回滚"（成本高、易错）。
**建议不做**，除非你有具体场景（比如数据任务要同时跑 3 个）。

### 11.6 attach 之后不能插话 —— 要不要"重启一轮再注入"？

接管（attach）靠读文件，原管道已断，所以不能 `turn/steer`。可选增强：接管后允许"**新开一轮**"
（把补偿指令作为下一轮输入）——可行，成本中等（等于重新 spawn 一次，但保留同一 task 与历史）。

### 11.7 多会话共享同一个 runs 目录 —— 按天轮换 root 后需要锁

§5.15 要求多 Pi 会话互不影响，但**存储目录是共享的**。按天轮换（`runs/<date>/`）意味着两个会话可能同时写同一天、
甚至同时做轮换/归档。**必须有跨进程锁**（复用 G13 的 registry/queue-lock），否则归档时删了对方正在写的文件。

### 11.8 会话身份可拿到（§5.15 可行性已确认）

`ctx.sessionManager.getSessionId()` / `getSessionFile()` 都在 `ExtensionContext` 的只读接口里
（`coding-agent/src/core/session-manager.ts:245-262`）。所以 `ownerSessionId` 有来源；
但**判活不能只看它**——还要 pid + 启动指纹（现有 `core/run-identity.ts` 已有），否则 PID 复用会误判。

---

### 需要你一句话的三条

| # | 问题 | 我的建议 |
|---|---|---|
| Q1 | detach 任务是否默认开 `fsync:true`（换"掉电也能续"） | 是 |
| Q2 | "改仓库的动作拦、动外部系统的动作只记账"这个分工是否认可 | 认可 |
| Q3 | 终态摘要永久保留（7 天删进度，摘要不删） | 是 |

---

## 12 要不要一个"中转进程"（broker）统一管会话与池？——当前实现与三种分工

> 你的问题：能不能有一个进程，夹在 Pi 和真实外部 agent 之间，管"开几个 codex/qoder 会话、进程池、
> 任务转发、resume / new"。分工是否合理、我们现在是怎么做的。

### 12.1 现在怎么做的（一句话：**没有中转，全是每个 Pi 各管各的**）

| 职责 | 现在在哪 | 怎么实现的 |
|---|---|---|
| 与 codex 常驻连接 | `bridge/app-server-pool.ts:44` | **进程内** Map，键 `(bin, CODEX_HOME, cwd)`；跨进程只靠一个登记文件 `app-server-pool.json`，用于崩溃后清理，**不是协调** |
| qoder daemon | `core/daemon-registry.ts` + `core/reap-daemons.ts` | 记 `pid + 启动标识 + owner`，只为"主人死了能安全回收"；谁在用哪个 daemon 互相不知道 |
| 并发上限 | `run/scheduler.ts`（进程内自适应）+ `run/leases.ts:136`（跨进程固定 2 槽，默认关） | 两套各算各的（S6） |
| 会话内投递（steer） | `bridge/live-sessions.ts:9` + `message-relay.ts:25` | 进程内句柄；owner 进程一死就没了 |
| detach | `run/detach-job.ts:30` | **in-process promise**：owner 死 = 编排死（P3 的痛点） |

**这套的直接后果**（都是我们踩过的）：
两个 Pi 各开一条连接 → codex 的 ad-store writer 锁打架 → 我们只能 `turn/completed` 就 `thread/unsubscribe`（**用降能力换不冲突**）；
关掉一个 Pi → 另一个不知道它占过什么（G13）；
detach 执行不连续（P3）；
并发上限每个 Pi 各算一遍（2 槽 vs 本地自适应）。

### 12.2 三种分工

```
A 现状（每 Pi 自管）        B 控制面 broker（推荐）         C 数据面 broker（supervisor）
Pi ──► agent                Pi ──► broker ──► agent          Pi ──► broker ══► agent(stdin/stdout)
     （各开各的连接）              （只协调，不搬字节）              （字节也由 broker 持有）
```

| | A 现状 | **B 控制面** | C 数据面 |
|---|---|---|---|
| 谁持有 agent 进程/连接 | 每个 Pi | **每个 Pi**（broker 不碰字节） | broker |
| 谁决定开几个会话 | 每个 Pi 自己 | **broker**（配额 + 账户路由） | broker |
| 谁管 `resume` / `new` | 每个 Pi 自己猜 | **broker**（会话注册表：谁拥有哪个 thread、连接键是什么） | broker |
| 关掉一个 Pi 影响别人吗 | 会（G13） | **不会**（owner 在 broker 里登记） | 不会 |
| detach 执行连续性 | 没有 | **不解决**（不持有进程） | 解决 |
| 新增组件 | 无 | **一个常驻进程 + unix socket** | 同 B，且要接管 stdio |
| 重复上游职责 | — | 部分重叠：thread 归属与上游 thread 列表有交集，增量是「跨账户/跨 agent 的全局视图」 | **重复**：把上游的会话持有与锁再实现一遍 |

### 12.3 我的判断：**方向合理，但应选 B（控制面），不要选 C**

**为什么不该选 C**：`codex app-server` 本身就是带 thread 存储与 **ad-store 单 writer 锁**的 daemon（`bridge/app-server.ts:359-367`）；
`qoder SDK daemon` 是上游给的 daemon 形态会话持有者（**注意：我们没有任何证据表明它有 writer 锁**，这条早先写过头了）。
再包一层持有 stdio，等于把它们的职责（线程存储、锁、会话恢复）复制一遍，还要额外承担
"我崩了所有 agent 一起死"（I-005 那类 3.7GB 泄漏也会变成我们的锅）。C 的唯一独有收益是 detach 执行连续，
而 P3 已经决定不做 supervisor。

**为什么 B 值得做**（它正好是前面几个问题的公共解）：

| 问题 | B 怎么解决 |
|---|---|
| 两个 Pi 互踩（G13） | 会话注册表：`repo+cwd → 谁在写`、`threadId → owner`；派发前查一次就够 |
| 并发上限 | 从"每个 Pi 各自 2 槽"变成"全局配额"，按账户数分配 |
| resume / new | 一个地方判断：有新输入→`resume` 同一 thread；`/new` 才建新会话；重启后按注册表恢复 |
| P3 多会话互不影响 | owner 登记在 broker，关掉一个只回收自己的会话与连接 |
| 插话不可达（exec/qoder） | broker 知道"这个会话现在有没有活着的连接/线程"，能回答"能不能插话"而不是猜 |

**B 必须守住的三条**（否则它会变成"第三种真相"）：

1. **broker 不存执行状态**：相位、终态、产物仍只由 §5.2 的 `commit` 流表达；broker 只存"会话→owner"这类**可重建**的注册信息。
2. **broker 不是单点**：它不在时每个 Pi 退回 A（自管），行为不变、只是失去全局视图。启动时按登记文件重建。
3. **broker 不读正文**：不解析报告、不判语义、不存对话内容（隐私与体积双重理由）。

### 12.4 落地顺序（不是现在做）

| 阶段 | 做什么 | 为什么这个顺序 |
|---|---|---|
| B3（本方案内） | 先做 **共享 registry 文件 + 文件锁**（G13）：`repo+cwd → owner + 意图摘要`，派发前读一次 | 成本 1–2 天，解决"互踩"这个最高频痛点；不引入新进程 |
| B4 之后评估 | 若多 Pi / 多终端场景真的常见，再把 registry 升级成 broker 进程（unix socket，控制面） | 有真实使用数据再决定要不要常驻进程；此时协议已经在用（文件即协议） |
| 不做 | C（持有 stdio 的 supervisor） | 与上游 daemon 重复，且 P3 已决定不做 |

### 12.5 一句话结论

**"一个中转进程管池子与 resume/new"方向是对的，但它的正确形态是"控制面"，不是"supervisor"**：
只回答"谁拥有哪个会话、还能开几个、该 resume 还是 new"，不搬字节、不存真相；
而我们现在**完全没有这一层**（池子、租约、daemon 登记都是每个 Pi 自己的进程内状态 + 只能用来清尸体的登记文件）。
第一步不是写进程，而是把"谁在写哪里"落成共享 registry（G13）。

---

## 附录 A 版本沿革

| 版本 | 内容 | 结局 |
|---|---|---|
| `PROPOSAL-V5` | 诊断 + 多文件单写点方案（七层、八条不变量、四批迁移） | §1–§4 已并入本文；§5–§7 被取代 |
| `PROPOSAL-V6` | 日志即真相方案（建在 `pi-durable` 上） | 全文已并入本文 |
| **本文** | 单一事实源：诊断 → 业界 → 差距 → 目标架构 → 裁决 → 迁移 → 度量 | 当前版本 |

两份旧文件保留在 `docs/` 作为决策痕迹，**不再更新**；所有修改只改本文。