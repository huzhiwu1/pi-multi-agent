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

**接管范围（D）**：`cwd` 以 `journalRun.cwd` 为唯一权威；日志里没有（未结算的 run）= 接管范围按 `unknown` 处理，**不拿 `jobSnapshot.cwd` 兜底**（见 §5.1 末条：兜底会让结果随读取顺序漂移）。两者都没有 = 老数据 → 按今天的规则**仍然接管**（`job-record.ts:9` 的既定产品规则不变）。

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

## 5.2 评审 A 的 P0（已并入；F1 是"删活 run"的完整路径）

| # | 问题 | 修正 |
|---|---|---|
| **F1** | **判据 5 会把活 run 判死**：settled 是**粘性**的（`journal.ts` 里重派的 intent 只增计数、不改 phase）。时序：settle failed → resume（intent+1）→ Pi 被 kill -9、子 CLI 仍活 → 判据 1/3/4 落空 → 判据 5 命中 terminal → 可删 | 判据 5 加限定：**`intents > settlings` 时不算 terminal**（结算之后又开了一轮）。已实现并配反向用例 |
| F2 | 判据 2「子 CLI 还活着」**没有数据源**：`intent.pid` 在折叠时被丢弃 | fold 新增 `launchedPid`（保留最后一次 intent 的 pid），判据 2 用它 |
| F3 | 判据 4 无法实现：未结算的 run 在日志里**没有 cwd**（cwd 只在 settled 里），拿不到 presence 作用域 | 改为按 runId 扫 `active-writers/*/`，文件名后缀 `<pid>-<runId>.json` 匹配；`sandbox:"read"` 的 run 从不登记标记 → 天然落 unknown（安全侧） |
| **F5** | §5 只写"超出保留期"，漏了**溢出触发**（`runs.ts:254`：`i >= KEEP_RUNS` 或超 `MAX_TOTAL_BYTES` 时**新鲜目录也进候选**）。叠加 F1 就是完整删除路径 | §5 明确：**溢出与保留期都只是"候选"**，删除必须过三重 OR；`alive`/`unknown` 一律豁免 |
| **F8** | §4 会让用户看到任务消失，且比原写更严重：日志按 `ownerSlug/日期` **分根**存，拿 runId **无法定位**；`foldJournal` 是**全局 fail-fast**（任一 run 链坏 → 整体 log-incomplete）；`attempt.json` 无 `jobId` | §4 新增「日志定位」：扫 `orchestration/*/` 全部 day 根合并 fold；fold 改**部分结果**（好 run + 坏 runId 清单），分组只跳坏 run 并在 UI 明示 |
| **F9** | 第 2 步「只换判据、行为不变」**不成立**：unknown 不再回写 → meta 停留 running → `recoveredJobStatus` 把 job 判成 running（僵尸 running 回归） | **合并第 2/3 步**；orphaned 的读时投影随判据一起上，否则两次提交之间用户可见僵尸 |
| F6 | TOCTOU：建 dropped 列表与 `rm` 之间别的会话可 resume | `rm` 前重读 `attempt.json` 比对 `attemptId`，不一致就跳过 |
| F7 | `unknown` 永留 → 容量治理失效 | 见 §5.1（隔离区 `rename`，可逆、退出配额；自动路径永不 rm unknown） |

## 4.1 日志定位（F8 的前置，做第 3 步前必须先解决）

- **现状**：日志根是 `<agentDir>/orchestration/<ownerSlug>/<YYYY-MM-DD>/main.jsonl`，
  `ownerSlug` 按会话/进程分。拿 runId 反查"它在哪个根"没有索引。
- **做法**：`loadJournalRuns()` 扫**全部** owner 根 + 全部日期根（`readAllJournalRootsSync` 已具备），
  合并后落到 `runId → JournalRun`。代价是每次全量折叠（几十个根的量级可接受，且恢复/清理本来就是批量场景）。
- **坏链处理**：`foldJournal` 现在是全局 fail-fast（任一 run 链坏 → 整体 incomplete）。
  改成部分结果：返回 `{ runs, brokenRunIds }`；分组/接管只跳过 `brokenRunIds` 并在 UI 列出，
  **不让一条坏链抹掉全部历史**（今天的实现会让人误以为任务丢了）。

## 5.3 本轮实际做到哪（2026-12-13 收尾记录）

