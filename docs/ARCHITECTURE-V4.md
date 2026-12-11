# ARCHITECTURE-V4：端口-适配器-事件 · 六条不变量

> 评审：Kimi-K3.1-Pro（第一轮，2026-12-11）· DeepSeek-V4-Pro（第二轮）
> 参考：Claude Code agent teams（`https://code.claude.com/docs/en/agent-teams`）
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

## 0.1 为什么 V3 不够：历史 bug 聚类

```mermaid
pie title 四类 bug 的定位轮次分布（共 72 轮）
    "B：边界静默（11轮）" : 11
    "A：双路径不一致（5轮）" : 5
    "C：假设新鲜状态（3轮）" : 3
    "D：外部契约漂移（3轮）" : 3
```

| 模式 | 轮次 | 事例 | V3 的根因 | V4 的对策 |
|---|---|---|---|---|
| A：双路径不一致 | 5 | steer/cancel/merge 只有命令、返工只修 exec | 同一逻辑在"人敲"和"模型调"里各有一套 | ① 单一业务写路径 |
| B：边界静默 | 11 | MCP 起不来（4轮）、额度四层短路（5轮）、CI 连挂、截图丢 /tmp | spawn/mcp/report 三处失败被吞，无自动取证 | ② 持久边界证据 + ⑤ 终态对账 |
| C：假设新鲜状态 | 3 | worktree 残留污染、creates 不区分残留、agent 没角色 | 假设每次派发从零开始，但 agent 的世界有状态 | ③ 资源发现 + fencing |
| D：外部契约漂移 | 3 | 键位冲突、mcpToolPolicies 位置、散文容忍越权 | 对 Pi/qoder SDK/codex CLI 的假设未做自动校验 | ④ 版本化契约探测 |
| — | — | agent 在只读沙箱里被允许点按钮、误删文件风险 | 权限由散文 brief 描述，不是机器执行 | ⑥ 机器执行授权 |

### 三端中继——V3 最大的效率瓶颈

```mermaid
sequenceDiagram
    participant FE as 前端 agent
    participant Pi as Pi 主 agent
    participant BE as 后端 agent

    Note over FE,BE: V3：三端中继（每次跨 agent 问题 = 3-4 轮往返）

    FE->>FE: 遇到后端接口问题
    FE->>Pi: blocker("接口返回什么？")
    Pi->>BE: delegate("查后端接口")
    BE->>Pi: report("返回 /v2/route")
    Pi->>FE: codex_answer("/v2/route")
    FE->>FE: 继续

    rect rgb(240, 255, 240)
        Note over FE,BE: V4：共享板直接读（0 轮中继）
        BE->>Board: pi_report(summary, changedFiles)
        FE->>Board: 读共享板（brief.§2 自动注入）
    end
```

---

## 0.2 架构全景（端口-适配器-事件）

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
                        │  ★ 唯一业务写路径          │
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
    │  MessageSent → MessageDelivered → AgentBlocked → AgentIdle │
    └──────┬─────────────────────────────────────────────────────┘
           │ 订阅
    ┌──────▼──────┐  ┌──────────────┐  ┌──────────────────┐
    │ Visibility  │  │ QualityHooks │  │ ContractChecks   │
    │ (页脚/board │  │ (完成门禁/   │  │ (版本化探测/     │
    │  /messages) │  │  空闲门禁)    │  │  键位/API断言)   │
    └─────────────┘  └──────────────┘  └──────────────────┘
```

**关键区别**（vs V3 的五层线性依赖 `L5→L4→L3→L2→L1`）：
- ControlService（orchestrator）是**唯一的业务写路径**——命令和工具都只是它的薄适配器
- MessagePort / SpawnPort / ArtifactPort 是端口——具体实现（relay、boundary-evidence、context-pack）是适配器
- Quality 和 Visibility **订阅事件**，不直接被 ControlService import
- **不存在 L5→L4→L3→L2→L1 的线性链**

---

## 1. 六条不变量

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

### 2.1 ControlService（orchestrator）—— 唯一业务写路径

```typescript
interface ControlService {
  dispatch(spec: TaskSpec, ctx: SpawnContext): Promise<RunResult>;
  steer(runId: string, message: string): Promise<SteerResult>;
  cancel(runId: string): Promise<CancelResult>;
  merge(runRef: string, opts: MergeOpts): Promise<MergeResult>;
  readMessages(runId: string): ChannelMessage[];
  readDagManifest(batchRef?: string): DagManifest | undefined;
  readBoundaryLog(runId: string): BoundaryHook[];
}

