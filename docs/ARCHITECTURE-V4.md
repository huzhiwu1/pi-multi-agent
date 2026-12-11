# ARCHITECTURE-V4：两轮评审后的终版

> 评审：Kimi-K3.1-Pro（第一轮）· DeepSeek-V4-Pro（第二轮，167.9s / 9.71 credits）
> 参考：Claude Code agent teams
>
> 两轮评审共发现 **21 个具体问题**（3 个不变量遗漏 + 5 个耦合残留 + 6 个场景漏洞 + 7 个接口缺口）。
> 本版逐一修正，标注修订来源（K=Kimi, D=DeepSeek）。

---

## 0. 图例（全文通用）

```
┌──────────┐    实体（进程 / 模块 / 文件）
│ 实体名   │
└────┬─────┘
     │  写入/调用
     ▼
┌──────────┐
│ 目标     │
└──────────┘

- - - - →  异步消息（消息队列 / steer 投递）
──────→  同步调用（函数调用 / spawn）
══════►  事件订阅（LifecycleEventBus.emit → subscriber.onEvent）
  ~~~>  晚绑定注入（派发时 brief.§2）
```

---

## 0.1 为什么 V3 不够：历史 bug 聚类

```mermaid
pie title 四类 bug 的定位轮次分布（共 72 轮）
    "B：边界静默（11轮）" : 11
    "A：双路径不一致（5轮）" : 5
    "C：假设新鲜状态（3轮）" : 3
    "D：外部契约漂移（3轮）" : 3
```

| 模式 | 轮次 | 事例 | V4 的对策 |
|---|---|---|---|
| A：双路径不一致 | 5 | steer/cancel/merge 只有命令、返工只修 exec、双读路径 | ① 单一业务写路径 |
| B：边界静默 | 11 | MCP 起不来（4轮）、额度四层短路（5轮）、CI 连挂、截图丢/tmp、steer 投递静默 | ② 全操作边界证据 + ⑤ 终态对账 |
| C：假设新鲜状态 | 3 | worktree 残留污染、creates 不区分残留、agent 没角色 | ③ 资源发现 + fencing |
| D：外部契约漂移 | 3 | 键位冲突、mcpToolPolicies 位置、散文容忍越权、端口返回裸 string | ④ 版本化契约探测 |

### 三端中继——V3 最大的效率瓶颈

```mermaid
sequenceDiagram
    participant FE as 前端 agent
    participant Pi as Pi 主 agent
    participant BE as 后端 agent

    Note over FE,BE: V3：三端中继（3-4 轮往返）

    FE->>FE: 遇到后端接口问题
    FE->>Pi: blocker("接口返回什么？")
    Pi->>BE: delegate("查后端接口")
    BE->>Pi: report("返回 /v2/route")
    Pi->>FE: codex_answer("/v2/route")

    rect rgb(240, 255, 240)
        Note over FE,BE: V4：共享板直接读（0 轮中继）
        BE->>Board: pi_report + pi_message(discovery)
        FE->>Board: brief.§2 自动注入
    end
```

---

## 0.2 架构全景（端口-适配器-事件总线）

```
                       ┌──────────────────────────┐
                       │        Pi 主 agent        │
                       │   delegate / steer /      │
                       │   answer / approve /      │
                       │   merge / context-pack    │
                       └────────────┬─────────────┘
                                    │ 同步调用
                       ┌────────────▼─────────────┐
                       │     ControlService        │
                       │  (orchestrator + dag)     │
                       │  ★ 唯一业务写路径          │
                       │  dispatch/steer/cancel/   │
                       │  merge/answer/approve/    │
                       │  reject/discover/reconcile│
                       └──┬────────┬──────┬───────┘
                          │        │      │
             ┌────────────▼─┐  ┌──▼──────▼──┐  ┌──────────────┐
             │  MessagePort │  │ SpawnPort  │  │ ArtifactPort │
             │  push/read/  │  │ launch/    │  │ acceptReport/│
             │  reply/mark/ │  │ connect/   │  │ gatherContext│
             │  route       │  │ onExit     │  │ /updateDag/  │
             │              │  │            │  │ exportLeftover│
             └──────┬───────┘  └─────┬──────┘  └──────┬───────┘
                    │               │                │
   ┌────────────────▼───┐  ┌────────▼────────┐  ┌────▼──────────┐
   │ MessageRelay       │  │ BoundaryEvidence │  │ ContextPack   │
   │ (steer / queue)    │  │ (spawn/connect/  │  │ (模块/提交/    │
   │                    │  │  report/steer/   │  │  约定/上游)    │
   │                    │  │  cancel/merge    │  │               │
   └────────────────────┘  └─────────────────┘  └───────────────┘

   ┌────────────────────────────────────────────────────────────┐
   │               LifecycleEventBus（emit / subscribe）         │
   │  TaskStarted → TaskProgress → TaskCompleted → TaskFailed   │
   │  TaskCancelled → PlanSubmitted → PlanApproved → PlanRejected│
   │  MessageSent → MessageDelivered → AgentBlocked → AgentIdle │
   │  BoundaryAnomaly                                           │
   └──────┬─────────────────────────────────────────────────────┘
          │ subscribe(eventType, handler)
   ┌──────▼──────┐  ┌──────────────┐  ┌──────────────────┐
   │ Visibility  │  │ QualityHooks │  │ ContractChecks   │
   │ (页脚/board │  │ (完成门禁/   │  │ (版本化探测/     │
   │  /messages) │  │  空闲门禁)    │  │  键位/API断言)   │
   │             │  │              │  │                  │
   │ ★ 只读呈现  │  │ ★ 通过 CS    │  │ ★ 安装/升级时跑  │
   │             │  │   写反馈      │  │                  │
   └─────────────┘  └──────────────┘  └──────────────────┘
```

