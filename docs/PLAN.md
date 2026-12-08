# pi-multi-agent · 实施计划（单一事实源）

> 这份文件是**唯一的进度账本**。对话会被压缩，仓库不会。
> 每次任务收尾都必须改这里的状态，否则视为任务未完成。
> 规范见 [`SDD.md`](SDD.md)；当前快照见 [`STATUS.md`](STATUS.md)。

## 1. 目标与非目标

**目标**：把 Pi 里已验证的委派桥做成独立、可安装、可干预的多 agent 编排框架。

1. Pi 优先，一条命令安装（`curl -fsSL … | bash`）
2. 外部 agent **可配置**（二进制、方言、沙箱映射、模型/强度），并支持**注入系统提示词、skills、MCP**
3. **会话化**：不是一次调用，而是可取消、可 steering、可热改策略的 loop（见 SPEC-002）
4. 每次派发**调用 ↔ 回执成对闭环**，产物与结论都能落到磁盘（见 SPEC-001）
5. 稳定性工程：上下文 / 通信 / 心跳 / 首次成功率 / session 复用 / 权限（见 SPEC-004）
6. 文档：架构图、流程图、时序图、DAG 图、技术方案、演进史、同业对照、踩坑记录

**非目标（本版不做）**：

- 不做通用 workflow 引擎（DAG 只覆盖委派依赖）
- 不做容器/远程 runtime（先把本机 CLI 做扎实）
- 不做 A2A 网络服务与 agent discovery
- 不替上游 CLI 造功能；上游没有的能力明确报「不支持透传」，不静默降级

## 2. 架构总览

```
Pi (宿主)
└─ extensions/pi-multi-agent.ts          薄入口：注册工具/命令/事件
   └─ multi-agent/
      ├─ core/    配置、类型、argv 方言、沙箱意图、能力探测、brief lint、prompt 编译
      ├─ bridge/  CLI spawn、事件解析、终止/超时、codex & qoder adapter
      ├─ run/     编排、scheduler、lease、DAG、validation、detach
      ├─ store/   run、thread registry、checkpoint、events、cost、metrics
      └─ ui/      delegate/job 工具、命令、brief、report、board、questions
```

磁盘契约（保持与 pi-plan-cost 兼容）：`~/.pi/agent/{agents.json, agents-config.json, capabilities.json, codex-threads.json, codex-runs/<runId>/}`。

## 3. 分期计划

状态标记：`✅ done` / `🔨 doing` / `⏳ todo` / `⛔ blocked`

### M1 切仓 + 安装 + 配置 schema + 文档骨架

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M1.1 | 迁移 core 层（types/config/agents-config/argv/shell/state） | `extensions/multi-agent/core/**` | `pnpm run typecheck` | ✅ |
| M1.2 | 迁移 store 层 | `store/**` | 同上 | ✅ |
| M1.3 | 迁移 bridge 层 | `bridge/**` | 同上 | ✅ |
| M1.4 | 迁移 run 层 | `run/**` | 同上 | ✅ |
| M1.5 | 迁移 ui 层 + `status-bar` 依赖 | `ui/**`、`extensions/status-bar.ts` | `pnpm run test` | ✅ |
| M1.6 | 新仓库工程骨架（package.json / tsconfig×3 / eslint / prettier / LICENSE / 测试脚本） | 根目录 | `pnpm run verify` | ✅ |
| M1.7 | `install.sh`：`curl\|bash` 幂等安装、自检、失败回滚 | `install.sh` | 临时 HOME 两次安装；缺 node/pi/网络失败回滚 | ⏳ |
| M1.8 | 旧仓兼容：`pi-plan-cost` 的 `codex.ts` 入口保留转发，迁移窗口后移除 | 两边各一处 | 两个包同时装上不重名冲突 | ⏳ |
| M1.9 | `agents-config.schema.json` + 校验器（含 prompt/skills/mcp 字段） | `core/schema/*` | 正反例 fixture | ⏳（依赖 SPEC-003） |
| M1.10 | 文档骨架：README / ARCHITECTURE / MIGRATION / STATUS / SDD | `docs/**` | 链接可达 | 🔨 |

