# 目标 → 规格 → 代码 → 验证（对齐表）

> 用途：每轮开发前后各看一遍。**任何一行"状态"与代码不符，就是偏离**；先判断是文档错还是代码错，再动手。
> 状态：✅ 已实现且有验证 ｜ 🔨 部分 ｜ ⏳ 未实现 ｜ ❓ 与目标冲突待裁决

## A. 最初定下的目标（用户口径）

| # | 目标（原话提炼） | 对应 SPEC | PLAN 条目 | 代码位置 | 状态 | 验证证据 |
|---|---|---|---|---|---|---|
| G1 | 派发必须**调用↔回执成对闭环**，失败也有回执 | SPEC-001 | M2.15 / M3.5 | `store/receipt.ts`、`run/orchestrator/finalize.ts` | ✅ | `store/receipt.test.ts`；失败派发仍有 `receipt.json` |
| G2 | **可会话化**：取消 / steering / 多轮 | SPEC-002 | M3.1/M3.3/M3.4 | `run/session-loop.ts`、`run/session.ts`、`run/thread-lease.ts`、`bridge/agent-spawn.ts` | ✅ 文本 steering（≤8 条/≤4 轮）+ opt-in 自动多轮（默认 1）；`mutate(策略)` 仍属计划 | `run/session-loop.test.ts`；`test/regressions/20261213-multiturn-contract.test.ts`；`sdk-cancellation.test.ts`；`process-group.test.ts` |
| G3 | **账户 × 模型二维解耦**（单账户多模型、多账户各持目录） | SPEC-011 | M2.19 前置 | `core/agents-config.ts` `resolveModelSpec` | ✅ | `core/agents-config` 单测；本机 `agents.json` 别名实跑 |
| G4 | **skills/MCP 单一真源（2026-12-12 修订：mount=none，给只读根 + `withMcp` opt-in + 存量清理）** | SPEC-015 | M2.20/B4 | `core/mount.ts`、`ui/mount-command.ts`、`core/argv.ts`、`run/orchestrator.ts`、`bridge/sdk-qoder.ts` | ✅ | `core/mount.test.ts`（清理幂等/备份/conflict/withMcp 过滤）、`test/regressions/20261212-mount-cleanup-idempotent.test.ts`、`core/argv.test.ts`（skills 只读根闸门） |
| G5 | **传输：Codex=app-server，Qoder=sdk-qoder；每端一条路** | TECHNICAL-DESIGN §3.2.1 | PLAN-DROP-EXEC | `bridge/{transport,sdk-qoder,app-server}.ts` | ✅ exec/sdk-codex 与降级路径删除；CLI/子命令/登录预检硬失败 | `bridge/transport.test.ts` 三种预检与 Qoder 失败；`bridge/app-server.test.ts` 默认派发、握手失败与池化 |
| G6 | **通信三路径**：agent→Pi（pi_message 队列）、Pi→agent（live-sessions.sendMessage：跑着实时投 / 收工入队）、agent→agent（discovery 同一 relay） | TECHNICAL-DESIGN §3.3 | PLAN-STEER-EFFECT | `bridge/message-relay.ts`、`bridge/live-sessions.ts`、`run/orchestrator/boundary-step.ts` | ✅ 已接线（此前 relay 只有测试在用）；同一 msg.id 幂等 | `test/regressions/20261213-message-relay-wiring.test.ts` |
| G7 | **插话可观测**：`steerEffect{total,applied,noVisibleEffect,unknown}` 写入回执 | PLAN-STEER-EFFECT | — | `core/steer-effect.ts`、`bridge/bridge-events.ts`、`store/receipt.ts` | ✅ 无基线→unknown，绝不计入 applied | `core/steer-effect.test.ts`、S1 场景 |
| G8 | **场景推演 S1–S7 可跑** | DESIGN-AGENT-FULL-ACCESS §5 | — | `test/regressions/20261213-scenarios-s1-s7.test.ts` | ✅ 7/7 绿（换气 5.1s、并行 149ms，其余 <100ms） | 同左 |
| G5.1 | **app-server 会话内复用**：三元键、空闲关闭、故障重连、会话退出清理 | TECHNICAL-DESIGN §3.2.1 | M3.9 | `bridge/app-server-pool.ts`、`run/orchestrator/sdk-attempt.ts`、`ui/events.ts` | 🔨 普通派发已接入，共享租约仍等待子进程退出 | `bridge/app-server-pool.test.ts` 五项真实子进程用例 |
| G5.2 | **实际传输回执**：只记两条保留传输与池化连接证据 | SPEC-001 | PLAN-DROP-EXEC | `run/orchestrator/sdk-attempt.ts`、`bridge/app-server-pool.ts`、`store/receipt.ts` | ✅ 不再写 transportFallback；预检失败为 skipped，握手/事件流失败保留 app-server | `run/orchestrator/sdk-attempt.test.ts` 预检硬失败；`bridge/app-server.test.ts` 冷暖池化与失败不换通道 |
| G6 | **登录必经**：注册 provider 引导登录，拒绝才降级并留痕 | SPEC-013 | M2.19 | `core/providers.ts`、`ui/setup.ts` | ✅ `/agent setup` 四种用法；不读 auth 内容、不存 token | `providers.test.ts`、`setup.test.ts` 3/3；smoke 15 命令 |
| G7 | 回执/报告要**可机器判读**：结构化 schema + 稳定字段 | SPEC-001/010 | M2.13b/M2.13c | `ui/report.ts`（v2）、`core/report-repair.ts` | ✅ | `report.schema-v2.test.ts`、`report-repair.test.ts` |
| G8 | **跨 agent 只传结论 + 证据指针** | SPEC-016 | M2.21 | `core/handoff.ts`、`delegate.handoff` | ✅ | `core/handoff.test.ts`；实测 verified 无证据被拒、超 2000 token 被拒、不传时 brief 字节不变 |
| G9 | 文档**人能读**（Mermaid 内嵌）+ AI 能读（可检索） | — | M4.2/M4.3 | `docs/TECHNICAL-DESIGN.md`（19 图）、`docs/PRODUCTION-CASES.md` | ✅ | mmdc 全量渲染通过 |

