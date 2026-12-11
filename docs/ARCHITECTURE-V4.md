# ARCHITECTURE-V4：端口-适配器-事件 · 六条不变量

> 评审：Kimi-K3.1-Pro（2026-12-11）· 参考：Claude Code agent teams
>
> V4 不是 V3 的线性升级——架构模型从"五层依赖"改为**端口-适配器-事件**，
> 不变量从四条扩为**六条**。每条对着一类历史 bug 的根因，不是症状。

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
══════►  事件订阅（LifecycleEvent）
  ~~~>  晚绑定注入（派发时 brief.§2）
```

---

## 0.1 架构全景（端口-适配器-事件）

```
                        ┌──────────────────────────┐
                        │        Pi 主 agent        │
                        │   delegate / steer /      │
                        │   answer / discuss /      │
                        │   merge / context-pack    │
                        └────────────┬─────────────┘
                                     │ 同步调用
                        ┌────────────▼─────────────┐
                        │     ControlService        │
                        │  (orchestrator + dag)     │
                        │  唯一业务写路径            │
                        └──┬────────┬──────┬───────┘
                           │        │      │
              ┌────────────▼─┐  ┌──▼──────▼──┐  ┌──────────────┐
              │  MessagePort │  │ SpawnPort  │  │ ArtifactPort │
              │  (消息队列)   │  │ (进程管理)  │  │ (报告/产物)   │
              └──────┬───────┘  └─────┬──────┘  └──────┬───────┘
                     │               │                │
    ┌────────────────▼───┐  ┌────────▼────────┐  ┌────▼──────────┐
    │ MessageRelay       │  │ BoundaryEvidence │  │ ContextPack   │
    │ (steer / queue)    │  │ (spawn/connect/  │  │ (模块/提交/    │
    │                    │  │  report 取证)     │  │  约定/上游)    │
    └────────────────────┘  └─────────────────┘  └───────────────┘

    ┌────────────────────────────────────────────────────────────┐
    │                   LifecycleEvent Bus                       │
    │  TaskStarted → TaskProgress → TaskCompleted → TaskFailed   │
    │  MessageSent → MessageDelivered → AgentBlocked             │
    └──────┬─────────────────────────────────────────────────────┘
           │ 订阅
    ┌──────▼──────┐  ┌──────────────┐  ┌──────────────────┐
    │ Visibility  │  │ QualityHooks │  │ ContractChecks   │
    │ (页脚/board │  │ (完成门禁/   │  │ (版本化探测/     │
    │  /messages) │  │  空闲门禁)    │  │  键位/API断言)   │
    └─────────────┘  └──────────────┘  └──────────────────┘
```

**关键区别**（vs V3 的五层线性依赖）：
- ControlService（orchestrator）是**唯一的业务写路径**——命令和工具都只是它的薄适配器
- MessagePort / SpawnPort / ArtifactPort 是端口——具体实现（relay、boundary-evidence、context-pack）是适配器
- Quality 和 Visibility **订阅事件**，不直接被 ControlService import
- 不存在 `L5 → L4 → L3 → L2 → L1` 的线性链

---

## 1. 六条不变量（替换 V3 的四条）

| # | 不变量 | 判据 | 防止什么 |
|---|---|---|---|
| ① | **单一业务写路径** | 每个操作（steer/cancel/merge/dispatch）只有一个 ControlService 函数；命令和工具只是薄适配器 | A 类：双路径不一致 |
| ② | **持久边界证据** | 每次 spawn/connect/report/message 都自动留痕到 meta.json；取证失败本身必须可见 | B 类：静默失败 |
| ③ | **资源发现 + fencing** | 复用任何持久化资源（worktree/messages/dag）前先 discover()，旧 owner 仍存活时**禁止**新 attempt 复用 | C 类：worktree 残留污染、creates 冲突 |
| ④ | **版本化契约探测** | CI + 安装 + 版本变化时绑定实际 bin/SDK 版本探测；未知版本不得默认兼容 | D 类：外部契约漂移 |
| ⑤ | **终态对账** | 每次 spawn/message/task 必须最终落盘为 terminal（completed/failed）或 waiting；恢复时校正 stalled | 额度假信号、job 假 running、报告未到达 |
| ⑥ | **机器执行授权** | 权限由 sandbox/schema/路径策略执行，散文 brief 不是安全边界；权限提升必须显式操作 + 审计 | 浏览器任务在只读沙箱里被允许点按钮、agent 误删文件 |

---

## 2. 模块接口清单

### 2.1 ControlService（orchestrator）

```typescript
// 唯一业务写路径。命令和工具都是它的薄适配器。
interface ControlService {
  // 派发
  dispatch(spec: TaskSpec, ctx: SpawnContext): Promise<RunResult>;
  
