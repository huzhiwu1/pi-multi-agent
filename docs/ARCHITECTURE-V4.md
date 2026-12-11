# ARCHITECTURE-V4：通信统一 · 上下文共享 · 边界自证

> 参考：Claude Code agent teams（`https://code.claude.com/docs/en/agent-teams`，2026-12-11）
>
> 四个不变量 → 四类历史 bug 在结构上不再可能。
> 三端中继（前端 agent → Pi 中转 → 后端 agent）改为共享板直接读，砍掉中继链路。

---

## 0. 架构全景图

### 0.1 五层架构

```mermaid
graph TB
    subgraph L5["5. 可见性 Visibility"]
        MSG["/codex messages<br/>消息时间线"]
        TSK["/codex tasks<br/>DAG 看板"]
        FOOT["agent-status 页脚<br/>?N 消息 · alt+a"]
    end

    subgraph L4["4. 质控 Quality"]
        GATE["merge-gate<br/>合并门禁"]
        CHK["contract-checks<br/>CI 断言"]
        BOUND["boundary-evidence<br/>边界取证"]
    end

    subgraph L3["3. 协同 Coordination"]
        DAG["dag + artifact<br/>上游自动注入"]
        BOARD["共享上下文板<br/>messages/ + dag.json + report.json"]
        ORCH["orchestrator<br/>钩子化生命周期"]
    end

    subgraph L2["2. 上下文 Context"]
        PACK["context-pack<br/>Pi 侧自动采集"]
        BRIEF["渐进式 brief<br/>§0 WHY + §1 HINTS + §2 UPSTREAM"]
    end

    subgraph L1["1. 通信 Communication"]
        CHAN["message-channel<br/>唯一消息原语"]
        RELAY["message-relay<br/>异步投递"]
        TOOL["pi_message / pi_report<br/>agent 侧 MCP 工具"]
    end

    L5 --> L4 --> L3 --> L2 --> L1
```

### 0.2 V3 vs V4：通信通道对比

```mermaid
graph LR
    subgraph V3["V3：四条单向通道"]
        direction TB
        P3[Pi 主 agent]
        A3[agent]
        P3 -->|"① brief（派发时一次）"| A3
        A3 -->|"② blocker（只能停下）"| P3
        P3 -->|"③ steer（只能 lead 先开口）"| A3
        A3 -->|"④ report（只能收尾）"| P3
    end

    subgraph V4["V4：一条双向通道 + 共享板"]
        direction TB
        P4[Pi 主 agent]
        A4[agent A]
        B4[agent B]
        Q[消息队列<br/>messages/msg-NNN.json]
        SB[共享上下文板<br/>dag.json + report.json]
        
        P4 <-->|"pi_message / codex_steer"| Q
        A4 -->|"pi_message / pi_report"| Q
        B4 -->|"pi_message / pi_report"| Q
        A4 -->|"读上游结果"| SB
        B4 -->|"读上游结果"| SB
    end

    V3 -.->|"重构"| V4
```

### 0.3 消息队列统一所有通信

```mermaid
graph LR
    subgraph 消息类型
        QN[question<br/>提问·不阻塞]
        BL[blocker<br/>阻断·等答案]
        AN[answer<br/>回答]
        DI[discovery<br/>发现·共享给下游]
        IN[info<br/>纯通知]
    end

    subgraph agent 侧
        AG[agent]
        AG -->|"pi_message({to,type,body})"| QN
        AG -->|"pi_message"| BL
        AG -->|"pi_message"| DI
        AG -->|"pi_message"| IN
    end

    subgraph Pi 侧
        PI[Pi]
        PI -->|"codex_steer → answer 消息"| AN
        PI -->|"codex_answer → answer 消息"| AN
    end

    QN -->|"进队列"| MSG[消息队列]
    BL -->|"进队列 + 状态转 awaiting"| MSG
    AN -->|"进队列 + relay 投递"| MSG
    DI -->|"进队列 + 共享板可见"| MSG
    IN -->|"进队列"| MSG
```

---

## 1. 为什么 V3 不够

### 1.1 bug 聚类（12 个主要 bug，72 轮定位总成本）

```mermaid
pie title 四类 bug 的定位轮次分布
    "B：边界静默（11轮）" : 11
    "A：双路径不一致（5轮）" : 5
    "C：假设新鲜状态（3轮）" : 3
    "D：外部契约漂移（3轮）" : 3
```

