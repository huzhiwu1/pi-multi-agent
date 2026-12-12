# PROPOSAL-V6：日志即真相的多 agent 编排

> **⚠ 历史文档，已合并进 [`PROPOSAL.md`](PROPOSAL.md)，不再更新。** 修改请只改 `PROPOSAL.md`。
>
> 状态：**历史**（已合并）。**取代 V5 §5–§7**（V5 §1–§4 的现状分析与业界基线仍然有效，本文不再重复）。
> 触发：用户要求 —— 原子化；一切从持久化日志派生；单一数据可信源；参考 Pi 的 jsonl 持久化；重复的砍掉；
> 能力单一、靠组合；**发挥外部 agent 原生 harness 的自由度**；**稳定性由程序负责，不交给模型**。
> 事实来源：三份只读侦察（Pi 的 jsonl 实现 / 我们的限制面 / 现状事实冗余）+ 本机复核 + Pi 的 `pi-durable` 规范。

---

## 0 人话版

**现在的做法**：我们给每个活建一个文件夹，往里扔 20 多种文件（回执、状态、进度、心跳、检查点、任务快照…）。
同一个事实（"成没成"、"走到哪步"、"花了多少"）在好几个文件里各写一份，读的人各挑一份用，于是**结论会打架**。
想学 Pi 那样"一份日志、其余全是派生"，但又自己发明了一套（半成品）。

**改成什么**：**只写一份日志，其余全部是"从这份日志算出来的视图"**。这份日志不是我们发明的——
Pi 已经有一个包 `@earendil-works/pi-durable`：它规定"对话、模型轮次、工具调用、你自己的状态，
**先落存储再展示**；进程死了，重开存储接着走"。Pi 自己的 subagent 就建在它上面。

**三个关键名词，一句话**：

| 词 | 人话 |
|---|---|
| **Entry（日志条目）** | 一件发生过的事，写完就不能改。一次派发=很多条 entry |
| **Task（任务）** | 有状态的活：等外部结果时"停着"，结果回来"接着走"，最后落在终态（终态记录**就是回执**） |
| **Effect sandwich（三明治）** | 先记"我要干了"→ 再去干 → 再记"干完了/干到哪"。中间进程死了，重开一看就知道"可能已经干了"，于是不会再重复干 |

**为什么这能同时满足你要的七件事**：

| 你要的 | 靠什么实现 |
|---|---|
| 原子化 | 一次 commit 原子写；entry 不可变；终态一次性写 |
| 日志派生一切 | 回执/看板/footer/成本/恢复 = 同一份日志的 `fold()`；删了能重建 |
| 单一可信源 | 除了日志 + 不可重建的产物（报告正文、补丁、验证输出），别的都不许当真相 |
| 重复的砍 | 现有的 20+ 文件里，绝大多数是日志的派生副本 → 删 |
| 能力单一 + 组合 | 7 个原子原语；`task/tasks/chain/dag/discuss` 只是它们的排列 |
| 发挥原生 harness | 我们不碰它的工具/MCP/审批/会话；只做"给指针、收事件、边界留证" |
| 稳定性靠程序 | 日志 + 三明治 + 幂等键 + 投递回执 + 判活，全是程序的事，跟模型输出格式无关 |

---

## 0.1 与 V5 的关系（承接表，别丢东西）

**V6 是替换，不是增量**：V5 的 §5（目标架构）、§6（裁决）、§7（迁移路线）作废；V5 的 §1–§4（现状基线 /
业界基线 / 结构债 S1–S8 / 能力缺口 C1–C6 / 与业界偏离 D1–D4）**仍然有效，本文引用不重复**。

替换时最容易"顺手丢掉"的东西，逐条列明去向：

