# SPEC：run 的运行时状态与清理（`meta.json` 退役第 3 段）

> 状态：**待评审**。这一份只写语义，不写实现。评审通过后按 §7 的四步落地，每步独立绿。
> 为什么单独写：`store/runs.ts` 的判活与清理**误判不可逆**（会 `rm` 目录），
> 而它同时依赖四件事（租约判活、`meta.jobId` 分组、orphaned 回写、`meta.cwd` 限范围）。
> 换数据源等于把这四件重新定义一遍——先定语义，再动代码。

## 1 现状（逐条带行号，可核对）

| # | 语义 | 现在的实现 | 依赖的字段 |
|---|---|---|---|
| A | **判活**（这个 run 还在跑吗） | `store/runs.ts:117` `runAlive()`：hostname 不符 → unknown；`leaseId` 有租约 → 问 `leases.alive`；`pid` 活 → 活；`ownerPid` 活 → 活；否则问 `jobRunning(jobId)` | `meta.hostname/leaseId/pid/ownerPid/jobId` |
| B | **孤立回写** | `runs.ts:153-155`：`status==="running" && runAlive===false` → 改内存 + **`atomicJson` 写回 meta** | `meta.status` |
| C | **分组**（run → job） | `runs.ts:157` `if (!meta.jobId) continue`，按 `meta.jobId` 归并 | `meta.jobId` |
| D | **接管范围** | `job-record.ts:20-23`：`record.cwd ?? runs[].meta.cwd`；与 `scopeCwd` 不等则**不接管** | `meta.cwd` |
| E | **清理保护** | `runs.ts:252-258`：`sharedLeases || meta.leaseId` 且 status ∈ {running,enqueued,awaiting} → 保留 | `meta.leaseId/status` |
| F | **清理前拆 worktree** | `runs.ts:270`：`meta.worktree && meta.cwd` → `pruneWorktrees` | `meta.worktree/cwd` |

**已确认的问题（不是换文件就能解决）**：
- E 的 `sharedLeases` 恒为 false（配置未启用且租约已不再是隔离手段）、`meta.leaseId` 恒空 →
  **这道保护今天是空转的**：一个还在跑的 run 有可能被清理掉（只是窗口很窄）。
- A 的 `leaseId` 分支同样空转；`pid` 只在旧路径写。
- B 的"回写"是**行为**，不是读点：meta 退场后没有地方写，得决定"要不要写、写到哪"。

## 2 目标模型（三处真源，各管一段，不重叠）

| 真源 | 负责 | 内容 |
|---|---|---|
| `attempt.json`（`core/run-identity.ts` **单写者**） | **运行时**：这个 attempt 活着吗 | `ownerPid`/`attemptId`/`startedAt`/`status: running\|done` |
| 编排日志 `settled` 事实 | **终态与归属**：跑完了吗、属于哪个 job、在哪个 cwd | `status`/`jobId`/`cwd`/`worktree`/`threadId`/`name`/`agent`/`durationMs`/`questionRevision` |
| 在场标记 `run/presence.ts` | **跨进程**：还有别的 Pi 在写这个仓库吗 | `<agentDir>/active-writers/<repoHash>/<pid>-<runId>.json`（TTL 10 分钟，进度即心跳） |

派生文件只剩"可重建"的一类（`validation.json`/`report.md` 等），`meta.json` 退场。

## 3 判活算法（A 的替代；顺序即优先级，逐条都有反向用例）

输入：`attempt`（`attempt.json` 解析结果，可能缺失）、`journalRun`（日志里的该 run，可能缺失）、
`jobSnapshot`（作业快照，可能缺失）、`presence`（本仓库在场标记）、`host`（本机名）。

| 序 | 判据 | 结论 | 理由 |
|---|---|---|---|
| 1 | `attempt.status === "running"` 且 `attempt.ownerPid` 进程活着 | **活着** | 直接证据：本机进程还在 |
| 2 | `attempt.status === "running"` 且 `ownerPid` 进程已死 | 见 3/4 | 不能仅凭进程死就判死：子 CLI 可能活着 |
| 3 | `jobSnapshot.status === "running"` 且其 `ownerPid` 活着 | **活着** | 作业级证据（detach 的批） |
| 4 | 存在该 run 的在场标记且未过期 | **活着** | 跨进程证据（别的 Pi 写的） |
| 5 | `journalRun.phase === "settled"` | **已终结** | 终态是事实，不会再变 |
| 6 | 以上都不成立，且 `attempt.status === "done"` | **已终结** | attempt 自己的结论 |
| 7 | 其余（有 run 目录、什么都没说） | **unknown** | 关键：**unknown ≠ 死**。清理必须让路（见 §5） |

**语义变化（必须写进 DEVLOG）**：今天是"判活 → 死就写 orphaned"。新模型是
**判活返回三态 `alive | terminal | unknown`，且不再回写任何文件**。
`orphaned` 变成**读时投影**：`unknown` 且目录超过保留期时，UI 显示 `orphaned`，但不落盘。

## 4 分组键（C 的替代）

- 分组键 = `journalRun.jobId`（日志是归属的真源；`meta.jobId` 退场）。
- run 在日志里没有 `jobId` → **不分组**（与今天 `if (!meta.jobId) continue` 同义）。
- 日志读不到（`log-incomplete`）→ 分组整体跳过并**在 UI 明说**（今天静默跳过，用户会以为任务丢了）。