| 安装自检 | 普通安装照常验证扩展注册，开发安装额外检查类型和构建 | 派单 brief §1 | — | `scripts/smoke.sh` | ✅ 普通安装路径已验证 | `bash scripts/smoke.sh` 输出 `ok: 2 tools + 3 commands` |

| 命令命名空间 | **三个顶层入口**，子命令保持原有处理逻辑 | SPEC-001 | PLAN 命令命名空间 | `ui/command-router.ts`、`ui/commands.ts` | ✅ 已接线 | `command-router.test.ts`、`setup.test.ts`、`metrics.test.ts` |

| G10 | **架构边界**：依赖单向、装配根独立、可扩展 | — | R1/R2 | `app/state.ts`、`core/report-result.ts`、`store/reconcile-runs.ts`、`run/detach-job.ts` | ✅ 2026-12-10 重跑 `ARCH-MAP`：**128 文件 / 0 反向依赖 / 0 目录环**（拆掉 `core→{store,run}`、`store→run`、`run→ui` 四条） | `node scripts/arch-map.mjs` 输出；`store/reconcile-runs.test.ts`、`job-snapshots.test.ts` 仍全绿 |

## B. 每轮都要回答的三个问题

1. **这一轮改动让哪一行从 🔨 变 ✅？** 若没有，为什么要做？
2. **有没有新增"文档承诺但代码没有"的条目？** 有 → 立即在 B 节登记，不允许潜伏。
3. **有没有为了赶进度削弱验证？**（删断言、跳过 baseline、把失败塞进 knownFlaky）有 → 回滚。

## C. 已知偏离（需裁决）

| # | 现象 | 判断 | 处理 |
|---|---|---|---|
| D1 | TECHNICAL-DESIGN §8.5 曾写"缓存键含 mtime"但实现还每次跑 `--version` | **代码没跟上文档** | 已修（M2.2 缓存命中零子进程） |
| D2 | 文档写"能力未知则拒绝启动"，实现按"依赖才拒绝" | **文档过粗** | 已改 SPEC-004 为分情况 |
| D3 | `bridge/event-log.ts` 曾被判"不存在" | **审查脚本误报** | 已更正，勿再当缺失 |
| D4 | v1 报告兼容（`acceptLegacy`）与"新能力不背包袱"冲突 | **方向反复** | 已裁决：严格 v2，无兼容层；迁的是测试不是契约 |
| D5 | DESIGN-AGENT-FULL-ACCESS §4 写 full→`yolo`，任务书裁定不许用 yolo/dontAsk（daemon 只认 default\|acceptEdits\|auto\|bypassPermissions） | **方案文档落后于任务书** | 代码按任务书：`bypassPermissions` + `allowDangerouslySkipPermissions: true`；方案 §4 待 Pi 同步 |