**修正**（D: 耦合环）：① LifecycleEvent 从判别联合类型改为 EventBus（有 emit/subscribe API）；② QualityHooks 不直接写反馈——通过 ControlService 写；③ Visibility 只读呈现，不承担业务状态修改。

---

## 1. 六条不变量

| # | 不变量 | 判据 | 防止什么 |
|---|---|---|---|
| ① | **单一业务写路径** | dispatch/steer/cancel/merge/answer/approve/reject 全部只有 ControlService 一个实现；命令和工具只是薄适配器；**QualityHooks 通过 CS 写反馈，不直接写** | A 类：双路径不一致 |
| ② | **全操作边界证据** | spawn/connect/report/message/steer/cancel/merge/answer 八种操作均自动留痕到 meta.json；取证失败本身必须可见 | B 类：静默失败 |
| ③ | **资源发现 + fencing** | worktree/messages/dag 三类持久资源在复用前先 discover()；校验 ownerPid + attemptId + 进程活性；旧写者存活且 attemptId 不同 → 拒绝 | C 类：残留污染、creates 冲突、PID 复用误判 |
| ④ | **版本化契约探测** | CI + 安装 + 版本变化时绑定实际 bin/SDK 版本探测；端口契约使用结构化类型而非裸 string；未知版本不得默认兼容 | D 类：外部契约漂移 |
| ⑤ | **终态对账** | 每次 spawn/message/task 最终落盘 completed/failed/waiting（无 unknown）；恢复时：读 report.status 区分 completed/failed、ownerPid 存活且超时→failed | 额度假信号、job 假 running、报告未到达 |
| ⑥ | **机器执行授权** | 权限由 sandbox + tool schema + 路径策略执行；权限提升显式操作+审计；散文 brief 不是安全边界 | 只读沙箱里点按钮、agent 误删文件 |

**修正**（K+D）：① 补 answer/approve/reject；② 从四点扩为八点（补 steer/cancel/merge/answer）；③ 补 attemptId 校验 + PID 复用防护 + messages/dag 场景；⑤ 取消 unknown 态，补 report.status 读取 + 存活超时。

---

## 2. 模块接口清单

### 2.1 ControlService（orchestrator）—— 唯一业务写路径

```typescript
interface ControlService {
  // 派发
  dispatch(spec: TaskSpec, ctx: SpawnContext): Promise<RunResult>;
  
  // 控制（全部操作都在这，命令和工具只是薄适配器）
  steer(runId: string, message: string): Promise<SteerResult>;
  cancel(runId: string): Promise<CancelResult>;
  merge(runRef: string, opts: MergeOpts): Promise<MergeResult>;
  answer(questionId: string, body: string): Promise<AnswerResult>;
  
  // 计划审批（§3.6 状态机）
  approve(runId: string): Promise<ApproveResult>;
  reject(runId: string, reason: string): Promise<RejectResult>;
  
  // 资源发现（③ fencing 的前置步骤）
  discover(runDir: string): DiscoverResult;
  
  // 终态对账（⑤ 恢复时校正 stalled）
  reconcile(): Promise<ReconcileReport>;
  
  // 只读查询（不走写路径）
  readMessages(runId: string): ChannelMessage[];
  readDagManifest(batchDir: string): DagManifest | undefined;
  readBoundaryLog(runId: string): BoundaryHook[];
}

interface DiscoverResult {
  runDir: string;
  ownerPid?: number;
  attemptId?: string;
  ownerAlive: boolean;
  stale: boolean;       // 旧 owner 已死 → 可复用
  leftover?: string;    // leftover patch 路径
}

interface TaskSpec {
  task?: string; files?: string[]; creates?: string[];
  agent?: "codex" | "qoder"; profile?: string; role?: string;
  sandbox?: "read" | "workspace"; worktree?: boolean;
  needs?: string[]; planOnly?: boolean;
  constraints?: string[]; acceptance?: string[];
  context?: string; verify?: string; maxTools?: number;
}

interface RunResult {
  status: "completed" | "failed" | "blocked" | "awaiting" | "waiting";
  runDir: string; threadId?: string;
  durationMs?: number; cost?: number;
  changedFiles?: string[];
}
```

### 2.2 MessagePort —— 消息队列端口

```typescript
interface MessagePort {
  push(runDir: string, msg: ChannelMessage): void;
  readAll(runDir: string): ChannelMessage[];
  unanswered(runDir: string): ChannelMessage[];
  reply(original: ChannelMessage, body: string): ChannelMessage;
  
  // 投递标记（幂等）
  markSent(runDir: string, msgId: string): void;
  isSent(runDir: string, msgId: string): boolean;
  
  // 跨 run 路由（to: "task-<id>" → 目标 run 的队列）
  route(msg: ChannelMessage, dagManifest: DagManifest): string | undefined;
}

interface ChannelMessage {
  id: string;
  from: "agent" | "lead";
  to: string;           // "lead" | "agent" | "task-<id>"
  type: "question" | "answer" | "blocker" | "discovery" | "info";
  body: string;
  ts: number;
  replyTo?: string;
}
```