| V5 的内容 | 在 V6 里 | 说明 |
|---|---|---|
| §1 五条判断（J1–J5） | **引用** | 现状分析不变：同一语义多套实现、决策在接入层、恢复不成体系、质量闸失明 |
| §2 现状基线 / §4.4 复核命令 | **引用** | 数字与复现命令照旧可跑 |
| §3 业界基线 | **引用** | 共识六条 + 争议五点不变 |
| §4 结构债 S1–S8 | **被 V6 覆盖并升级** | S1/S2（多实现、多写点）由"单一日志 + 原语"根治；S3（决策在接入层）见 §2.4.1；S5/S7/S8 见 §2.2 / §2.8 |
| §4 能力缺口 C1–C6 | **保留，见 §2.9** | 其中 C1（DAG 不能并行写）在 V6 里**变成可解决**（task 依赖 + worktree） |
| §5 七层分层 / 模块清单 | **替换为三段边界 + 原语** | V5 的七层是"我们自己的分层"；V6 的分层是"谁拥有真相" |
| §5 四个决策模块 | **保留两个，见 §2.4.1** | `planDispatch` 与 `decideConcurrency` 与"日志即真相"正交，必须活着 |
| §5 相位状态机 | **映射到原语的 task 相位** | `prepared→fenced→admitted→launched→settled` ⇒ task 的 `pending/running/waiting/completing/terminal` |
| §5.10 不变量 v2（八条） | **映射，见 §2.10** | 逐条对照，不丢保护 |
| §6 裁决 R1–R5 | **R1/R2 被取代，R3/R4/R5 保留，见 §4.5** | 共享板与 A2A 的结论不变 |
| §7 迁移四批 | **替换为 V6 §5 的五批** | 差别：V6 多了 B0（先接原语 + kill -9 用例） |
| §8 非目标 / §9 风险 / §10 度量 | **保留并更新** | 见 V6 §6 |
| §11 产品四问 | **保留，见 §6.1** | AGENTS.md 硬要求，不能因为换架构而丢 |

## 1 事实依据（改之前先认账）

### 1.1 Pi 的 jsonl 是怎么做的（侦察结果，带行号）

| 机制 | 做法 | 出处 |
|---|---|---|
| 一条会话一个文件 | `<时间戳>_<id>.jsonl`，首行 header（`version/id/timestamp/cwd/parentSession`） | `session-manager.ts:40-48,1080` |
| 条目 | 12 种 type；公共字段只有 `type/id/parentId/timestamp`，**没有 seq**，顺序由行序 + parentId 决定 | `session-manager.ts:55-60,183-194` |
| 写 | `appendFileSync` 追加一行；**无 fsync**；坏行跳过、坏尾主动补 `\n` 自愈 | `session-manager.ts:1187,646-668` |
| 派生 | 上下文、成本、名称、标签、分支路径**全部读时现算**，没有第二真相文件 | `session-manager.ts:476-583`、`usage-totals.ts:61-80` |
| 压缩 | compaction 只是**追加一条 entry**（带 `firstKeptEntryId` + 当时 system prompt 快照），旧内容永不删 | `session-manager.ts:1261-1287` |
| 分支 | `branch()` 只移动内存 leaf 指针；新枝是后续 append 自然形成的 | `session-manager.ts:1579-1584` |
| 索引 | 没有索引文件；列表只读 header（4KB）＋流式扫全文件 | `session-manager.ts:685-768,941-974` |
| 迁移 | header.version 链式迁移后整文件重写；未知字段保留、未知 type 不崩 | `session-manager.ts:287-339,439-466` |

**可直接借的三条**：leaf 指针 + parentId 实现"不改历史的分支"；压缩用 `firstKeptEntryId`（用 id 不用 index）；
坏尾自愈读取（最低成本把"崩溃半行"变成可恢复）。

### 1.2 Pi 已经把这套做成了库：`@earendil-works/pi-durable`

> "Conversations, model turns, tool calls, and your own state are committed to storage **before anything is shown**.
> If the process dies mid-turn, reopening the storage picks the work up where it stopped." —— `packages/durable/README.md`

它规定的八条不变量里有四条正是我们要的（`docs/spec.md:46-79`）：

- **一次 commit 原子**（记录 + 文档一起落）；
- **所有可见进度必然持久**（不存在"先给 UI 看、后落盘"）；
- **外部副作用不在事务里**（→ effect sandwich）；
- **entry 与 ID 不可变、不可复用**。

其他现成件：