## D. 维护节奏

- 每批实现完成 → 更新本表状态 + `docs/DEVLOG.md` 一条记录
- 每轮 review → 优先挑"表里写 ✅ 但代码没有"的条目
- 目标本身变了 → 先改 A 表，再改 SPEC，最后改代码（顺序不许反）

## P1/P2/P3 + allow-all：qoder SDK 路径跑命令（2026-12-12）

| 目标 | SPEC | PLAN | 代码与验证证据 |
|---|---|---|---|
| daemon env 继承 PATH/HOME/LANG；复用键含 env 指纹（E1 分支） | DESIGN-AGENT-FULL-ACCESS P1 | — | `bridge/sdk-qoder.ts` `daemonEnv()`/`envFingerprint()`。证据：`sdk-qoder.test.ts` 三条（铺设顺序、改 PATH 必换 daemon、还原后复用旧槽）。🔨 四道闸未运行（本会话无审批面） |
| 写档恒挂 `canUseTool`；审批请求固定 allow 且逐条留痕，不再有审批档位或开关 | DESIGN-AGENT-FULL-ACCESS P2 | — | `bridge/sdk-qoder.ts` `toolVerdict()` 与 `bridge/app-server.ts` 审批分支统一写 `no-permission-control`；`core/approval-policy.ts` 只保留收集器与能力位。证据：`approval-wiring.test.ts`、`approval-policy.test.ts`、`app-server.test.ts`。 |
| full 档 = `bypassPermissions` + `--dangerously-skip-permissions`（不用 yolo/dontAsk） | DESIGN-AGENT-FULL-ACCESS P3 | — | `bridge/sdk-qoder.ts` `buildQoderQueryOptions()`。证据：`approval-wiring.test.ts` full 档用例。🔨 同上 |

## S1–S7 场景契约（2026-12-13）

| 目标 | SPEC | PLAN | 代码与验证证据 |
|---|---|---|---|
| 自验回执、同 thread 换气、idle/no-progress、无 threadId、并行隔离、CLI 修复提示、旧传输拒绝 | DESIGN-AGENT-FULL-ACCESS §5 | — | `test/regressions/20261213-scenarios-s1-s7.test.ts` 七条独立用例；`test/helpers/app-server-fixture.ts` 提供协议探针。🔨 本 worktree 缺 `node_modules`/`tsc`，quick-check 三项未启动，verify-by-name 无用例汇总，待合并环境实际执行。 |

## M2.10 / M2.11 派发追踪

| 目标 | SPEC | PLAN | 代码与验证证据 |
|---|---|---|---|
| 额外根与权限审计 | SPEC-007 | PLAN-DROP-EXEC | `permissions.roots` 只用于 brief 与工作区审计，不再生成 exec 的 extraWriteRoots。`core/permissions.test.ts` 覆盖配置和守卫；跨根报告的校验契约待对齐。 |
| 实际接管等级与原生去重 | SPEC-009 | M2.11 | `core/mount.ts` 的 `resolveCodexLaunchHome`：configDir 有 `auth.json`（登录态）才直通 CODEX_HOME，否则退回默认 home（2026-12-12 起，替代已退役的 `resolveMountedCodexHome`）。`core/control.test.ts` 覆盖 L1/L2，`run/orchestrator/sdk-attempt.test.ts` 覆盖回执字段。原生清单枚举与 brief 去重待接入。 |

## qoder 登录引导（2026-12-09）

| 目标 | SPEC | PLAN | 代码与验证证据 |
|---|---|---|---|
| 登录引导可照抄、多账户可隔离 | SPEC-011 | — | `core/providers.ts` 的 `loginHint`/`describeAuth` + `qoderAuth`，`ui/setup.ts` 按 `defaults.<agent>` 解析 profile 并合并 `profile.env`。证据：`core/providers.test.ts` 新用例、README 公司机段落、`verify-by-name` 与 stash 基线失败集合一致。 |

