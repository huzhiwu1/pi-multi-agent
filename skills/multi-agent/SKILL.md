---
name: multi-agent
description: 派发外部 agent（codex/qoder）的运行期事实：子 agent 并发上限、失败与卡死的处置、回传按需提取。何时派由扩展注入的 <codex-delegation> 决定，本文件只补充跑起来才会遇到的情况。
---

# 多 agent 运行期事实

派不派、怎么派、brief 怎么写，都不在这里：`pi-multi-agent` 扩展在 `before_agent_start` 注入 `<codex-delegation>`（判据），`delegate` 工具自带 `promptGuidelines`（两阶段、resume、verify、creates 白名单）。本文只记**跑起来才会遇到的事实**。

## 子 agent 的并发是硬的

Pi 原生 `subagent` 扩展：`MAX_PARALLEL_TASKS=8`、`MAX_CONCURRENCY=4`。超了直接报错，不会排队。
（provider 侧不是瓶颈：百炼「2–3 个并行 Agent」实测 12 并发全 200、无 429。）

## 失败与卡死怎么处置

| 现象 | 处置 |
|---|---|
| 429 / 超时 / 连接抖动 | **桥内自愈**：指数退避 + 遵从 `Retry-After`，主会话只看到「已自动重试 N 次」。不用管，也不要手动重试 |
| 无输出但进程活着 | 看 `heartbeat.json` 的 `phase`：`finalizing` 阶段（写最终 JSON）会长时间静默，**别当成卡死** |
| 真卡死（心跳停滞超过阈值） | 自动 `stalled`；`/codex-jobs cancel latest` 手动停 |
| qoder 跑到 ~800s | 被上游 SIGTERM（`exitCode 143`）→ 长任务一律 `detach` |
| 事件流 >512KB | 后半段不记录，回传只剩前半份；排障看 `progress.log` |
| 中途被杀/超时 | 靠 `checkpoint.json` 续：resume 时会注入「上次已完成：读 X、改 Y」，不用重跑 |

## 回传：按需提取，别整篇贴回主会话

大报告会落 artifact，主会话只收「结论摘要 + 章节索引 + 路径」。需要细节时**用 `read` 取指定段**，不要要求对方重发全文——那份全文已经在你磁盘上了（`~/.pi/agent/codex-runs/<run>/report.md`）。