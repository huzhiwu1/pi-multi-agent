# SPEC-012 传输层：exec 还是常驻会话（app-server）

状态：已采纳 · 实现期 M2.17 / M3.9 · 关联 ADR-020

## 问题

`codex exec` 是一次性进程：prompt 从 stdin 读完即关闭，跑起来就插不进话。
那"steer"到底该怎么做？是继续用 exec（turn 边界接力），还是改成常驻交互式进程用 stdin 通信？

## 取证（本机 codex 0.172，2026-12-08）

`codex app-server` 是 `[experimental]` 的 **JSON-RPC 服务**，协议可以直接导出：

```bash
codex app-server generate-json-schema -o /tmp/codex-schema   # 实测生成 331 个 schema
codex app-server generate-ts                                 # 可生成 TS 绑定
```

协议里有这些方法（从 `ClientRequest.json` 的 definitions 提取）：

| 方法 | 参数（关键字段） | 作用 |
|---|---|---|
| `turn/start` | `cwd?`、`approvalPolicy?`、`approvalsReviewer?`、`disabledPluginIds?` | 开一轮；**per-turn 改 cwd/审批策略** |
| **`turn/steer`** | `threadId`、`expectedTurnId`、`input[]` | **本轮中途注入消息**（带"必须是当前活跃 turn"的前置条件） |
| **`turn/interrupt`** | `threadId`、`turnId` | 中断当前轮 |
| `thread/start` / `thread/resume` / `thread/fork` | — | 会话生命周期 |
| `thread/injectItems` | — | 往线程注入条目 |
| `thread/goal/set` / `goal/get` | — | 设定/读取目标（比"追加一段话"更结构化） |
| `Command/exec/write` / `resize` / `terminate` | — | 对子命令的写 stdin / 改窗口 / 终止 |

结论：**我们想要的"真 steer"上游已经提供了**，名字就叫 `turn/steer`——但它只在 app-server 传输下可用，
`exec` 没有这条路。

## qoder 的验证结果（本机实测，2026-12-08）

| 项 | 实测结果 |
|---|---|
| 非交互 | `-p/--print`；prompt 是**位置参数**（管道给 stdin 无效） |
| 输出格式 | `--output-format text|json|stream-json`（json 里带 `session_id`、`total_credits`、`modelUsage`） |
| 会话续跑 | `-r/--resume <id>`、`-c/--continue`、`--fork-session`、`--session-id` |
| 中途插话 | ❌ **没有**：`-i/--prompt-interactive` 明确禁止 stdin 管道（报错原文：`The --prompt-interactive flag cannot be used when input is piped from stdin.`） |
| `--input-format stream-json` | ⚠️ 必须与 `--output-format stream-json` 配对；按 Claude 风格喂 JSON 行实测**无输出**（格式未确证，不猜） |
| 常驻服务/RPC | ❌ 无 app-server；`--remote-session` / `--remote-control` 是**云端会话**，不是本地 steering 通道 |
| 每轮注入面 | ✅ 很强：`--system-prompt`、`--append-system-prompt`、`--tools/--allowed-tools/--disallowed-tools`、`--mcp-config --strict-mcp-config`、`--agents <json>`、`--plugin-dir`、`--settings <json>`、`--setting-sources` |
| 模型枚举 | ✅ `qoderclicn --list-models` 直接列真实名（DeepSeek-Flash / Qwen3.8-Flash / GLM-5.4 / Kimi-K3.1-Pro …） |

**结论**：qoder 没有本轮注入通道 → 与 codex `exec` 同档：**steering 只能 turn 边界接力（`-r` 续跑）**。
代价是它拿不到"真实时 steer"，但换来了极强的"每轮注入"（系统提示/工具白名单/MCP/插件都能逐轮指定）。

## 结论：双传输，不是一个替另一个

| 传输 | 形态 | 优点 | 缺点 | 用在哪 |
|---|---|---|---|---|
| **exec**（默认） | 每轮一个进程 + `resume <threadId>` | 稳定、可解析、崩溃隔离、无需管理长连接 | 无中途注入；每轮一次启动开销 | 绝大多数派发、`detach` 长任务、批量 |
| **app-server（codex）**（可选） | 常驻子进程 + stdio JSON-RPC | `turn/steer`、`turn/interrupt`、审批请求、per-turn 改 cwd/策略 | `[experimental]`，协议会变；要管生命周期、断线重连、孤儿进程 | 需要边跑边纠正、需要人工审批、交互式编排 |
| interactive TUI（不采用） | 伪终端 + 解析屏幕 | 表面上"什么都能做" | 输出是转义序列，脆弱且不可测 | ❌ |

