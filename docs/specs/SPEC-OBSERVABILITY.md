# SPEC-OBSERVABILITY：外部 agent 的运行可见性

> 状态：**v2 待确认**（2026-12-11）。两轮评审后按**实测报文**重写；v1 的字段名是猜的，已作废。

## 0. v1 的错误（评审抓出，已核实）

| v1 写的 | 事实 | 证据 |
|---|---|---|
| 新增 `/codex log` 命令 | **已存在** | `ui/commands.ts:231` `registerLogCommand`；`smoke.sh:76` 已含 `codex-log` |
| 心跳"没有调用点" | **已接线** | `run/runner-settlement.ts:79,153,270`、`bridge/runner.ts:191,227,250` 调 `refreshRunHeartbeat` |
| 心跳写在 `runner-settlement.ts:37` | 那里是**读** | 写是 `bridge/event-log.ts:56` `writeRunEvent`（含 512KB 轮转与单行预算）|
| 阈值取 120s | 与既有 `IDLE_STALL_SEC=600` 冲突 | `core/config.ts`（`PI_CODEX_STALL_SEC` 默认 600）|
| `is_error`/`tool_use` 在顶层 | 在 **content block** 里 | 见 §1 实测 |

结论：真实缺口不是"没接线"，而是**接错了，而且两家都错**。

`store/heartbeat.ts:51-53` 读的是 `event.type`，而 `events.jsonl` 里写的字段是 **`kind`**：

```json
{"kind":"session.started","id":"4169c55a-…","ts":1796978817369}
{"kind":"unknown","rawType":"user","sample":""}
```

`event.type` 恒为 `undefined` → 两个 `if` 永不成立 → 相位永远落到兜底的 `thinking`。
**所以这是死代码，不是"只支持 codex"**：codex 传输同样没生效。

实测旁证（`mxiqsgxa` run）：`session.started` 出现 **9 条**（每条消息都带 `sessionId`，未去重），
`heartbeat.json` 压根没生成。

## 1. 实测报文（唯一依据）

来源：`~/.qoder-cn/projects/<cwd 编码>/<threadId>.jsonl`（真实 qoder 会话，2026-12-11 采样 3 个会话）。

消息类型：`user` / `assistant` / `attachment` / `active-leaf` / `runtime-config` / `workspace-directories` / `last-prompt`

content block 实测分布：`assistant/thinking`、`assistant/text`、`assistant/tool_use`、`user/tool_result`、`user/text`

| block | 字段 | 说明 |
|---|---|---|
| `assistant/tool_use` | `{ id, name, input }` | 实测 `name:"Read"`，`input:{file_path, limit}` |
| `user/tool_result` | `{ tool_use_id, content }` | `is_error` **可能不存在**（实测为 None）→ `ok = is_error !== true` |
| `assistant/thinking` | `{ thinking, signature }` | 思考内容带签名；**不入库**（体积大且是模型推理）|
| `assistant/text` | `{ text, citations }` | → `message.delta` |
| 顶层 | `sessionId`（驼峰）、`timestamp`、`uuid` | 每条消息都带 `sessionId` |

## 2. 产品视角（四条）

1. **服务谁**：所有派发任务的人。任何人在"派了 10 分钟没动静"时都需要同一组信息，不是某台机器的事实。
2. **默认值安全性**：全开、零配置。只多写磁盘（每条 ≤400 字节），不发网络、不改执行语义。
3. **代价**：每事件一次相位判定（同相位 5s 节流），实测 `beat()` < 1ms。无定时器、无轮询。
4. **跨环境**：映射只依赖 content block 的 `type`；无法识别的沿用 `unknown`（带 `rawType`），不中断派发。macOS/Windows 无 `/proc` 时心跳仍照写（只影响"卡住"判定精度）。

## 3. 契约

### 3.1 SDK 事件映射（`bridge/sdk-qoder.ts` 的 `mapMessages`）