| 目标 | SPEC | PLAN | 代码与验证证据 |
|---|---|---|---|
| 登录引导一步完成（弹框粘贴 PAT） | SPEC-011 | — | `ui/setup.ts` 的 `promptPat`/`persistPat`/`parseArgs`，`core/providers.ts` 的 `loginHint`。证据：`ui/setup.test.ts` 新增弹框用例（落盘/掩码/取消不写盘），`verify-by-name` 与基线一致。 |
| qoder 上下文窗口可设置并落到两条传输 | SPEC-011 | — | `core/qoder-settings.ts`（读账户声明值）、`core/argv.ts`、`bridge/sdk-qoder.ts`、`run/orchestrator.ts`、`ui/model-flow.ts` 第 4 步。证据：`qoder-settings.test.ts` 3 例 + `dispatch-model-chain` 的 `--context-window` 断言 + 真机日志对照（`context_window=1000000` vs `none`）。 |
| 派发边界的模型/档位校验 | SPEC-011 | — | `core/model-guard.ts` + `ui/tools.ts:modelEffortGuard`（用 CLI 清单，`force` 可跳）。证据：`model-guard.test.ts` 四例。 |
| 模型/档位以厂商 CLI 为准，本项目只保存 | SPEC-011 | — | `core/model-catalog.ts`（探针 + 缓存 + 放行语义）、`core/providers.ts`（qoder 快照 / codex 模型表）、`ui/model-flow.ts`（探测为空只给手动输入）。证据：`model-catalog.test.ts` 5 例、`dispatch-model-chain.test.ts` 5 例（四传输）、真机 probe 8 档 + `system/init` 回显模型。 |
| 分步交互可回退 + codex 模型候选 | SPEC-011 | — | `ui/step-nav.ts`（上一步约定）、`ui/model-flow.ts`（步进循环）、`core/providers.ts`（models_cache.json + effortsFor）。证据：18 例单测 + 真机探针（codex 12 个模型 / qoder 16 个）。 |
| 配置入口收成一个菜单 | SPEC-003 | — | `ui/setup-menu.ts`（菜单本体）+ `ui/account-config.ts`（共享零件），`/agent setup` 无参数触发。证据：`ui/setup-menu.test.ts` 五例 + jiti 真实加载。 |
| 模型/强度可视化选择 | SPEC-011 | — | `ui/model-flow.ts` 的 `runModelFlow`，接入 `/agent model`。证据：`ui/model-flow.test.ts` 三例（提问序列/取消不写盘/不设清字段），真实配置列出 CLI 全部模型。 |
| 账户身份可见（谁是谁） | SPEC-011 | — | `core/account.ts` 的 `readAccountIdentity`/`identityText`，接入 `/agent profile list`、`/agent setup` 选择框与回执。证据：`core/account.test.ts` 两例 + 真实机 `/agent setup --check` 输出带 `账户=qoder-fe 胡志武`。 |
| 多账户逐账户配置（不改默认） | SPEC-011 | — | `ui/setup.ts` 的 `--profile` 解析与 `createProbe(config, override)`。证据：`ui/setup.test.ts`「指定第二个账户只写它」「账户名拼错拒绝写入」。 |

## 真机协作验证（2026-12-09）

| 目标 | 证据 |
|---|---|
| delegate → qoder 真实链路可用 | 运行 `mxfnr4rz-…` 状态 completed / 19.1s，回执 `DELEGATE-OK`；事件流 `system/init` 回显 `model=DeepSeek-V4-Pro`。|

| 并行派发不再压垮机器 | — | — | `core/memory-guard.ts`（内存闸门）、`core/reap-daemons.ts` + `/agent cleanup`（孤儿 daemon）。证据：两组单测 + 真机回收后 MemAvailable 6.4→11.7GB。 |
| 提示词随包装配（开箱即用） | — | — | `ui/prompts.ts`（section）、`ui/delegate-schema.ts`（guidelines 点名 delegate）、`ui/job-tool.ts`（promptSnippet）、`skills/multi-agent/SKILL.md` + `package.json` 的 `pi.skills`。证据：`check-comments`/`check-readme` 通过，`verify-by-name` 失败集合与基线同名。 |

## 多 agent 讨论（SPEC-DISCUSS，2026-12-10）