| 件 | 作用 | 对我们的意义 |
|---|---|---|
| `defineTask`（`spec.md:1767-1800`） | 自定义任务：`pending/running/waiting/completing/terminal`，`waiting{on:[TaskId]}` + `JoinPolicy` | 一次派发 = 一个 task；「等谁」天然表达 chain/dag |
| terminal task record（`spec.md:1935-1966`） | 终态就是持久回执；一次性写"终态 + 结果 entry + 退文档 + 结 submissions" | **回执不用我们造** |
| Submissions / Inbox（`spec.md:2245-2295`） | `steer`/`followUp` 排队，`requestId` 去重，四态 `placed/queued/done/unanswered` | 解决我们"投递静默丢失" |
| Documents（Chord） | 可变状态 = 日志上的 delta + 定期 base | 看板/footer 从它读，不自己写文件 |
| JSONL backend（`spec.md:4914-4960`） | `main.jsonl` + sidecar，先写 sidecar 再写 marker；torn line 恢复；`fsync` 可选 | 我们要的落地形态 |
| 官方先例 | Pi 自己的 subagent：`createConversation(owned by task)` + `submit({requestId})` + `wait()` + 读 answer entry | `coding-agent/src/experimental/durable/subagent.ts:33-53` |

### 1.3 现状：一次 run 会碰到 20+ 个文件，同一事实有多份（侦察 C）

| 重复最严重 | 谁写 | 谁是事实 |
|---|---|---|
| 终态 | `meta.json`（`runner-settlement.ts:216` 直写 + `result-post.ts:58` 再原子覆盖）、`result.json`（同函数）、`receipt.json`（`finalize.ts:43`）、job 快照（`job-snapshots.ts`） | **四份，谁都不算准** |
| attempt | `attempts.json`（从 `bridge-events.jsonl` 收集）+ `attempt.json`（fencing） | 纯派生 + 运行语义混在一起 |
| 过程 | `events.jsonl`（上游原始）、`bridge-events.jsonl`（归一化）、`progress.log`（人读）、`boundary-events.jsonl`（框架边界） | 同一过程四种格式 |
| 最新值 | `heartbeat.json`、`checkpoint.json` | 都是 events 的**覆盖写投影** |

**结论**：除"报告正文 / 补丁 / 验证输出"这类不可重建的产物外，其余都能从一份日志算出来。

### 1.4 现状：我们压住了外部 agent 的哪些原生能力（侦察 B）

| 压制 | 位置 | 判定 |
|---|---|---|
| 强制报告 JSON schema + `submit_report` 唯一通道 | `core/report.ts:29-50`、`run/brief.ts:224` | **拦对**（I-003 散文重报 3 次仍失败） |
| repair 轮"零副作用"（有工具调用就杀掉、强制只读） | `bridge/runner.ts:121`、`orchestrator.ts:408-409` | 拦对（I-007 修复动过工作区） |
| 审批一刀切 `-a never` / `approvalPolicy:"never"` | `core/argv.ts:49`、`bridge/app-server.ts:355` | 拦对（无审批面时工具全拒，I-019） |
| 沙箱收窄 + 只读 roots 守卫 | `core/argv.ts:52-66` | 拦对（loopback 被禁的 25 个假回归） |
| 单 turn：一次派发开一个 thread，turn 完即 `thread/unsubscribe` | `app-server.ts:351,415,378` | 拦对（同 thread 双 writer 会撞） |
| **SDK 缺某能力 → 强制回退 exec** | `sdk-attempt.ts:47-71` | **存疑**：等于"换个 harness"，同一任务两条通道行为不一致 |
| **`pi_message` 仿造工具**（我们自己造的提问通道） | `bridge/report-mcp.ts:79-104` | **存疑**：历史上从未挂上过；pi-durable 的 Submission 才是原语 |
| **exec / qoder 完全无 steering 通道** | 只有 `app-server` 的 `turn/steer` | **拦错了**：插话能力变成"只有 codex 常驻模式才有" |
| `model/list` RPC 没用 | 协议里有（I-011） | 未用（可选修） |
| agent 自己的会话文件不用，自建 `codex-runs/` | `store/threads.ts` | 可接受：但应"引用"而非"复制事实" |

