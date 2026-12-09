# SPEC-014 SDK 传输：codex-sdk 与 qoder-agent-sdk

状态：已采纳（SDK 存在性与 API 已取证）· 实现期 M2.18 · 关联 ADR-021

## 结论先说

两家都有**官方 SDK**，而且都比我们手拼 argv 更强：

| 来源 | 包 | 最新版 | 关键 API |
|---|---|---|---|
| OpenAI Codex | `@openai/codex-sdk` | 0.174.0 | `new Codex(opts).startThread()/resumeThread(id)` → `thread.runStreamed(input)` 产出**类型化事件**；`ThreadOptions` 有 model / sandboxMode / workingDirectory / modelReasoningEffort / additionalDirectories / approvalPolicy / networkAccessEnabled / webSearchMode |
| Qoder | `@qoder-ai/qoder-agent-sdk` | 1.0.61 | `query({ prompt })`，prompt 可为 **async iterable**（多轮/边跑边喂）；后台是 **daemon**（双向 JSONL）；控制面含 interrupt / setPermissionMode / setModel / setGoal / addDirectories / reloadSkills / reloadPlugins / mcp 系列 / getUsageInfo / getContextUsage / sideQuestion |

Codex 自动模式按 **app-server → codex-sdk → exec** 选择。Qoder 默认 exec，显式选择 SDK 时才尝试 daemon。

## 关键区别：codex-sdk 不是常驻，qoder-sdk 才是

| | codex-sdk | qoder-agent-sdk |
|---|---|---|
| 进程形态 | **每次 run 起一个子进程**：反编译 `dist/index.js` 可见 `["exec","--experimental-json", …config, …, "resume", threadId]`，跑完即退 | **常驻 daemon + 双向 JSONL**：`startDaemon()` 起一次，`query()` 复用；控制面一直是同一条连接 |
| 因此能做什么 | 类型化事件、参数映射、`resumeThread` 续上下文；**没有本轮注入** | 类型化消息 + 控制面（interrupt/setPermissionMode/setModel/setGoal/addDirectories/reloadSkills/mcp），prompt 可为 async iterable |
| 想要常驻怎么办 | 得走 `codex app-server`（`turn/steer` 协议已导出，客户端未接） | SDK 本身就是常驻 |

**结论**：codex 侧"常驻 + JSON-RPC"这条路要走 `app-server`，`codex-sdk` 只是"更干净的 exec"。
不要把两者混为一谈——这是本节最重要的区分。

## 官方文档核对后的用法（2026-12-08，docs.qoder.cn）

对照官方《工作原理》：SDK 与 qoderclicn 通过 **JSONL 双向通信**，"使用字符串调用 `query()` 时通常在最终结果后关闭会话；
**多轮 API 会保持进程运行**，等待应用继续发送输入"——我们实测的 **async iterable 就是这条多轮 API**，用法正确。
文档还明确："应用应使用带类型的 SDK 消息，**不要直接解析进程输出**"——这正是我们选 SDK 而不是解析 `--json` 的依据。

| 官方要点 | 我们的用法 | 结论 |
|---|---|---|
| 显式 CLI 路径优先（`pathToQoderCLIExecutable`，其次随包运行时/环境运行时） | 显式传 CN CLI 路径 | ✅ 正确，且是 CN 能跑通的关键 |
| 认证走"一次性认证载荷"，不写进消息流；`QODERCN_PERSONAL_ACCESS_TOKEN` **优先于** `/login` 本地凭据 | 用 PAT + `accessTokenFromEnv("QODERCN_...")`；只在 query options 传 auth 会被拒 | ✅ 但必须 `startDaemon` 时给 auth |
| 启动时先 `initialize` 控制请求握手，注册 Hooks/Agent/Skills/MCP | 我们没显式调，SDK 内部完成 | ✅ 无需自己实现 |
| 多轮 API 保持进程存活 | async iterable 喂第二条消息，实测得了 `R1` → `42` | ✅ 已验证 |

