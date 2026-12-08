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

**永久不做（评审过，别再提）**：

| 建议 | 为什么不做 |
|---|---|
| 多层 manager-of-managers / 自动编排 DAG | 异常归因、取消、权限传播随层数爆炸；现有单层 + DAG 依赖足够 |
| 自动选模型 / 自动换档 | 可用性与计费随 CLI·账户变化，自动切换让审计与复现不可做；分层配置已够用 |
| 全量 prompt injection 智能检测并改写仓库内容 | 误报漏报都致命，且不能替代 sandbox；只做信任边界说明 + 泄露测试 |
| 云端统一事件 / 跨机账户池 / 中心化成本平台 | 敏感 brief 与 events 外传，合规与并发争用都不可控 |
| IDE 插件矩阵（VS Code/JetBrains…） | 每个宿主生命周期、身份、UI 都不同，维护面远超收益；先证明真实用户再议 |
| 多 agent 互评 / 辩论 / 无限修正循环 | 同源错误 + 重复前缀，延迟与成本翻倍；verify 与人工复核更可执行 |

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
| M1.7 | `install.sh`：`curl\|bash` 幂等安装、自检、失败回滚 | `install.sh` | 实跑：install / `--check` / `--dry-run` / `--uninstall` 均正常 | ✅ |
| M1.8 | 旧仓兼容：`pi-plan-cost` 的 `codex.ts` 退出 `pi.extensions`（保留文件+说明，可一键回滚） | 两边各一处 | 已推送；smoke 校验新包 2 tools + 12 commands；两边同装不重名 | ✅ |
| M1.9 | `agents-config.schema.json` + 校验器（含 prompt/skills/mcp 字段） | `core/schema/*` | 正反例 fixture | ⏳ |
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
| M2.7 | **prompt 编译器**：五层合并 + stablePrefix hash + 预算裁切（SPEC-003） | `prompt/{types,compile,budget,snapshot}.ts` | 同配置两次 hash 相同；改 task 不影响 hash | ⏳ |
| M2.8 | **role 定义与路由**：`roles/*.md` frontmatter + `resolveRoleForTask`（歧义报错） | `roles/*.md`、`prompt/role.ts` | role 放宽 sandbox 被拒；歧义用例报错 | ⏳ |
| M2.9 | **skills 索引 + MCP profile 透传**：namespace、默认 disabled、unreviewed 拒、`${ENV}` 引用 | `capabilities/{skills,mcp-profiles}.json` | 探不到能力时明确报"不支持透传"且在报告列未启用项 | ⏳ |
| M2.10 | **权限模型**：`roots` 多仓库、`protected` 可配置、`protectedAllow` 例外留痕、`.git` 双向保护（SPEC-007） | `core/permissions.ts` + 配置 schema | 仓库内自由不判失败；写 `.env`/`.git` 被拦；跨 root 通过；例外单列 | ⏳ |
| M2.11 | **接管等级与去重注入**：L1/L2/L3 探测、native skills/MCP 对齐、不重复注入（SPEC-009） | `core/control.ts`、`capabilities/probe.ts` | qoder 有 native skill 时不注入；codex 走 L3（本地 marketplace）；L3 四段安全块缺失 → 拒绝启动 | ⏳ |
| M2.13c | **结构化重试**：schema 校验不过 → resume 要求只重报 JSON（≤3 次）→ 才退回宽容解析；回执记 `reportRepairs`（§8.5⑤） | `ui/report.ts`、`run/orchestrator.ts` | 非法 JSON/缺字段/语义规则 三种触发；取消/超时/无会话不重试；三次后标 report-not-completed | ⏳ |
| M2.12b | **回执索引三层**：`index.json`（bytes/sha256/lines/head/firstError）、`/codex-log --range/--grep` 窗口读取、`summarySource` 区分程序抽取与模型摘要（TECHNICAL-DESIGN §8.4） | `store/receipt.ts`、`ui/commands.ts` | 一次派发回执 ≤1000 字符且能指到任何原件；同一内容同 sha 只索引一次 | ⏳ |
| M2.12 | **回执瘦身**：`delegate` 默认 ≤250 token，全文走 `/codex-log` 或 `detail:"full"`；记忆块条件注入（SPEC-006） | `ui/tools.ts`、`ui/memory.ts` | 默认回执 token 实测 ≤250；正常会话无记忆块；报告只在显式请求时进上下文 | ⏳ |
| M2.13 | **统一 provider + 归一化事件流**：`AgentProvider` 接口、`AgentEvent` 映射（codex `--json` / qoder `stream-json`）、事件驱动状态机（SPEC-010） | `bridge/provider.ts`、`bridge/stream.ts`、`bridge/state-machine.ts` | fixture 回放两个方言均到 `done`；未知事件计数不崩 | ⏳ |
| M2.18a | **SDK 适配器 + 传输选择（默认关闭）**：`selectTransport`（sdk→app-server→exec）、codex/qoder 两个适配器、回执 `transport` 字段 | `bridge/{transport,sdk-codex,sdk-qoder}.ts` | ✅ tsc 通过；verify-by-name 0 新增失败；假 SDK 用例覆盖选择/回退/映射/开关 | ✅ |
| M2.18b | **接线**：`runSelectedAttempt` 接进 `execute()`，SDK 失败自动回退 exec，`transport/transportFallback` 写进回执 | `run/orchestrator/sdk-attempt.ts` | ✅ 5 条假 SDK 用例；默认 exec 未变；verify-by-name 0 新增失败 | ✅ |
| M2.18c | **会话内开关**：profile 级 `transport: sdk|exec` + `/agent-transport` 命令（现在只能靠进程 env，改一次要重启 Pi） | `core/agents-config.ts`、`ui/commands.ts` | 改配置/命令即生效；`--dry-run` 显示当前实际传输 | ⏳ |
| M2.21 | **跨 agent handoff**：结构化 handoff（claim/evidence 指针/repro/ask/doNot/confidence），禁止全量转发（SPEC-016） | `core/handoff.ts`、`ui/tools.ts` | handoff 无证据被拒；正文 ≤2k token；B 的结论经主 agent 重写回传 | ⏳ |
| M2.20 | **单一真源挂载**：Pi 的 skills 软链到 codex/qoder，MCP 由 `mcp.json` 生成标记块（幂等/可撤销/秘密只引用）（SPEC-015） | `core/mount.ts` | 临时目录用例：新增/删除/prune/conflict/幂等/unmount 六项 | ⏳ |
| M2.19 | **注册与登录引导（登录必经）**：provider 注册表、探测 → **登录**（OAuth/PAT，验证通过才算成功）→ 模型发现 → 写配置 → 健康检查；拒绝登录才降到 exec 兜底（SPEC-013） | `ui/setup.ts`、`core/providers.ts` | 未装/未登录阻塞/登录成功/拒绝登录四条路径；拒绝时回执长期标 loginSkipped | ⏳ |
| M2.17 | **传输抽象**：`Transport = exec | app-server`，能力探测（`app-server generate-json-schema` 是否可用）、不可用自动回退 exec，回执写 `transport`（SPEC-012） | `bridge/transport.ts` | 握手失败回退用例；回执含 transport 字段 | ⏳ |
| M2.16 | **账户×模型二维**：profile 内 `models` 别名目录、strictModels、按账户算并发（SPEC-011） | `core/agents-config.ts`、`core/types.ts` | 别名展开/覆盖/透传/多账户隔离 6 条用例已过；maxParallel 接入留待 M3.1 | ✅ |
| M2.15 | **回执落盘**：`finalizeSpawnPhase` 强制写 `receipt.json`（五种终态，失败也有回执）（SPEC-001） | `store/receipt.ts`、`run/orchestrator/finalize.ts` | 已完成落盘路径；异常早于 RunResult 的路径待 M2.13 状态机兜底 | 🔨 |
| M2.14 | **footer 实时投影**：订阅状态类事件，500ms 节流，一行"在干什么"（`ctx.ui.setStatus`） | `ui/footer.ts` | 快照：tool.call → 一行文本；结束清空；detach 带 `[后台]` | ⏳ |

