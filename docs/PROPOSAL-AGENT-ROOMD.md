# PROPOSAL · agent-roomd：MCP + 常驻进程的"房间"，与当前 multi-agent 的关系

> 状态：**待讨论**（用户 2026-12-13 提出方案，要求新窗口继续讨论；本文件是讨论的**起点事实包**，不是结论）
> 一句话：把"协作底座"从 Pi 扩展里拆出来做成 **agent-roomd（MCP + daemon）**，让任何终端里的
> qoder / codex / pi 都能进房间；但**"把消息投进某个 agent 的 loop"永远需要每个客户端一个 shim**，
> MCP 只能统一接口，不能消除 shim。

---

## 1. 用户的原始设想（按原话整理，不改写）

1. 只做一个 **MCP + 常驻进程服务器**，给 qoder / codex / pi 都装上；
2. 我在终端里开起各自的会话 → MCP 可以建房间，**由我判断哪些终端加入**；
3. 加入后提供：白板讨论 + 通信 + `pi_sendMessage` 那样的**投递进 loop** 能力；
4. 有了投递能力，这套就**不再只服务 Pi**；
5. 核心就两件事：**派发任务** 与 **协同工作**；
6. 由此的疑问：这样是不是比现在的 multi-agent 更好？该在当前窗口还是新窗口讨论？

---

## 2. 现状有多重（实测行数，2026-12-13）

生产代码 **30,051 行**、测试 **19,645 行**。按层拆（`extensions/multi-agent/`）：

| 层 | 生产 | 是什么 | roomd 之后 |
|---|---|---|---|
| `ui/` | 7,297 | Pi 专用：工具 / 命令 / 看板 / TUI 渲染 | **大部分删除**（换 MCP 工具 + 一个视图） |
| `core/` | 7,184 | 类型、配置、agents、记忆、对话框 | 一半保留（与宿主无关那半） |
| `run/` | 5,748 | **监督者**：attempt / 重试 / 续跑 / 验收 / worktree | **搬家，不消失** |
| `store/` | 3,165 | 回执 / 台账 / 运行态 | 需要，可薄化成 daemon 日志 |
| `orchestration/` | 2,953 | 编排日志（真相层） | 需要，可薄化 |
| `bridge/` | 3,146 | **每条 CLI 的原生通道**（codex app-server、qoder SDK、Pi 扩展） | **原样复用（资产）** |
| `prompt/` + `app/` | 558 | brief / 注入 / 装配根 | 部分搬家 |

**关键观察**：被认为"要新实现"的**房间 + 白板 + 消息路由，现在只有约 800 行**
（`core/message-channel.ts` · `bridge/message-relay.ts` · `bridge/live-sessions.ts` 的 `relayDiscoveries`）。
真正重的是**监督者**那套（attempt 预算、验收、隔离、回执、恢复），那是 4 周夜里踩坑换来的。

---

## 3. 硬事实：MCP 不能把消息推进一个 agent 的 loop

MCP 协议方向是**客户端 → 服务端**（tools / resources / prompts）。反方向只有：

- `sampling/createMessage`：让客户端**跑一次补全**；
- `elicitation/create`：向**用户**要输入；
- notifications（resource/updated 等）：通知，**不进模型 loop**。

所以"投递到 loop"必须落到每条客户端自己的通道。四条可行路径：

| 路子 | 真能进 loop？ | 机制 | 代价 / 风险 | 本仓现状 |
|---|---|---|---|---|
| **A. 另起 headless 兄弟进程** | ✅ | `codex app-server`（JSON-RPC, stdio）、qoder SDK 的 session、`pi -p`/SDK | 那是**另一个会话**，不是用户终端里那个 | 已实现：`bridge/app-server.ts`、`bridge/sdk-qoder.ts` |
| **B. agent 自己来取（pull）** | ⚠️ 只在它主动调用时 | MCP 工具 `room_recv` 返回待处理消息；靠会话开始时注入的一行指令让它每轮先取 | 不是 push；轮询有成本；agent 可能忘记调 | 现无（`pi_message` 是 agent→lead，反向） |
| **C. 客户端自开控制口** | ✅ | Pi：扩展 `sendMessage({triggerTurn})`；其他 CLI 若提供控制 socket 亦可 | 只有客户端愿意做才行 | 已实现（Pi shim）：`bridge/live-sessions.ts` |
| **D. tmux send-keys 往 TUI 打字** | ⚠️ 像人一样输入 | 终端复用器 | 和用户抢输入；不知空闲/忙；无法结构化确认 | **不进产品**，仅留作最后手段 |

**结论**：交互式 TUI 里没有任何协议级推送；要么另起 headless（A/C），要么让 agent 来取（B）。
**MCP 只能做到"所有 shim 用同一个接口收消息"，不能取消 shim。**

---

## 4. 目标架构：控制面 / 数据面分开

```
        ┌────────────── agent-roomd（常驻，单实例/仓库或单实例/机器）──────────────┐
        │  rooms · members(待审批) · whiteboard(discovery) · 消息队列 · 审计日志    │
        │  dispatch 请求（可选，P3）· run 台账（可选，P3）                          │
        └───────▲──────────────────▲───────────────────────▲────────────────────┘
                │ MCP(tools)       │ MCP(tools)            │ MCP(tools)
        ┌───────┴──────┐   ┌───────┴──────┐        ┌───────┴──────┐
        │ qoder 终端    │   │ codex 终端    │        │ Pi 会话       │
        │  (pull: B)   │   │  (pull: B)   │        │  (push: C)   │
        └──────────────┘   └──────────────┘        └──────────────┘
                │                 │                        │
        ┌───────┴─────────────────┴────────────────────────┴───────┐
        │ 数据面 shim：codex app-server / qoder SDK / Pi 扩展       │  ← 复用现有 bridge
        └──────────────────────────────────────────────────────────┘
```