**结论**：该拦的（格式、副作用、审批、进程生命周期）继续拦；**不该拦的**（通信通道、提问原语、传输能力差异）要
改成"用程序保证等价"，而不是"没有就不给"。

---

## 2 目标架构

### 2.1 全景：三段边界，各管各的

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

**读法**：中间的 ② 是我们唯一拥有的部分；③ 里的一切我们**只读不接管**；① 永远只看到"一行状态 + 一个指针"。
虚线表示"存在但我们不干预"。

### 2.2 唯一写入口：所有事实只有一条路进存储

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

**规矩**：主干只有一条（`commit`）。旁路只有一类——**不可重建的产物**（正文、补丁、日志原件），
它们以"路径 + sha256 + 偏移量"记进日志，自身不进事务。

### 2.3 派生：删得掉，能重建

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

### 2.4 原子原语 + 组合（复杂动作不是新代码，是排列）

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

**判据**：新增一个"复杂动作"只许写"原语怎么排"，不许新增原语。反之，新增原语必须回答"哪个组合动作现在做不到"。

### 2.4.1 决策住在哪：`planDispatch` / `decideConcurrency` 仍然要活着

"日志即真相"只解决**记录**，不解决**判断**。V5 抽出的两个纯函数模块在 V6 里位置不变，只是输出物变了：

| 模块 | 输入 | 输出 | 与日志的关系 |
|---|---|---|---|
| `planDispatch` | 配置快照 + 路由 + 额度 + 最近 run | `specs[]` / `warnings[]` / `refusal` | **不写日志**；结果作为 task 输入被 commit（`task=pending` 的那条 entry） |
| `decideConcurrency` | `writers / git / lease / ceiling` | `limit / isolation / lockKey / queueCap` | 同上；隔离策略挂在 task 输入上，执行时读它 |

**为什么不能把它塞进 task 里**：决策要能**不启动任何进程**就被单测（六组合用例），而 task 是持久对象、
起 task 就要 commit。所以：**先纯函数决策，再落成一条 task 输入**。这条边界不许模糊。

### 2.5 一次派发：时序 + 每个箭头写什么日志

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

### 2.6 投递可靠性：谁都不能静默丢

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

### 2.7 文件布局：现状 → 目标

| 现状（20+） | 目标 | 处置 |
|---|---|---|
| `meta.json`、`result.json`、`receipt.json`、job 快照 | Session 的 task 记录 + 回执 render | **删**（回执按需 render，不常驻） |
| `events.jsonl`、`bridge-events.jsonl`、`boundary-events.jsonl`、`progress.log` | 一份 entries（+ 原始流的 sidecar） | **合并** |
| `heartbeat.json`、`checkpoint.json` | `fold()` 的最新值（document） | **删** |
| `attempts.json`、`attempt.json` | task 记录自身 + fencing 字段 | **删** |
| `threads.json`（跨 run） | 扫日志 + 索引（`resume` 用） | 降级为 cache |
| `questions.json`、`messages/*` | Submission/Inbox | **删** |
| `briefing.md` | 产物（agent 要读） | **留** |
| `report.md` / `response.md` / `commands.json` / `validation*` | 产物（唯一权威正文 + 指针） | **留其一，其余删** |
| `changes.patch`、`worktree` | 产物 | **留** |

---

### 2.8 观测与质量闸（沿用 V5 §5.9，改一处）

相位映射与心跳**进同一条 commit 流**（不再有 `heartbeat.json` 覆盖写）；`queued`/`awaiting` 两档相位保留；
`usage` 随 terminal task 一起落（不再从三个文件拼）。质量闸四项不变：对账（N 发起 ⇒ N 终态）、
跨传输字段一致、`kill -9` 故障注入、分类判定用原始输入 + 反向断言。

### 2.9 V5 的六个能力缺口，在 V6 里各归各位

