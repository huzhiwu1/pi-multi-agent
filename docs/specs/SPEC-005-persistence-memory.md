# SPEC-005 持久化与记忆：重启后仍记得派过谁、改了什么

状态：草案（API 已取证）· 实现期 M5 · 关联 ADR-009

## 背景与证据

现在派发的历史只活在 `~/.pi/agent/codex-runs/` 的目录里，Pi 会话里没有任何痕迹：
重启会话后，Pi 不知道"两小时前我让 codex 改过 `docs/`"、"那个 run 是 blocked 还是 done"、"花了多少"。

Pi 扩展 API 已提供所需能力（`docs/extensions.md`，pi 1.7.0）：

| API | 语义 | 对我们意味着 |
|---|---|---|
| `pi.appendEntry(customType, data)` | 把扩展数据写进**会话 JSONL**，重启可读，**不进 LLM 上下文** | 派发台账的持久化落点 |
| `ctx.sessionManager.getEntries()` | `session_start` 时可枚举当前会话全部条目 | 重启后重建"最近派发记忆" |
| `pi.sendMessage({customType, content, display, details}, {deliverAs:"steer", triggerTurn})` | 注入自定义消息，**参与 LLM 上下文**，`steer` = 插话 | 记忆摘要与 steering 的注入通道 |
| `pi.registerEntryRenderer(customType, renderer)` | 自定义条目在 TUI 里怎么画 | 让台账在对话里可读（可选） |

## 范围

**做**：
- 每次派发/终态/steering/策略变更 → `pi.appendEntry("pi-multi-agent", {...})` 写进会话 JSONL
- 另写一份跨会话索引 `~/.pi/agent/codex-ledger.jsonl`（append-only，一行一事件）
- `session_start` 时重建记忆块（≤600 token）：最近 10 次派发的一行摘要 + 未结算 run + 指向 run 目录
- 记忆块通过 `pi.sendMessage(..., {display:false})` 注入一次，避免每轮重复

**不做**：
- 不把完整 briefing/report 写进会话 JSONL（体积与泄密双风险）
- 不依赖 `appendEntry` 做状态机（它只是日志，真相仍在 run 目录 + receipt）
- 不改 Pi 的 session 文件格式、不直接写 JSONL 文件

## 接口

```jsonc
// pi.appendEntry("pi-multi-agent", entry)
{
  "kind": "dispatch" | "settle" | "steer" | "policy" | "merge",
  "ts": "ISO8601", "sessionId": "…", "runId": "…", "name": "…",
  "agent": "codex", "profile": "codex", "model": "gpt-6.1-sol", "effort": "low",
  "sandbox": "workspace", "cwd": "/abs", "threadId": "01a2…",
  "taskBrief": "按已批准计划写 12 个文件（≤80 字，脱敏）",
  "status": "done|blocked|failed|stalled|cancelled",
  "artifacts": ["docs/changes/x/00.md"], "verify": { "name": "verify-by-name", "exitCode": 0 },
  "costUsd": 0.42, "durationMs": 216000
}
```

重启恢复：

```
session_start(reason=startup|resume)
  → sessionManager.getEntries() 过滤 customType="pi-multi-agent"
  → 取最近 10 条 dispatch/settle，拼「派发记忆」块
  → 未结算 run（有 dispatch 无 settle）单独标注 ⚠
  → pi.sendMessage({customType:"pi-multi-agent/memory", display:false, content: 记忆块})
```

## 不变量

1. **双写一致**：会话条目与 ledger 行共享 `runId + seq`；任一缺失可由另一方重建（不要求事务）
2. **不进上下文的东西不进**：briefing 全文、事件流、报告正文一律只留路径
3. **有界**：会话条目每会话 ≤200 条（超出后只保留 settle 与失败）；ledger 按 7 天 / 5MB 轮转
4. **脱敏**：`taskBrief` 过 secret pattern（`sk-`、`ghp_`、`AKIA`、私钥头），命中只留 `[redacted]`
5. **压缩不丢**：`appendEntry` 属 custom 条目，不参与 LLM 上下文，因此上下文压缩后仍在（`session-format.md`：custom 条目保留在选中范围内）
6. **重启可判读**：新会话第一条消息就能回答"上次派了什么、结果如何、有没有未结算的"

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - 派发→settle 后，会话 JSONL 里出现两条 customType="pi-multi-agent" 条目
#  - 模拟 session_start：记忆块含最近 10 条，未结算 run 标 ⚠
#  - 虚构 sk-xxx 进 task → 条目里是 [redacted]，ledger 无原值
#  - 条目数超 200 → 老的 dispatch 被裁剪，settle 与 failed 保留
```

## 回滚

`PI_MULTI_AGENT_PERSIST=0` → 只写 run 目录（回到现状），不再 `appendEntry`。

## 未决

- 记忆块注入时机：`session_start` 一条（省 token）vs 每次 `delegate` 前刷新（新鲜但多耗）——倾向 start + 每次 settle 后更新一次
- 是否给 `pi-multi-agent` 条目写 `registerEntryRenderer`：让 TUI 里显示成一行卡片（M5.9 可选）
- `deliverAs:"steer"` 与外部 agent 的 steering 队列如何统一语义（SPEC-002 未决项联动）