**额外发现（比 SDK 更底层的入口）**：Qoder CLI CN 实现了 **ACP**（Agent Client Protocol）标准协议，
`qodercn --acp` 即以 stdio JSON-RPC 的 Agent Server 形式运行，支持内置工具、Subagent、MCP（stdio/SSE/Streamable HTTP）、
权限、上下文压缩、多模态。它面向编辑器集成（例如 Zed），协议是**公开标准**，比 SDK 私有控制面更稳。
→ 决策：**SDK 为主（官方程序化 API），ACP 作为待验证备选**（M3.10 之后评估），不并行走两条。

## 为什么 SDK 更好（不是图时髦）

| 维度 | 手拼 argv（现状） | 用 SDK |
|---|---|---|
| 事件 | 解析 `--json` 文本，方言随版本变 | **类型化事件**（`item.started/updated/completed`、`turn.completed`…），字段有 schema |
| 参数正确性 | 我们拼错就出事（`resume` 丢 `-s` 那次） | SDK 负责映射，升级由 SDK 适配 |
| 中途干预 | ❌ exec 没有 | codex: 取决于 SDK/CLI 能力；qoder: **async iterable 可边跑边喂** + `interrupt` |
| 模型/沙箱/目录 | 自己拼 `-m/-s/-C/--add-dir` | `ThreadOptions` / `options` 字段 |
| 成本/用量 | 从事件里抠 | 结构化 `usage` / `getUsageInfo()` |

代价：多两个**可选**依赖、版本会漂、SDK 内部仍会 spawn CLI（codex-sdk 通过 `--config` 下发）。

## 依赖策略（关键：不能让 SDK 变成硬依赖）

```
1) SDK 是 optional peer dependency，用动态 import 探测
2) 自动 Codex 登录后探测 app-server，探测失败才尝试 SDK；两者均不可用时回退 exec
   自动 Qoder 使用 exec，并记录 PAT 缺失、常驻未启用或共享租约原因
   显式 exec 跳过探测和 SDK 导入；共享租约拦截 Qoder daemon
3) 已选路的回执写实际 transport；回退 exec 时写 transportFallback
4) 版本不兼容时：不静默降级到"看起来一样但少功能"，要在回执里说明少了什么
```

## 映射表（我们的语义 → 各家）

| 我们的 | codex-sdk | qoder sdk |
|---|---|---|
| `sandbox: read` | `sandboxMode: "read-only"` | `permissionMode: "default"`（无 OS 沙箱，advisory） |
| `sandbox: workspace` | `"workspace-write"` | `"acceptEdits"` |
| `sandbox: full` | `"danger-full-access"` | `"bypassPermissions"` |
| `roots` | `additionalDirectories` | `addDirectories`（控制面） |
| `model` / `effort` | `model` / `modelReasoningEffort` | `model` / 推理强度参数 |
| `cwd` | `workingDirectory` | `cwd` |
| `resume` | `resumeThread(id)` | `query` 复用同一 daemon 会话 |
| `steer` | 待确证（SDK 是否暴露 turn 级注入） | **`prompt` 用 async iterable 继续喂** |
| `cancel` | 中断流（关进程/abort） | 控制面 `interrupt` |

注意：qoder 的 daemon `permissionMode` **只接受** `default | acceptEdits | auto | bypassPermissions`，
`dont_ask` 会抛错（实测）。映射必须走这张表，不能再传 CLI 的 `dont_ask`。

## 已验证 / 未验证

