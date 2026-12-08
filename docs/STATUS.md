# STATUS（压缩后从这里恢复上下文）

最后更新：2026-12-08

## 当前阶段

**M1 脚手架已跑通，进入 M1.7（install.sh）与 M1.9（配置 schema）。**
本轮产出以文档为先：先把计划、SDD 规范、四份 SPEC 落盘，再写代码。

## 已完成（可验证）

| 内容 | 位置 | 验证 |
|---|---|---|
| 代码迁移：core/bridge/run/store/ui 全量搬入 | `extensions/multi-agent/**` | `pnpm run typecheck` 通过 |
| 薄入口 + status-bar 依赖 | `extensions/pi-multi-agent.ts`、`extensions/status-bar.ts` | 同上 |
| 新仓工程骨架（package/tsconfig×3/eslint/prettier/LICENSE/测试脚本） | 根目录 | `pnpm run test` = 0 新增失败（verify-by-name） |
| 实施计划（M1–M4 + 状态账本） | `docs/PLAN.md` | — |
| SDD 开发规范（含**压缩协议**） | `docs/SDD.md` | — |
| SPEC-001 调用契约（调用↔回执） | `docs/specs/SPEC-001-*` | — |
| SPEC-002 会话/steering/热改策略 | `docs/specs/SPEC-002-*` | — |
| SPEC-003 角色/prompt/skills/MCP 注入（**已采纳**：五层编译器 + 单调收紧 + 索引优先 + MCP 默认拒绝） | `docs/specs/SPEC-003-*` | 一手取证表 + 未确证项已标 |
| SPEC-004 能力探测与预检 | `docs/specs/SPEC-004-*` | — |
| SPEC-005 持久化与记忆（Pi 会话 JSONL + ledger 双写） | `docs/specs/SPEC-005-*` | API 取证：`pi.appendEntry` / `sessionManager.getEntries` / `sendMessage(deliverAs:steer)` |
| SPEC-006 落盘与上下文分界（六类信息 + 预算 + 反模式） | `docs/specs/SPEC-006-*` | ADR-010 |
| SPEC-007 权限模型（仓库内自由 + 逃逸/受保护两点硬拦 + 白名单只审计） | `docs/specs/SPEC-007-*` | 与现有 `run/sandbox-guard.ts` 对齐；ADR-014 |
| SPEC-008 worktree 隔离与合并三门（verify/protected/drift） | `docs/specs/SPEC-008-*` | 现有 3way 合并 + worktree，缺三门与清理策略；ADR-015 |
| SPEC-010 统一 provider + 归一化事件流 + footer 投影（事件驱动状态机，resume 只读持久化状态） | `docs/specs/SPEC-010-*` | ADR-018；footer 用 `ctx.ui.setStatus` |
| SPEC-009 接管等级 + **skill 走原生打包**（不注入 prompt） | `docs/specs/SPEC-009-*` | 实测：codex 插件内含 `skills/<name>/SKILL.md`（与 Pi 格式一致）→ 本地 marketplace + 软链；`CODEX_HOME` + `auth.json` 软链可用；隔离 AGENTS.md 生效（PONG-42）。qoder=L3，codex=L3（除 base prompt）；ADR-016 |
| SPEC-007 权限改为**默认给满** + `allowProtected` 单路径放行（`.env` 场景） | `docs/specs/SPEC-007-*` | 默认 workspace + audit；`.git`/凭据不可放行；ADR-017 |
| SPEC-006 增加**主 agent 自身 token 预算**（回执 ≤250 token、记忆块条件注入） | `docs/specs/SPEC-006-*` | 长报告不再进主会话上下文 |
| 缺口评审并入计划：14 条场景缺口 / 6 条永久不做 / 10 篇文档缺口 | `docs/PLAN.md` §1、M5 | — |
| brief byte-for-byte 基线快照（ADR-013 前置） | `extensions/multi-agent/ui/brief.baseline.test.ts` | verify-by-name 0 新增失败 |
| **回执落盘**：每次 attempt 终态写 `receipt.json`（失败/阻塞/取消都有回执） | `store/receipt.ts` + `run/orchestrator/finalize.ts` | 6 条用例：状态映射/无产物声明/命令必带结局/原子写 |
| **传输选型取证**：`codex app-server generate-json-schema` 导出 331 schema，确认存在 `turn/start`、`turn/steer`、`turn/interrupt`、`thread/injectItems` | `docs/specs/SPEC-012-*` | 方法名与参数从 schema definitions 提取 |
| **steering 机制落地（纯函数层）**：`createSteeringQueue` / `compileTurnPrompt` / `needsAnotherTurn`，5 条用例（未送达不重复、结束后 dropped、固定头字节稳定） | `run/session.ts` | verify-by-name 0 新增失败 |
| **账户×模型解耦**（单账户多模型 / 多账户） | `core/agents-config.ts`、`core/types.ts`、`docs/specs/SPEC-011-*` | `model-catalog.test.ts` 6 条用例全过；`maxParallel` 接入待 M3.1 |
| 修正 `pi-plan-cost` 中「resume 不带 -C/-s」过期断言 | 旧仓 `802af16` | — |

## 进行中

- **M2.18a/b 已完成**：适配器（35f1afb）+ 接线（5181dee）。默认走 exec；`PI_MULTI_AGENT_SDK=1` 时按 SDK 传输，
  失败/不支持的场景自动回退 exec，回执写 `transport` 与 `transportFallback`
- 顺手修了 `verify-by-name` 的**假绿灯**：pnpm 报错时曾打印"0 个失败"；现在强制校验测试真的跑过
- 下一步 **M2.18c**：profile 级开关 + `/agent-transport`（现在只能靠进程 env，改一次要重启 Pi）