**修正**（D）：补 markSent/isSent（对应磁盘 .sent 文件）；补 route（task-<id> 跨 run 路由）。

### 2.3 SpawnPort —— 进程管理端口

```typescript
interface SpawnPort {
  launch(spec: TaskSpec, ctx: SpawnContext): Promise<SpawnSession>;
  // daemon 复用 / 孤儿回收（补 D）
  connect(runId: string): SpawnSession | undefined;
}

interface SpawnSession {
  runId: string;
  status: "running" | "completed" | "failed" | "awaiting";
  availableTools: string[];
  deliverMessage(msg: ChannelMessage): Promise<{ delivered: boolean; method: string }>;
  abort(): void;
  // 进程退出通知（补 D：AgentIdle 的来源）
  onExit: (handler: (code: number | null) => void) => void;
}

interface SpawnContext {
  cwd: string; runDir: string;
  agent: "codex" | "qoder"; profile: string;
  sandbox: "read" | "workspace" | "full";
  worktree?: string; signal?: AbortSignal;
}
```

**修正**（D）：补 connect（daemon 复用）；补 onExit（AgentIdle 的来源）。

### 2.4 ArtifactPort —— 产物端口

```typescript
interface ArtifactPort {
  // 报告
  acceptReport(runDir: string, payload: ReportPayload): { ok: boolean; error?: string };
  readReport(runDir: string): AgentReport | undefined;
  
  // DAG
  updateDagNode(batchDir: string, nodeId: string, status: DagNodeStatus, upstream: UpstreamResult[]): void;
  readDagManifest(batchDir: string): DagManifest | undefined;
  
  // 上下文（返回结构化 ContextPack，不返回裸 string）
  gatherContext(opts: ContextPackOpts): ContextPack;
  
  // 残留导出（③ fencing）
  exportLeftover(worktree: string, runDir: string): string | undefined;
  
  // 计划产物（§3.6 审批流）
  writePlan(runDir: string, plan: PlanDocument): void;
  readPlan(runDir: string): PlanDocument | undefined;
}

type DagNodeStatus = "pending" | "running" | "completed" | "failed" | "blocked" | "waiting";

interface UpstreamResult {
  from: string; summary: string; changedFiles: string[];
}

interface ContextPack {
  text: string;
  sections: { heading: string; body: string }[];
  upstreamBoard?: string;
}

interface ContextPackOpts {
  task?: string; files?: string[]; cwd: string;
  maxChars?: number;
  upstream?: UpstreamResult[];
}

interface PlanDocument {
  steps: { file: string; action: string; verify: string }[];
  risks: string[];
  submittedAt: number;
}

interface ReportPayload {
  status: string; summary: string; report?: string;
  changedFiles?: string[]; commands?: { cmd: string; exit: number }[];
  evidence?: { note?: string; path?: string; lines?: [number, number] }[];
  blocker?: string;
}
```

**修正**（D）：gatherContext 返回 ContextPack 而非裸 string（防止 D 类契约漂移）；补 exportLeftover、writePlan/readPlan；updateDagNode 的 status 改为 tagged union。

### 2.5 LifecycleEventBus —— 事件总线

```typescript
interface LifecycleEventBus {
  emit(event: LifecycleEvent): void;
  subscribe(types: LifecycleEvent["type"][], handler: (event: LifecycleEvent) => void): () => void;
}

type LifecycleEvent =
  | { type: "TaskStarted"; runId: string; taskId: string }
  | { type: "TaskProgress"; runId: string; phase: string }
  | { type: "TaskCompleted"; runId: string; report: AgentReport }
  | { type: "TaskFailed"; runId: string; error: string; runDir: string }
  | { type: "TaskCancelled"; runId: string; reason: string }
  | { type: "PlanSubmitted"; runId: string }
  | { type: "PlanApproved"; runId: string }
  | { type: "PlanRejected"; runId: string; reason: string }
  | { type: "MessageSent"; runId: string; msg: ChannelMessage }
  | { type: "MessageDelivered"; runId: string; msgId: string; method: string }
  | { type: "AgentBlocked"; runId: string; msgId: string }
  | { type: "AgentIdle"; runId: string }
  | { type: "BoundaryAnomaly"; runId: string; hook: BoundaryHook };

interface BoundaryHook {
  kind: "spawn" | "connect" | "report" | "steer" | "cancel" | "merge" | "answer";
  ok: boolean;
  detail: string;
  ts: number;
}

interface AgentReport {
  status: "completed" | "failed" | "blocked" | "partial";
  summary: string;
  report?: string;
  changedFiles: string[];
  commands?: { cmd: string; exit: number }[];
  evidence?: { note?: string; path?: string }[];
  blocker?: string;
  nextStep?: string;
}
```

**修正**（D）：从判别联合类型改为 EventBus 接口（有 emit/subscribe）；补 MessageDelivered/TaskCancelled/PlanSubmitted/PlanApproved/PlanRejected；AgentReport 结构化。

