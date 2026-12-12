# PLAN：删除 exec 传输（只留 app-server / sdk-qoder）

> 侦察（只读）产出 + Pi 对 3 个功能缺口的裁决。

## 0 Pi 的裁决（3 个"只有 exec 能做"的功能）

| 缺口 | 裁决 | 理由 |
|---|---|---|
| `reportOnly`（报告修复） | **删掉专用传输，改用 steer 再发一轮** | 两条剩余传输都有 steer 通道；"让它在同一 thread 里补报告"本来就是一轮对话，不需要第四条代码路径。复用 multiTurn/steer 比新写一个传输小得多 |
| `extraWriteRoots`（`permissions.roots`） | **删掉该配置** | 默认 `sandbox=full` 已是全权；roots 只在受限模式下有意义，而现在不存在受限模式。留一个无实现方的配置字段是最坏的一种"文档承诺" |
| `maxTools` | **删掉该字段** | app-server/sdk 没有工具数上限协议，实现不了。防跑飞改由已有的三道闸承担：墙钟上限 + `no-progress`（本次续跑无新工具调用）+ `idle-stalled`（跨 attempt 空闲）。**没有实现方的旋钮等于谎言** |

一句话：这三个不是"能力被砍"，是**我们给自己加的拐杖**——真正的能力（续跑/多轮/插话/审批留痕）在两条传输上都是全的。

## 结论

exec 传输可整体删除。runner.ts（274 行）是纯 exec 路径，整文件删；transport.ts 的 `execFallback()`/`runExec()` 删；sdk-attempt.ts 的 `exec` 闭包删，所有回退改为 `skipResult(label, reason)` 硬失败。approvalCapability 删 exec 后恒 true，整块可删。有 3 个功能缺口（reportOnly/extraWriteRoots/maxTools）目前只有 exec 能实现，需人决定是砍功能还是给 app-server/sdk-qoder 补实现。

---

## 1. 切口分类

### (a) exec 传输专属，可整块删

| # | 位置 | 内容 |
|---|---|---|
| 1 | bridge/runner.ts:1-274 | 整文件：exec spawn 路径 |
| 2 | run/runner-settlement.ts | createSettledRunner 包装 runner.ts |
| 3 | bridge/transport.ts:133-135 | `execFallback()` 函数 |
| 4 | bridge/transport.ts:289-301 | `runExec()` 函数 |
| 5 | bridge/transport.ts:191 | `if (transport === "exec")` 直选 |
| 6 | bridge/transport.ts:192 | extraWriteRoots → execFallback |
| 7 | bridge/approval-wiring.ts:22-37 | `noBackchannelDecisions()` |
| 8 | core/approval-policy.ts:51-53 | `approvalCapability()` |
| 9 | core/approval-policy.ts:21 | `"deny-no-backchannel"` category |
| 10 | run/orchestrator/sdk-attempt.ts:58-73 | `exec` 闭包 |
| 11 | run/orchestrator/sdk-attempt.ts:105 | `if (selected.name === "exec")` |
| 12 | run/orchestrator/sdk-attempt.ts:112-113 | 互动问答降级 exec |
| 13 | run/orchestrator/sdk-attempt.ts:117 | fallbackReason → exec |
| 14 | run/orchestrator/sdk-attempt.ts:121 | unsupported → exec |
| 15 | run/orchestrator/sdk-attempt.ts:145 | bridgeError → exec |
| 16 | run/orchestrator/attempt-fallback.ts:1-58 | 整文件：回退判据 |
| 17 | run/orchestrator.ts:405-414 | runCodex 回调（exec 启动器） |
| 18 | run/brief.ts:314-327 | `briefToTempFile`（exec 专用优化） |
| 19 | ui/setup.ts:74,92,155,159,172,179,242 | `--exec-fallback` 模式 |

### (b) argv/spawn 构造，app-server 也用，不能删

| # | 位置 | 为什么不能删 |
|---|---|---|
| 1 | bridge/agent-spawn.ts | app-server.ts:243 用 `startAppServer` 内部 spawn 子进程 |
| 2 | bridge/codex-stream.ts | ui/log-view.ts:73 解析历史 events.jsonl |
| 3 | bridge/qoder-stream.ts | 同上 |
| 4 | core/capabilities.ts | argv 预检对所有传输生效 |
| 5 | bridge/transport.ts:207-214 | `appServerLaunch()` 构造 app-server 启动参数 |
| 6 | bridge/transport.ts:115-129 | `probeAppServer` 用 execFile 探测 --help |
| 7 | core/agents-config.ts:resolveBin | app-server/sdk-qoder 都需要定位二进制 |

### (c) fallback 改硬失败