### M3 Session loop：取消 / steering / 热改策略

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M3.1 | `Session` 模型（policy + queue + turns），turn 边界应用策略变更 | `run/session.ts` | 队列 + `compileTurnPrompt` + `needsAnotherTurn` 已落地并有 5 条用例；进程编排（session-loop）待做 | 🔨 |
| M3.2 | `policy.jsonl`（append-only，单调收紧校验） | `store/policy.ts` | 放宽必须显式确认 | ⏳ |
| M3.3 | steering 队列 + delivery receipt（applied/dropped+原因） | `run/session.ts` | 队列与结局标记已落地并有单测；接入回执 `steering[]` 待做 | 🔨 |
| M3.4 | cancel：AbortSignal → SIGTERM 进程组 → SIGKILL，终态 `cancelled` | `bridge/agent-spawn.ts` | 测试：取消后无孤儿进程 | ⏳ |
| M3.5 | 事件信封 + 五态状态机 + 回执校验（SPEC-001） | `bridge/events.ts`、`run/finalize.ts` | 重复/乱序/缺字段事件 | ⏳ |
| M3.6 | 心跳 phase 分档 + reconciler 扫 orphan | `run/heartbeat.ts`、`store/reconcile.ts` | 长 finalizing 不误杀 | ⏳ |
| M3.10 | **qoder SDK daemon 适配**：`startDaemon`（CN PAT + CN CLI）+ `query({daemon})`、steer（同一 async iterable）、interrupt、daemon 复用 | `bridge/sdk-qoder.ts` | ✅ 适配器已落地并有假 SDK 用例；剩 interrupt 取消语义与真实端到端 | 🔨 |
| M3.9 | **app-server 适配器**：`turn/start`、`turn/steer`（带 expectedTurnId）、`turn/interrupt`、进程收割与握手（SPEC-012） | `bridge/app-server.ts` | 桩回放：steer → applied；turn 不匹配 → 降级 next-turn；进程泄漏检测 | ⏳ |