| 模式 | 轮次 | 事例 | 根因 |
|---|---|---|---|
| **B：边界静默** | 11 | MCP 起不来（4 轮）、额度四层短路（5 轮）、CI 连挂（1 轮）、截图丢 /tmp（1 轮） | 进程/spawn/模块加载的失败**被吞掉**，没有自动取证 |
| **A：双路径不一致** | 5 | steer/cancel/merge 只有命令、返工只修 exec | 同一逻辑在"人敲的命令"和"模型调的工具"里各有实现 |
| **C：假设新鲜状态** | 3 | worktree 残留污染、creates 不区分残留、agent 没角色 | 假设每次派发从零开始，但 agent 的世界是有状态的 |
| **D：外部契约漂移** | 3 | 键位冲突、mcpToolPolicies 位置、散文容忍越权 | 对 Pi/qoder SDK/codex CLI 的假设未做自动校验 |

### 1.2 三端中继的效率问题

```mermaid
sequenceDiagram
    participant FE as 前端 agent
    participant Pi as Pi 主 agent
    participant BE as 后端 agent

    Note over FE,BE: V3：三端中继（每次跨 agent 问题 = 3-4 轮往返）

    FE->>FE: 遇到后端接口问题
    FE->>Pi: blocker("接口返回什么？")
    Note over Pi: 读 blocker 内容
    Pi->>BE: delegate("查后端接口")
    BE->>Pi: report("返回 /v2/route")
    Pi->>FE: codex_answer("/v2/route")
    FE->>FE: 继续干活
    
    Note over FE,BE: 成本：3 轮派发 + 人工中转 + 每次 1-3 分钟

    rect rgb(240, 255, 240)
        Note over FE,BE: V4：共享板直接读（0 轮中继）
        
        BE->>BE: pi_report(summary, changedFiles)
        BE->>SB: 写共享板
        
        FE->>SB: 读共享板（brief.§2 自动注入）
        FE->>FE: 直接继续干活
    end
```

### 1.3 砍掉中继后的数据流

```mermaid
sequenceDiagram
    participant Pi
    participant Board as 共享上下文板
    participant A as agent A（后端）
    participant B as agent B（前端）

    Pi->>A: delegate(task, role, files=[共享板路径])
    Pi->>B: delegate(task, role, files=[共享板路径])

    A->>A: 修 routing.ts
    A->>Board: pi_message(type:discovery, "API 路径改成 /v2/route")
    A->>Board: pi_report(summary, changedFiles)
    
    Note over B,Board: B 自己读共享板（不需要 Pi 中转）
    
    B->>Board: 读 dag.json → A 改了什么文件
    B->>Board: 读 messages → A 发了什么 discovery
    B->>B: 直接改前端调用
    
    B->>Board: pi_report(summary, changedFiles)
    
    Pi->>Board: 读两个 report → 都完成
    Pi->>Pi: /codex merge（合并产物）
```

---

## 2. V4 架构总览

### 2.1 五层模块关系图

```mermaid
graph TB
    subgraph L5["5. 可见性"]
        V1["ui/agent-status.ts<br/>页脚：消息计数"]
        V2["ui/message-board.ts<br/>消息时间线视图"]
        V3["ui/tasks-view.ts<br/>DAG 看板"]
    end

    subgraph L4["4. 质控"]
        Q1["core/contract-checks.ts<br/>CI 断言"]
        Q2["core/boundary-evidence.ts<br/>边界取证钩子"]
        Q3["core/merge-gate.ts<br/>合并门禁（不变）"]
    end

    subgraph L3["3. 协同"]
        C1["run/dag.ts<br/>DAG + 上游注入"]
        C2["run/orchestrator.ts<br/>spawn 生命周期"]
        C3["bridge/message-relay.ts<br/>异步投递"]
    end

    subgraph L2["2. 上下文"]
        X1["core/context-pack.ts<br/>自动采集"]
        X2["run/brief.ts<br/>渐进式 brief"]
    end

    subgraph L1["1. 通信"]
        M1["core/message-channel.ts<br/>消息读写"]
        M2["bridge/report-mcp.ts<br/>pi_message / pi_report"]
    end

    %% 依赖方向：上层依赖下层
    V1 --> M1
    V2 --> M1
    V3 --> C1
    Q2 --> C2
    Q3 --> C1
    C1 --> X1
    C1 --> M1
    C2 --> Q2
    C2 --> X1
    C3 --> M1
    X1 --> M2
    X2 --> X1
    M2 --> M1

    %% 外部契约检查
    Q1 -.->|"install.sh --check"| EXT["Pi 键位表<br/>qoder SDK<br/>codex CLI<br/>pi-tui"]
```

