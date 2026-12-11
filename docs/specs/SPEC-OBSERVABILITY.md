# SPEC-OBSERVABILITY：外部 agent 的运行可见性

> 状态：**方案待评审**（2026-12-11）。评审通过后才进开发；本文是契约，不是进度记录。

## 1. 问题（实测证据，不是推测）

派一个 qoder 任务跑了 628 秒，我能回答的问题只有"它还在跑"：

| 想知道 | 实际能不能答 | 证据 |
|---|---|---|
| 它现在在做什么 | ❌ | `progress.log` **只有 1 行**（`[automatic retry 0] MCP: chrome-devtools`）|
| 它多久没动了 | ❌ | `heartbeat.json` **不存在** |
| 它改了哪些文件 | ⚠️ 只能靠 `find -newermt` 反推 | 无直接记录 |
| 它是不是卡住了 | ❌ | 无心跳、无工具事件 |
| 它的状态是什么 | ❌ 自相矛盾 | `meta.status = "orphaned"`，而作业 `running` |

根因两条：

- **qoder 传输的事件映射不全**：`bridge/sdk-qoder.ts:377-395` 只处理 `system`/`assistant`(text)/`result`，`user`（工具结果）与 `assistant.tool_use` 全落到 `kind:"unknown"`（实测 events.jsonl 里 `{"kind":"unknown","rawType":"user","sample":""}`）。
- **心跳只在部分路径写**：`store/heartbeat.ts` 的 `beat()` 有实现，但 qoder 派发路径没有调用点，于是判活/对账失去依据；`meta.status` 因此被误标 `orphaned`。

## 2. 产品视角（四条必答）

1. **服务谁**：所有把任务派给外部 agent 的人。不是某台机器的事实——任何人在"派了 10 分钟没动静"时都需要同一组信息。
2. **默认值对没配置的人是否安全**：全开、零配置。它只是多写几行磁盘记录（每条 < 400 字节），不发网络请求、不改执行语义。
3. **代价由谁承担**：所有人付一点磁盘与 CPU（每事件一次 `beat()`，已实现为原子写，实测 < 1ms）。不做轮询、不做后台定时器，所以没有常驻开销。
4. **换台机器还成立**：事件映射只依赖 SDK 消息的 `type` 字段；无法识别的仍走 `unknown` 分支并保留 `rawType`，不会因此中断派发。

## 3. 契约

### 3.1 事件映射（`bridge/sdk-qoder.ts`）

| SDK 消息 | 映射后事件 | 说明 |
|---|---|---|
| `system` + `session_id` | `session.started` | 已有 |
| `assistant` 的 `text` block | `message.delta` | 已有 |
| `assistant` 的 `tool_use` block | **`tool.call`**（新增）| `{ id, name, summary }`，`summary` 取输入的前 120 字符 |
| `user`（工具结果）| **`tool.result`**（新增）| `{ id, ok, summary }`，`ok` 由 `is_error` 判定；`summary` 取文本前 120 字符 |
| `result` | `usage` + `turn.finished` | 已有 |
| 其它 | `unknown`（带 `rawType` + `sample`：**只放键名**，不放正文）| 已有，补 `sample` |

`bridge/transport.ts` 的 `AgentEvent` 增加 `tool.call`；`tool.result` 已存在。

### 3.2 心跳（`store/heartbeat.ts` 调用点）

**写入位置固定在事件消费循环**（`run/runner-settlement.ts` 写 `events.jsonl` 的同一处），不放在各传输内部——否则每加一个传输就要记得加一次（历史教训：worktree-gate 只接一端）。

| 事件 | 心跳 phase |
|---|---|
| `session.started` / `turn.started` | `spawn` / `thinking` |
| `tool.call` / `tool.result` | `tool` |
| `message.delta` | `thinking` |
| `turn.finished` | `finalizing` |
| 结算完成 | `ended` |

判据：任意时刻读 `heartbeat.json`，`at` 距现在超过 120 秒 → 可判"可能卡住"。

### 3.3 `/codex log [id|latest]`（新增命令）

只读渲染 `events.jsonl` + `heartbeat.json` + `meta.json`，输出五段：