interface SpawnContext {
  cwd: string; runDir: string;
  agent: "codex" | "qoder"; profile: string;
  sandbox: "read" | "workspace" | "full";
  worktree?: string; signal?: AbortSignal;
}
```

### 2.2 MessagePort —— 消息队列端口

```typescript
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
  replyTo?: string;
}
```

### 2.3 SpawnPort —— 进程管理端口

```typescript
interface SpawnPort {
  launch(spec: TaskSpec, ctx: SpawnContext): Promise<SpawnSession>;
}

interface SpawnSession {
  runId: string;
  status: "running" | "completed" | "failed" | "awaiting";
  availableTools: string[];
  deliverMessage(msg: ChannelMessage): Promise<{ delivered: boolean; method: string }>;
  abort(): void;
}
```

### 2.4 ArtifactPort —— 产物端口

```typescript
interface ArtifactPort {
  acceptReport(runDir: string, payload: ReportPayload): { ok: boolean; error?: string };
  readReport(runDir: string): AgentReport | undefined;
  updateDagNode(batchDir: string, nodeId: string, status: string, upstream: UpstreamResult[]): void;
  readDagManifest(batchDir: string): DagManifest | undefined;
  gatherContext(opts: ContextPackOpts): string;
}

interface UpstreamResult {
  from: string; summary: string; changedFiles: string[];
}
```

### 2.5 LifecycleEvent —— 事件总线

```typescript
type LifecycleEvent =
  | { type: "TaskStarted"; runId: string; taskId: string }
  | { type: "TaskProgress"; runId: string; phase: string }
  | { type: "TaskCompleted"; runId: string; report: AgentReport }
  | { type: "TaskFailed"; runId: string; error: string }
  | { type: "MessageSent"; runId: string; msg: ChannelMessage }
  | { type: "AgentBlocked"; runId: string; msgId: string }
  | { type: "AgentIdle"; runId: string }
  | { type: "BoundaryAnomaly"; runId: string; hook: BoundaryHook };
```

---

## 3. 关键场景（含时序图与边界条件）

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
    Note over CS: ownerPid 存活 → 拒绝<br/>ownerPid 已死 → 导出 leftover patch
    CS->>AP: ③ gatherContext(task, files)
    Note over AP: 模块头 JSDoc + git log + AGENTS.md 约定 + 上游结果
    CS->>CS: ④ buildBriefing(spec, contextPack)
    Note over CS: §0 WHY + §1 上下文包 + §2 上游结果 + §3 约束
    CS->>SP: ⑤ launch(spec, ctx)
    SP-->>AG: spawn agent 进程
    SP->>EV: TaskStarted
    SP->>CS: ⑥ availableTools (MCP 握手结果)
    CS->>MP: ⑦ push(upstream discovery messages)
    AG->>MP: ⑧ pi_message / pi_report
    MP->>EV: MessageSent / AgentBlocked
    AG->>AP: ⑨ pi_report → report.json
    AP->>EV: TaskCompleted
    Note over EV: QualityHooks 订阅 → 完成门禁检查
    CS->>CS: ⑩ 终态对账: report + messages + boundary 都到位？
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
    CS->>Board: dag.json: node A → status=running, ownerPid=12345
    A->>A: 修 routing.ts
    A->>Board: pi_message(type:discovery, "API 路径 → /v2/route")
    A->>Board: pi_report(summary:"API 完成", changedFiles:["routing.ts"])
    Board->>Board: dag.json: node A → completed, upstream=[{summary, changedFiles}]

    Note over Pi,Board: A 完成 → B 的 needs 满足 → 放行

    Pi->>CS: dispatch(B: "修前端", needs=["fix-api"])
    CS->>Board: 读取 A 的 upstream + discovery
    CS->>B: brief.§2 自动注入：
    CS->>B:   ## 2 上游结果
    CS->>B:   - 结论：「API 完成，路径 → /v2/route」
    CS->>B:   - 改动：routing.ts
    CS->>B:   - 发现：API 路径已改成 /v2/route
    
    B->>B: 直接改前端——已经知道 API 路径
    B->>Board: pi_report(summary:"前端同步完成")

    Note over Pi,Board: V3 对比：前端 agent blocker → Pi 读 A 报告 →
    Note over Pi,Board: 派侦察兵 → codex_answer → 前端继续。V4：0 轮中继。
```

### 3.3 完成门禁（QualityHook: TaskCompleted）