  // 控制
  steer(runId: string, message: string): Promise<SteerResult>;
  cancel(runId: string): Promise<CancelResult>;
  merge(runRef: string, opts: MergeOpts): Promise<MergeResult>;
  
  // 查询
  readMessages(runId: string): ChannelMessage[];
  readDagManifest(batchRef?: string): DagManifest | undefined;
  readBoundaryLog(runId: string): BoundaryHook[];
}

interface SpawnContext {
  cwd: string;
  runDir: string;
  agent: "codex" | "qoder";
  profile: string;
  sandbox: "read" | "workspace" | "full";
  worktree?: string;
  signal?: AbortSignal;
}
```

### 2.2 MessagePort

```typescript
// 消息队列的端口。实现是 message-channel.ts（磁盘） + message-relay.ts（投递）。
interface MessagePort {
  push(runDir: string, msg: ChannelMessage): void;
  readAll(runDir: string): ChannelMessage[];
  unanswered(runDir: string): ChannelMessage[];
  reply(original: ChannelMessage, body: string): ChannelMessage;
}

interface ChannelMessage {
  id: string;           // "msg-003" — 幂等键
  from: "agent" | "lead";
  to: string;           // "lead" | "agent" | "task-<id>"
  type: "question" | "answer" | "blocker" | "discovery" | "info";
  body: string;
  ts: number;           // epoch ms
  replyTo?: string;     // 答复某条消息时指向被答复消息的 id
}
```

### 2.3 SpawnPort

```typescript
// 进程管理的端口。实现是各个传输 adapter（exec / app-server / sdk-qoder）。
interface SpawnPort {
  launch(spec: TaskSpec, ctx: SpawnContext): Promise<SpawnSession>;
}

interface SpawnSession {
  runId: string;
  status: "running" | "completed" | "failed" | "awaiting";
  // MCP server 连上之后 agent 可以调用的工具列表
  availableTools: string[];
  // 把一条消息投递进 agent 的当前上下文
  deliverMessage(msg: ChannelMessage): Promise<{ delivered: boolean; method: string }>;
  // 取消
  abort(): void;
}
```

### 2.4 ArtifactPort

```typescript
// 产物（report + 消息 + DAG 状态）的端口。
interface ArtifactPort {
  // 报告
  acceptReport(runDir: string, payload: ReportPayload): { ok: boolean; error?: string };
  readReport(runDir: string): AgentReport | undefined;
  
  // DAG
  updateDagNode(batchDir: string, nodeId: string, status: string, upstream: UpstreamResult[]): void;
  readDagManifest(batchDir: string): DagManifest | undefined;
  
  // 上下文
  gatherContext(opts: ContextPackOpts): string;
}

interface UpstreamResult {
  from: string;           // 任务 id
  summary: string;        // 一句话结论
  changedFiles: string[]; // 改了什么
}
```

### 2.5 LifecycleEvent

```typescript
// 所有 Quality 和 Visibility 模块订阅这个事件流——不直接被 ControlService import。
type LifecycleEvent =
  | { type: "TaskStarted"; runId: string; taskId: string }
  | { type: "TaskProgress"; runId: string; phase: string }
  | { type: "TaskCompleted"; runId: string; report: AgentReport }
  | { type: "TaskFailed"; runId: string; error: string }
  | { type: "MessageSent"; runId: string; msg: ChannelMessage }
  | { type: "AgentBlocked"; runId: string; msgId: string }
  | { type: "AgentIdle"; runId: string }  // agent 完成但还没提交报告
  | { type: "BoundaryAnomaly"; runId: string; hook: BoundaryHook };
