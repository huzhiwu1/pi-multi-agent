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
| 一条会话一个文件 | 首行 header（`version/id/timestamp/cwd/parentSession`） | `:40-48,1080` |
| 条目 | 12 种 type；公共字段仅 `type/id/parentId/timestamp`，**无 seq** | `:55-60,183-194` |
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

## 6 自由度契约与裁决

### 6.1 什么交给 agent，什么由程序守

| 事项 | 交给谁 | 为什么 |
|---|---|---|
| 用什么工具、开多少、怎么组合 | **agent 自己** | 它自带 harness 比我们仿造得好；我们只记录事实 |
| 用哪些 MCP / skills | **agent 自己**（我们只做冲突检测与审计） | 现状已部分保留（`mount.ts`） |
| 会话怎么走、要不要 resume/fork | **agent 自己**（用它的原生 resume） | 我们只记 `threadId` 指针 |
| 报告写成什么样 | **agent 自己**（散文也行） | 结构化只是加分项（§6.3） |
| 进程/连接生命周期 | **程序** | 泄漏 3.7GB（I-005）、孤儿进程 |
| 投递是否送达 | **程序**（ack/retry/dropped 全留痕） | 模型无法自证收到 |
| 崩溃后到哪一步 | **程序**（日志 + 三明治） | 模型没有持久记忆 |
| 终态是什么 | **程序**（terminal task） | 唯一可信 |
| 是否越界（读仓外/写保护区/点浏览器） | **程序**（能力位 + 授权 + 审计） | 散文不是安全边界 |

**一句话**：**判断与创作归模型，记录与收口归程序。**

### 6.2 真相层：**C 混合**（语义用原语、外部进程适配与产物布局自己写、**storage 不自写**）

先说明一个被证据推翻的担心：引 `pi-durable` **不增加传递依赖**。

```
coding-agent deps: chord, pi-agent-core, pi-ai, pi-codemode, pi-mcp, pi-tui, photon-node, diff, typebox…
durable     deps: chord ^1.1, pi-ai ^1.1, photon 0.3.3, diff 8.0.4, typebox 1.3.27
```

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

## 7 迁移路线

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
| **B0 接原语** | 引入 `pi-durable` + `orchestration/port.ts`；跑通"假 task 落盘 + 重开续跑" | `kill -9` 后重开：task 仍在 `running` 且相位正确 | 开关关掉即回旧路径 | 重开后相位错 → 停 |
| **B1 派发改为 task** | 一次派发 = 一个自定义 task；外部 agent 作为外部副作用（三明治） | ① 三传输同一输入 → 同一组 entry 形状；② **压测门**：3 并发 × 100 事件/秒，记录 entry/marker 字节、commit p50/p99、`kill -9` 丢失条数；p99 超窗口或已提交进度回退即不通过 | 旧派发保留一版 | 压测不过 → 停 |
| **B2 通信改 Submission** | steer / ask / answer 全走 Inbox；`requestId` 去重 | 投递丢失用例：对方不消费 → `dropped` 进回执 | 双写一版 | 出现"投递成功但无记录" → 停 |
| **B3 派生替换** | 回执/看板/footer/成本改 `fold()`；删 `meta/result/heartbeat/checkpoint/attempts/questions` | 删文件后视图数值不变（用旧 run 回归） | 快照对比不过则回滚 | 任一数值变化 → 停 |
| **B4 放开自由度** | 去掉硬 schema 门槛、`pi_message` 仿造工具、exec 无 steering 的限制 | 真机 3 个任务：格式漂移不再返工，插话三条传输都可送达 | 开关 | 出现回执不可读 → 停 |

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
| commit p99（3 并发 × 100 事件/s） | 未测 | ≤ 窗口（200ms） | 压测脚本 |

---

## 附录 A 版本沿革

| 版本 | 内容 | 结局 |
|---|---|---|
| `PROPOSAL-V5` | 诊断 + 多文件单写点方案（七层、八条不变量、四批迁移） | §1–§4 已并入本文；§5–§7 被取代 |
| `PROPOSAL-V6` | 日志即真相方案（建在 `pi-durable` 上） | 全文已并入本文 |
| **本文** | 单一事实源：诊断 → 业界 → 差距 → 目标架构 → 裁决 → 迁移 → 度量 | 当前版本 |

两份旧文件保留在 `docs/` 作为决策痕迹，**不再更新**；所有修改只改本文。