```mermaid
flowchart TD
    EV["LifecycleEvent: TaskCompleted"] --> QH["QualityHook 订阅"]
    QH --> CHK1{"report.json 到达？"}
    CHK1 -->|否| FAIL["返回 feedback: 缺报告"]
    CHK1 -->|是| CHK2{"changedFiles 非空时 有对应 patch？"}
    CHK2 -->|否| FAIL
    CHK2 -->|是| CHK3{"有 blocker 消息未答复？"}
    CHK3 -->|是| WARN["警告: 仍有 N 条未答 不阻止完成"]
    CHK3 -->|否| CHK4{"验证命令 exit 0？"}
    CHK4 -->|否| FAIL
    CHK4 -->|是| PASS["完成验收通过"]
    
    FAIL --> RET["返回可执行反馈给 agent agent 继续修 / 补报告"]
    WARN --> PASS
```

### 3.4 Fencing：旧写者存活时禁止新 attempt

```mermaid
flowchart TD
    ATTEMPT["新 attempt 请求复用 worktree: /tmp/wt/run-1"] --> DISCOVER["discover() 检查"]
    DISCOVER --> OWNER{"meta.json 有 ownerPid 字段？"}
    OWNER -->|无| OK["放行（首次使用）"]
    OWNER -->|有| ALIVE{"ownerPid 对应进程 仍在运行？"}
    ALIVE -->|否| STALE["标记为残留 → leftover patch 导出 → 新 attempt 可复用"]
    ALIVE -->|是| REJECT["拒绝：旧 attempt (pid=12345) 仍在运行。先 cancel 或等它结束"]
    
    OK --> WRITE["写入 ownerPid + attemptId"]
    STALE --> WRITE
```

### 3.5 终态对账（恢复时校正 stalled）

```mermaid
flowchart TD
    RECOVER["Pi 重启 / resume 加载已有的 runs"] --> SCAN["扫描所有 run 目录"]
    SCAN --> EACH{"每个 run:"}
    EACH --> HASREPORT{"有 report.json？"}
    HASREPORT -->|是| TERMINAL["终态: completed / failed"]
    HASREPORT -->|否| HASSPAWN{"有 spawn 记录 但无 report？"}
    HASSPAWN -->|是| STALLED["stalled: 标记为 waiting 等待恢复或超时"]
    HASSPAWN -->|否| NORECORD["无记录: 标记为 unknown"]
    
    STALLED --> RECOVERABLE{"ownerPid 还在？"}
    RECOVERABLE -->|是| WAIT["保持 waiting steer 追问进度"]
    RECOVERABLE -->|否| TIMEOUT["超时 → 标记为 failed 原因: agent 进程已消失"]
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

### 3.7 消息生命周期（question → answer → agent 继续）

```mermaid
sequenceDiagram
    participant AG as agent
    participant MC as message-channel
    participant Disk as 磁盘 messages/
    participant PI as Pi 主 agent

    AG->>AG: 遇到未知——但还能继续做别的
    AG->>MC: pi_message({type:"question", body:"preferRescue 的冷却分支怎么区分？"})
    MC->>Disk: 写 msg-003.json
    MC-->>AG: "消息已发送（不阻塞，继续干活）"
    AG->>AG: 继续做其他能独立完成的部分

    PI->>Disk: 读消息队列 → 发现未答的 msg-003
    PI->>MC: codex_answer("preferRescue 只在 prefer 已配且目标冷却时介入")
    MC->>Disk: 写 msg-004.json（type:answer, replyTo:msg-003）
    
    AG->>AG: 下一轮对话收到 answer → 继续修，带着新信息
```

### 3.8 MCP 起不来 → 第一轮就定位

```mermaid
sequenceDiagram
    participant OR as orchestrator
    participant BE as boundary-evidence
    participant Meta as meta.json
    participant AG as agent

    OR->>OR: spawn agent 进程
    OR->>BE: spawnHook(runDir, stderr, exitCode, elapsed)
    BE->>Meta: {boundary:{events:[{kind:"spawn", ok:true, detail:"exit 0 in 1200ms"}]}}

    AG->>AG: MCP 握手——chrome-devtools 连不上
    OR->>BE: connectHook(runDir, ["chrome-devtools","pi-report"], ["pi-report"])
    BE->>Meta: {boundary:{events:[..., {kind:"connect", ok:false,
    BE->>Meta:   detail:"断开：chrome-devtools（预期 chrome-devtools, pi-report，实际 pi-report）"}]}}

    Note over Meta: Pi 读日志 → 第一眼看到 "connect: 断开 chrome-devtools, spawn 正常"
    Note over Meta: → 立刻知道是 MCP 握手问题，不是启动/配置/权限问题
```

---

## 4. 具体示例

### 4.1 前后端通过共享板协作（完整数据流）

```
// ===== 步骤 1：后端 agent 完成，产物落盘 =====

