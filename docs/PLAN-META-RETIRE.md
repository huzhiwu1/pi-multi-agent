# PLAN：退役 `meta.json`（真相层收口最后一步）

> 目标：**删掉 `meta.json`**，不留"改名换姓"的派生文件。判据是 `grep` 为零 + 视图对账不变。

## 0 现状（核实过，不是记忆）

| 位置 | 用途 | 处理 |
|---|---|---|
| `store/job-query.ts` / `metrics.ts` / `receipt.ts` | 列 job / 成本 / turns+steering | ✅ 上一批已改为读日志 |
| `store/recent-runs.ts:40,77` | `/codex runs` 与「记忆」列的 run 摘要（startedAt/name/status） | **改为读日志** |
| `store/runs.ts:256` | 清理时保护"还在跑"的 run（读 status/leaseId） | **改为读日志相位 + 在场标记** |
| `store/run-meta.ts` 的 `writeRunningMeta`/`writeSettledMeta`/`updateMeta` | 唯一写者（还带 read-modify-write） | **删除**，状态落 `attempt.json` |
| `core/run-identity.ts` | 身份/fencing | ✅ 已读 `attempt.json`，与 meta 无关 |

## 1 方案（为什么这样切）

1. **运行期状态 → `attempt.json`**：它已经是"单写者 + 有身份"的运行时事实文件（fencing 已在用）。
   `updateMeta` 的 patch（status/continuations/endReason/detailLastActivityAt）并入它，
   避免再造一个 `state.json`（那只是把 meta 改个名字，违背"派生要么删要么标注可重建"）。
2. **终态事实 → 日志 settled**：上一批已补齐字段（status/agent/name/task/model/duration/turns/steering/
   receiptRef/threadId/jobId/cwd/startedAt/worktree/structured/patch/verify/planOnly）。
3. **清理保护 → 日志相位 + 在场标记**：`phase === "launched"` 或存在在场标记即视为活着的 run。
   （原用 `meta.leaseId`，而共享租约已不再启用，继续读它等于读一个恒空字段。）
4. **删写**：`writeRunningMeta` / `writeSettledMeta` / `updateMeta` / `recordSkippedReceipt` 里的 meta 写全部删除；
   `meta.json` 不再产生。

## 2 验收（缺一不可）

1. `grep -rn 'meta\.json' extensions/ --include=*.ts | grep -v test` 输出**为空**
2. 对账：同一批 run，"有 meta（旧代码前）"与"删掉 meta 后"的派生值逐项相同
   （`recent-runs` 列表、`/codex runs`、`metrics`、`receipt`、prune 保留集）
3. `quick-check` → `verify-by-name`（0 新增失败）→ `smoke.sh` 全绿
4. 反向断言：**活着的 run 不能被清理误删**（相位 launched 或在场标记存在时保留）

## 2.1 我方评审补的三条硬约束（自己核代码得出）

| # | 约束 | 依据 |
|---|---|---|
| 1 | **判活改读 `attempt.json`** | `store/runs.ts:42,49,51` 用 `meta.status` 推作业状态、`:153` 用 `meta.ownerPid` 判陈旧。删 meta 后必须改读 `attempt.json`（已有 ownerPid/attemptId/startedAt/status）。**"判断不到"不许退化成"当作已完成"** |
| 2 | **`attempt.json` 只允许一个写者模块** | 它现在由 `core/run-identity.ts` 写（fencing），而 `updateMeta` 的调用点有 4+ 个（mcp-trace / finalize / recovery / retry-phase）。两边各自 read-modify-write 必然互相覆盖——这正是当初 attempt.json 从 meta 独立出来的原因。合并写入必须收进同一模块 |
| 3 | **prune 的活 run 保护用三重 OR** | `attempt.json.status==="running"` 或 存在场标记 或 日志相位 launched。删目录不可逆，三者任一缺失（老目录、重启瞬间、标记未落盘）都不该导致误删 |

## 2.2 真实清单（grep 实测，比原估的多）

原估"剩 3 处读端"，实测是 **10 个模块**。逐处列出，谁接手都别再自己 grep：

| 模块:行 | 读什么字段 | 替代来源 | 状态 |
|---|---|---|---|
| `store/recent-runs.ts:40,77` | name/status/startedAt/profile | 日志 settled | ✅ 已改（`959cfb6`） |
| `store/job-query.ts` / `metrics.ts` / `receipt.ts(turns/steering)` | 见各自注释 | 日志 settled | ✅ 上一批 |
| `ui/follow-view.ts:271` | status（判断是否终态、停定时器） | 日志 settled 或 `attempt.json.status` | ⏳ |
| `ui/commands.ts:254,270` | agent/status/durationMs/verify/error/configDir/threadId | 日志 settled（configDir/threadId 需补进 settled） | ⏳ |
| `ui/commands.ts:376` | 同上（历史 run 列表） | 同上 | ⏳ |
| `ui/questions.ts:89,90,238,354` | status/threadId/**questionRevision** | 日志 + 提问账本自身 | ⏳ **有语义依赖** |
| `store/runs.ts:151,256,269` | status/ownerPid（判活 + prune 保护） | `attempt.json` + 日志相位 + 在场标记 | ⏳ |
| `core/resume-run.ts`（3 处） | threadId/cwd 等恢复字段 | `attempt.json` | ⏳ |
| `ui/merge-action.ts`（2 处） | patch/verify/worktree 等 | 日志 settled | ⏳ |
| `store/run-meta.ts` | 写端 + RMW | 删除（并入 `attempt.json` 单写者） | ⏳ 最后一步 |
| `orchestration/b3-audit.ts:36` | `DERIVED_FILES = ["meta.json"]` | 清空该常量 | ⏳ 最后一步 |

### 两个真实的语义阻塞（必须先解决，否则只能"看起来 migrated"）

1. **`questionRevision`**：`ui/questions.ts` 用它判断"这条提问是否已被新提问取代"。
   日志与 `attempt.json` 目前都没有这个字段 → 要么补进 settled，要么改成由提问账本自身维护。
2. **`configDir` / `threadId` 在 `commands.ts` 的用途**：`/codex log` 要指向 qoder 原生会话文件。
   `threadId` 日志里有，`configDir` 没有 → 需补，或由 profile 反查。

## 3 不做什么

- 不引入 `state.json` / `run.json` 之类的新派生文件（只是把 meta 改名）
- 不动 `attempt.json` 的身份字段语义（fencing 依赖它）
- 不为兼容旧目录写迁移代码（旧 run 目录读不到就等于没有；`/codex runs` 会少几条历史）