---

## 3. 关键场景（含边界修正）

### 3.1 派发生命周期（完整 10 步 + 失败分支）

```mermaid
sequenceDiagram
    participant Pi as Pi 主 agent
    participant CS as ControlService
    participant SP as SpawnPort
    participant MP as MessagePort
    participant AP as ArtifactPort
    participant Bus as EventBus
    participant AG as agent

    Pi->>CS: dispatch(spec, ctx)
    CS->>CS: ① 解析角色 + profile + sandbox
    CS->>CS: ② discover() + fencing
    Note over CS: ownerPid 存活且 attemptId 不同 → 拒绝
    CS->>AP: ③ gatherContext(task, files) → ContextPack
    CS->>CS: ④ buildBriefing(spec, pack)
    CS->>SP: ⑤ launch(spec, ctx)
    
    alt launch 失败
        SP-->>CS: error
        CS->>Bus: emit(TaskFailed, error)
    else launch 成功
        SP-->>AG: spawn agent 进程
        SP->>Bus: emit(TaskStarted)
        SP->>CS: ⑥ availableTools
        CS->>MP: ⑦ push(upstream discovery)
        AG->>MP: ⑧ pi_message / pi_report
        MP->>Bus: emit(MessageSent)
        AG->>AP: ⑨ pi_report → report.json
        AP->>Bus: emit(TaskCompleted)
        CS->>CS: ⑩ 终态对账
    end
```

**修正**（D）：补 launch 失败分支 → TaskFailed；补 MessageSent 事件发射。

### 3.2 并行任务 + parking 机制（补 D）

```mermaid
sequenceDiagram
    participant Pi
    participant CS as ControlService
    participant Board as 共享板
    participant A as agent A (后端)
    participant B as agent B (前端)

    Pi->>CS: dispatch(A: "修 API", needs=[])
    CS->>Board: dag: A → running, ownerPid=P1
    A->>Board: pi_report(summary:"API 完成", changedFiles:["api.ts"])
    Board->>Board: dag: A → completed

    Note over Pi: A 还在跑时 B 就可以派发——parking

    Pi->>CS: dispatch(B: "修前端", needs=["fix-api"])
    CS->>CS: B 的 needs 未全部满足 → status=parked
    Note over CS: B 不 spawn，等 A 完成事件

    Board->>Bus: emit(TaskCompleted, A)
    Bus->>CS: 订阅者 CS 收到 → needs 检查
    CS->>CS: B 的 needs 全部满足 → 放行
    CS->>CS: discover() → fencing OK
    CS->>SP: launch(B)
    Note over B: brief.§2 自动注入 A 的结果
```

**修正**（D）：原来 §3.2 是串行的（B 在 A completed 后才 dispatch）——改为真并行：B 先 dispatch，parking 等 needs，A 完成后自动放行。

### 3.3 完成门禁（修正不可达 CHK1）

```mermaid
flowchart TD
    EV1["AgentIdle 事件"] --> IDLE["空闲门禁: agent 完成但未提交报告？"]
    IDLE -->|"超过 60s 无报告"| ASK["CS.steer: 追问进度"]
    IDLE -->|"超过 300s 无报告"| FAIL_IDLE["CS 标记为 failed: agent 未提交报告"]
    
    EV2["TaskCompleted 事件"] --> CHK{"changedFiles 非空时有对应 patch？"}
    CHK -->|否| FAIL["CS 返回 feedback: 缺 patch"]
    CHK -->|是| CHK2{"有 blocker 消息未答复？"}
    CHK2 -->|是| WARN["CS 标记 warning: 仍有 N 条未答 不阻止完成"]
    CHK2 -->|否| CHK3{"verify 命令存在且 exit != 0？"}
    CHK3 -->|是| FAIL
    CHK3 -->|否| PASS["CS 标记 completed"]
```

**修正**（D）：① 删除不可达的「report.json 到达？→否」——TaskCompleted 只在 report.json 到达后发射，该分支永假；② 补 AgentIdle → 空闲门禁（超过 300s 无报告 → failed）；③ 反馈通过 CS 写，不绕过。

### 3.4 Fencing（补 attemptId + PID 复用防护）

```mermaid
flowchart TD
    ATTEMPT["新 attempt 请求复用 worktree"] --> DISCOVER["CS.discover(runDir)"]
    DISCOVER --> OWNER{"meta.json 有 ownerPid？"}
    OWNER -->|无| OK["放行（首次使用）"]
    OWNER -->|有| SAME{"attemptId 相同？"}
    SAME -->|是| OK["同一 attempt 的合法重试 放行"]
    SAME -->|否| ALIVE{"ownerPid 进程存活？"}
    ALIVE -->|否| STALE["标记为残留 → exportLeftover → 可复用"]
    ALIVE -->|是| REJECT["拒绝: 旧 attempt (pid, attemptId) 仍在运行"]
    
    OK --> WRITE["写入 ownerPid + attemptId + startedAt"]
    STALE --> WRITE
```

**修正**（D）：① 补 attemptId 校验——同一 attempt 的合法重试不能误拒；② 补 startedAt 时间戳——PID 复用场景下，startedAt 差距 > 进程最大存活时间 → 判定为不同进程。