```

---

## 3. 场景与数据流

### 3.1 派发生命周期（完整 10 步）

```mermaid
sequenceDiagram
    participant Pi as Pi 主 agent
    participant CS as ControlService
    participant SP as SpawnPort
    participant MP as MessagePort
    participant AP as ArtifactPort
    participant EV as LifecycleEvent
    participant AG as agent

    Pi->>CS: dispatch(spec, ctx)
    CS->>CS: ① 解析角色 + profile + sandbox
    CS->>CS: ② fencing: discover() 检查 worktree 残留
    CS->>AP: ③ gatherContext(task, files) → contextPack
    CS->>CS: ④ buildBriefing(spec, contextPack) → §0/§1/§2
    CS->>SP: ⑤ launch(spec, ctx)
    SP-->>AG: spawn agent 进程
    SP->>EV: TaskStarted
    EV-->>EV: QualityHooks 订阅 → 记录开始时间
    SP->>CS: ⑥ availableTools
    CS->>MP: ⑦ push(upstream discovery messages)
    AG->>MP: ⑧ pi_message / pi_report
    MP->>EV: MessageSent / AgentBlocked
    AG->>AP: ⑨ pi_report → report.json
    AP->>EV: TaskCompleted
    EV-->>EV: QualityHooks: 完成门禁检查
    CS->>CS: ⑩ 终态对账：report + messages + boundary 都到位？
```

### 3.2 前后端并行 + 共享板（砍掉中继）

```mermaid
sequenceDiagram
    participant Pi
    participant CS as ControlService
    participant Board as 共享板 (dag.json + messages/)
    participant A as agent A (后端)
    participant B as agent B (前端)

    Pi->>CS: dispatch(A: "修 API 路由", needs=[])
    CS->>Board: dag.json: node A → status=running
    A->>A: 修 routing.ts
    A->>Board: pi_message(type:discovery, "API 路径 → /v2/route")
    A->>Board: pi_report(summary:"API 完成", changedFiles:["routing.ts"])
    Board->>Board: dag.json: node A → status=completed, upstream=[{summary, changedFiles}]

    Note over Pi,Board: A 完成 → B 的 needs 满足 → 放行

    Pi->>CS: dispatch(B: "修前端", needs=["fix-api"])
    CS->>Board: 读取 A 的 upstream + discovery
    CS->>B: brief.§2 自动注入：
    CS->>B:   ## 上游任务已完成
    CS->>B:   - 结论：「API 完成，路径 → /v2/route」
    CS->>B:   - 改动：routing.ts
    CS->>B:   - 发现：API 路径已改成 /v2/route
    
    B->>B: 直接改前端——已经知道 API 路径了
    B->>Board: pi_report(summary:"前端同步完成")

    Note over Pi,Board: V3 对比：前端 agent 需要 blocker → Pi 读 A 的报告 →
    Note over Pi,Board: 派侦察兵 → codex_answer → 前端继续。V4：0 轮中继。
```

### 3.3 完成门禁（QualityHook: TaskCompleted）

```mermaid
flowchart TD
    EV["LifecycleEvent: TaskCompleted"] --> QH["QualityHook 订阅"]
    QH --> CHK1{"report.json 到达？"}
    CHK1 -->|否| FAIL["返回 feedback: 缺报告"]
    CHK1 -->|是| CHK2{"changedFiles 非空时<br/>有对应 patch？"}
    CHK2 -->|否| FAIL
    CHK2 -->|是| CHK3{"有 blocker 消息未答复？"}
    CHK3 -->|是| WARN["警告: 仍有 N 条未答<br/>不阻止完成"]
    CHK3 -->|否| CHK4{"验证命令 exit 0？"}
    CHK4 -->|否| FAIL
    CHK4 -->|是| PASS["✅ 完成验收通过"]
    
    FAIL --> RET["返回可执行反馈给 agent<br/>agent 继续修 / 补报告"]
    WARN --> PASS
```

### 3.4 Fencing：旧写者存活时禁止新 attempt

```mermaid
flowchart TD
    ATTEMPT["新 attempt 请求复用<br/>worktree: /tmp/wt/run-1"] --> DISCOVER["discover() 检查"]
    DISCOVER --> OWNER{"meta.json 有<br/>ownerPid 字段？"}
    OWNER -->|无| OK["放行（首次使用）"]
    OWNER -->|有| ALIVE{"ownerPid 对应进程<br/>仍在运行？"}
    ALIVE -->|否| STALE["标记为残留<br/>→ leftover patch 导出<br/>→ 新 attempt 可复用"]
    ALIVE -->|是| REJECT["❌ 拒绝：旧 attempt (pid=12345)<br/>仍在运行。先 cancel 或等它结束"]
    
    OK --> WRITE["写入 ownerPid + attemptId"]
    STALE --> WRITE