### M2 能力探测 + preflight + session 复用

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M2.1 | argv 拆成方言构建器 + 参数分类（全局/子命令/位置/stdin） | `core/argv.ts` | 快照覆盖 exec/resume/fork/planOnly/qoder | ⏳ |
| M2.2 | `probeAgentCapabilities` + `--help` 解析 + `capabilities.json` 缓存 | `core/capabilities.ts` | fixture：缺 flag / 别名 / 版本变更失效 | ⏳ |
| M2.3 | `validateArgvAgainstCapabilities`：spawn 前 dry-parse，未知 flag 拒绝启动 | 同上 | 不触发模型请求 | ⏳ |
| M2.4 | `lintDelegationBrief`：cwd/files/creates/verify/schema 五项预检 | `core/brief-lint.ts` | 逐项故障 fixture，全部 spawn 前失败 | ⏳ |
| M2.5 | thread registry 扩字段（agent/bin/version/cwd/sandbox/model/effort） | `store/threads.ts` | 旧 `codex-threads.json` 可读 | ⏳ |
| M2.6 | resume 显式重建 sandbox/model；一次 fallback + handoff 摘要 | `run/orchestrator/**` | 回归今天的事故 | ⏳ |

### M3 Session loop：取消 / steering / 热改策略

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M3.1 | `Session` 模型（policy + queue + turns），turn 边界应用策略变更 | `run/session.ts` | 单元测试：变更在下轮生效 | ⏳ |
| M3.2 | `policy.jsonl`（append-only，单调收紧校验） | `store/policy.ts` | 放宽必须显式确认 | ⏳ |
| M3.3 | steering 队列 + delivery receipt（applied/dropped+原因） | `run/steering.ts` | 每条 steering 必有结论 | ⏳ |
| M3.4 | cancel：AbortSignal → SIGTERM 进程组 → SIGKILL，终态 `cancelled` | `bridge/agent-spawn.ts` | 测试：取消后无孤儿进程 | ⏳ |
| M3.5 | 事件信封 + 五态状态机 + 回执校验（SPEC-001） | `bridge/events.ts`、`run/finalize.ts` | 重复/乱序/缺字段事件 | ⏳ |
| M3.6 | 心跳 phase 分档 + reconciler 扫 orphan | `run/heartbeat.ts`、`store/reconcile.ts` | 长 finalizing 不误杀 | ⏳ |

### M4 并行调度 + 文档全量

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M4.1 | scheduler / lease / DAG 迁移回归 | `run/scheduler.ts` 等 | 多进程争用、父失败阻塞后代 | ⏳ |
| M4.2 | 四张图（架构 / 执行流程 / resume-fallback 时序 / brief-lint DAG） | `docs/flows/*.mmd` | 渲染通过 | ⏳ |
| M4.3 | TECHNICAL-DESIGN / EVOLUTION / COMPARISON / REFERENCES / ROADMAP | `docs/**` | 每个引用有一手 URL 或标「未确证」 | ⏳ |

## 4. 关键决策（ADR 索引）

| ADR | 决策 | 理由 |
|---|---|---|
| ADR-001 | 会话模型用「turn 循环 + resume」而非等待上游开放真实时注入 | 两种 CLI 都是非交互子进程；resume 复用前缀缓存，成本最低；能力支持时再升级为立即注入 |
| ADR-002 | 策略热改只允许单调收紧 | 防「写错想补救」变成悄悄提权；与 resume 丢 `-s` 同一类事故 |
| ADR-003 | 回执是唯一真相，report/result/validation 降级为附件 | 同一 run 出现 `completed` 与 `failed` 两个真相，任何自动处置都失效 |
| ADR-004 | 不假设外部 CLI 会读 Pi 的 skills 目录 | 上游没有该机制就明确报不支持，不伪造透传 |
| ADR-005 | 磁盘契约沿用 `~/.pi/agent/*` 路径与字段名 | 升级不能丢会话索引与历史 run |

## 5. 里程碑验收

| 期 | 命令 | 通过标准 |
|---|---|---|
| M1 | `pnpm run verify` + `bash install.sh --check` | 干净机器一条命令装好后，只读 `delegate` 成功 |
| M2 | `node scripts/verify-by-name.mjs` + capability fixtures | 伪造不支持 flag → spawn 前拒绝；`resume` 不再丢 sandbox |
| M3 | 同上 + session/steering/cancel 用例 | 每条 steering 有 delivery 结论；cancel 无孤儿进程 |
| M4 | `pnpm run verify` + 图渲染 + 文档链接检查 | 无死链、无「未确证」被写成事实 |