### 3.5 终态对账（取消 unknown，补 status + 超时）

```mermaid
flowchart TD
    RECOVER["Pi 重启 / CS.reconcile()"] --> SCAN["扫描所有 run 目录"]
    SCAN --> EACH{"每个 run:"}
    EACH --> HASREPORT{"有 report.json？"}
    HASREPORT -->|是| READSTATUS["读 report.status"]
    READSTATUS --> COMPLETED["completed → 终态"]
    READSTATUS --> FAILED_R["failed/blocked → 终态"]
    HASREPORT -->|否| HASSPAWN{"meta 有 spawn 记录？"}
    HASSPAWN -->|否| NO_RECORD["无记录: 标记为 failed 原因: 无 spawn 证据"]
    HASSPAWN -->|是| ALIVE{"ownerPid 存活？"}
    ALIVE -->|是| WAITING["标记为 waiting 超时 600s → 追问 追问后仍 waiting → failed"]
    ALIVE -->|否| STALE["标记为 failed 原因: agent 进程已消失"]
```

**修正**（D）：① 取消 unknown 态——只有 completed/failed/waiting；② 读 report.status 区分 completed/failed；③ waiting 有超时（600s→追问，追问后仍 waiting→failed）；④ 无 spawn 记录 → failed（不等）。

### 3.6 计划审批流（补 cancel + 产物 + 事件）

```mermaid
stateDiagram-v2
    [*] --> planning: Pi dispatch(planOnly:true)
    planning --> awaitingApproval: agent 提交计划
    awaitingApproval --> revising: Pi reject(reason)
    awaitingApproval --> approved: Pi approve()
    awaitingApproval --> cancelled: Pi cancel() 或 agent 死亡超时
    revising --> awaitingApproval: agent 提交修订
    revising --> cancelled: 修订超过 3 轮
    approved --> implementing: Pi resume 进入实现
    implementing --> [*]: pi_report 提交
    cancelled --> [*]: 清理 + emit(TaskCancelled)
```

**修正**（D）：① 补 cancel/agent 死亡超时 → cancelled；② 修订上限 3 轮；③ 计划产物写入 runDir/plan.json（ArtifactPort.writePlan）；④ 每次状态变更 emit 事件（PlanSubmitted/PlanApproved/PlanRejected/TaskCancelled）。

### 3.7 消息生命周期（question → answer，不阻塞）

```mermaid
sequenceDiagram
    participant AG as agent
    participant MC as MessagePort
    participant Disk as messages/
    participant PI as Pi

    AG->>AG: 遇到未知——但还能继续做别的
    AG->>MC: pi_message({type:"question", body:"preferRescue 的冷却分支？"})
    MC->>Disk: 写 msg-003.json
    MC-->>AG: "已发送（不阻塞）"
    AG->>AG: 继续做其他能独立完成的部分

    PI->>Disk: 读队列 → 未答的 msg-003
    PI->>MC: CS.answer("msg-003", "preferRescue 只在…")
    MC->>Disk: 写 msg-004.json (type:answer, replyTo:msg-003)
    MC->>Disk: markSent(msg-004) → msg-004.sent
    
    AG->>AG: 下一轮读到 answer → 继续修
```

### 3.8 MCP 起不来 → 第一轮就定位

```mermaid
sequenceDiagram
    participant SP as SpawnPort
    participant BE as BoundaryEvidence
    participant Meta as meta.json
    participant AG as agent

    SP->>SP: launch agent 进程
    SP->>BE: spawnHook: exit 0 in 1200ms
    BE->>Meta: {boundary:{events:[{kind:"spawn",ok:true}]}}

    AG->>AG: MCP 握手——chrome-devtools 连不上
    SP->>BE: connectHook: 预期 [chrome-devtools,pi-report] 实际 [pi-report]
    BE->>Meta: {boundary:{events:[{kind:"connect",ok:false,
    BE->>Meta:   detail:"断开：chrome-devtools"}]}}

    Note over Meta: Pi: "connect 失败，spawn 成功 → MCP 握手问题"
```

---

## 4. 具体示例

### 4.1 前后端通过共享板协作

```
// agent A 调用 pi_report:
{
  "status": "completed",
  "summary": "API 路由修复完成。根因：preferRescue 对冷却态的返回分支缺失。",
  "changedFiles": ["routing.ts"],
  "evidence": [{ "note": "17/17 tests passing" }]
}

// agent A 同时调用 pi_message:
{ "to": "lead", "type": "discovery",
  "body": "dispatch-defaults.ts:142-160 对 preferRescue 有额外约束" }

// dag.json 自动更新:
{ "nodes": [{ "id": "fix-api", "status": "completed",
    "ownerPid": 12345, "attemptId": "attempt-1",
    "upstream": [{ "summary": "API 完成", "changedFiles": ["routing.ts"] }],
    "discoveries": [{ "body": "dispatch-defaults.ts:142-160 有额外约束" }]
}]}

// agent B 的 briefing.md 自动包含:
// ## 2 上游结果
// ### fix-api 已完成
// - 结论：「API 完成。根因：preferRescue 缺失」
// - 改动：routing.ts
// - 发现：dispatch-defaults.ts:142-160 对 preferRescue 有约束
// 基于以上结果继续——不要重复改这些文件
```

### 4.2 终态对账（恢复场景）