| 目标 | SPEC | 代码位置 | 状态 | 验证证据 |
|---|---|---|---|---|
| 纯逻辑层：收敛、停轮、立场与裁决校验、规则聚合、参与者校验 | SPEC-DISCUSS §5/§9 | `core/discussion.ts` | ✅ | `core/discussion.test.ts` |
| 编排 + 持久化 + 恢复：按轮并行、逐条落盘、幂等键、杀进程后不重跑、单方失败不阻塞、对账 | SPEC-DISCUSS §4/§4.1/§6 | `run/discussion.ts`、`store/discussion-files.ts` | 🔨 用例全绿；真实派发（假 CLI 跑通 2 轮）未做端到端验证 | `run/discussion.test.ts`（T3/T3b/T7/T21/T22 与对账）、`store/discussion-files.test.ts`（T6/T6b、原子写） |
| 裁决入口（默认关）：`discuss` 默认后台启动、完成唤醒，`discuss_decide` 落盘，超时由规则聚合接管 | SPEC-DISCUSS §5.0/§10/§11 | `ui/discuss-decide.ts`、`run/discussion-job.ts`、`ui/tools.ts`、`core/schema/config.schema.json` | 🔨 代码与用例已补；本轮验证命令被权限层拒绝 | `run/discussion-job.test.ts`（立即返回与唤醒）；`ui/discuss-decide.test.ts`（默认关、模型两两不同、拒绝回显）；`run/discussion.test.ts` T15 与时限计时器 |
| 待裁决落成 Question（`kind:"decision"` + `options`，可点选也可自由描述，`decidedBy:"user"`） | SPEC-DISCUSS §4.1/§10.1（T23/T24） | — | ⏳ 未实现：待裁决只落 `manifest.state`，不在 `?N 待答` 列表里 | — |
| 讨论面板与 `/codex discuss` | SPEC-DISCUSS §10（T10/T11） | `ui/discuss-view.ts`、`ui/commands.ts` | 🔨 逐轮只读视图与命令已实现；本轮验证命令被权限层拒绝 | `ui/discuss-view.test.ts`（立场/原文/路径、无讨论、latest 选择） |

## 编排真相层（B0–B2b，2026-12-12）

| 目标 | SPEC / 设计 | 代码 | 验证证据 |
|---|---|---|---|
| 单一可信源：派发生命周期进 append-only 日志 | `docs/PROPOSAL.md` §3/§5.6 | `orchestration/journal.ts`（entry + fold）、`port.ts`（record/write/read） | `journal.test.ts` 12 条、`port.test.ts` 17 条 |
| 恢复只认日志；丢写不得被当成"没派过" | §5.14 | `port.ts:recover`（journal ∪ 投影 + journal-missing + terminal-on-disk） | `port.test.ts` 三条（双源同框 / 缺席者 / 回执交叉查） |
| 终态双写且失败可见 | SPEC-001 + §7.1 B1b | `orchestration/mirror.ts`、`run/orchestrator/finalize.ts` | 单元 4 条 + 接线 2 条（含真端口端到端） |
| 对账（call ↔ result） | §8.1 | `orchestration/reconcile-scan.ts` | 一致性 / 不一致 / 日志损坏 / 基线前不误报 |
| 保留期 7 天 | P2 | `orchestration/retention.ts`、`paths.ts` | `retention.test.ts` 4 条 |
| 默认关时零影响 | 产品规矩 | `app/state.ts`（只读开关）、`extensions/pi-multi-agent.ts`（惰性 import） | `wiring.test.ts` 2 条 + 真机 `/codex orchestration` |

**已知偏离**：B1 只抄终态（intent 在 B2b 补上）。B3 剩 `meta.json`（卡在「日志默认开」）、B4 剩 `homeMount`/会话指针；另新增一条用户裁决：**审批改声明式**（不做命令分类器），见 `DESIGN-AGENT-FULL-ACCESS.md` §10。

## 编排真相层：批次完成度快照（2026-12-12 16:2x）

对照 `docs/PROPOSAL.md` §7 的五批。**只列事实，不列计划**。