```

### 3.5 终态对账

```mermaid
flowchart TD
    RECOVER["Pi 重启 / resume<br/>加载已有的 runs"] --> SCAN["扫描所有 run 目录"]
    SCAN --> EACH{"每个 run:"}
    EACH --> HASREPORT{"有 report.json？"}
    HASREPORT -->|是| TERMINAL["终态: completed / failed"]
    HASREPORT -->|否| HASSPAWN{"有 spawn 记录<br/>但无 report？"}
    HASSPAWN -->|是| STALLED["⚠ stalled: 标记为 waiting<br/>等待恢复或超时"]
    HASSPAWN -->|否| NORECORD["无记录: 标记为 unknown"]
    
    STALLED --> RECOVERABLE{"ownerPid 还在？"}
    RECOVERABLE -->|是| WAIT["保持 waiting<br/>steer 追问进度"]
    RECOVERABLE -->|否| TIMEOUT["超时 → 标记为 failed<br/>原因: agent 进程已消失"]
```

### 3.6 计划审批流

```mermaid
stateDiagram-v2
    [*] --> planning: Pi 派发 plan:true
    planning --> awaitingApproval: agent 提交计划
    awaitingApproval --> revising: Pi 退回（反馈）
    awaitingApproval --> approved: Pi 批准
    revising --> awaitingApproval: agent 提交修订
    approved --> implementing: Pi resume 进入实现
    implementing --> [*]: pi_report 提交
```

---

## 4. 具体示例

### 4.1 示例：前端 agent 读后端 agent 的共享板

```
// ===== 步骤 1：后端 agent 完成，产物落盘 =====

// agent A 调用 pi_report:
{
  "status": "completed",
  "summary": "API 路由修复完成。根因：preferRescue 对冷却态的返回分支缺失。",
  "changedFiles": ["extensions/multi-agent/core/routing.ts"],
  "commands": ["pnpm test -- core/routing.test.ts"],
  "evidence": [
    { "note": "17/17 tests passing" }
  ]
}

// agent A 同时调用 pi_message:
{
  "to": "lead",
  "type": "discovery",
  "body": "发现 dispatch-defaults.ts:142-160 对 preferRescue 有额外约束：只在 prefer 已配且目标账户在冷却时才介入。后续修改 routing.ts 的任何人必须先读这段。"
}

// ===== 步骤 2：dag.json 自动更新 =====
{
  "batchId": "batch-abc123",
  "nodes": [
    {
      "id": "fix-api",
      "status": "completed",
      "upstream": [],
      "discoveries": [
        { "from": "agent", "body": "dispatch-defaults.ts:142-160 对 preferRescue 有额外约束" }
      ]
    },
    {
      "id": "fix-web",
      "status": "pending",
      "needs": ["fix-api"]
    }
  ]
}

// ===== 步骤 3：前端 agent 派发时，brief.§2 自动注入 =====

// agent B 的 briefing.md 自动包含：
//
// ## 2 上游结果
//
// ### fix-api 已完成
// - 结论：「API 路由修复完成。根因：preferRescue 对冷却态的返回分支缺失。」
// - 改动：extensions/multi-agent/core/routing.ts
// - 发现：dispatch-defaults.ts:142-160 对 preferRescue 有额外约束——只在 prefer 已配且目标账户在冷却时才介入
//
// 基于以上结果继续——不要重复改这些文件，除非你确定它们是错的。
```

### 4.2 示例：agent 中途提问 + Pi 回答（不阻塞）

```
// agent 在修 routing.ts，遇到一段代码不理解
// → pi_message:
{
  "to": "lead",
  "type": "question",
  "body": "dispatch-defaults.ts 的 pickProfile 和 routing.ts 的 preferRescue 是什么关系？谁先执行？"
}

// agent 继续干活——改 routing.ts 的另一部分，不等答案

// 30 秒后 Pi 读到这条消息
// → codex_steer（内部自动转为 answer 消息）:
replyMessage(original, "pickProfile 先执行——它从 agents.json 选账户。preferRescue 在 pickProfile 返回的账户被冷却时才介入，把目标改成 prefer 配置的 agent。换句话说 preferRescue 是 pickProfile 的 fallback，不是替代。")

