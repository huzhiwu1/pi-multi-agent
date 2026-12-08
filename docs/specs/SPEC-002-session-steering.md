# SPEC-002 会话模型：可取消、可 steering、可热改策略

状态：已采纳 · 实现期 M3 · 关联 ADR-001 / ADR-002

## 背景

`delegate` 现在是一次性调用：拼好 argv、跑完、拿一份报告。
**但它对被派出去的那轮工作没有任何控制力**：派错模型只能等它跑完再重派；发现方向错了不能当场纠正；
想临时加一条约束（"别动 migrations"）只能取消重来，白烧一次完整上下文。

用户的要求是把它做成**像 Pi 自己的 loop 一样可干预**：随时插话、随时改模型/工具/边界/提示词、随时取消。

## 范围

**做**：
- `Session`：一个会话包含多轮（turn），每轮是一次 `exec` / `resume`
- `steer(text)`：插入消息，能在本轮立即送达就立即送，否则排到下一个 turn 边界
- `mutate(policyΔ)`：热改 prompt 层 / model / effort / sandbox / skills / MCP / 预算
- `cancel()`：中止，终态 `cancelled`，保留工作区与产物

**不做**：
- 不做真实时逐 token 干预（上游 CLI 不支持；等能力探测确认后再做）
- 不允许热改把边界**放宽**（见不变量 3）
- 不引入通用工作流引擎

## 接口

```ts
type Session = {
  sessionId: string;                 // = thread 绑定前的稳定 id
  threadId?: string;                 // 首轮之后由 CLI 返回
  policy: Policy;                    // 可热改
  queue: SteeringMessage[];          // FIFO
  turns: Turn[];                     // 每轮 argv + 结局
};

type Policy = {
  prompt: { layers: { name: string; text: string; stable: boolean }[] };
  model?: string; effort?: string;
  sandbox: "read" | "workspace" | "full";
  skills: string[];                  // 允许列表
  mcp: { policy: "disabled" | "allowlisted"; servers: string[] };
  budget: { maxTurns: number; maxTokens?: number };
};

type SteeringMessage = {
  ts: string; source: "user" | "system";
  text: string; applyAt: "now" | "next-turn";
  deliveredAtTurn?: number; outcome?: "applied" | "dropped"; droppedReason?: string;
};
```

工具入口（Pi 侧）：

| 工具/命令 | 作用 |
|---|---|
| `delegate({...})` | 建 Session 并跑第 1 轮 |
| `delegate_steer({ sessionId, text, applyAt })` | 插消息（等价 `/codex-say`） |
| `delegate_mutate({ sessionId, patch })` | 热改策略（等价 `/codex-policy`） |
| `delegate_cancel({ sessionId \| runId })` | 取消（等价 `/codex-jobs cancel`） |

## 不变量

1. **turn 边界是策略生效点**（除非能力探测确认可即时注入）：第 N 轮发出的变更，最早在第 N+1 轮的 argv 里出现
2. **每条 steering 必有 delivery 结论**：`applied`（带 `deliveredAtTurn`）或 `dropped`（带原因，例如会话已结束）
3. **单向收紧**：`sandbox` 只能更严，`skills`/`mcp` 允许列表只能更小，预算只能减小；放宽需显式 `allowWiden:true` 且记 `policy.jsonl`
4. **取消先行**：`cancel()` 后不再派发新 turn；进程组 SIGTERM → 2s 后 SIGKILL；终态 `cancelled`
5. **策略变更可重放**：`policy.jsonl` 逐行 append，`{ts, actor, field, from, to, reason, effectiveAtTurn}`；恢复 Session 时按行重放得到当前策略
6. **steering 不破坏缓存**：消息只追加到 prompt 尾部（`stable:false` 段），不重写 `stable:true` 段

## 每轮的 argv 与注入点

| CLI | 即时注入（本轮） | turn 边界注入 | 备注 |
|---|---|---|---|
| codex | 未确认（待 SPEC-005 探测 app-server / 交互模式） | `resume` + 追加 steering 到 stdin 尾部 | `-C/-s` 必须在子命令之前（已修） |
| qoder | 有 `-i/--prompt-interactive` 可探索 | `-r <thread>` + 追加 prompt | `--append-system-prompt` / `--mcp-config` 可承载策略 |

## 交互示例（目标形态）

```
delegate({ task:"按计划写 12 个文件", sandbox:"workspace", name:"plan-write" })
# 第 1 轮跑到一半发现问题
delegate_mutate({ sessionId:"plan-write", patch:{ model:"gpt-6.1-sol", effort:"low" } })
delegate_steer({ sessionId:"plan-write", text:"不要动 docs/current-architecture.md，只新增 docs/changes/ 下的文件" })
# 发现方向彻底错了
delegate_cancel({ sessionId:"plan-write" })
# 回执里能看到：cancelled + 已产出 artifacts + 两次 policy 变更 + 一条 steering 的 delivery 结论
```

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - steering 在 turn 边界送达：第 2 轮 argv 含追加文本，第 1 轮不含
#  - dropped：会话已结束后再 steer → outcome=dropped + reason
#  - 单调收紧：sandbox read → workspace 被拒（除非 allowWiden）
#  - cancel：无孤儿进程（pgrep 校验），receipt.status=cancelled
#  - policy.jsonl 重放后 policy 与内存一致
```

## 当前交付

`TaskSpec.steer` 接收最多 8 条文本，首轮结束后经已有线程续跑路径投递，最多 4 轮。
未传或传空数组时沿用单次派发路径。启用时回执记录投递结局，`meta.json` 记录轮数。
运行中的公开插话入口与独立策略变更接口仍在计划中。

## 回滚

`PI_MULTI_AGENT_SESSION=0` → 退化为一次性调用；steering/mutate 返回"当前模式不支持"。

## 未决

- codex 是否能用 `app-server` / `remote-control` 做到**本轮**注入（需实测，见 SPEC-005 探测项）
- steering 文本如何进 prompt：追加到 stdin（简单）vs 写成 brief 附件并让 agent 读（更稳但多一轮）
- 取消时是否自动 `git stash` 保留半成品：倾向保留 worktree 不清理，交由 `/codex-merge` 决定