| 项 | 状态 |
|---|---|
| 判活纯函数 `store/run-liveness.ts` | ✅ 完成，13 条用例（含 F1 重派、F2 子 CLI、异机 pid、unknown 不许判死、部分折叠） |
| 部分折叠 `foldJournalPartial` + 全根定位 | ✅ 完成 |
| 接入 `store/runs.ts` | ⛔ **回退**。原因：接入必然改行为（unknown 不再回写 → meta 停留 running → 僵尸），
而 4 条恢复用例各自钉着旧假设（租约判活、`meta.pid` 当子 CLI pid、按 `meta.jobId` 分组、跨机 hostname）。
评审 F9 明确要求"判据 + 投影同上"，两者拆开就是半迁移 |
| 下一步前置 | ①`attempt.json` 增 `jobId`（判活要问作业快照，而 jobId 原来只在 meta 里）；
②`meta.pid` 的子 CLI 语义迁到日志 `launchedPid`（fold 已保留）；
③4 条恢复用例一次性改写，而不是边改边红 |

**判据**：下一次动 `runs.ts` 时，`run-liveness.test.ts` 的 13 条必须保持绿，且四条恢复用例的改动
要在同一次提交里给出"old/new + 为什么"。

### 5.4 新窗口的裁决（2026-12-13，接手后逐条定死）

| 待裁决 | 裁决 | 依据 |
|---|---|---|
| §5 的 `cwd = journalRun.cwd ?? jobSnapshot.cwd` 与 §5.1「日志缺失不以快照兜底」冲突 | **以 §5.1 为准**，§5 措辞已改：日志是唯一权威，缺失按 `unknown` 接管范围 | §5.1 末条（评审 A）：`??` 会让"接管范围"随读取顺序漂移 |
| 本步是否必须彻底停读 meta 里的**执行证据**（`commands`/`usage`/`messages`/`lastMessage`） | **本步只迁状态与归属**；执行证据改由 `receipt.json` 承担，然后才删 `store/run-meta.ts`。分 `A/B/C` 三个提交，C 单独做 | `refresh()` 恢复 UI 需要这些字段，而日志 settled 里没有；塞进日志会让过程日志同时当状态与结果（违原则 4）。回执才是"这次跑出什么"的真源 |
| `readLiveness()` 的 IO 适配层只传 `journal.phase` | **属 A 提交的必做前置**（外部 agent 发现、已用代码核实）：`run-liveness.ts:185` 把 `intents`/`settlings`/`launchedPid` 全丢掉 → 判据 2 与"settled 粘性"都会失效，接入即回归 | `readLiveness` 组装 `journal: journal ? { phase: journal.phase } : undefined` |

**提交切分（每步各自全绿，不许半迁移）**：

- **A**：`attempt.json` 增 `jobId`（写端 + 读端类型）＋ `readLiveness` 适配层补字段 ＋ 一条对应用例。
- **B**：`runs.ts` 判据换 `readLiveness` ＋ orphaned 读时投影 ＋ 清理三重 OR/隔离区/`cleanup.jsonl` 判据快照/rm 前二次判活 ＋ 四条恢复用例 old→new（同一提交）。
- **C1**（已落地 `a535b96`）：执行证据迁 `receipt.json`（`evidence` 块），**读端归零**；
  `threadId`/`configDir` 进 `attempt.json`（续跑靠它，被打断的 run 没有回执）；
  `DERIVED_FILES` 清空，审计判据参数化以保留覆盖；8 组测试契约迁移（old→new 见提交信息）。
- **C2**（未做，执行步骤已定）：① `receipt.evidence` 再补 `attempts`/`automaticRetries`/`sessionRecovered`；
  ② 删除 19 处 `updateMeta(`：其中 `status/error/endReason/continuations` 已在 RunResult 上，直接由回执承载；
  `worktree/patch/verify` 已进 `evidence`；`threadId` 已进身份文件；`detailLastActivityAt`/`mcpServers`/
  `promptHash`/`patchStat` **无读者**，直接删；③ 删 `writeRunningMeta`/`writeSettledMeta` 的 meta 落盘
  （回执写在后，顺序不变）；④ 删 `store/run-meta.ts` 与 `runs.ts` 的 re-export；⑤ 同步改
  `continuation`/`recovery` 的 `updateMeta` 注入契约（它们的用例断言的就是这些 patch，需要 old→new）；⑥ 删
  `receipt.ts` 里两处 `meta.json` 写（`recordSkippedReceipt`/`ensureSessionMetadata` → 改写 `attempt.json`）。

### 5.5 C2 落地记录（2026-12-13，第三轮）

**结论**：`store/run-meta.ts` 已删除，`meta.json` **既无写者也无读者**（`grep meta.json` 只剩注释）。
六步逐条：