| 实测输入 | 产出事件 | 备注 |
|---|---|---|
| `sessionId`（任一消息首次出现）| `session.started` | **只发一次**（v1 的坑：`type:"system"` 每条都带 session → 重复发）|
| `assistant` + `thinking` block | `thinking.delta`（新增 kind，**不带内容**）| 用途是刷新心跳相位，避免长思考被判卡住 |
| `assistant` + `text` block | `message.delta` | 已有 |
| `assistant` + `tool_use` block | **`tool.call`**（新增）`{ id, name, summary }` | `summary` = `input.file_path ?? input.path ?? input.command ?? ""`，≤120 字符；**不 stringify 整个 input**（会带出密钥/正文）|
| `user` + `tool_result` block | **`tool.result`**（新增）`{ id: tool_use_id, ok, summary }` | `ok = is_error !== true`；`summary` 取 `content` 文本前 120 字符 |
| `user` + `text` block | 忽略 | 是提示回显，不是 agent 产出 |
| `result` | `usage` + `turn.finished` | 已有 |
| 其它 | `unknown`（`rawType` + `sample`：只放键名）| 已有，补 `sample` |

`bridge/transport.ts` 的 `AgentEvent` 增加 `tool.call` 与 `thinking.delta`。

### 3.2 心跳相位（写点固定在 `bridge/event-log.ts: writeRunEvent`）

**为什么固定在这里**：它是 events.jsonl 的**唯一写入漏斗**（含轮转与字节预算），所有传输都经过它。放进各传输内部就会重演 worktree-gate 的教训——加一个传输忘接一次。

| 事件 kind | phase |
|---|---|
| `session.started` | `spawn` |
| `turn.started` / `thinking.delta` / `message.delta` | `thinking` |
| `tool.call` / `tool.result` | `tool` |
| `turn.finished` | `finalizing` |
| 结算 | `ended`（已有）|

**节流**：相位变化立即写；同相位 5 秒内跳过。`beat()` 抛异常时吞掉并计数（观测失败不能拖垮派发）。

**"卡住"判定不改**：仍用既有 `IDLE_STALL_SEC`（默认 600s，`bridge/termination.ts`）。心跳只用于**展示**"多久没动"，不新增判定阈值（v1 的 120s 作废）。

### 3.3 `/codex log`（**修改现有命令**，不新增）

保留现有 `progress.log` 尾部输出，追加三段（只在有 `events.jsonl` 时）：

```
阶段 tool · 心跳 3s 前 · 已跑 7m32s
最近工具调用（最多 8 条）
  14:02:11 tool.call  Read extensions/multi-agent/ui/discuss-view.ts
  14:02:26 tool.result ok  Read
改动文件（来自 readWorkspaceChanges + meta.commands，不解析 tool_use input）
  extensions/multi-agent/ui/discuss-view.ts
```

- 改动文件：复用 `store/workspace-changes.ts: readWorkspaceChanges`（已有 git 兜底），**不**从 `tool.call` 的 input 反推（不可靠：路径可能是相对、可能是 shell 重定向）。
- 无工具事件：明确写「还没有工具调用记录；心跳新鲜说明它还在思考」。
- 心跳超过 `IDLE_STALL_SEC`：写「可能卡住（超过 N 分钟无事件）」，与既有看门狗口径一致。

### 3.4 `meta.status` 判活修正（**无条件生效**）

现状：`store/runs.ts:88-132` 的 `runAlive()` 只看 `meta.pid` / `meta.ownerPid`，不看作业；心跳缺失时判死 → 误标 `orphaned`（实测：作业 running，meta 已 orphaned）。

改法（顺序固定，先严后宽）：
1. `meta.pid` 仍优先：子进程活着 → 判活（保持现状，避免回归）
2. 否则查作业：`state.jobs` 内存态 **+** `store/job-snapshots.ts: loadJobSnapshots`（带校验的磁盘快照，重启后仍可读）中同 `jobId` 为 `running` → 判活
3. 二者都判死才标 `orphaned`

**不受观测开关控制**：这是修 bug，不是新功能。

## 4. 边界（不做）