| 项 | 状态 |
|---|---|
| 两个包存在、可安装、可 import | ✅ 已验证 |
| codex-sdk 的 `Thread.runStreamed` 事件类型 | ✅ 从 `dist/index.d.ts` 读出（ThreadEvent 联合类型） |
| qoder-sdk 控制面方法清单 | ✅ 从 `dist/types/control.d.ts` 导出列表读出 |
| qoder-sdk 端到端跑通一次多轮 | ✅ **已跑通**（2026-12-08）：必须**显式** `startDaemon({ auth: accessTokenFromEnv("QODERCN_PERSONAL_ACCESS_TOKEN"), pathToQoderCLIExecutable: <CN CLI 路径> })`，再 `query({ prompt, options:{ daemon } })`；只在 query options 里传 auth 会被拒（daemon 复用已启动的实例 / 内置 global CLI） |
| qoder **会话内 steer**（async iterable） | ✅ **已验证**：同一 daemon 会话喂两条消息，第一条回 `R1`，第二条（3 秒后喂）回 `42` —— 说明第二条在会话运行中被接收并执行 |
| qoder `interrupt()` 控制面 | ⚠️ 调用成功（`{"still_queued":[]}`），但快任务在中断到达前就跑完，**取消语义待用长任务复测** |
| codex-sdk 端到端跑通（含 resume） | ✅ 已实测：`runStreamed` 出 4 类事件、`thread.id` 可取、`resumeThread().run()` 返回 "OK"；usage 结构化。**但它是 per-run 子进程，非常驻** |
| codex-sdk 是否支持 turn 级 steer | ⚠️ 未确证 |

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例（用假 SDK fixture，不花额度）：
#  - SDK 可用 → transport="sdk"，事件按 ThreadEvent 映射成 AgentEvent
#  - SDK 版本不兼容 → transport="app-server" 或 "exec"，回执写明原因
#  - qoder permissionMode 映射：workspace → acceptEdits（绝不传 dont_ask）
#  - SDK import 抛错 → 不崩，回退 exec
```

## 凭据是传输选择的前置条件（实测结论）

```
Codex 自动模式使用启动环境的 CODEX_HOME 检查非空 auth.json。
  ├─ 已登录 → 优先 app-server，探测失败才加载 codex-sdk
  └─ 凭据缺失或两级探测失败 → exec，回执写 transport 与失败原因
用户明确拒绝登录 → exec（-p + -r），回执长期标 loginSkipped + "能力受限：无中途干预"
```

Codex 复用 `codex login` 的登录态。

## 未决

- qoder-sdk `error_during_execution` 的根因（auth 需要 `configDir`？daemon 需要单独登录？）→ 专项探测
- codex-sdk 是否也走 `CODEX_HOME`（多账户隔离）→ 实测
- SDK 的生命周期管理：daemon 复用 vs 每 run 新 daemon（决定并发与隔离的粒度）
- 是否把 SDK 版本写进 `capabilities.json`，作为缓存失效键
## 能力映射表（哪些参数真的能传，别再"看不懂就回退"）

上一版适配器把 qoder 的 resume/只读/configDir/effort/上限 全部回退 exec，理由是"SDK 不支持"——**这是错的**。
逐字段核对后（官方 `Options` 定义 + docs.qoder.cn），真实情况是：

| 我们的语义 | codex-sdk 字段 | qoder SDK 字段 | 结论 |
|---|---|---|---|
| 续跑会话 | `resumeThread(id)` | `resume: <sessionId>` | 两边都支持 |
| 从历史点分叉 | ❌ 无 fork（只有 app-server 的 `thread/fork`） | `forkSession: true` + `resumeSessionAt` | codex 真限制 |
| 隔离配置根 | `env.CODEX_HOME` | `env.QODERCN_CONFIG_DIR`（官方文档明确） | 两边都支持 |
| 额外环境变量 | `env` | `env` | 两边都支持 |
| 思考强度 | `modelReasoningEffort` | `extraArgs: {"reasoning-effort": "high"}`（官方 CLI flag）或 `settings.model.reasoningEffort` | 两边都支持 |
| 工具调用上限 | ❌ 无 | `maxTurns`（语义=轮数，≠工具数） | codex 真限制；qoder 近似 |
| 只读 | `sandboxMode: "read-only"` | `allowedTools: ["Read","Grep","Glob"]` + `disallowedTools: [Write,Edit,MultiEdit,NotebookEdit,Bash]` + `canUseTool` 兜底 | 两边都能做到 |
| 自定义 CLI 二进制 | ❌ SDK 固定用随包 CLI | 适配器要求 `qoderclicn` | 各自限制 |

**原则**：回退理由必须能指到一个"SDK 里确实没有这个字段"的事实；指不出来就是适配器没写完，不许回退。
回退时把原因写进回执 `transportFallback`，让人能一眼看出"是能力不足还是实现没做"。