| 步 | 结果 |
|---|---|
| ① evidence 补字段 | 补了 `attempts`、`sessionRecovered`；**`automaticRetries` 没加**（见下） |
| ② 19 处 `updateMeta(` | 全部删除：状态/错误/endReason/continuations 本来就在 `RunResult`；worktree/patch/verify 在 evidence；threadId 在身份文件；`detailLastActivityAt`/`mcpServers`/`promptHash`/`patchStat` 无读者，直接删 |
| ③ `writeRunningMeta`/`writeSettledMeta` | 落盘删除；`writeSettledMeta` 只保留"把注入配置/handoffId 补进结果"与 `ensureIdentity(threadId)` |
| ④ `run-meta.ts` + re-export | 已删（含 `run-meta.test.ts`），`runs.ts:27` 的 re-export 一并删除 |
| ⑤ continuation/recovery 注入契约 | `updateMeta` 字段从两个 ctx 接口移除；会话失效改 `result.sessionRecovered` |
| ⑥ `receipt.ts` 两处 | 改写 `attempt.json`，走新加的 `core/run-identity.ts::ensureIdentity()`（仍是单写者） |
| ⑦ 回归用例 | `test/regressions/20261213-meta-retire-c2.test.ts`（真派发 → 目录里没有 meta.json + 证据全可从回执/身份恢复；提前结算同契约） |

**本轮新裁决（原 C2 清单没写，但删写者必然牵出）**：

| 项 | 裁决 | 依据 |
|---|---|---|
| `automaticRetries` 是否进 evidence | **不进**：零读者。次数已经在 `applyTransportRetryNotice` 的文案里（"已自动重试 N 次"），而总次数由 `evidence.attempts` 回答 | "有读者才加"；两份计数（attempts / automaticRetries）会再次变成平行字段表 |
| `ui/questions.ts` 的 8 处读 + 2 处写 meta（原清单没列） | **必须同批迁移**，否则删掉 `writeSettledMeta` 之后所有答复都报"revision 已过期"（它读的 `status/questionRevision` 只有 meta 有）。新判据：`current()` = 账本里没有更晚 revision + `attempt.json`（回执兜底）的 threadId 与问题一致；同 thread 占用改问 `attempt.json.running` + `judgeLiveness`；`recover()` **不再回写 orphaned**（那是读时投影），"enqueued" 标记删除（真正的一次性消费保证在账本 claim） | 原则 4 单一源；spec §6"不新增派生文件" |
| `promptHash` | **整链删除**（orchestrator 里算完只为写 meta，没有读者） | 同上 |
| `detailLastActivityAt` | 改记进 `progress.log`（`[continuation N] … · 距上次事件 Ns`），idle-stalled 的秒数本来就在结论文案里 | 删字段不等于丢诊断 |

**契约变更（old → new，同步改的用例）**：

| 用例 | old | new | 理由 |
|---|---|---|---|
| `continuation.test.ts` 留痕对账 | `progress.log` 1 行 + `meta.continuations===1` | `progress.log` 1 行 + **目录里没有 meta.json** + 回执 `continuations===1` | meta 计数无读者，回执才是"续跑了几次"的答案 |
| `continuation-gates.test.ts` idle-stalled | `meta.detailLastActivityAt===7000` | 结论里 `已连续 3s 没有任何事件` + 目录里没有 meta.json | 数值仍在结论里，删的只是无读者的落盘 |
| `20261213-timeout-already-open.test.ts` | `meta` 收到 `sessionRecovered` patch | `result.sessionRecovered` + `receipt.evidence.sessionRecovered` | 回执是唯一真相 |
| `run-identity.test.ts` | `updateMeta(status)` 不影响 identity | `updateIdentity(threadId)` 只合并字段、目录里只有 attempt.json | meta 已不存在；要锁的是"合并写不许换掉 attemptId" |
| `receipt.test.ts` skipped | meta 写失败 → 不写回执 | attempt.json 写失败 → 不写回执 | 身份写不进去的回执等于"续不上"的结论 |
| `ui/questions.test.ts` `current()`/冲突/recover | 读 `meta.status/questionRevision/threadId`、recover 回写 orphaned | 账本 revision + attempt.json threadId；占用判活；recover 不碰 run 目录 | 见上表 |
| `store/runs.test.ts`、`recovery-cwd.test.ts` | 用 meta 夹具 | **保持不变**：它们锁的是"判活结论不回写"，meta 现在确实不会被写，断言更强了 | 断言未削弱 |

**没做**：`/codex runs purge`（本来就有）；老目录回填（原则 2：不为老数据写迁移）。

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