```
run  mxiqbrvw（qoder-fe · 修 discuss 的三个产品缺陷）
状态 running · 阶段 tool · 心跳 3s 前
已跑 7m32s · 成本 27.8 credits
最近工具调用（最多 8 条）
  14:02:11 tool.call  edit extensions/multi-agent/ui/discuss-view.ts
  14:02:26 tool.result ok  edit
改动文件（来自 events 的 tool.call 汇总）：3 个
  extensions/multi-agent/ui/discuss-view.ts
  extensions/multi-agent/run/discussion-job.ts
  ...
```

无事件时给人话（"这个 run 还没有工具调用记录；若状态是 running 且心跳新鲜，说明它还在思考"）。

### 3.4 `meta.status` 判活修正

现状：`store/runs.ts` 的 `runAlive()` 只看 `meta.pid` / `meta.ownerPid` 是否存活，心跳文件缺失时判"死" → `orphaned`。

改为：**先看作业是否还在跑**（`state.jobs` 里同 `jobId` 的条目 status=running，或 `codex-jobs` 快照同 `jobId` 为 running），在跑就**不标 orphaned**；只有三者都判死（作业不在跑、owner 死、子进程死）才标。

## 4. 边界（明确不做）

| 不做 | 理由 |
|---|---|
| 进度百分比 / 剩余时间估计 | 任务没有 DAG 与步骤总数，任何百分比都是编的；假进度比没有更糟 |
| token 级流式（`message.delta` 全文入库） | 只存阶段与工具名；正文会撑爆 events.jsonl 且含敏感内容 |
| 常驻定时器 / 后台轮询 | 与"主 agent 不 sleep 轮询"冲突；心跳由事件驱动即可 |
| 改 `bridge/runner.ts` 既有 exec 逻辑 | 文件已 470+ 行；新逻辑放 `bridge/sdk-qoder.ts` 与独立渲染文件 |
| 把 `unknown` 事件丢弃 | 保留 `rawType`，否则下次又变成"看不见的黑洞" |

## 5. 影响面（全局视角清单）

| 维度 | 影响 | 处理 |
|---|---|---|
| 三种派发形态（task/tasks/chain）| 共用同一事件消费循环 | 一次改动覆盖三种 |
| 三条传输（exec / sdk-codex / app-server + qoder sdk）| 只有 qoder sdk 需要补映射；其余已产生结构化事件 | 心跳放在共用循环，所有传输都受益 |
| 前台 vs detach | 前台仅测试通道 | 同一条路径，无需分支 |
| 有/无 worktree | 无关 | — |
| 恢复与续跑 | `/codex log` 对已结束 run 仍可读 | 只读渲染，不依赖内存状态 |
| 持久化契约 | `events.jsonl` 新增两种 kind；`heartbeat.json` 写入变频繁 | 事件 kind 是增量（老读者忽略未知 kind）；heartbeat 仍是整体原子替换 |
| 旧配置兼容 | 无新配置项 | 零迁移 |

## 6. 验收（可机器判定）

1. `pnpm run check:fast`（tsc + lint + 注释守门 + readme 守门）
2. `node scripts/verify-by-name.mjs`：新增失败 = 0
3. `bash scripts/smoke.sh`：命令数 +1（`codex-log`）
4. 新用例（每个文件同名 `.test.ts`）：
   - `bridge/sdk-qoder.test.ts`：给一段含 `assistant.tool_use` 与 `user` 的假消息序列 → 产出 `tool.call`/`tool.result`；无法识别类型 → `unknown` 且 `rawType` 正确、`sample` 不含正文
   - `run/event-observer.test.ts`（新）：喂 5 种事件 → `heartbeat.json` 的 phase 依次正确
   - `ui/log-view.test.ts`：有事件 → 五段齐全；无事件 → 人话；心跳陈旧 → 明确写"可能卡住"
   - `store/runs.test.ts` 增一条：作业 running + 无心跳文件 → **不**标 orphaned（反向：作业不在跑 + owner 死 → 标 orphaned）
5. 真机：派一个只读任务，中途 `/codex log latest` 能看到工具调用与心跳间隔。

## 7. 回滚

单一开关：`PI_CODEX_OBSERVABILITY=0` 关闭新增事件写入与心跳（`/codex log` 退化成只读 `progress.log`）。默认开。回滚不改数据结构——`events.jsonl` 里已有的 `tool.call` 老代码会当未知 kind 跳过。