| # | 缺口 | V6 里的处置 |
|---|---|---|
| C1 | DAG 强制全只读，并行写不可表达 | **变可解**：原语支持 `waiting{on:[TaskId]}`，写任务按依赖排序 + 各自 worktree ⇒ 并行写与 DAG 不再互斥。仍是"按批推进"，不是"自由抢" |
| C2 | 结构化 blocker / 待答问题 | 由 `submission/inbox` 承载（`queued/placed/done/unanswered`），`awaiting` 是 task 的非终态，不再是"猜" |
| C3 | 浏览器句柄 / 登录态 | **仍是能力位问题**：`capabilities.browser` + 显式授权 + 审计事件；本方案只提供位，不实现驱动 |
| C4 | 部署 / E2E / 数据清理权限 | 同上（`capabilities.deploy`）。判据：散文 brief 不是授权，授权必须是一条被 commit 的事件 |
| C5 | 跨仓 / 跨工作区全量验证 | 保留 `roots` 语义；产物侧记"验证输出的路径 + sha"，不复制正文 |
| C6 | 任务看板只读半成品 | 改为 `document` + `watch`：看板订阅已提交投影，不再各读各的文件 |

### 2.10 V5 八条不变量 → V6 映射（保护不能丢）

| V5 不变量 | V6 里靠什么保证 |
|---|---|
| ① 单一业务写路径 | 唯一 `commit(tx)`；终态只由 terminal task 记录表达 |
| ② 全操作边界证据 | 每个动作都是一条 entry（拒绝也写，带 `refusalStage`） |
| ③ 资源发现 + fencing | task 的 `ownership` + `abortRequested` + attempt 指纹（保留现有 `run-identity`） |
| ④ 版本化契约探测 | task `version` + `migrate()`（原语自带）；传输能力位由 probe 填 |
| ⑤ 终态对账 | 判据不变："要么有 terminal task，要么可被证明在飞（running/waiting + 未答 submission）" |
| ⑥ 机器执行授权 | 能力位 + 授权事件（不靠散文） |
| ⑦ 不可重放单元 + 足迹 | **effect sandwich + `snapshot` 原语**（这条 V6 比 V5 更强） |
| ⑧ 单向派生 | `fold()` 与 document watch；视图不写状态 |

## 3 自由度契约：什么交给 agent，什么由程序守

| 事项 | 交给谁 | 为什么 |
|---|---|---|
| 用什么工具、开多少、怎么组合 | **agent 自己** | 它自带 harness 比我们仿造得好；我们只记录事实 |
| 用哪些 MCP / skills | **agent 自己**（我们只做冲突检测与审计） | 现状已部分保留（`mount.ts`），继续 |
| 会话怎么走、要不要 resume/fork | **agent 自己**（用它的原生 resume） | 我们只记 `threadId` 指针 |
| 报告写成什么样 | **agent 自己**（散文也行） | 结构化只是"加分项"，不再是硬门槛（见 §4 裁决） |
| 进程/连接生命周期 | **程序** | 泄漏 3.7GB（I-005）、孤儿进程 |
| 投递是否送达 | **程序**（ack/retry/dropped 全留痕） | 模型无法自证收到 |
| 崩溃后到哪一步 | **程序**（日志 + 三明治） | 模型没有持久记忆 |
| 终态是什么 | **程序**（terminal task 记录） | 唯一可信 |
| 是否越界（读仓外、写保护区、点浏览器） | **程序**（能力位 + 授权 + 审计） | 散文不是安全边界 |

**一句话**：**判断与创作归模型，记录与收口归程序。**

---

## 4 裁决（含被证据改变的判断）

### 4.1 真相层：**C 混合**（语义用原语、外部进程适配与产物布局自己写、**storage 不自写**）

> 这一节改过一次：我最初裁 A（直接依赖不加区分），两个参与方独立收敛到 **C 混合**。
> 我采纳 C 的**实质**，但把其中一条（"storage 自己写"）裁掉了——理由见下。

先说明一个被证据推翻的担心：引 pi-durable **不增加传递依赖**。

```
coding-agent/package.json deps: chord, pi-agent-core, pi-ai, pi-codemode, pi-mcp, pi-tui,
                               photon-node, diff, typebox, …
durable/package.json deps:     chord ^1.1, pi-ai ^1.1, photon 0.3.3, diff 8.0.4, typebox 1.3.27
```

