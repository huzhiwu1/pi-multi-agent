# SPEC-010 统一 Provider 与归一化事件流（含 footer 实时状态）

状态：已采纳 · 实现期 M2 · 关联 ADR-018

## 问题

每接一个新厂商 CLI，我们就重写一次"怎么启动、怎么读输出、怎么判结束、怎么 resume"。
结果就是**知识散落在 if/else 里**：codex 的 `-C/-s` 位置、qoder 的 `--permission-mode`、谁的退出码代表什么——
一处改错，事故就换个形状再来一次（`resume` 丢 `-s` 就是这么来的）。

同时用户看不到"它现在在干什么"，只能等。Pi 自己的 footer 能给一行状态，我们没用上。

## 结论：两个抽象，一个状态机

```
        ┌──────────────┐   launch(spec)   ┌───────────────┐
 Pi ───► │ AgentProvider │ ───────────────► │ 子进程 CLI     │
        │  (每个厂商一个) │ ◄─────────────── │ codex / qoder │
        └──────┬───────┘   raw lines       └───────────────┘
               │ parse(line) -> AgentEvent[]
               ▼
        ┌──────────────┐   AsyncIterable<AgentEvent>
        │  Event Stream │ ──────┬──────────► 状态机（唯一真相推进器）
        └──────────────┘       ├──────────► 落盘 events.jsonl（滚动）
                               └──────────► footer 投影（只读，一行）
```

- **`AgentProvider`**：厂商适配层。不是照抄 Pi 的模型 provider（那是 HTTP/SSE 模型 API），
  而是**对齐它的形状**：探测 → 能力 → 启动 → 事件 → 取消 → 成本。
- **`AgentEvent`**：归一化事件。codex 的 `--json` 与 qoder 的 `--permission-mode stream-json`
  各自解析成同一套 kind，状态机只认这一套。
- **状态机**：**只能由事件推进**，不允许「根据报告文本猜状态」。`resume` 的判定只读
  `thread registry + ledger + receipt`，**不读模型记忆**——这就是"AI 忘记"的根治点。

## 接口

```ts
interface AgentProvider {
  readonly name: "codex" | "qoder" | string;
  probe(): Promise<CliCapabilities>;                       // SPEC-004
  buildLaunch(spec: LaunchSpec): Launch;                    // argv + env + cwd + 注入文件
  parse(line: string, ctx: ParseCtx): AgentEvent[];         // 一行 raw → 0..n 个事件
  classifyExit(code: number | null, signal: string | null): AgentEvent;
  cancel(handle: SpawnHandle, reason: string): Promise<void>;
  resumeKey?(threadId: string): string;                     // 方言差异收在这里
}

type AgentEvent =
  | { kind: "turn.started";  turn: number }
  | { kind: "message.delta"; text: string }                 // 不落盘、不进 footer
  | { kind: "reasoning.delta"; text: string }
  | { kind: "tool.call";     id: string; name: string; input?: unknown }
  | { kind: "tool.result";   id: string; ok: boolean; summary?: string }
  | { kind: "permit.request"; what: string }
  | { kind: "artifact";      path: string; bytes?: number }
  | { kind: "usage";         input?: number; cached?: number; output?: number; costUsd?: number }
  | { kind: "turn.finished"; status: "done" | "blocked" | "failed" | "stalled" | "cancelled"; reason?: string }
  | { kind: "unknown";       rawType: string; sample: string };   // 未知类型必须保留，不许静默丢
```

所有事件统一带信封（SPEC-001）：`{schemaVersion, runId, attemptId, seq, ts, source, payload}`。

## footer 投影（就是你说的"底部显示它在干什么"）

用 Pi 原生 `ctx.ui.setStatus("pi-multi-agent", line)`，**只订阅状态类事件**：

| 事件 | footer 显示 |
|---|---|
| `turn.started` | `codex · 第 2 轮 · 启动中` |
| `tool.call` | `codex · 改 docs/x.md`（工具名映射成人话，最多 30 字） |
| `artifact` | `codex · 已产出 3 个文件` |
| `usage` | 尾部追加 `· 12s · out 3.2k` |
| `turn.finished` | 清空（或保留 3 秒显示终态） |

规则：
- **节流 500ms**，只保留最后一行；`message.delta`/`reasoning.delta` 一律不进 footer（那不是"在干什么"，是内容）
- footer 是**只读投影**：不写状态、不改磁盘、不阻塞事件循环
- detach 任务同样更新 footer（带 `[后台]` 前缀），结束后清空

## 不变量

1. **状态只能由事件推进**：`queued→running→finalizing→done|failed|blocked|stalled|cancelled`，跳步即报错
2. **未知事件不许崩也不许丢**：记为 `unknown` 并计数，超过阈值在回执里提示"上游方言变了"
3. **resume 只看持久化状态**：thread/registry/ledger，任何"模型记得上次怎么调"的假设都禁止
4. **delta 不落盘**：`message.delta` 只喂 TUI/内存；落盘的是 `tool.*`/`artifact`/`usage`/终态
5. **provider 无状态**：同一 provider 实例可并发服务多个 run，所有 run 状态在 store 里

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例（全部用 fixture，不启动真实 CLI）：
#  - stub provider 回放 codex.jsonl 样本 → 状态机到 done，事件序列与快照一致
#  - 回放 qoder stream-json 样本 → 同样到 done，kind 映射正确
#  - 未知 type 行 → unknown 计数 +1，进程不崩
#  - 中途 cancel → turn.finished(cancelled)，无孤儿
#  - footer 快照：tool.call 后一行文本正确；结束后被清空
```

## 回滚

`PI_MULTI_AGENT_STREAM=legacy` → 走旧的直接解析路径（保留一个版本用于对照）。

## 未决

- 是否把 `AgentEventStream` 暴露成 SSE/HTTP，供远程 agent（A2A）使用——本版不做，接口留好
- qoder `stream-json` 的事件字段对齐表需要真实样本（M2.13 实现时抓一份）
- footer 里展示成本还是只展示 token：先只展示 token（成本口径随 provider 变）
- `permit.request` 在 CLI 是 `approval_policy=never` 时不会出现，是否需要主动探测