### 2.2 关键模块输入/输出

| 模块 | 输入 | 输出 | 被谁消费 |
|---|---|---|---|
| `message-channel` | `ChannelMessage` | 磁盘文件 `msg-NNN.json` | `message-relay`, `message-board`, `agent-status` |
| `message-relay` | `ChannelMessage` + `liveSessions.steer` | 投递状态 `{delivered, method}` | `orchestrator` |
| `context-pack` | `task + files + cwd` | 结构化文本（模块头/提交/约定/上游） | `run/brief.ts` → agent 的 brief.§1 |
| `boundary-evidence` | spawn/connect/report 事件 | `meta.json` 的 `boundary.events[]` | `/codex log`、调试者 |
| `orchestrator` | `TaskSpec` | spawn 前调 context-pack、spawn 后调 boundary-hooks | agent 进程 |

### 2.3 文件系统布局

```
~/.pi/agent/codex-runs/<run-id>/
├── briefing.md              # 渐进式 brief（§0/§1/§2）
├── meta.json                # { boundary: { events: [...] }, mcpServers: [...] }
├── messages/                # ★ 消息队列（新增）
│   ├── msg-001.json         # agent→lead: question
│   ├── msg-002.json         # lead→agent: answer（replyTo: msg-001）
│   └── msg-003.json         # agent→task-B: discovery
├── config/
│   └── mcp.json             # MCP 配置（含 pi_message + pi_report）
├── report.json              # 最终报告（pi_report 提交）
├── receipt.json             # 结算记录
├── events.jsonl             # 事件流
├── progress.log             # 进度日志
└── last.md                  # agent 的最后一条消息

~/.pi/agent/codex-runs/batch-<uuid>/
└── dag.json                 # DAG 清单 + 每个节点的 upstream[] 字段
```

---

## 3. 关键场景时序图

### 3.1 消息生命周期（question → answer → agent 继续）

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
    PI->>MC: codex_steer("preferRescue 只在 prefer 已配且目标冷却时介入")
    MC->>Disk: 写 msg-004.json（type:answer, replyTo:msg-003）
    
    AG->>AG: 下一轮对话收到 steer → 继续修，带着新信息
```

### 3.2 并行任务 + 共享板

```mermaid
sequenceDiagram
    participant PI as Pi
    participant Board as 共享板
    participant A as agent A
    participant B as agent B

    PI->>A: delegate({task:"修 API", role:"worker", needs:[]})
    PI->>B: delegate({task:"修前端", role:"worker", needs:["fix-api"]})

    A->>A: 修 api.ts
    A->>Board: pi_message({type:"discovery", body:"路径从 /v1 改 /v2"})
    A->>Board: pi_report({summary:"API 修复完成", changedFiles:["api.ts"]})

    Note over Board: dag.json 节点 fix-api → {status:"completed", upstream:[{summary, changedFiles}]}

    PI->>PI: 检测 fix-api 完成 → fix-web 的 needs 满足 → 放行
    PI->>B: brief.§2 自动注入 A 的 summary + changedFiles + discovery
    B->>B: 已经知道 API 路径变成了 /v2，直接改前端
    B->>Board: pi_report({summary:"前端同步完成"})
```

### 3.3 MCP 起不来 → 第一轮就定位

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
    BE->>Meta: {boundary:{events:[..., {kind:"connect", ok:false, detail:"断开：chrome-devtools（预期 chrome-devtools, pi-report，实际 pi-report）"}]}}

    Note over Meta: Pi 读日志 → 第一眼看到 "connect: 断开 chrome-devtools, spawn 正常"
    Note over Meta: → 立刻知道是 MCP 握手问题，不是启动/配置/权限问题
```

---

## 4. 层 1：通信——「只有一条通道」

### 4.1 消息队列数据结构