装 Pi 的人本来就有这套依赖，所以"太重"不成立。

**分工（这是最终口径）**

| 面 | 归谁 | 具体 |
|---|---|---|
| 记录面：`entry`（不可变事实）、`task`（相位状态机）、`submission/inbox`（投递）、`document`（可变状态）、`terminal task`（＝回执） | **用原语**（import） | 不照 spec 重写——重写会漂移（见下面的分歧 ②） |
| 外部进程适配：`spawn / watch / deliver / cancel / snapshot`（codex / qoder 子进程） | **我们写** | 原语只认模型轮次，不认外部 CLI；这层必须我们拥有 |
| 产物布局：`run 目录` 里放报告正文、补丁、验证输出、原始流 sidecar | **我们写** | 不可重建的东西不进事务，只记「路径 + sha256 + 偏移」 |
| **storage 后端**（marker 发布、坏尾恢复、sidecar 回收） | **用原语的 JSONL backend** | 自写等于把 `spec.md:4914-4960` 的协议重写一遍，那是它踩过坑的部分 |

**为什么不采纳"storage 自己写"**：保留 run 目录布局不需要自写后端——给后端指定落盘目录、产物文件并存即可。
自写的唯一收益是"目录形状看起来一样"，代价是重新实现 marker/torn-line/fsync 语义，**并且没有第二使用方交叉验证**。

**风险控制（三条）**

1. **端口隔离**：所有原语调用收进 `orchestration/port.ts`（`commit / scan / createTask / submit / watch`）。
   它 breaking 时只改这一个文件——翻转代价可控。
2. **版本钉死 + 跟版探测**：锁版本（它标 Experimental，npm 1.10 与本地 1.1 已有差异），CI 加"升级探测"。
3. **只用记录面**：`generation / compaction / tool rounds` 不用（我们的"生成"是外部子进程）。

**翻转条件（满足任意一条就退回自写 storage）**

- 原语的 JSONL backend **无法指定落盘目录**，或无法与 run 目录里的产物文件共存；
- 跟版探测显示 API breaking，且 `port.ts` 吸收不了（必须改业务代码）；
- 压测显示 commit p99 持续超过批量窗口，且窗口调参吸收不掉。

### 4.2 提交粒度：**里程碑立刻 commit + 进度窗口批量 + 原始流走 sidecar**

| 类别 | 粒度 | 例子 |
|---|---|---|
| 里程碑（决定能否正确恢复） | **立刻 commit，永不批量** | task 相位变化、提问/回答、终态、投递 `acked/dropped`、合并 |
| 进度细节 | 窗口批量（**200ms 或 32 条**，先到先提交） | 工具调用、消息增量、用量更新 |
| 原始上游字节 | 写 sidecar 文件，不进事务 | 日志以"路径 + 偏移量"记进 entry，事后可回放 |

**三条必须一起实现的细则**（缺任何一条，"最多丢一个窗口"就不成立）：

1. **终态/取消/关闭/异常路径强制 flush**：终态前必须把缓冲提交完，否则尾部的工具结果与用量会丢。
2. **缓冲不得对外展示**：footer 与看板只渲染"最近一次已提交"的投影；窗口内的缓冲对视图不可见。
   代价写清楚：**footer 最坏落后 ≈ 一个窗口 + 一次渲染节流（约 700ms）**，不假装实时。
3. **fsync 的口径**：JSONL 后端默认 `fsync: false`，它保证的是**进程崩溃**一致，不是**掉电/内核崩溃**。
   我们要在 README 与回执里写明这条边界，别让用户以为"落盘=不会丢"。

**容量预算**（按 100 条/秒、entry 约 256B、marker 约 128B 估）：200ms 窗口 ≈ 20 条/批，
每批约 5.1KiB、每秒 5 次 commit ≈ **26KB/s/agent**；突发到 32 条提前提交（上限约 8.3KiB/批）。
N 个 agent 近似线性增长。这些数字是**待压测校准的预算，不是实测值**——验收门见 §5 的 B1。