## 5 接管范围与清理（D/E/F 的替代）

**接管范围（D）**：`cwd` = `journalRun.cwd ?? jobSnapshot.cwd`；两者都没有 = 老数据 →
按今天的规则**仍然接管**（`job-record.ts:9` 的既定产品规则不变）。

**清理保护（E，改成三重 OR，删掉空转的租约判据）**：
1. 判活 = `alive` → 保留
2. 存在未过期的在场标记 → 保留
3. 判活 = `unknown` 且目录 mtime 在保留期外 → **仍然保留**（宁可留垃圾，不可误删）
4. 判活 = `terminal` 且超出保留期 → 可以删

**清理前拆 worktree（F）**：`journalRun.worktree` + `journalRun.cwd`；
缺失时不猜（今天 `meta` 缺失也跳过），并记一条 warn 日志（`worktree 未拆，可能需要手动 git worktree prune`）。

**不可逆操作的第二道闸**：
- 每次清理先写 `orchestration/cleanup.jsonl` 一行（`{at, removed:[...], reason}`），
  这是事后唯一能回答"它为什么被删"的记录。
- `PI_MULTI_AGENT_CLEANUP=plan` 只打印不删除（一次性排障用；**默认仍然真删**，
  不新增常驻开关，符合"能力恒开"）。

## 5.1 评审 B 的四处修正（已并入本规格）

| # | 问题 | 修正 |
|---|---|---|
| B1 | **异机 pid 复用**：§3 声明有 `host` 输入却没用它。A 机死 run 的 `ownerPid` 撞上 B 机同号进程 → 永远判 alive | 判据 1/3 加 `hostname === host` 前置；异机一律降级为 `unknown`。日志 settled 新增 `hostname` 字段 |
| B2 | **在场标记输入错误**：`readLiveness` 把 `runDir` 传给 `foreignWriters`，而它按 `repositoryKey(cwd)` 分目录 → run 目录不是 git 仓库 → 恒返回 0 → 判据 4 永不触发 | 改用 `journalRun.cwd`（仓库根）作为 presence 作用域；`runDir` 只用来定位目录 |
| B3 | **`unknown` 永留 → 配额失效**：kill -9 的产物恰是 unknown（attempt 停 running、无 settled），全部永留会让 `KEEP_RUNS`/`MAX_TOTAL_BYTES` 变成死信 | 引入**隔离区**：`unknown` 且最后证据时间超过 2×`KEEP_DAYS` → `rename` 到 `codex-runs-quarantine/`（原子、可逆、退出配额统计），并记 `action:"quarantine"`。**自动路径永不 `rm` unknown**；真删只由人执行 `/codex runs purge` 看清单确认 |
| B4 | **`cleanup.jsonl` 不足以追责**：只记 `{at,removed,reason}`，"为什么删"复核不了 | 每行记**判据快照**：`{at,host,ver,runId,path,bytes,verdict:{state,rule,attempt,journalPhase,presenceKeys,lastEvidenceAt,cutoff},action:removed|kept|quarantine,worktreePrune}`；`kept` 也要记（否则无法回答"保护到底有没有生效"）；`rm` 前**二次判活**（判活与删除之间可能被 resume） |

另外两处登记（评审 A 待回，先记已确认的）：

- **jobSnapshot 是第 4 处真源**（`runs.ts:97` 的 `save()` 写 `status`）：§2 表格必须登记它，
  且明确"作业级状态以快照为准、run 级以 attempt/日志为准"，避免两处都写、两处都读。
- **`cwd` 的权威**：`journalRun.cwd` 为准，`jobSnapshot.cwd` 只是它的拷贝（`runs.ts:97` 时点快照）。
  读取顺序不再是 `??` 兜底，而是"日志优先，缺失即 unknown 接管范围"——避免随读取顺序漂移。

## 6 不做

- 不引入 `run-state.json` 之类的新派生文件（那只是给 meta 改名）。
- 不把 orphaned 写回磁盘（新增写者就新增覆盖风险，而 orphaned 是可投影的）。
- 不为老目录写迁移：读不到字段按 §3 第 7 条 unknown 处理，绝不推断成 terminal。

## 7 落地顺序（每步独立提交，各自全绿）

| 步 | 内容 | 验收 |
|---|---|---|
| 1 | 新增 `store/run-view.ts`：三处真源 + §3 三态判活（**纯读，不接调用方**） | 单测：§3 的 7 条判据逐条 + 反向（unknown 不许当死） |
| 2 | `runs.ts` 的 `runAlive` 换成三态；**保留** meta 回写（行为不变，只换判据） | 现有 4 条恢复用例语义不变（红→绿逐条解释） |
| 3 | 分组键与接管 cwd 改日志；删 meta 回写；UI 侧 orphaned 投影 | 对账用例：删 meta 后 job 列表/接管范围逐项相同 |
| 4 | 清理保护三重 OR + `cleanup.jsonl` + 拆 worktree 改日志；`b3-audit` 的 `DERIVED_FILES` 清空 | 反向用例：alive/unknown/在场标记三种情况**都不许删** |

## 8 回滚

每步都可 `git revert`：第 1 步是纯新增；第 2 步只换判据（meta 仍在写）；第 3 步起才有
"不再写 meta"的行为变化，回滚后读旧字段即可恢复——**前提是第 3 步之前不删除任何 meta 文件**。
删除 meta 的写端排在最后一步（第 4 步之后单独一次提交）。