```mermaid
classDiagram
    class ChannelMessage {
        +id: string
        +from: "agent"|"lead"
        +to: "lead"|"agent"|"task-id"
        +type: "question"|"answer"|"blocker"|"discovery"|"info"
        +body: string
        +ts: number
        +replyTo?: string
    }

    class MessageChannel {
        +pushMessage(runDir, msg) string
        +readMessages(runDir) ChannelMessage[]
        +unansweredMessages(runDir) ChannelMessage[]
        +replyMessage(original, body, id) ChannelMessage
        +nextMessageId(runDir) string
    }

    class MessageRelay {
        +deliver(msg) DeliveryResult
        +createSteerRelay(steer, runId, runDir) MessageDelivery
    }

    ChannelMessage --> MessageChannel : 读写
    MessageChannel --> MessageRelay : 投递
```

### 4.2 agent 侧的两个 MCP 工具

| 工具 | 参数 | 阻塞？ | 与 submit_report 的关系 |
|---|---|---|---|
| `pi_message` | `{ to, type, body }` | type=blocker 时阻塞，其余不阻塞 | 独立工具，发消息用 |
| `pi_report` | `{ status, summary, changedFiles, ... }` | 收尾时调一次 | 原名 `submit_report`，可以两个名字都用 |

```mermaid
stateDiagram-v2
    [*] --> working: agent 开工
    working --> messaging: 遇到问题/发现
    messaging --> working: type=question/info/discovery（不阻塞，继续干）
    messaging --> blocked: type=blocker（停下等答案）
    blocked --> working: 收到 answer 消息
    working --> reporting: 完成
    reporting --> [*]: pi_report 提交
```

---

## 5. 层 2：上下文——「agent 不该在黑洞里开工」

### 5.1 渐进式 brief 结构

```
┌─────────────────────────────────────────────────────┐
│ §0 WHY + BOUNDARIES（派发时注入，必有）                │
│   · 任务目标                                          │
│   · 为什么做这个（业务背景，来自 Pi 的 context 参数）   │
│   · 不能碰什么（约束，来自 TaskSpec.constraints）       │
├─────────────────────────────────────────────────────┤
│ §1 CONTEXT PACK（派发时注入，自动采集 + 手填合并）      │
│   · 涉及模块（源文件 JSDoc / 模块头，最多 8 行/文件）   │
│   · 最近相关提交（git log --oneline -3 -- <files>）    │
│   · 相关约定（AGENTS.md 中与任务关键词匹配的段落）       │
│   · Pi 补充说明（context 参数，自动之后手填在后）        │
│   ★ 不设字数上限：agent 的上下文窗口即上限               │
├─────────────────────────────────────────────────────┤
│ §2 UPSTREAM RESULTS（晚绑定，依赖完成时注入）           │
│   · task A: "API 修复完成，根因在 preferRescue"         │
│   · task A 改动：routing.ts                            │
│   · task B: "前端同步完成"                              │
│   ★ 派发时可能为空——依赖完成时系统自动补                │
├─────────────────────────────────────────────────────┤
│ §3 约束 · §4 工作区事实 · §5 文件摘录（跟 V3 一样）      │
└─────────────────────────────────────────────────────┘
```

### 5.2 context-pack 自动采集流程

```mermaid
flowchart TD
    START([delegate 被调用]) --> PARSE[解析 task + files + cwd]
    PARSE --> JSDOC[从 files 提取模块头 JSDoc]
    JSDOC --> GITLOG[git log --oneline -3 -- files]
    GITLOG --> AGENTS[AGENTS.md 关键词匹配<br/>50 字窗口，最多 3 段]
    AGENTS --> MERGE[合并：自动在前 + 手填 context 在后]
    MERGE --> BRIEF[写入 brief.§1]
    BRIEF --> END([派发])
    
    JSDOC -->|"没模块头"| GITLOG
    GITLOG -->|"不是 git 仓库"| AGENTS
    AGENTS -->|"没有 AGENTS.md"| MERGE
```

---

## 6. 层 3：协同——「上游的结果变成下游的上下文」

### 6.1 DAG 产物传递流程