**为什么不每条都 commit**：JSONL 后端每次 commit 要写一个 main marker；每秒上百条事件会让 `main.jsonl`
膨胀到几 MB/分钟，`fsync: true` 时延迟更不可接受。**为什么不能只靠 sidecar**：终态与相位必须原子，
否则又回到"四个写点"。

**不变量改一句**（这是本方案唯一一处"降低"承诺的地方，必须写明）：

> 从"所有可见进度必然持久" → **"所有可见的相位必然持久；进度细节允许一个窗口的延迟，且必须能从 sidecar 补齐"**。

代价：崩溃最多丢 1 个窗口的**进度事件**（不影响终态、相位、投递结果）；footer 只渲染**已提交**状态，不假装实时。

### 4.3 自由度边界：结构化报告从"硬门槛"降为"加分项"

| 改动 | 现状 | 改成 | 依据 |
|---|---|---|---|
| 报告格式 | JSON schema 不符就返工（最多 3 次），repair 轮强制只读 | **散文也接受**；有结构化则更好 | 返工循环会改工作区（I-007）、烧额度（I-003 三次重报） |
| 验收 | 看回执字段 | 看**产物 + 足迹**（git diff / sha / 验证输出） | 产物不会说谎，字段会 |
| 审批 | 一刀切替决（`-a never`） | 声明式策略 + 审计事件（谁批准了什么进日志） | 无审批面时工具全拒是实测事实，替决不能取消；但要留下"当时用的什么策略" |
| 传输能力差异 | SDK 缺某能力 → 强制回退 exec | 缺能力 → **声明能力位**，由组合动作决定要不要换 | 回退等于"换个 harness"，同一任务两条通道行为不一致 |

### 4.4 讨论输入

| run | 议题 | 结果 | 存活方 | 失败方与原因 |
|---|---|---|---|---|
| `2ae296cc` | 提交粒度 | **B（窗口批量）** | qoder-fe（Kimi） | qoder-agent：未输出带 `claim` 的立场 JSON（I-055 同一形态） |
| `74f514ba` | 真相层依赖形态 | **C 混合**（一致同意，但两方对 C 的理解不同） | qoder-be / qoder-agent | 无 |

**`74f514ba` 的分歧与裁定**（两个参与方都投 C，但说的不是同一件事）：

| 参与方 | 它的 C 是什么 | 我为什么改口径 |
|---|---|---|
| qoder-be（Qwen） | import 原语语义 + **storage 自己写**（为了保留 run 目录布局） | run 目录布局用"指定存储目录 + 产物并存"就能达到，不必重写 marker/坏尾协议 |
| qoder-agent（DeepSeek） | **照 spec 自写语义层**，因此担心"spec 与实现不同步 → 照 spec 写错但测试全绿" | 这个担心是对的，所以语义层必须 import，不照 spec 重写 |

裁定结果：**语义 import、storage 用原语、只自写"外部进程适配 + 产物布局"**。两人的风险各自被吸收：
qoder-be 的布局需求由"指定目录"满足；qoder-agent 的漂移风险由"不重写语义"消除。
三条翻转条件写进 §4.1。

**存活方（qoder-fe）带来的四条实质修正，已并入 §4.2**：

1. **终态/关闭/异常必须强制 flush** —— 否则丢的不是"进度"而是"尾部事实"。
2. **缓冲不得对外展示** —— footer/看板只读已提交状态，最坏落后 ≈ 700ms；换来"看到的一定是真的"。
3. **`fsync: false` 的口径要写明** —— 保证进程崩溃一致，不保证掉电；不能让用户误以为"落盘=不丢"。
4. **窗口参数必须压测**，判据可证伪：真实多 agent、每 agent 100 条/秒下，
   若 commit p99 持续超过窗口，或"已提交的可见进度"发生回退 → 参数与实现被证伪，必须改。

它的容量估算（200ms ≈ 20 条/批、约 5.1KiB、26KB/s/agent）也已写进 §4.2，并标明"待实测校准"。

### 4.5 V5 的其余裁决，V6 继续沿用