- **控制面**（roomd + MCP）：房间、成员审批、白板、队列、审计、谁在哪个房间 —— **纯新增，~1.5–2k 行**。
- **数据面**（shim）：真正把消息送进某条 loop —— **复用 `bridge/`，不重写**。

---

## 5. 三期与判据（可以停在任意一期）

| 期 | 内容 | 规模 | 完成判据（可验） | 止损条件 |
|---|---|---|---|---|
| **P1** | roomd + MCP：`room_join`（你审批）、`room_post`、`room_read`、`room_recv`、`room_members`；白板 + 在线状态 + 审计落盘 | ~1.5–2k 行 | 两个终端（无 Pi 参与）能互相看到白板并回帖；审计文件能重建全部消息 | 若日常协作频次 < 每天 1 次 → 停在 P1，不做 P2 |
| **P2** | 投递：① 对能起 headless 的用 A（复用 bridge）；② 交互式终端用 B（`room_recv` + 会话启动时注入 pull 指令） | ~1k 行（多为搬家） | 一条消息从 A 终端发出，在 B 终端**下一轮**被读到；不依赖 tmux | 若 B 的"忘记轮询"率 > 20% → 只保留 A 路径，交互式终端退回"人手动粘贴" |
| **P3** | 监督者搬进 daemon：dispatch 请求、attempt/续跑、验收、worktree 隔离、合并门 | ~4–5k 行（搬家） | 从任意终端发起派发，daemon 负责隔离/验收/回执；Pi 侧只剩 UI | 若回执/台账语义无法与现状对齐（对账断链）→ 停在 P2 |

**判据口径**：P1 上线后观察两周，用"终端协作次数 vs 从 Pi 派发次数"决定是否走 P3。
**只增不减**的硬线：任何一期都不许为了"轻"而砍掉已用真机换来的语义（见 §6）。

---

## 6. 不许重写的资产（重写 = 重踩 4 周的坑）

| 资产 | 位置 | 为什么不能重写 |
|---|---|---|
| codex app-server 协议细节（thread/turn/approval/心跳/兜底） | `bridge/app-server.ts` | 含 `interruptTurn`、审批固定 allow + 留痕、重连 |
| qoder SDK 会话与 daemon 语义 | `bridge/sdk-qoder.ts` | `interrupt()`、取消/关闭屏障、`SESSION_ALREADY_OPEN` 的真实行为 |
| 会话租约与关闭屏障（I-078） | `run/thread-lease.ts`、`run/thread-holder.ts`、`bridge/session-close-barrier.ts` | 跨进程 writer 抢占与 `/reload` 泄漏，7 组实测才定下来 |
| daemon 回收的身份判据 | `core/reap-daemons.ts`、`bridge/daemon-registry.ts` | PID 复用 + `/reload` 遗留，误杀会伤到别的进程 |
| attempt 预算 / 终态分类 | `run/orchestrator/*`、`bridge/termination.ts` | timeout/stalled/aborted/capped 的判据是一轮轮真机调出来的 |
| 报告形状容错与来源标记 | `run/validation.ts`、`core/report.ts` | B4：形状不判失败 + `provenance:"prose"` + 合并门 fail-closed |
| 回执 / 日志 / 台账语义 | `store/receipt.ts`、`orchestration/journal*.ts` | 真相层：call ↔ result 对账、幂等消费、原子写 |

---

## 7. 待拍板的开放问题（新窗口逐条定）

1. **成员审批粒度**：房间级？会话级？每次派发都要批？（用户："让我来判断这些终端要不要加入" → 默认房间级 + 可吊销）
2. **pull 的节奏与成本**：`room_recv` 由 agent 每轮开头调一次，还是每 N 轮？忘调怎么补救（daemon 侧超时提醒 + 终端标题栏计数？）
3. **跨机器**：roomd 只在本机（Unix socket）还是也要跨机（需要认证 + 传输加密）？先只做本机。
4. **凭据归属**：roomd 跑 headless 派发时用谁的 PAT？终端里那台机器的？还是 daemon 自己的 profile？
5. **崩溃恢复**：roomd 重启后房间/成员/未消费消息从哪恢复（append-only 日志 + 成员心跳）？
6. **与现有 Pi 扩展并存还是替换**：并存期 Pi 扩展作为"最全的客户端"（push 可用），roomd 逐步接管协作与派发。
7. **审计与隐私**：谁都能读房间历史吗？（默认：房间成员可读，加入前的历史不可见）

---

## 8. 相关指针（讨论时不必重新翻）

- 投递实现：`extensions/multi-agent/bridge/app-server.ts`、`bridge/sdk-qoder.ts`、`bridge/live-sessions.ts`
- 白板语义（可直接搬）：`core/message-channel.ts`、`bridge/live-sessions.ts::relayDiscoveries`（含年龄闸与重放范围的血泪注释）
- 派发判据与注入文案：`docs/DELEGATION-POLICY.md`、`extensions/multi-agent/ui/prompts.ts`
- 分层与依赖方向：`docs/TECHNICAL-DESIGN.md`、`docs/ARCH-MAP.md`
- 已踩坑与裁决：`docs/ISSUES.md`（I-078 会话租约 / I-080 报告契约 / I-081 宿主中途提交 / I-082 aborted_streaming / I-083 问题不推给用户）