### M5 运营与合规（由缺口评审新增）

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M5.1 | **5 分钟失败定位表**：按阶段（准入/启动/传输/限流/模型/回执校验/verify）合成单页诊断 | `docs/DIAGNOSTICS.md` | 注入 CLI 不存在、429、非法 JSON、verify 非零 4 种 fixture，5 分钟内指到阶段与证据文件 | ⏳ |
| M5.2 | **状态判读**：runner 终态 × 结构化报告 × 验证是否运行 三维表 | 同上 | blocked+未验证 / completed+验证通过 / runner failed 三种样例判读一致 | ⏳ |
| M5.3 | **信任边界与保密**：仓库内容是不可信数据、secrets 不得进 task/context、brief/events 落盘与清理 | `docs/SECURITY.md` | 虚构 token 走查：briefing/events/progress/meta 均不含原值，命中只显示掩码 | ⏳ |
| M5.4 | **审计留痕**：`{ts, actor(本地 user@host), profile, runId, approvalSource, changedFiles, verify, merge}` 一条链 | `store/audit.ts` + 文档 | 一次派发合并后，单条记录可回答"谁在何时让哪个 agent 改了什么" | ⏳ |
| M5.5 | **接手与跨机迁移清单**：可迁移（run 产物/thread 索引/配置）与不可迁移（活进程、凭据） | `docs/HANDOVER.md` | 干净第二台机器按清单完成一次摘要接手 | ⏳ |
| M5.6 | **稳定性基准集**：传输断开/429/重复任务/resume-sandbox/验证失败/非法回执 6 类 fixture | `test/fixtures/**` + 报告模板 | 连续两个版本跑同一集合，输出成功率与恢复率，分母口径固定 | ⏳ |
| M5.7 | **adapter 契约**（贡献者向）：argv/能力/resume/取消/成本/报告 schema 的适配清单 + stub fixture | `docs/ADAPTER.md` | stub adapter 通过契约 fixture；缺能力时 preflight 给明确拒绝 | ⏳ |
| M5.8 | **持久化与记忆**：派发台账写进 Pi 会话 JSONL（`pi.appendEntry`）+ ledger.jsonl 双写，重启后重建记忆块（SPEC-005） | `store/persist.ts`、`ui/memory.ts` | 重启后首条消息能说出最近派发与未结算 run；虚构 secret 被脱敏 | ⏳ |
| M5.9 | **落盘/上下文分界落地**：按 SPEC-006 实现六类信息处置、预算校验与 secret 拦截 | `core/policy-context.ts`、`store/redact.ts` | 预算超限报错；secret 在 brief/receipt/ledger/会话条目四处均 [redacted] | ⏳ |