| # | 裁决 | V6 状态 |
|---|---|---|
| R1 | 终态真源形态（V5 选多文件单写点） | **被取代**：改为 terminal task 记录 + `fold()` |
| R2 | durability 强度（V5 选现状增强、不重放） | **被强化而非推翻**：effect sandwich 就是"可续编排 + 不可重放单元"的原语级实现，仍不引入重放 |
| R3 | 传输实现：接线 `adapters/*`、删 if/else | **保留**，并且更彻底：传输差异进"能力位 + 失败分类"，回退不再等于换 harness |
| R4 | worker 协作：不做直连，上"共享板" | **保留为待办**：V6 的 `document` 天然就是共享板（同一 conversation 下可订阅），建议在 B3 后作为独立小项接上 |
| R5 | A2A/MCP：借语义不上 wire | **保留**：V6 借的正是 A2A 的"非终态 input-required"语义与 OTel 的 span 命名 |

## 5 迁移路线

| 批 | 内容 | 验收 | 回滚 |
|---|---|---|---|
| B0 接原语 | 引入 pi-durable（或同构最小层，按 §4 裁决）；跑通"一个假 task 落盘 + 重开续跑" | 断电模拟：`kill -9` 后重开，task 仍在 `running` 且相位正确 | 开关关掉即回旧路径 |
| B1 派发改为 task | 一次派发 = 一个自定义 task；外部 agent 作为外部副作用（三明治） | ① 三传输同一输入 → 同一组 entry 形状；② **压测门**：3 个并发 agent × 100 事件/秒，记录 entry/marker 字节、commit p50/p99、`kill -9` 后丢失条数；p99 超窗口或已提交进度回退即不通过 | 旧派发保留一版 |
| B2 通信改 Submission | steer / ask / answer 全走 Inbox；`requestId` 去重 | 投递丢失用例：对方不消费 → `dropped` 进回执 | 双写一版 |
| B3 派生替换 | 回执/看板/footer/成本改为 `fold()`；删 `meta/result/heartbeat/checkpoint/attempts/questions` | 删文件后视图数值不变（用旧 run 做回归） | 快照对比不过则回滚 |
| B4 放开自由度 | 去掉硬 schema 门槛、`pi_message` 仿造工具、exec 无 steering 的限制 | 真机跑 3 个任务：格式漂移不再返工，插话三条传输都可送达 | 开关 |

---

## 6 非目标 / 风险 / 度量

### 6.1 产品四问（AGENTS.md 硬要求，换架构也不能省）

| 问题 | 答案 |
|---|---|
| **服务谁** | 所有把 Pi 当主控台、把外部 CLI 当执行手的人。本轮不引入任何"某台机器才成立"的事实（账户数、模型名、路径） |
| **默认值对没配置的人是否安全** | 安全：不改变选路默认值；日志/派生是内部实现；放开自由度（§4.3）以"结构化报告加分"实现，不削弱对没配 reporter 的 agent 的兼容 |
| **代价谁承担** | 常规单次派发：多一次 commit（里程碑，约几百字节）+ 200ms 窗口的批量写（约 26KB/s/agent）。**无人使用时不产生任何写入**（task 未创建就没有日志） |
| **换台机器还成立吗** | 无服务端、无 DB、无外网；后端是文件（JSONL），`fsync` 可配；Windows 走 Node 的等价文件操作；未装某 CLI 时对应能力位为 false，组合动作会跳过而不是崩 |

**非目标**：worker↔worker 直连（仍走主 agent 裁判，共享板见 §4.5 R4）；A2A 当内部协议；服务端/多租户；自动合并。

**风险**：pi-durable 标 Experimental（版本固定 + CI 跟版）；外部 agent 不是它的模型（我们只能当"外部副作用"，
所以它的 generation/compaction 用不上）；提交粒度选错会写放大或丢进度（见 §4）。

**度量**：一次 run 的持久化文件数（20+ → ≤4）；"同一事实"的写点数（4 → 1）；投递静默丢弃（不可观测 → 0）；
崩溃后可回答"走到哪一步"（部分 → 100%）；加一个 agent / 传输的 diff（18 文件 → ≤3）。