| 批次 | 计划内容 | 现状 | 证据 / 缺口 |
|---|---|---|---|
| **B0** 接原语 | port + `open(paused)→inspectLive→recover→resume` 顺序 | ✅ 完成 | `orchestration/port.ts`、`port.test.ts`（含真 SIGKILL 用例） |
| **B0.5/B0.6** 接线与自愈 | 开关、惰性 import、`/codex orchestration`、reload/切会话安全 | ✅ 完成（含评审返工 F1-F7 + 锁接管 + 进程内单例） | `enable.ts`、`paths.ts`、`wiring.test.ts`、I-059 |
| **B1** 派发双写 + 保留期 | intent/settled 双写、对账门、`PI_RETENTION` | ✅ 完成（实现改为 entry 日志层，非 ExternalDispatch task） | `journal.ts`、`mirror.ts`、`reconcile-scan.ts`、`retention.ts` |
| **B2** 通信改 Submission | steer / ask / answer 全走 Inbox，`requestId` 去重 | 🟡 **提问写端已日志化**：asked/answered/cancelled/notified 事实、批量原子写、锁内 claim、缓存 hydration 与异步结算均已接线，questions.json 及三件过渡件删除 | **已核（2026-12-13）**：`requestId` 去重已在 `bridge/message-relay.ts:41`；`dropped` 已随 `receipt.steering` 落盘（`store/receipt.ts:67,239`）。
**未做**：steer 全量改走 Submission/Inbox（侦察结论：官方 `submit().wait()` 会启动 Pi 内部 generation，不能直接接外部会话；两个讨论参与方独立选「现状收口」，未形成正式裁决）。六条契约用例在 `test/regressions/20261213-question-write-async.test.ts`；本隔离环境缺 node_modules，完整闸门待补跑 |
| **B2a/B2b** 恢复改日志 | 恢复只认日志 + intent 打点 | ✅ 完成 | `port.recover`（journal ∪ 投影、journal-missing、terminal-on-disk）、端到端用例 |
| **B3** 派生替换 | 回执/看板/footer/成本改 fold；删 meta/result/heartbeat/checkpoint/attempts/questions | 🟡 **派发类已收口**：`result.json` 完全退役（停写 + 读端并入 meta + 存量删 + 回填模块移除）、`checkpoint.json` 整模块退役、`attempts.json` 退役（是 bridge-events 的副本）、`attempt.json` 与 `heartbeat.json` 判明是**运行时状态不删**（删 heartbeat 会让崩掉的 run 永远补不上回执） | **剩**：`meta.json`（16 个读端，卡在「日志默认开」这个产品决策）、`questions.json`（卡在 B2 写端）、看板/成本改 fold、G13/G14/G15 |
| **B4** 放开自由度 | 去硬 schema 门槛、审批双向、一 run 多轮、会话只存指针、G16、§6.9 停注入 | 🟡 **三件已落地**：①审批权限控制与开关已删除，三传输收到请求固定 allow + `no-permission-control` 留痕，回执恒写 `effectiveApprovalPolicy="allow-all"`；②`mount` 停注入（改 `--add-dir` 只读根 + `--with-mcp` opt-in + 幂等清理与备份）；③`multiTurn`（`PI_AGENT_MAX_TURNS`，默认 1；报告判停 + turn-limit + thread lease + app-server 非终态保留 writer） | **剩**：`homeMount`、会话只存指针（单向门）、去硬 schema 门槛。证据：`approval-policy.test.ts`、`approval-wiring.test.ts`、`app-server.test.ts` 固定放行契约；`test/regressions/20261213-multiturn-contract.test.ts` 六条、`run/thread-lease.test.ts` 两条。需要人拍板时只接 agent 的 blocked/提问通道 |
| **B3** 派生替换 | 回执/看板/footer/成本改 fold；删 meta/result/heartbeat/checkpoint/attempts/questions | 🟢 **meta.json 已退役**（C1 读端归零 → C2 删掉 19 处写端与 `store/run-meta.ts`；`attempt.json` 成为唯一身份载体，`heartbeat.json` 是运行时状态不删）；`questions.json`/`result.json`/`checkpoint.json`/`attempts.json` 已退役；看板/成本已改 fold | **剩**：G13/G14/G15 的收尾项 |
| **B4** 放开自由度 | 去硬 schema 门槛、审批双向、一 run 多轮、会话只存指针、G16、§6.9 停注入 | 🟡 **三件已落地**：①`approvalPolicy`（off/allowlist/ask-human/**allow-all**）+ 三传输接线 + 回执留痕；②`mount` 停注入（改 `--add-dir` 只读根 + `--with-mcp` opt-in + 幂等清理与备份）；③`multiTurn`（`PI_AGENT_MAX_TURNS`，默认 1；报告判停 + turn-limit + thread lease + app-server 非终态保留 writer） | **剩**：`homeMount`、会话只存指针（单向门）、去硬 schema 门槛。证据：`test/regressions/20261213-multiturn-contract.test.ts` 六条、`run/thread-lease.test.ts` 两条。审批按用户裁决为声明式（不做分类器、只接「咨询 Pi」） |

**更新（B2 写端异步化）**：`recordQuestions` 在单锁单 commit 内取消旧题并新增；`claimQuestionAnswer`
在锁内判 open 后追加 answered。`questions.ts` 从 540 行减到约 410 行，文件 IO 改为实例 Map + ready()，
finish/consume/askDecision/markAnswered/recover 全部 async，runner 与编排层均 await。新增 notified 事实，
通知提交成功才更新 notifiedAt。`question-hydrate/reconcile/snapshot`、自动回填、命令分支与 mirrorQuestion 已删。
六条契约用例覆盖答复恢复、竞争消费、崩溃后已答、端口失败、启动空窗、finish 原子性；存量 questions.json
不读取、不回填、不生成。当前隔离 worktree 缺 node_modules，quick-check 仅能运行注释与 README 守门，
verify-by-name/smoke 的结果见本轮 DEVLOG，不能把未运行写成通过。

**未做**：steer/ask/answer 全面改走 Submission/Inbox、`requestId` 去重、`dropped` 进回执。

**一句话结论**：提问的“日志即真相”读写闭环已成立，questions.json 已删出契约；
Submission/Inbox 全面迁移经评估不采纳（见上）；meta.json 退役**已完成**（C1 读端归零 `a535b96`、C2 删写端 `48d0108` 之后本轮）。

## 消息 relay 生产接线（2026-12-13）

| 目标 | SPEC / 设计 | 代码 | 验证证据 |
|---|---|---|---|
| agent → Pi 消息可见 | ARCHITECTURE-V4 §2.2、§3.7 | `bridge/report-mcp.ts` 的 `pi_message` → `messages/`；`ui/messages-view.ts` → `/codex messages` | `report-mcp.test.ts` 真 MCP 子进程；relay wiring 回归的时间线条目 |
| Pi → 运行中 / 已收工 agent | ARCHITECTURE-V4 §3.7 | `ui/steer-tool.ts`、`ui/steer-command.ts` → `LiveSessions.sendMessage` → `createSteerRelay`；resume 由 `boundary-step.ts` 注入 | relay wiring 回归的 applied、queue-only、resume 一次与同 id 去重 |
| 上游 discovery → 运行中下游 | ARCHITECTURE-V4 §4.1 | `LiveSessions.open` 监听 `messages/`，按 lead 白板或 DAG task id 路由到目标队列并 steer | relay wiring 回归「运行中的下游收到上游 discovery，且重复 relay 不重复注入」 |

持久化仍只有消息 JSON 与既有 `.sent` 标记；app-server 和 sdk-qoder 在 `LiveSessions` 之下共用同一投递实现。

## 观察面 I-088（2026-12-14）

| 目标 | 契约 | 方案 | 实现 | 验证 |
|---|---|---|---|---|
| 限制日志读取量 | 保留完整 UTF-8 行，字节计量 | PLAN-I088 W1 | core/tail-read.ts、ui/run-card.ts | 5 MiB 夹具实读 98,305 字节 |
| 统一截断 | 三视图保留各自事件与宽度 | PLAN-I088 W2 | ui/run-card.ts、ui/board.ts、ui/follow-view.ts | 同一混合流，恒等截断产生 3 个预期失败 |
| 减少头文件读取 | 回执出现及等长替换独立失效 | PLAN-I088 W3 | ui/run-card.ts | 200 帧读 2 次，四个目标测试文件共 54 通过 |
| 移除合并的反向运行时依赖 | V4 五项控制操作及共享合并实现 | PLAN-I088 W4 必填注入 | run/control-service.ts、三个 UI 构造点 | 架构图无 run → ui 运行时边，目标测试 17 通过 |