### M4 并行调度 + 文档全量

| # | 任务 | 产物 | 验收 | 状态 |
|---|---|---|---|---|
| M4.1 | scheduler / lease / DAG 迁移回归 | `run/scheduler.ts` 等 | 多进程争用、父失败阻塞后代 | ⏳ |
| M4.2 | 四张图（架构 / 执行流程 / resume-fallback 时序 / brief-lint DAG） | `docs/flows/*.mmd` | 渲染通过 | ⏳ |
| M4.3 | TECHNICAL-DESIGN / EVOLUTION / COMPARISON / REFERENCES / ROADMAP | `docs/**` | 每个引用有一手 URL 或标「未确证」 | ⏳ |
| M4.4 | **worktree 生命周期**：默认隔离、baseSha 绑定、基线漂移检测、并行目录所有权、7 天清理（SPEC-008） | `run/worktree.ts` | 两个并行 worktree 互不可见；HEAD 移动后报 base-drift | ⏳ |
| M4.6 | **重复派发幂等**：请求键（idempotency key）+ 查询已存在 run，跨重启防重复派同一任务 | `store/idempotency.ts` | 同一请求键重复提交返回已存在 run；重启后仍可查 | ⏳ |
| M4.5 | **合并三门**：verify + protected + drift 前置，3way 失败保留现场，ledger 记 merged（SPEC-008） | `ui/merge-gate.ts` | 三门各自失败用例 + 冲突用例均给可执行指引 | ⏳ |

## 4. 关键决策（ADR 索引）