| # | 位置 | 当前行为 | 改为 |
|---|---|---|---|
| 1 | transport.ts:143 | sdk-qoder→codex 降 exec | `skipResult("sdk-qoder cannot run codex")` |
| 2 | transport.ts:148 | 未登录降 exec | 硬失败 "Codex 未登录" |
| 3 | transport.ts:150 | app-server 探测失败降 exec | 硬失败 |
| 4 | transport.ts:159 | sdk-codex 加载失败降 exec | 硬失败（带两级原因） |
| 5 | transport.ts:164 | 非 sdk 传输→qoder 降 exec | 硬失败 |
| 6 | transport.ts:169 | 无 PAT 降 exec | 硬失败 "缺少 PAT" |
| 7 | transport.ts:175 | sdk-qoder 加载失败降 exec | 硬失败 |
| 8 | transport.ts:179 | 共享租约冲突降 exec | 硬失败 |
| 9 | transport.ts:185 | 显式 sdk-qoder 加载失败 | 硬失败 |
| 10 | transport.ts:263 | app-server init 失败→runExec | 硬失败 |
| 11 | transport.ts:278 | sdk-qoder init 失败→runExec | 硬失败 |
| 12 | sdk-attempt.ts:112 | 问答任务降 exec | app-server/sdk-qoder 已支持问答，删分支 |
| 13 | sdk-attempt.ts:117 | fallbackReason 降 exec | 改 skipResult |
| 14 | sdk-attempt.ts:145 | bridgeError 降 exec | 改 skipResult（带 bridgeError 原文） |

---

## 2. transport.ts 解析顺序改法

```
resolveTransport(options):
  if transport === "exec" → 硬失败 "exec 传输已删除"
  if agent === "codex":
    if transport === "sdk-qoder" → 硬失败 "sdk-qoder cannot run codex; 用 app-server 或 sdk-codex"
    if !transport || transport === "app-server":
      探测 app-server → 成功则用
      失败 → 硬失败（带探测错误原文）
    try sdk-codex → 成功则用
    失败 → 硬失败（带 app-server + sdk-codex 两级错误）
  if agent === "qoder":
    if transport === "app-server" → 硬失败 "app-server cannot run qoder; 用 sdk-qoder"
    try sdk-qoder → 成功则用
    失败 → 硬失败（带加载错误原文）
```

TransportName 联合变为 `"sdk-codex" | "sdk-qoder" | "app-server"`。
`selectTransport` 返回值不再有 `name: "exec"`，失败时 throw 或返回 `{ name, error }` 新形状。

---

## 3. approvalCapability 删后语义

删掉 exec 后，所有剩余传输（sdk-codex/sdk-qoder/app-server）都有中途审批通道 → `approvalCapability()` 恒返回 `{ approvalResponse: true }` → **整块可删**。

连带删除：
- `ApprovalCategory` 去掉 `"deny-no-backchannel"`（只剩 `"approval-off" | "allow-all"`）
- `noBackchannelDecisions()` 删除
- sdk-attempt.ts:70-71 的 `result.approvalDecisions = noBackchannelDecisions()` 删除

---

## 4. orchestrator / sdk-attempt / runner 收敛

| 文件 | 动作 | 删后行数 |
|---|---|---|
| bridge/runner.ts | 整文件删 | 0（原 274） |
| run/runner-settlement.ts | 整文件删（它只包装 runner.ts） | 0 |
| run/orchestrator/attempt-fallback.ts | 整文件删 | 0（原 58） |
| run/orchestrator/sdk-attempt.ts | 删 `exec` 闭包（:58-73）、删 5 处 `return exec(...)` 改 `return skipResult(...)`；删 `fallbackReason` 导入 | ~420→~370 |
| run/orchestrator.ts | 删 :405-414 的 runCodex 回调；`runSelectedAttempt` 签名去掉第三参数 | 减 ~15 行 |
| bridge/transport.ts | 删 `execFallback`/`runExec`/exec 直选/extraWriteRoots 分支 | 302→~240 |

---

## 5. 会红的用例

**必须删除（测的是 exec 传输本身）**：
- transport-preflight.test.ts:25 "explicit exec runs without loading SDK"
- sdk-attempt.test.ts:105 "SDK stream exception falls back to exec"
- sdk-attempt.test.ts:144 "Logged-out Codex falls back"
- sdk-attempt.test.ts:202 "write roots bypass protocol transport"
- setup.test.ts:63 "agent-setup --exec-fallback"
- approval-policy.test.ts:90 `approvalCapability("exec")`
- approval-wiring.test.ts:139 exec capability

**必须改成新契约（不可用即失败）**：
- sdk-attempt.test.ts:90 "SDK failed turn stays failed without invoking exec" → 改断言为 skipResult
- sdk-attempt.test.ts:182 "session 已开就不该再走 exec" → 改断言为 failed+bridgeError
- app-server.test.ts:273,310,367 → 断言 transport 不再是 "exec"，改为失败

**Fixture 里的 `transport: "exec"` 需改成 "app-server"**（~15 处）：
- orchestrator-invariants.test.ts:56
- continue-prompt.test.ts:66
- dag.test.ts:52
- leases.test.ts:325
- scheduler.test.ts:175
- questions.test.ts:194,236-238,271,356
- metrics.test.ts:305
- memory.test.ts:414,421
- report-repair.test.ts:111
- injection.test.ts:39
- termination.test.ts:58
- bridge-events.test.ts:157
- tools-integrity.test.ts:114

---

## 6. 用户可见影响 + 文档改动清单

