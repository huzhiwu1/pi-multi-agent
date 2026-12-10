# pi-multi-agent vs Pi subagent 全架构对比分析

> 逐文件分析、逐层对比。先看两边各自有什么、依赖什么，再看哪些可对齐、哪些不改。

## 一、规模对比

| | Pi subagent | pi-multi-agent |
|---|---|---|
| **文件数** | 3 个 TS + 4 个 agent md + 3 个 prompt md = 10 | 120 个 TS（不含测试） |
| **代码行数** | 1,415 行 | ~36,000 行 |
| **依赖 Pi 包** | 4（pi-agent-core、pi-ai、pi-coding-agent、pi-tui） | 同 4 + typebox |
| **内部子目录** | 0（单文件扩展） | 8 层（app、bridge、core、prompt、run、store、ui） |

## 二、逐层剖析

### 2.1 入口层

**Pi subagent**（1 个文件）做 3 件事：
1. 注册 `subagent` 工具（`pi.registerTool`）
2. 声明渲染（`renderCall`、`renderResult`）
3. 声明结果钩子（`tool_result` 事件 → `isError`）

没有命令、没有快捷键、没有配置页面、没有持久化。

**pi-multi-agent**（2 个入口 + 8 层）做 7 件事：
1. 创建 state（`createExtensionState`）
2. 注册 4 个工具（delegate、codex_job、codex_answer、ask_user）
3. 注册 22 个命令
4. 注册 15 个事件监听器
5. 注册 prompt 注入
6. 注册快捷键（ctrl+q、alt+q）
7. 启动回收 + 关闭清理

关键差异：Pi 的扩展是「注册工具 + 渲染」，我们的是「注册一个完整的子操作系统」。

### 2.2 Agent 定义层

**Pi subagent**：`agents.ts`（157 行），`discoverAgents(cwd, scope)` 扫描 `.pi/agents/*.md`。
Agent 定义用 frontmatter（YAML 头），支持项目级 agent（`.pi/agents/` 跟随仓库）。

**pi-multi-agent**：`agents-config.ts`（~200 行），`loadAgentsConfig()` 读 `agents.json`。
全局唯一 JSON，手动注册 transport、profile、bin path 等外部 CLI 特有字段。

关键差异：Pi 的 agent 是 Pi 自己的子进程，不需要 transport/凭证/bin；我们的 agent 是外部 CLI，需要额外字段。

### 2.3 Schema / 参数层

**Pi subagent**：`SubagentParams` 约 35 行。task/tasks/chain 三选一 + agentScope + cwd。只做一种校验（modeCount !== 1），别的全不做。

**pi-multi-agent**：`delegate-schema.ts` 200+ 行 + `brief-lint.ts` 200+ 行 + `dispatch-defaults.ts` + `facts.ts` + `handoff.ts`。40+ 字段、8 种预检（creates 存在性、files 可达性、facts 可解析、task 字符限等）。

关键差异：多了一层代理式预检——在派发前替外部 agent 判断「能不能做」。这层预检自身是 15+ 个 bug 的来源。

### 2.4 通信 / 传输层

**Pi subagent**（1 种传输）：`runSingleAgent()` 约 130 行。spawn pi --mode json → JSON line 解析 → close 判定。一条路径、一个协议、一个生命周期。

**pi-multi-agent**（3 种传输）：`sdk-attempt.ts` 455 行 + 14 个 bridge 文件。
- exec：spawn + stdin/stdout
- app-server：WebSocket + 连接池 + writer 锁 + thread/resume
- sdk-qoder：SDK daemon + idle 回收 + stream 解析

关键差异：3 种传输之间的行为不一致是 25 个 bug 的来源。

### 2.5 生命周期 / 作业管理层

**Pi subagent**：无。内存内，会话结束即死。

**pi-multi-agent**：run/detach-job + leases + heartbeat + reconcile + job-snapshots + job-health + stale-worktree + worktree-reap + reap-daemons + daemon-registry + active-runs + session-marker + memory-guard（14 个文件）。

关键差异：跨会话、跨进程、可恢复、可监控。

### 2.6 交互 / 反向提问层

**Pi subagent**：无。做完就退出，不「停下问问题」。

**pi-multi-agent**：questions + answer-ui + answer-launcher + answer-tool + question-owner（5 个文件）。
外部 agent 停下 → awaiting → 人 ctrl+q 回答 → resume 继续。

核心独有能力。

### 2.7 质量 / 验证层

**Pi subagent**：无。信任子进程输出。

**pi-multi-agent**：validation + report-repair + report + report-result + report-tool + sandbox-guard + sandbox-diagnosis + test-count + merge-gate + permissions + control + verify-by-name + check-comments + check-readme + quick-check（15+ 个文件）。

核心独有能力。

### 2.8 TUI / 渲染层

**Pi subagent**（组件树）：
- `renderCall(args, theme)` → Text 组件（工具调用即时显示）
- `renderResult(result, {expanded}, theme)` → Container 组件树
- 每次 `onUpdate` 重建组件，不存在残留
- `expanded` 参数天然支持折叠/展开

**pi-multi-agent**（字符串拼接）：
- `board.ts` 262 行 + `agent-status.ts` 246 行
- `setStatus(key, string)` 手拼字符串
- `registeredKeys` Map 防残留
- 手动调 `refreshAgentRunStatus`
- 无流式、无折叠展开