```
Pi 重启 → CS.reconcile():

run-1/  meta: { ownerPid: P1, attemptId: "a1" }
        report: { status: "completed" }  → completed ✅

run-2/  meta: { ownerPid: P2, attemptId: "a2", startedAt: T }
        report: 不存在
        process.kill(P2, 0) → ESRCH（进程已死）
        → failed: "agent 进程消失，未提交报告"

run-3/  meta: { ownerPid: P3, attemptId: "a3", startedAt: T }
        report: 不存在
        process.kill(P3, 0) → 成功，elapsed = now - T = 800s
        → waiting → steer 追问 → 再等 600s
        → 仍 waiting → failed: "agent 超时未提交报告"
```

---

## 5. 文件系统布局（V4 最终态）

```
~/.pi/agent/codex-runs/<run-id>/
├── briefing.md
├── meta.json          # { boundary:{events}, ownerPid, attemptId, startedAt, mcpServers }
├── messages/          # 消息队列
│   ├── msg-001.json   # agent→lead: question
│   ├── msg-002.json   # lead→agent: answer (replyTo: msg-001)
│   ├── msg-001.sent   # 投递标记（markSent）
│   └── msg-003.json   # agent→task-B: discovery
├── config/mcp.json
├── report.json        # 最终报告（含 status 字段）
├── plan.json          # 计划产物（审批流）
├── receipt.json
├── verify.log
├── worktree-leftover.patch  # exportLeftover 导出
├── evidence/           # agent 采集的证据
├── events.jsonl
├── progress.log
└── last.md

~/.pi/agent/codex-runs/batch-<uuid>/
└── dag.json
    { "schemaVersion": 2, "batchId": "...",
      "nodes": [{ "id": "...", "status": "completed|failed|waiting",
        "needs": [], "ownerPid": N, "attemptId": "...", "startedAt": T,
        "upstream": [...], "discoveries": [...], "openQuestions": [...] }] }
```

---

## 6. 与 agent teams 的最终对齐

| agent teams 能力 | V4 做法 | 状态 |
|---|---|---|
| teammate 互发消息 | 消息队列 + 共享板（异步等价） | ✅ |
| 共享任务列表 | DAG + 上游注入 + parking 机制 | ✅ |
| 计划审批流 | Planning→Awaiting→Revising/Approved/Cancelled 状态机 + plan.json + 事件 | ✅ |
| 完成/空闲门禁 | TaskCompleted: patch+verify 门禁；AgentIdle: 超时追问→failed | ✅ |
| 边界取证 | 八种操作（spawn/connect/report/message/steer/cancel/merge/answer）全留痕 | ✅ |
| 上下文自动采集 | context-pack（模块/提交/约定/上游）→ ContextPack 结构 | ✅ |
| 每条 task 带背景 | 渐进式 brief（§0/§1/§2） | ✅ |
| 成员注册+寻址 | dag.json: ownerPid+attemptId+startedAt；MessagePort.route 跨 run 路由 | ✅ |
| Fencing | discover() + ownerPid+attemptId+startedAt 校验 + exportLeftover | ✅ |
| 终态对账 | reconcile(): 扫描+读 report.status+存活检查+超时→failed | ✅ |
| 机器执行授权 | sandbox+schema+路径策略；权限提升显式操作+审计 | ✅ |
| agent 自认领 | 不做 | ❌ |
| split-pane | 不做 | ❌ |

---

## 7. 实施路线

```mermaid
gantt
    title 实施进度（2026-12-11 实测状态）
    dateFormat YYYY-MM-DD
    section 第一批：通信 + 边界 + 上下文
    message-channel（含 markSent/isSent/route）  :done, c1, 2026-12-11, 1d
    boundary-evidence 三钩子 + JSONL             :done, c2, after c1, 1d
    context-pack + brief 三层                    :done, c3, after c2, 1d
    report-mcp pi_message/pi_report + 原子落盘     :done, c4, after c3, 1d
    section 第二批：fencing + 对账 + 门禁 + 审批
    run-identity + discover 四分支                :done, x1, after c4, 1d
    终态对账读 report.status                      :done, x2, after x1, 1d
    QualityHook（TaskCompleted/TaskFailed）       :done, x3, after x2, 1d
    计划审批流 plan-approval                      :done, x4, after x3, 1d
    section 第三批：事件总线 + 可见性 + 收口
    LifecycleEventBus                            :done, v1, after x4, 1d
    /codex messages + 页脚 agent 消息计数          :done, v2, after v1, 1d
    ControlService 收口（5 项操作清单）            :done, v3, after v2, 1d
    section 待办
    契约探测进 install.sh --check                 :todo, w1, after v3, 1d
```

### 每批验收

```bash
pnpm run check:fast
node scripts/verify-by-name.mjs   # 新增失败 = 0
bash scripts/smoke.sh
```

---

## 8. 源码借鉴：从 cc-fleet 与 merge-queue 的具体落地模式

> 来源：`github.com/ethanhq/cc-fleet`（Apache 2.0）· `github.com/funador/claude-code-merge-queue`（MIT）
> 取回：2026-12-11，读实际 Go/TS 源码，非 README 摘要

### 8.1 atomic-write：从 cc-fleet 的 `internal/fileutil/atomic.go` 移植