```mermaid
flowchart LR
    subgraph 执行
        A[task A 执行] --> AR[pi_report]
        AR --> META[dag.json 节点 A<br/>status=completed<br/>upstream=[{summary, changedFiles}]]
    end

    subgraph 注入
        META --> CHECK{下游 B 的 needs<br/>是否全部满足？}
        CHECK -->|是| INJECT[context-pack 读取上游<br/>→ brief.§2 注入]
        CHECK -->|否| WAIT[等待其他依赖]
        INJECT --> B[派发 task B]
    end

    subgraph B 的 brief
        B --> B2["§2 UPSTREAM RESULTS<br/>A 完成：routing.ts 修复<br/>结论：preferRescue 冷却分支缺失"]
    end
```

### 6.2 砍掉三端中继

```mermaid
flowchart TB
    subgraph V3["V3：三端中继"]
        direction TB
        V3A[前端 agent] -->|"blocker"| V3P[Pi 中转]
        V3P -->|"delegate 侦察兵"| V3B[后端 agent]
        V3B -->|"report"| V3P
        V3P -->|"codex_answer"| V3A
    end

    subgraph V4["V4：共享板直接读"]
        direction TB
        V4A[前端 agent] -->|"读共享板<br/>brief.§2 自动注入"| V4S[共享上下文板]
        V4B[后端 agent] -->|"pi_report + pi_message"| V4S
        V4S -->|"上游结果 + discovery"| V4A
    end

    V3 -.->|"砍掉中继"| V4

    style V3 fill:#fff0f0
    style V4 fill:#f0fff0
```

---

## 7. 层 4：质控——「失败不再静默」

### 7.1 三个边界钩子的触发点

```mermaid
flowchart LR
    SP[spawn 进程] --> SH[spawnHook<br/>exit code + stderr + elapsed]
    SH --> MCP[MCP 握手]
    MCP --> CH[connectHook<br/>预期 vs 实际 server 对账]
    CH --> WORK[agent 干活]
    WORK --> RP[pi_report 提交]
    RP --> RH[reportHook<br/>到达时间 + 完整性]

    SH -->|"写入"| META[meta.json<br/>boundary.events[]]
    CH -->|"写入"| META
    RH -->|"写入"| META
```

### 7.2 对账示例

```json
// meta.json 的 boundary.events（connect 失败时）
{
  "boundary": {
    "events": [
      { "kind": "spawn", "ok": true, "detail": "exit 0 in 1200ms", "ts": 1702345678000 },
      { "kind": "connect", "ok": false,
        "detail": "断开：chrome-devtools（预期 chrome-devtools, pi-report，实际 pi-report）",
        "ts": 1702345680000 }
    ]
  }
}
```

→ 一眼看到 "connect 失败，spawn 成功" → 问题在 MCP 握手，不是启动/配置/权限。

### 7.3 CI 契约断言（install.sh --check）

```mermaid
flowchart TD
    CHECK[install.sh --check] --> KB[① Pi 键位表不含我们要用的键]
    CHECK --> TUI[② createRequire 能解析到 pi-tui]
    CHECK --> SCHEMA[③ codex --help 含 --output-schema]
    CHECK --> SDK[④ qoder SDK mcpToolPolicies 推导路径]

    KB -->|"通过"| PASS1[✓]
    KB -->|"失败"| FAIL[装完即知不兼容]
    TUI --> PASS2[✓]
    SCHEMA --> PASS3[✓]
    SDK --> PASS4[✓]
```

---

## 8. 层 5：可见性——「状态在盘上，人也得能扫一眼」

### 8.1 页脚 + board 联动

```mermaid
flowchart LR
    MSG[消息队列] --> COUNT[unansweredMessages().length]
    COUNT --> FOOT[页脚：?N 消息 · alt+a]
    COUNT --> BOARD[board 状态行]
    
    BOARD --> COLOR{消息类型？}
    COLOR -->|blocker| RED[theme.fg error 红色]
    COLOR -->|question| YELLOW[theme.fg warning 黄色]
    COLOR -->|discovery| BLUE[theme.fg info 蓝色]
    COLOR -->|info| MUTED[theme.fg muted 灰色]
```

### 8.2 终端不用手动敲命令

```
页脚：?2 消息 · alt+a 或 /codex answer
     ↳ agent-A: "API 路径是什么？"（2 分钟前）
     ↳ agent-B: "preferRescue 的冷却分支怎么区分？"（1 分钟前）

按 alt+a → 展开问题列表 → 选一条 → 输入答案 → 自动转为 answer 消息 → relay 投递 → agent 继续
```