// agent 下一轮读到这条 answer → 继续修，带着新信息
// 全程没有 blocker，没有 stop/resume 往返
```

---

## 5. 文件系统布局（V4 最终态）

```
~/.pi/agent/codex-runs/<run-id>/
├── briefing.md              # §0 WHY + §1 上下文包 + §2 上游结果 + §3 约束...
├── meta.json                # { boundary: { events }, ownerPid, attemptId, mcpServers }
├── messages/                # 消息队列（统一通信原语）
│   ├── msg-001.json         # agent→lead: question
│   ├── msg-002.json         # lead→agent: answer（replyTo: msg-001）
│   ├── msg-001.sent         # 投递标记（幂等：不重复推）
│   └── msg-003.json         # agent→task-B: discovery
├── config/
│   └── mcp.json             # MCP 配置（pi_message + pi_report + chrome-devtools）
├── report.json              # 最终报告
├── receipt.json             # 结算记录
├── verify.log               # 验证命令输出
├── worktree-leftover.patch  # 残留补丁（fencing 发现旧 attempt 残留时导出）
├── evidence/                # agent 采集的证据（截图、导出文件）
├── events.jsonl             # 事件流
├── progress.log             # 进度日志
└── last.md                  # agent 最后一条消息

~/.pi/agent/codex-runs/batch-<uuid>/
└── dag.json                 # DAG 清单
    {
      "schemaVersion": 2,
      "batchId": "...",
      "nodes": [{
        "id": "fix-api",
        "status": "completed",
        "needs": [],
        "ownerPid": 12345,          // ← fencing 用
        "attemptId": "attempt-1",   // ← fencing 用
        "upstream": [{ "from": "...", "summary": "...", "changedFiles": [...] }],
        "discoveries": [{ "from": "agent", "body": "..." }],
        "openQuestions": ["msg-003"]
      }]
    }
```

---

## 6. 与 agent teams 的最终对齐

| agent teams 能力 | V4 做法 | 状态 |
|---|---|---|
| teammate 直接互发消息 | 消息队列 + 共享板（异步等价） | ✅ 设计完成 |
| 共享任务列表（上游结果可见） | DAG + 上游自动注入 brief.§2 | ✅ 设计完成 |
| 先计划再实现 | `plan:true` | ✅ 已有 |
| **计划审批流**（提交→批准→退回→恢复） | `Planning → AwaitingApproval → Revising/Approved` 状态机 | 🆕 V4 新增 |
| **完成/空闲门禁**（TaskCompleted hook） | QualityHook 在 TaskCompleted 事件上运行验证+完整性检查 | 🆕 V4 新增 |
| 边界取证（spawn/connect/report） | boundary-evidence 三点钩子 + 对账 | ✅ 设计完成 |
| Pi 自动采集上下文 | context-pack（模块头/提交/约定/上游） | ✅ 已实现 |
| 每条 task 带完整背景 | 渐进式 brief（§0/§1/§2） | ✅ 已实现 |
| **成员注册 + 可靠寻址** | dag.json 节点带 ownerPid + attemptId | 🆕 V4 新增 |
| **Fencing**（旧写者存活禁止新 attempt） | discover() + ownerPid 进程活性检查 | 🆕 V4 新增 |
| **终态对账**（恢复时校正 stalled） | 扫描 + 检查 report/spawn/ownerPid → 校正 | 🆕 V4 新增 |
| **机器执行授权**（权限不靠散文 brief） | sandbox + schema + 路径策略；权限提升显式操作+审计 | 🆕 V4 新增 |
| agent 自认领任务 | 不做——与"主 agent 是裁判"冲突 | ❌ 明确不做 |
| split-pane / tmux | 不做——主战场是 detach 后台 | ❌ 明确不做 |

---

## 7. 实施路线

### 第一批：通信 + 边界 + 上下文（已完成）

- [x] message-channel（消息队列读写）
- [x] message-relay（异步投递）
- [x] context-pack（自动采集上下文）
- [x] boundary-evidence（三点钩子）
- [x] report-mcp 加 pi_message 工具
- [x] brief.ts 加 contextPack 参数 + 三层结构
- [x] orchestrator 集成 context-pack 采集

### 第二批：fencing + 终态对账 + 完成门禁

- [ ] dag.json 节点加 ownerPid + attemptId
- [ ] discover() + 进程活性检查 → 拒绝旧写者的新 attempt
- [ ] 恢复时扫描 + 校正 stalled runs
- [ ] QualityHook: TaskCompleted 事件 → 验证门禁
- [ ] 计划审批流状态机

### 第三批：可见性 + 契约探测

- [ ] /codex messages 视图
- [ ] agent-status 页脚从消息队列读
- [ ] contract-checks CI 断言
- [ ] 版本化契约探测（绑定 bin/SDK 版本）