**cc-fleet 的做法**（`AtomicWrite`，非 README 描述——读的是源码）：

```go
// internal/fileutil/atomic.go (Apache 2.0)
// 1. CreateTemp in filepath.Dir(path) → same-directory temp（保证 rename 原子性）
// 2. Chmod temp to exactly mode（不管 umask）
// 3. Write data, Close, Rename（失败跳 cleanup）
// 4. defer os.Remove(temp) —— 成功后 temp 已不存在，Remove 是 no-op
//
// A partial/failed write never truncates an existing file at path —
// the old file stays intact until os.Rename swaps in the replacement.
```

**我们的移植**（`core/atomic-write.ts`，已实现）：same-directory temp + rename 原子写。
与 cc-fleet 的三点一致：① 同目录建 temp ② 写→close→rename ③ 失败时清理 temp，target 不变。

**与 message-channel 的接线**：`pushMessage` 改用 `atomicWrite` 替代原来的 `existsSync + writeFileSync`。

### 8.2 forward-fail：cc-fleet 的结构化错误码

**cc-fleet 的做法**（`internal/teammate/types.go:38-50`）：

```go
// 每个失败场景对应一个结构化错误码——不是字符串，是枚举常量
const (
    CodeLaneUnavailable     = "TEAMMATE_LANE_UNAVAILABLE"
    CodeSetupRequired       = "TEAMMATE_SETUP_REQUIRED"
    CodeLeadRestart         = "LEAD_RESTART_REQUIRED"
    CodeBadAgentCall        = "BAD_AGENT_CALL"
    CodeClaudeNotFound      = "CLAUDE_NOT_FOUND"
    // ... 共 11 个
)
```

**与我们的 boundary-evidence 的差异**：我们的钩子只写 `meta.json`（事后取证、旁路），
cc-fleet 是**同步返回**给调用方（`exit 1` + 结构化 JSON）。spawn/connect 失败时 Pi 立刻知道，
不需要去翻 meta.json。

**移植策略**：在现有 `boundary-evidence`（事后取证）之上，**spawn/connect 边界**增加
forward-fail 通道——launch 失败/MCP 缺失时返回结构化错误码给 Pi（如 `SPAWN_FAILED` / `MCP_MISSING`），
取证钩子降级为补充记录。

### 8.3 queue-lock：merge-queue 的跨 worktree FIFO 锁

**merge-queue 的做法**（`src/lib/queue-lock.ts`，读源码）：

```typescript
// 一个队列名 = 一个仓库级互斥锁，所有 worktree 共享
// - FIFO：每个 waiter 登记时间戳票据，只和"最老的存活票据"竞争
// - Crash-safe：无超时——锁持有者 PID 不再存活时，下一个 waiter 自动回收
// - 存活但卡住的 holder：每 5 分钟警告一次，**不自动接管**
//   原则："A held-but-alive lock is never force-released"
const STUCK_HOLDER_WARN_AFTER_MS = 5 * 60 * 1000;
```

**关键设计决策**：merge-queue 的 land 操作在**失败时释放锁，不持有**——"that keeps one broken lane from blocking every OTHER lane's unrelated, ready-to-land work"。

**我们的移植**：`core/queue-lock.ts`（待实现）。用于 merge 操作的跨 worktree 串行化——
替代当前 `performMerge` 内联的 `git apply` 并发竞争风险。

接口：
```typescript
interface QueueLock {
  acquire(options?: { label?: string }): Promise<void>;
  release(): void;
  readonly held: boolean;
}
// repoKey() 通过 git common dir 哈希，跨 worktree 共享一个队列
```

### 8.4 pre-push hook：git 层门禁（比应用层门禁更难绕过）

**merge-queue 的做法**（`hooks/pre-push`）：

```sh
#!/usr/bin/env sh
# Claude Code Local Merge — landing-queue enforcement + your checks
# 1. 拦截未走 landing queue 的直接 push
# 2. 跑 checkCommand（lint/typecheck/test/build）
if ! npx claude-code-merge-queue check-push; then
  exit 1
fi
```

**与我们的 merge-gate 的差异**：我们的三道门禁（状态/验证/漂移）全部在 `performMerge` 内部，
只约束"走 `/codex merge` 或 `codex_merge` 工具"这一条路。agent 在 worktree 里可以自己
`git push` 或手工 `git apply`，完全不经过门禁。

**移植策略**：创建 worktree 时**自动安装 pre-push hook**（fail-closed）。
hook 检查 `PI_MERGE_TOKEN` 环境变量——只有 `performMerge` 才会设这个 token。
没有 token 的 push 一律拒绝。

### 8.5 shim contract：cc-fleet 的 marker-based 契约

**cc-fleet 的做法**：

```go
const ShimMarker = "managed-by: cc-fleet (shim protocol 1)"   // shim 文件的第一行
const AgentDefMarker = "<!-- managed-by: cc-fleet agentdefs v1 -->"  // agent 定义的 body
```

任何不带这个 marker 的同名文件**不会被覆盖**——契约只认 marker。

**我们已有的对应**：`report-mcp.ts` 生成 MCP server 时写 `_piManaged: true` 到 `mcp.json`，
以及 mount 文件（`qoder-be.qoder-mcp.json`）的 `_piManaged` 标记。这正是 shim contract 的同构物——
两者都是"我能认出这是我管理的，不是我管理的我不碰"。