| 影响 | 文档 |
|---|---|
| `/agent transport exec` 消失 | README.md:546, ui/agent-commands.ts:436,460 |
| `--exec-fallback` 消失 | README.md:95,105,545 |
| delegate schema transport enum 只剩 app-server | README.md:50,301, ui/delegate-schema.ts:83 |
| 传输章节重写（删 exec 行、删"默认 exec"） | README.md:571-581 |
| app-server 不可用时 dispatch 立即失败（不静默降级） | README.md:579 |
| extraWriteRoots/permissions.roots 失效 | README.md:289 |
| PI_MULTI_AGENT_APPROVAL 说明删 exec 段 | README.md:255 |
| board.ts exec 兜底标签逻辑删 | ui/board.ts:187-200 |
| log-view/follow-view 的 exec 事件解析保留（历史数据） | 不删，加注释说明只用于读历史 |
| SPEC-012 标题含 exec | docs/specs/SPEC-012 |
| brief-lint.ts:20 transport 类型 | 改为 `"app-server"` only |
| dispatch-defaults.ts:84 | 同上 |
| bridge-events.ts:23 transport 联合 | 去掉 "exec" |
| core/types.ts:344 transport 联合 | 去掉 "exec" |

---

## 7. 不做什么

1. **不删 agent-spawn.ts** — app-server 起子进程仍需要
2. **不删 codex-stream.ts / qoder-stream.ts** — log-view/follow-view 解析历史 events.jsonl
3. **不删 capabilities.ts** — argv 预检对所有传输有效
4. **不删 probeAppServer / appServerLaunch** — 它们是 app-server 传输的基础设施
5. **不做旧回执兼容** — 已有回执里的 `transport:"exec"` 不迁移（只读历史）
6. **不删 log-view.ts:62-74 的 exec 事件解析** — 历史 run 的 events.jsonl 仍是 codex 原始格式
7. **不删 follow-view.ts:222,254 的 exec 注释** — 改为说明"历史数据格式"

---

## 删除顺序（建议 5 步）

| 步骤 | 动作 | 红名单 |
|---|---|---|
| 1 | 删 TransportName 的 "exec"、types.ts:344、bridge-events.ts:23、brief-lint.ts:20、dispatch-defaults.ts:84、delegate-schema.ts:83 | tsc 全红（所有引用 "exec" 的地方） |
| 2 | 删 transport.ts 的 execFallback/runExec/exec 直选/extraWriteRoots；改 resolveCodexTransport/resolveQoderTransport 为硬失败 | transport.test.ts 红 |
| 3 | 删 runner.ts + runner-settlement.ts + attempt-fallback.ts；sdk-attempt.ts 删 exec 闭包改 skipResult；orchestrator.ts 删 runCodex 回调 | sdk-attempt.test.ts、transport-preflight.test.ts 红 |
| 4 | 删 approvalCapability + noBackchannelDecisions + deny-no-backchannel category | approval-policy.test.ts、approval-wiring.test.ts 红 |
| 5 | 删 setup.ts --exec-fallback、board.ts exec 标签、agent-commands.ts exec 选项、README | setup.test.ts 红 |

每步之后修红（改 fixture transport:"exec"→"app-server"、改断言为新契约），跑 verify-by-name 确认新增失败=0。

---

## 风险

1. **reportOnly（报告修复）目前只走 exec**：attempt-fallback.ts:41 把所有 reportOnly 任务退回 exec。删 exec 后报告修复无传输可走。需决定：(A) 给 app-server 补 reportOnly 语义（tool.call 检测→中断）；(B) 砍掉 reportOnly 功能。
2. **extraWriteRoots（permissions.roots）只有 exec 能传递**：transport.ts:62 注释明确写了。删 exec 后该功能失效。需决定：(A) app-server 侧补 --writable-root 参数传递；(B) 砍掉 roots 配置。
3. **maxTools 只有 exec 能强制**：attempt-fallback.ts:43,52。app-server/sdk 没有工具调用上限协议。删 exec 后 maxTools 字段变成死配置。需决定：(A) 在事件流层面自己计数+中断；(B) 砍掉 maxTools。
---

## 附加：`sdk-codex` 也一起删（2026-12-12 同一裁决）

判据同 exec——看**能力**而不是看偏好：

| 能力 | sdk-codex | 要求 |
|---|---|---|
| thread 可续（换气/多轮） | ✅ 有 `startThread`/`resumeThread` | — |
| 审批面 | ❌ 只传 `sandboxMode`，没有中途审批回调 | **不合格** |
| 插话（steer） | ❌ | **不合格** |

删完后每端**只有一条路**：codex → `app-server`；qoder → `sdk-qoder`。
需要一并处理：
- 删 `bridge/sdk-codex.ts` 与其用例；`TransportName` 联合去掉 `"sdk-codex"`。
- `resolveCodexTransport` 删 sdk-codex 分支（含"app-server 失败再试 sdk-codex"的两级回退）。
- README 的传输章节与 `/agent transport` 选项同步；`dispatch-defaults`/`brief-lint`/`bridge-events` 类型跟着收。
- **预检**：派发前确认「CLI 存在 / 有 app-server 子命令 / 已登录」，三种失败给三条可执行提示。