---

## 9. 四个不变量总结

| # | 不变量 | 解决的 bug 类 | 为什么不再可能 |
|---|---|---|---|
| ① | 通信只有一条通道 | A：双路径不一致 | 操作的状态变更只有一个入口——不再有"命令改了、工具忘了" |
| ② | 边界处必须留痕 | B：静默失败 | spawn/connect/report 三个钩子在**框架层**强制取证——不是"记得加 stderr"，是不用加 |
| ③ | 有状态 = 先发现再操作 | C：假设新鲜状态 | 任何持久化资源在"用"之前必须跑 discover()——残留不会悄悄渗进下一轮 |
| ④ | 外部契约进 CI | D：上游假设漂移 | 安装自检报红——不等 bug 报告 |

---

## 10. 与 agent teams 的对齐

| agent teams | V4 | 不照搬的理由 |
|---|---|---|
| teammate 直接互发消息 | 消息队列 + 共享板 | agent teams 的 teammate **同时在线**；我们是异步的。异步消息 + 共享板（晚绑定读取）等价效果 |
| 共享任务列表 | DAG 看板 + 上游自动注入 | 一致 |
| 先计划再实现 | `plan:true`（已有） | 一致 |
| 每个 task 带背景 | context-pack 自动采集 | agent teams 靠人写背景——我们要**自动**，因为异步下没人实时补 |
| hooks 在完成/空闲时触发 | boundary-evidence 在 spawn/connect/report 三点 | agent teams 靠 hook 退出码——我们是异步的，改为在元信息里留痕 |
| split-pane / tmux | 不做 | 主战场是 detach + 后台，不需要盯终端 |
| agent 自认领任务 | 不做 | 与"主 agent 是裁判"冲突——谁做什么由决定者分配 |
| agent 直接读共享板获取上游结果 | ✅ **核心改动**：砍掉三端中继 | — |

---

## 11. 迁移清单

### 11.1 新增文件

| 文件 | 层 | 行数 |
|---|---|---|
| `core/message-channel.ts` | 1 | ~75 |
| `bridge/message-relay.ts` | 1 | ~50 |
| `core/context-pack.ts` | 2 | ~90 |
| `core/boundary-evidence.ts` | 4 | ~60 |
| `core/contract-checks.ts` | 4 | ~40 |
| `ui/message-board.ts` | 5 | ~60 |

### 11.2 改动文件

| 文件 | 改动 |
|---|---|
| `bridge/report-mcp.ts` | 加 `pi_message` 工具、`submit_report` 别名 `pi_report` |
| `run/brief.ts` | 三层结构（§0/§1/§2）+ 从消息队列读上下文 |
| `run/orchestrator.ts` | spawn 前调 context-pack；spawn/connect/report 插三个钩子 |
| `run/dag.ts` | 节点完成时写 upstream 到 dag.json |
| `ui/agent-status.ts` | 页脚从消息队列读计数 |
| `ui/prompts.ts` | 提示词同步：消息优于 block、共享板优于中转 |
| `scripts/smoke.sh` | 期望命令表更新 |

### 11.3 实施顺序（三批）

```mermaid
gantt
    title 实施计划
    dateFormat YYYY-MM-DD
    section 第一批：通信 + 边界
    message-channel + relay     :c1, 2026-12-11, 1d
    report-mcp 加 pi_message    :c2, after c1, 1d
    boundary-evidence 钩子       :c3, after c2, 1d
    
    section 第二批：上下文 + 协同
    context-pack 自动采集        :x1, after c3, 1d
    渐进式 brief 三层结构        :x2, after x1, 1d
    DAG 上游注入                 :x3, after x2, 1d
    
    section 第三批：可见性 + 契约
    /codex messages 视图         :v1, after x3, 1d
    agent-status 页脚            :v2, after v1, 1d
    contract-checks CI           :v3, after v2, 1d
```

---

## 12. 验证策略

每批完成后必须通过（不攒到最后一批再验）：

```bash
pnpm run check:fast              # tsc + lint + 注释守门
node scripts/verify-by-name.mjs  # 新增失败 = 0
bash scripts/smoke.sh            # jiti 真加载扩展（tools + commands 数量对）
```

真机验证：每批推完后 reload，派真实任务验证消息通道贯通。