### 8.6 实施优先级（按源码借鉴的 ROI 排）

| 优先级 | 借鉴来源 | 改什么 | 预计行数 | 防止什么 |
|---|---|---|---|---|
| P0 | cc-fleet atomic-write | message-channel 改用 atomic-write（✅ 已实现） | ~10 | 并发撞 id、静默丢消息 |
| P1 | merge-queue pre-push hook | worktree 建时自动装 pre-push hook | ~30 | agent 绕过 merge-gate |
| P2 | cc-fleet forward-fail | spawn/connect 返回结构化错误码 | ~40 | 第四轮猜 MCP 起不来 |
| P3 | merge-queue queue-lock | merge 操作跨 worktree FIFO 锁 | ~60 | 两个 agent 同时 git apply |
---

## 9. 落地状态（2026-12-11 实测，按代码而非文档）

### 9.1 模块清单与接线点

| 模块 | 文件 | 生产接线点 | 用例 |
|---|---|---|---|
| 消息队列 | `core/message-channel.ts` | orchestrator（`applyResumeNotes` 读 discovery/blocker） | 7 |
| 原子写 | `core/atomic-write.ts` | message-channel（`atomicClaim`）、plan-approval（`atomicWrite`）、reconcile | 4 |
| 边界取证 | `core/boundary-evidence.ts` + `run/orchestrator/boundary-step.ts` | orchestrator 三钩子（spawn/connect/report） | 2+ |
| 结构化错误码 | `core/boundary-codes.ts` | `spawnFailure()` → spawn 失败路径（**10 个码里目前只用到 SPAWN_FAILED**，其余待各失败分支接入） | 3 |
| 上下文采集 | `core/context-pack.ts` | `run/orchestrator/brief-context.ts` → brief §1 | 3 |
| 互斥锁 | `core/queue-lock.ts` | `ui/merge-action.ts`（applyPatchWithLock） | 2 |
| 运行身份 | `core/run-identity.ts` | `prepareRunDir()` → fencing | 9 |
| 计划审批 | `run/plan-approval.ts` | `ControlService.{submit,approve,reject,cancel}Plan` → **`codex_plan` 工具**（inspect/approve/reject） | 5+3 |
| 事件总线 | `core/lifecycle-bus.ts` | `app/state.ts` 注入 → `ui/quality-hooks.ts` 订阅 | 3 |
| 质量门禁 | `ui/quality-hooks.ts` | `registerTools` 里 `attachQualityHooks(state)` | 3 |
| 终态对账 | `store/reconcile-runs.ts` | 会话启动 `reconcileQuietly()`；回执照 `report.status` 记 | 5 |
| 消息视图 | `ui/messages-view.ts` | `/codex messages`、页脚 `✉N` | 4 |
| 任务看板 | `ui/tasks-view.ts` | `/codex tasks` | 4 |
| 控制收口 | `run/control-service.ts` | merge 命令 + `codex_merge` 工具 | 4 |
| **未接线（有意）** | `core/worktree-gate.ts` | — | 2 |

### 9.2 worktree-gate 为何不接（评审后主动撤回）

本仓 merge 走 `git apply`，**全仓没有 `git push`**（`rg '"push"' extensions --glob '!*.test.ts'` → 0 命中）。
装 fail-closed pre-push hook 却没有 token 注入点，agent 任何正常 push 都会被拒——只接一端的反噬大于收益。
将来要接必须**两端同接**：worktree 创建时装 hook + `performMerge` 给 git 操作注入一次性 `PI_MERGE_TOKEN`，
并先补一条"合法 merge 的 push 不被拒"的用例。

### 9.3 仍未完成

| 项 | 原因 | 下一步 |
|---|---|---|
| 契约探测进 `install.sh --check` | 需改安装脚本 + CI 断言（键位表 parse、pi-tui 解析、`--output-schema` 存在性） | 独立改动，不混进本批 |
| worker↔worker 直连消息 | 需要消息通道 + 幂等 + 审计三件套，属新契约 | 等"三端互相卡在对方答案上"成为常态再上 |
| agent 自认领任务 | 与"主 agent 是裁判"的产品口径冲突 | 不做 |

### 9.4 六条不变量的实际证据（不是声明）

| # | 证据 |
|---|---|
| ① 单一业务写路径 | `CONTROL_OPERATIONS` 五项清单；merge 命令与 `codex_merge` 工具都调 `createControlService().merge` |
| ② 全操作边界证据 | orchestrator 在 spawn/connect/report 三点调 `markSpawn/markConnect/markReport`；JSONL append + 逐行容错 |
| ③ 资源发现 + fencing | `discover()` 四分支（无身份/同 attempt/本进程/旧 owner 死 → 放行；他进程 running → 拒）；`prepareAttemptId` 每次唯一；PID 秒级判定 |
| ④ 版本化契约探测 | `BOUNDARY_CODES` 10 枚举 + detail 词表（CI 断言见 9.3） |
| ⑤ 终态对账 | `readReportStatus()` 照 report.status 记，不再一律 failed |
| ⑥ 机器执行授权 | sandbox 枚举 + merge-gate fail-closed（散文 brief 不作边界） |