| 不做 | 理由 |
|---|---|
| 进度百分比 / 剩余时间 | 任务没有步骤总数，编出来的假进度比没有更糟 |
| `thinking` / `message.delta` 正文入库 | 体积大、含模型推理；只留"有过思考"这一事实 |
| `tool_use.input` 全量 stringify | 会带出密钥/文件正文，违背最小留痕 |
| 新增常驻定时器 | 与"主 agent 不 sleep 轮询"冲突 |
| 改 `bridge/runner.ts` 既有 exec 逻辑 | 已 470+ 行；新逻辑进 `bridge/sdk-qoder.ts` 与 `bridge/event-log.ts` |
| 丢弃 `unknown` | 保留 `rawType`+键名，否则下次还是黑洞 |

## 5. 影响面（全局视角清单）

| 维度 | 影响 | 处理 |
|---|---|---|
| task / tasks / chain | 共用一条事件漏斗 | 一次覆盖 |
| exec / sdk-codex / app-server / qoder sdk | 只有 qoder 需补映射；心跳在漏斗里，四者共享 | 无需分支 |
| 前台 vs detach | 同一条路径 | — |
| 有/无 worktree | 无关 | — |
| 恢复与续跑 | `/codex log` 对已结束 run 仍可读（纯磁盘） | — |
| 持久化契约 | `events.jsonl` 新增两种 kind；`heartbeat.json` 写得更勤 | 老读者忽略未知 kind；heartbeat 仍是整体原子替换 |
| 旧配置兼容 | 无新配置项、无开关 | 零迁移 |

## 6. 验收

1. `pnpm run check:fast`
2. `node scripts/verify-by-name.mjs`：新增失败 = 0
3. `bash scripts/smoke.sh`：**10 tools + 25 commands**（不新增命令）
4. 用例（每个源文件同名 `.test.ts`）：
   - `bridge/sdk-qoder.test.ts`：给实测结构（`assistant/tool_use`、`user/tool_result`、`assistant/thinking`）→ 产出 `tool.call`/`tool.result`/`thinking.delta`；`is_error` 缺失 → `ok=true`；同 session 出现两次 → `session.started` **只一条**（反向断言）；未知类型 → `unknown` 且 `sample` 只含键名、不含值
   - `bridge/event-log.test.ts`：7 种 kind → 心跳相位依次正确；同相位 5s 内第二次调用不写盘（计数不变）
   - `ui/log-view.test.ts`：有事件 → 三段齐全；无事件 → 人话；心跳超 `IDLE_STALL_SEC` → 写"可能卡住"
   - `store/runs.test.ts` 增两条：作业 running + 无心跳 → **不**标 orphaned；作业不在跑 + owner 死 → 标 orphaned
5. 真机（qoder）：派一个只读任务，中途 `/codex log latest` 能看到工具调用、阶段、心跳间隔。
6. **codex 侧真机验证暂缓**（实测额度已用尽，恢复时间 2026-12-14 00:06，见 `~/.pi/agent/quota-cooldown.json`）。
   替代方案：用**已录制的真实 codex 事件**做 fixture（`~/.pi/agent/codex-runs/*/events.jsonl`），
   单测覆盖 `item.started`/`item.completed`/`turn.started` 三种相位迁移；真机补验登记在 ISSUES。

## 7. 开关：**不提供**（2026-12-11 决定）

可观测性不是一个可选优化，而是**排障能力的组成部分**：一旦有开关，就会出现"某台机器关了，
下次排障又只能靠猜"——这正是历史上 B 类 bug 定位 11 轮的原因。所以：

| 项 | 决定 |
|---|---|
| 环境变量开关 | **不提供**（删除 v2 里的 `PI_CODEX_OBSERVABILITY`） |
| 配置项 | **不新增**（零配置） |
| 默认行为 | 全开，装完即用 |
| 回滚方式 | `git revert`（改动是纯增量事件 + 相位判定，不改执行语义） |

代价是恒定的：每事件一次相位判定（同相位 5s 节流），每条事件 ≤400 字节。实测 `beat()` < 1ms。

## 8. 实施顺序

1. `transport.ts` 加两种 kind（类型先行，编译期暴露所有分支）
2. `sdk-qoder.ts` 映射 + 用例
3. `event-log.ts` 相位表 + 节流 + 用例
4. `ui/log-view.ts` 提取渲染（`commands.ts` 只调一行）+ 用例
5. `runs.ts` 判活 + 用例
6. `/codex log` 真机验证