- `maf-design-2`：docs/TECHNICAL-DESIGN.md + 6 张图（后台 codex，任务书已核对 cwd/沙箱）

## 下一步（最多 3 条）

0. ✅ qoder SDK 已跑通（CN PAT + `startDaemon` + CN CLI 路径）：单轮 OK、**会话内 steer 已验证**（R1 → 42）；剩 interrupt 取消语义与进程收割，见 M3.10

0. 产品口径已定：**登录必经 → SDK 传输；exec 只是兜底**（拒绝登录或 SDK 验证失败时）。见 SPEC-013/014 与 TECHNICAL-DESIGN §9.x

0. **SDK 传输验证中**：`@openai/codex-sdk` 已确认可装可 import（导出 `Codex, Thread`），端到端 `runStreamed` 与 qoder daemon `error_during_execution` 仍在验；验证完回来补 TECHNICAL-DESIGN 的遗漏

1. **M2.7 prompt 编译器**（五层 + stablePrefix hash + 预算裁切）；基线快照已就位（`ui/brief.baseline.test.ts`）
2. **M2.13/M2.14 provider + 事件流 + footer**（SPEC-010）
3. **M5.8/M5.9 持久化 + 分界落地**（ledger 双写、secret 拦截）

> M5.8/M5.9（持久化 + 分界）紧随其后。

> 注：M2.2/M2.4（能力探测 + brief 预检）紧随其后，与上面三项同一批次。

## 已知问题

| 问题 | 状态 |
|---|---|
| 派发期间提交 → base-drift，并行 run 被判 failed | 规则已写进 SDD §4.5（派发前提交、运行期冻结）；两次实测事故见 ISSUES |

| 问题 | 状态 |
|---|---|
| 技术文档 §4/§5 曾写得含混（无实现状态、无状态表） | 已重写：§4 十步表+实测；§5 改为「为什么→四个词→CLI 限制→完整故事→状态机→能跑什么→三条边界」 |
| 图 AI 读不懂（SVG 无语义） | 已全部改为 Mermaid 内嵌，删除 HTML/SVG/`.mmd` 独立文件（只留正文源码，避免漂移） |

| 问题 | 状态 |
|---|---|
| `ui/questions.test.ts` 偶发失败（已在 `scripts/test-baseline.json`） | 已知不稳定，不阻塞 |
| 旧仓 `pkg/extensions/codex.ts` 仍指向旧目录 | M1.8 处理 |
| `docs/ARCHITECTURE.md` 尚未迁移到本仓 | M1.10 |
| 外部 CLI 行为未探测（codex app-server 能否即时注入） | SPEC-002/004 未决 |

## 未决问题（等研究结果或实测）

- SDK 验证结果（2026-12-08）：**codex-sdk 已端到端跑通**（类型化事件 + threadId + resumeThread）；**qoder-sdk daemon 卡在鉴权**（`auth_required`，`qodercliAuth()` 接不上 CN 本地登录态）→ 需 PAT（`https://qoder.com/account/integrations`），已写进 SPEC-013 注册流程
- 厂商 SDK 会话能力：qoder 的 prompt 可为 async iterable（可边跑边喂）；codex-sdk 是否支持 turn 级注入未确证

- ~~codex 能否支持本轮 steering~~ → **已确认**：`codex app-server` 协议有 `turn/steer`（带 `expectedTurnId`）与 `turn/interrupt`；`generate-json-schema` 实测导出 331 个 schema。落地见 SPEC-012 / M2.17 / M3.9

1. codex `-c` 可覆盖键集合 / qoder `skills` 子命令语义 → 由 SPEC-004 能力探测在本机版本实测补齐
2. codex `app-server` / `remote-control` 能否支持**本轮** steering（决定 SPEC-002 的"即时注入"分支）
3. 兼容窗口：旧 `codex.ts` 入口保留到 M3 完成，还是 M1 完成后立刻弃用
4. 审计保留期是否要按公司合规要求上调（当前提案 90 天）

## 已裁决（不再是未决）

- 中途要改白名单/放宽沙箱 → 停旧 run、建关联新 run（ADR-006）
- 审计身份来源 → 本机 `user@host` + profile + git email（ADR-007）
- 跨机共享 profile / 复制凭据 → 不做（M5.5 文档说清可迁移与不可迁移）

## 2026-12-09 · 收尾状态（可交付）

- **已公开**：github.com/huzhiwu1/pi-multi-agent（MIT）。README 面向新用户，命令表由 `scripts/check-readme.mjs` 守着。
- **10 个目标**：G1 G2 G3 G4 G6 G7 G8 G9 G10 ✅；**G5 传输**：exec ✅ / sdk ✅（codex per-run、qoder 常驻）/ **app-server ⏳ 未实现**。
- **未实现原因**：本机 ChatGPT 额度当日耗尽（4:52 重置），三次派发两次 `queue-timeout`（已修调度器永久封锁 bug）、一次额度报错；qoder 替补那次同样是 admission 超时，未真正开工。
- **明日待办**：
  1. 公司机装一遍：`curl -fsSL .../install.sh | bash` → `install.sh --check` → `scripts/smoke.sh`（应见 2 tools + 15 commands）
  2. 公司机 3 个 qoder 账户各建 profile → `PI_AGENT_FORBID_FULL=1` → `/agent-mount --apply`
  3. codex 额度恢复后重派 app-server（协议已实测，见 SPEC-012「握手已实测成功」）
  4. `/reload` 后看 footer 新行为：空闲应为空，只有 待回答/未登录/冷却 才出现