// agent A 调用 pi_report:
{
  "status": "completed",
  "summary": "API 路由修复完成。根因：preferRescue 对冷却态的返回分支缺失。",
  "changedFiles": ["extensions/multi-agent/core/routing.ts"],
  "commands": ["pnpm test -- core/routing.test.ts"],
  "evidence": [{ "note": "17/17 tests passing" }]
}

// agent A 同时调用 pi_message:
{
  "to": "lead",
  "type": "discovery",
  "body": "dispatch-defaults.ts:142-160 对 preferRescue 有额外约束：只在 prefer 已配且目标账户在冷却时才介入。后续修改 routing.ts 的人必须先读这段。"
}

// ===== 步骤 2：dag.json 自动更新 =====
{
  "batchId": "batch-abc123",
  "nodes": [{
    "id": "fix-api",
    "status": "completed",
    "ownerPid": 12345,
    "attemptId": "attempt-1",
    "upstream": [],
    "discoveries": [
      { "from": "agent", "body": "dispatch-defaults.ts:142-160 对 preferRescue 有额外约束" }
    ]
  }, {
    "id": "fix-web",
    "status": "pending",
    "needs": ["fix-api"]
  }]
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

### 4.2 agent 中途提问 + Pi 回答（不阻塞）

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
// → codex_answer（内部自动转为 answer 消息）:
replyMessage(original, "pickProfile 先执行——它从 agents.json 选账户。preferRescue 在 pickProfile 返回的账户被冷却时才介入，把目标改成 prefer 配置的 agent。换句话说 preferRescue 是 pickProfile 的 fallback，不是替代。")

// agent 下一轮读到这条 answer → 继续修，带着新信息
// 全程没有 blocker，没有 stop/resume 往返
```

### 4.3 终态对账（恢复场景）

```
Pi 重启后加载 runs 目录：

run-1/    meta.json: { ownerPid: 12345, status: "running" }
          report.json: 存在 → completed ✅

run-2/    meta.json: { ownerPid: 12346, status: "running" }
          report.json: 不存在
          → process.kill(12346, 0) → ESRCH（进程已死）
          → 标记为 failed: "agent 进程已消失，未提交报告"
          
run-3/    meta.json: { ownerPid: 12347, status: "running" }
          report.json: 不存在
          → process.kill(12347, 0) → 成功（进程还在）
          → 标记为 waiting: "agent 可能还在跑，保持原状态"
```

---

## 5. 文件系统布局（V4 最终态）

```
~/.pi/agent/codex-runs/<run-id>/
├── briefing.md              # §0 WHY + §1 上下文包 + §2 上游结果 + §3 约束
├── meta.json                # { boundary: { events }, ownerPid, attemptId, mcpServers }
├── messages/                # 消息队列（统一通信原语）
│   ├── msg-001.json         # agent→lead: question
│   ├── msg-002.json         # lead→agent: answer (replyTo: msg-001)
│   ├── msg-001.sent         # 投递标记（幂等：不重复推）
│   └── msg-003.json         # agent→task-B: discovery
├── config/mcp.json          # MCP 配置（pi_message + pi_report + chrome-devtools）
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
        "id": "fix-api", "status": "completed",
        "needs": [],
        "ownerPid": 12345, "attemptId": "attempt-1",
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

```mermaid
gantt
    title 实施计划
    dateFormat YYYY-MM-DD
    section 第一批：通信 + 边界 + 上下文
    message-channel + relay     :done, c1, 2026-12-11, 1d
    report-mcp 加 pi_message    :done, c2, after c1, 1d
    boundary-evidence 钩子       :done, c3, after c2, 1d
    context-pack + brief 集成    :done, c4, after c3, 1d
    
    section 第二批：fencing + 终态对账 + 完成门禁
    dag.json 加 ownerPid        :x1, after c4, 1d
    fencing: discover + 进程检查  :x2, after x1, 1d
    终态对账: 恢复时校正 stalled  :x3, after x2, 1d
    QualityHook: TaskCompleted   :x4, after x3, 1d
    计划审批流状态机              :x5, after x4, 1d
    
    section 第三批：可见性 + 契约探测
    /codex messages 视图         :v1, after x5, 1d
    agent-status 从消息队列读    :v2, after v1, 1d
    contract-checks CI 断言      :v3, after v2, 1d
    版本化契约探测                :v4, after v3, 1d
```

### 7.1 每批验收

```bash
pnpm run check:fast              # tsc + lint + 注释守门
node scripts/verify-by-name.mjs  # 新增失败 = 0
bash scripts/smoke.sh            # jiti 真加载扩展（tools + commands 数量对）
```

真机验证：每批推完后 reload，派真实任务验证消息通道贯通。