| ADR | 决策 | 理由 |
|---|---|---|
| ADR-001 | 会话模型用「turn 循环 + resume」而非等待上游开放真实时注入 | 两种 CLI 都是非交互子进程；resume 复用前缀缓存，成本最低；能力支持时再升级为立即注入 |
| ADR-002 | 策略热改只允许单调收紧 | 防「写错想补救」变成悄悄提权；与 resume 丢 `-s` 同一类事故 |
| ADR-003 | 回执是唯一真相，report/result/validation 降级为附件 | 同一 run 出现 `completed` 与 `failed` 两个真相，任何自动处置都失效 |
| ADR-004 | 不假设外部 CLI 会读 Pi 的 skills 目录 | 上游没有该机制就明确报不支持，不伪造透传 |
| ADR-005 | 磁盘契约沿用 `~/.pi/agent/*` 路径与字段名 | 升级不能丢会话索引与历史 run |
| ADR-006 | **中途要放宽权限 → 显式声明并留痕**；只有升到 `sandbox: full` 或加 `protectedAllow` 例外需人工确认，加 `roots` 记 policy.jsonl 即可 | 跨仓库开发需要自由度；把“加 root”当提权会逼迫人重派，反而诱使随便给 full（SPEC-007） |
| ADR-007 | 审计身份取本机 `user@host` + profile + git user.email，不做中心化身份 | 不做云服务前提下这是最强可得证据；缺字段标"未知"而非推断 |
| ADR-008 | 审计记录独立保留期（默认 90 天，可配），run 产物仍按 7 天/200MB 清理 | 复盘与合规问询的窗口长于一次性排查 |
| ADR-009 | 持久化双写：Pi 会话 JSONL（`appendEntry`，不进上下文）+ `codex-ledger.jsonl`（机器索引） | 重启后人能看到历史，机器能重建索引；两者任缺一方可互校 |
| ADR-010 | 落盘与上下文分界：磁盘记「可审计事实 + 指针」，上下文只放「本轮决策必需的最小信息」（SPEC-006） | 可重算的不进上下文；进上下文的必有预算；秘密两边都不进 |
| ADR-011 | **role 是路由键，不是安全边界**；安全只由 sandbox 意图 + 预检 + 运行期守卫决定 | 提示词无法充当权限；避免"角色看上去是只读"就省掉沙箱 |
| ADR-012 | **MCP 默认 disabled，unreviewed server 默认拒绝**；工具名 `server/tool`，冲突报错 | 未审 server 等于把信任交给一份自然语言描述 |
| ADR-013 | prompt 编译器使用**固定顺序 + 稳定前缀 + 字符预算**，先把现有 brief 做 byte-for-byte 基线快照再改 | 直接改 `buildBriefing` 会改掉已有 plan-only / 结构化回传行为 |
| ADR-014 | 权限模型改为**仓库内自由 + 两点硬拦（逃逸/受保护）+ 白名单只审计**，受保护清单可配置（SPEC-007） | 逐文件白名单会让正常重构判定为越界；仓库现有 `sandbox-guard.ts` 已是此模型，文档口径对齐即可 |
| ADR-015 | 写任务**默认 worktree 隔离**，合并只落工作区（不代 commit/push），且必须过 verify/protected/drift 三门（SPEC-008） | 并行写不隔离必报错；代提交等于替人承担风险；三门是“能不能合”的最小判据 |
| ADR-016 | 接管分 L1/L2/L3，**先探测再决定注入**；native 已有的一律不重复注入（SPEC-009） | 双份 skill/MCP = 双倍 token + 语义漂移；接管层级必须可降级、可回滚 |
| ADR-017 | **默认最大权限**（workspace + audit，`.git`/凭据除外）+ **回执瘦身**（默认 ≤250 token） | 权限收紧会逼人绕过框架；把长报告返回主会话会让成本随轮数倍增 |
| ADR-021 | **SDK 优先传输**：能 import 官方 SDK 就用（类型化事件/参数映射/控制面），否则 app-server，最后 exec；SDK 是 optional peer dep（SPEC-014） | 手拼 argv 会持续复现"参数假设"类事故；官方 SDK 已有验证过的映射 |
| ADR-024 | **跨 agent 传「结论 + 证据指针」，不传 transcript**（SPEC-016）：claim 必须可追、suspected 不得当事实、单次正文 ≤2k token | 全量转贴会把 token 与错误假设一起传染；只给摘要会让对方无法定位 |
| ADR-023 | **skills/MCP 单真源**：只维护 Pi 侧，外部 agent 位置全部派生（skills 软链、MCP 生成带标记的配置块）（SPEC-015） | 两份账必然漂移；软链让改一处全端生效，生成块保证不动用户内容 |
| ADR-022 | Provider 注册表是唯一事实源，注册流程必须能引导登录并在成功后自检（SPEC-013） | 现在配错只有派发时才炸；用户不知道支持谁、装没装、登没登 |
| ADR-020 | **双传输**：默认 `exec`（简单可续），需要中途干预时用 `app-server`（`turn/steer`/`turn/interrupt`），传输是实现细节（SPEC-012） | exec 没有中途注入；app-server 虽 experimental 但上游确实提供 `turn/steer`，比解析 TUI 稳得多 |
| ADR-019 | **账户与模型解耦**：账户决定预算与并发，模型是任务级选择，别名在 profile 内定义（SPEC-011） | 绑死会让"一个账户多个模型"和"多个账户"互相打架；换模型=冷缓存，必须显式 |
| ADR-018 | 每个厂商一个 `AgentProvider`，事件归一化成 `AgentEvent`，状态机只由事件推进；resume 只读持久化状态（SPEC-010） | "靠模型记住怎么调"是事故源头；footer 只能读投影，不能写状态 |

## 4.5 需求来源：生产场景走查

`docs/PRODUCTION-CASES.md` 用 20 个七栏场景（谁/现状/期望/缺口/严重度/最小修法/验收）走了一遍全生命周期，并给出 11 条能力缺口排序（1–9 已对应到 M2.13/M2.15/M3.1–3.6/M4.1/M4.4/M4.5/M5.1–5.9；第 10、11 条新增 M3.10 与 M4.6）。

## 5. 里程碑验收

| 期 | 命令 | 通过标准 |
|---|---|---|
| M1 | `pnpm run verify` + `bash install.sh --check` | 干净机器一条命令装好后，只读 `delegate` 成功 |
| M2 | `node scripts/verify-by-name.mjs` + capability fixtures | 伪造不支持 flag → spawn 前拒绝；`resume` 不再丢 sandbox |
| M3 | 同上 + session/steering/cancel 用例 | 每条 steering 有 delivery 结论；cancel 无孤儿进程 |
| M4 | `pnpm run verify` + 图渲染 + 文档链接检查 | 无死链、无「未确证」被写成事实 |