关键差异：Pi 用组件树（添加删除天然不残留），我们手管 key 生命周期（8 个 bug）。

### 2.9 存储 / 持久化层

**Pi subagent**：无。所有数据在内存。

**pi-multi-agent**：runs + job-snapshots + job-record + job-query + job-health + heartbeat + receipt + checkpoint + threads + ledger + logs + cost + memory + memory-source + memory-types + metrics + recent-runs + run-meta + merge-receipt + reconcile-runs + workspace-changes + verify-baseline + discussion-files + report-artifact（23 个文件）。

关键差异：我们需要跨会话持久化。

## 三、Pi 引用了什么

Pi subagent 只引用了 4 个 Pi 包：

| 包 | 引用了什么 |
|---|---|
| `pi-agent-core` | `AgentToolResult`、`ThinkingLevel` 类型 |
| `pi-ai` | `StringEnum`、`Message` 类型 |
| `pi-coding-agent` | `ExtensionAPI`、`CONFIG_DIR_NAME`、`getAgentDir`、frontmatter 解析、截断工具、`JsonAgentSessionEvent`、`formatReadLineRange`、`getMarkdownTheme` |
| `pi-tui` | `Container`、`Text`、`Markdown`、`Spacer` |

我们额外用了：`registerCommand`、`registerShortcut`、`on()` 事件、`setStatus`、`setWidget`、`ui.confirm/select/input/notify`。

## 四、从 bug 历史看哪些复杂度是自找的

| 层 | bug 数 | 典型 |
|---|---|---|
| 传输差异 | ~25 | writer 锁 ×3、模型拒绝 ×6、降级错误 |
| 预检 | ~15 | creates 误拦、路径基准、白名单 |
| TUI | ~8 | 残留、不重绘、标签升降级 |
| 生命周期 | ~10 | worktree 符号链接、owner 死掉 |
| 持久化 | ~6 | job 快照不同步、字段缺失 |
| 反向提问 | ~4 | partial 判 failed、不重绘 |
| 配额 | ~5 | 误判、冷却、漏 reason |

Pi subagent 没有这些 bug 的原因：
- 只有 1 种传输 → 无传输差异 bug
- 不做预检 → 无预检 bug
- 用组件树 → 无 TUI bug
- 不持久化 → 无持久化 bug
- 不同步等待 → 无 detach/后台 bug

## 五、对齐方案

### Part A：直接能搬的

- Agent 定义：`agents.json` → `.pi/agents/*.md` frontmatter
- Schema：继承 `SubagentParams`，只写我们的扩展字段
- TUI：`renderCall` + `renderResult` 组件树替换 board + agent-status
- Footer：走 Pi 正确的 `setStatus` API

### Part B：重构但保留能力

- 传输层：adapter 模式（exec / app-server / sdk-qoder 各一个自包含文件）
- 预检按传输差异化（exec 需要 creates 检查，app-server 不需要）
- orchestrator 通过接口调 adapter，不直接操作传输

### Part C：不动的

反向提问、后台作业、质量闸门、配额、内存闸门、持久化层——全部保留。

## 六、改后 vs 改前

| 维度 | 改前 | 改后 |
|---|---|---|
| Agent 定义 | agents.json（JSON） | .pi/agents/*.md（frontmatter），Pi 原生格式 |
| 参数 schema | 200+ 行手写，含 Ark 不兼容构造 | 继承 SubagentParams + 扩展字段，~60 行 |
| 传输 | 455 行 if/else，6 次 writer 锁修复 | 3 个自包含 adapter |
| 预检 | brief-lint 对所有传输一刀切 | 下推到 adapter，只 exec 做 |
| TUI | 508 行手拼字符串 + key 管理 | renderCall/renderResult 组件树 |
| 流式 | 无 | onUpdate 回调自动重渲染 |
| 折叠展开 | 无 | expanded 参数，Ctrl+O 切换 |
| Token | brief 全进上下文 | brief 外置，常驻只传增量 |
| 测试 | 零端到端 | fake-codex fixture 覆盖 8 条主路径 |
| 净行数 | ~6500 | ~6200（减 300） |
| 独有能力 | 全部保留 | 全部保留 |

## 七、实施顺序

```
P0（1-2 天，不改行为，先建骨架）
  ├─ 定义 TransportAdapter 接口（~40 行新）
  ├─ 搬 exec 到 adapters/exec.ts
  ├─ 搬 app-server 到 adapters/app-server.ts
  ├─ 搬 sdk-qoder 到 adapters/sdk-qoder.ts
  └─ orchestrator 通过接口调 adapter

P1（2-3 天，UX 变化，需肉眼验证）
  ├─ renderCall 实现（~60 行新）
  ├─ renderResult 实现（折叠 + 展开 + 流式，~180 行新）
  ├─ 删旧 board.ts / agent-status.ts（~500 行删）
  └─ footer 走 Pi 正确 API（~30 行改）

P2（1-2 天，效率 + 测试）
  ├─ brief 外置（exec 路径，~50 行改）
  ├─ toolResult 压缩（摘要 + 指针，~30 行改）
  ├─ fake-codex fixture（~200 行新）
  └─ 端到端测试 8 条路径（~270 行新）

P3（1 天，配置迁移）
  ├─ 写 .pi/agents/codex.md + qoder.md
  ├─ 兼容双格式读取
  └─ Schema 继承 SubagentParams（~50 行删）
```