判断规则（写进 provider 能力探测）：

```
需要中途干预（steer/interrupt/审批）
  ├─ app-server 可用（generate-json-schema 成功 + 版本在支持区间）→ 用 app-server
  └─ 不可用 → 退回 exec，并在回执写 steering:"next-turn-only"
其他所有情况 → exec
```

## 传输无关的契约（这是不被上游绑架的关键）

无论用哪种传输，**上层看到的必须一样**：

1. 同一套 `AgentEvent`（SPEC-010）：`turn.started / tool.call / tool.result / artifact / usage / turn.finished`
2. 同一个五态状态机与 `receipt.json`（SPEC-001）
3. `steer()` 的两种结局不变：`applied(deliveredAtTurn)` 或 `dropped(原因)`
4. 同一条回执字段：`transport: "exec" | "app-server"`，事后能回答"这次为什么不能中途改"

## app-server 传输的实现要点

```ts
const proc = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "inherit"] });
// 1) 首行握手 + 版本协商（失败 → 回退 exec）
// 2) thread/start → threadId
// 3) turn/start { cwd, approvalPolicy }
// 4) 事件流 → AgentEvent
// 5) steer → turn/steer { threadId, expectedTurnId, input:[{type:"text", text}] }
//    expectedTurnId 不匹配 = 该轮已结束 → 降级为"下一轮送达"，不许假装成功
// 6) cancel → turn/interrupt { threadId, turnId }
// 7) 退出：关闭 stdin → 等退出码 → 兜底 SIGKILL
```

风险与防线：

| 风险 | 防线 |
|---|---|
| 协议变（experimental） | 每次启动跑一次握手 + 版本；不兼容直接回退 exec 并在回执标注 |
| 长连接泄漏 | 进程登记到 run，父进程退出时统一收割；`orphan` 检测纳入 reconciler |
| 半死状态（进程活着但不回事件） | 心跳按 phase 分档（SPEC-001/010），停滞 → `stalled` 可续 |
| `turn/steer` 竞态 | 必须带 `expectedTurnId`；不匹配视为"这一轮已结束"，转下一轮 |

## 不变量

1. **传输是实现细节**：换传输不改事件、状态机、回执字段
2. **默认 exec**：没有明确需要与探测通过，不启用 app-server
3. **降级必须可见**：任何"本想 steer 但这轮送不进去"都要写进回执的 `steering[]` 与 `transport`
4. **一条会话一个传输**：同一 session 中途不换传输（会丢 thread 语义）

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - exec 传输：steer → 回执 deliveredAtTurn=下一轮（已由 run/session.ts 覆盖）
#  - app-server 桩：turn/steer 返回 ok → applied；expectedTurnId 不匹配 → 降级 next-turn
#  - 握手失败 → 自动回退 exec，回执 transport="exec" 且 reason 写明
#  - 进程被杀 → receipt=stalled，无孤儿
```

## 未决

- app-server 的握手/鉴权细节（`--print-startup-config` 能验证配置但不等于协议握手）→ 实现时读生成的 schema
~~qoder 没有 app-server~~ → 已实测确认：`-i` 禁止管道输入、无本地 RPC；qoder 一律走 exec 档（`-p` + `-r`），steering 只在 turn 边界生效
- `thread/goal/set` 是否比"追加一段话"更适合表达 steer → 待实测行为差异

## 握手已实测成功（2026-12-09）

之前判断"服务端起得来但没回 JSON"是**探针写法的问题**，不是协议问题。实测：

```js
spawn("codex", ["app-server"])          // stdio 常驻
stdin.write(JSON.stringify({ id: 1, method: "initialize",
  params: { clientInfo: { name, version }, capabilities: {} } }) + "\n")
```

立刻收到响应：

```json
{"id":1,"result":{"userAgent":"...","codexHome":"/Users/huzhiwu/.codex","platformFamily":"unix","platformOs":"macos"}}
```

**结论**：
- 信封就是 `{id, method, params}`（**没有 `jsonrpc` 字段**，与 `ClientRequest.json` 的 oneOf 变体一致）
- 响应是 `{id, result}`；通知是 `{method, params}`（无 id，如 `configWarning`、`remoteControl/status/changed`）
- 之前的失败原因是"用 `printf | codex app-server` 把 stdin 立刻关掉"，进程还没来得及回写

所以 app-server 传输**可行**，之前记的"信封未对上"应更正。
