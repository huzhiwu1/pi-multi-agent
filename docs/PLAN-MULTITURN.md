# PLAN：一 run 多轮（B4 §6.8.2）

> 由侦察（只读）产出，Pi 复核后落成执行口径。默认 `maxTurns=1`，即**不改变今天行为**。

## 结论
「turn 结束即收工」由三层决定：传输层 `bridge/app-server.ts:504-510`（turn.finished 即 return）、结算层 `run/orchestrator/sdk-attempt.ts:394-401`、会话层 `run/session-loop.ts:93`（needsAnotherTurn 只看 steering）。最小改动面=会话层判据 + 退订参数化 + 新增 thread lease。三种判据取舍：a) agent 自续——turn/completed 无协议信号，需改 prompt/契约，不做；b) 按 maxTurns 盲续——完成早的烧钱；c) **「completed 且 readSubmittedReport 为空 + turn<maxTurns」**——与 continuation 终态判据同源（retry-phase.ts:96），选 c。

## 变更清单（执行顺序）
| # | 文件:行 — 动作 | 验证 |
|---|---|---|
| 1 | `core/config.ts:120` 旁 — 新增 `readAgentMaxTurns()`（PI_AGENT_MAX_TURNS，默认 1）+ 常量 `AGENT_MAX_TURNS` | 新增 config 用例 |
| 2 | `run/session.ts:113` — `needsAnotherTurn` 增加可选 `submittedReport?: () => boolean`：`pending>0 || remaining>0 || !submittedReport?.()` | session.test.ts 补新断言（不削弱旧断言） |
| 3 | `run/session-loop.ts:29-93` — options 增 `submittedReport`/`maxTurns`；93 行 break 用新判据；118-124 `runTaskSession` 快速路径加「多轮未开启」条件 | session-loop.test.ts |
| 4 | `run/orchestrator.ts:458-496` — 传 `submittedReport: () => readSubmittedReport(p.runDir) !== undefined`、`maxTurns: readAgentMaxTurns()` | 集成用例 |
| 5 | 新增 `run/thread-lease.ts` — `acquireThreadLease({threadId, attemptId, runDir})`/`releaseThreadLease(threadId, attemptId)`/`threadLeaseHolder(threadId)`，落盘 `~/.pi/agent/thread-leases/<threadId>.json`（{attemptId,pid,hostname,startedAt}），复用 `run/leases.ts` 的 processAlive/原子写模式；attemptId 复用 `core/run-identity.ts` prepareAttemptId | thread-lease.test.ts（含跨进程判活，照 leases.test.ts:95-130） |
| 6 | `bridge/app-server.ts:411-427` — 撞 writer 锁分支改为：先 `threadLeaseHolder(source)`，持有者活着→只退避**不 releaseWriter**（现逻辑会误杀多轮持有者）；lease 失效→才 releaseWriter | 回归用例 |
| 7 | `bridge/app-server.ts:519-528` — `runAppServerTurn` spec 增 `holdThread?: boolean`；终态才 `unsubscribe()`；`run/orchestrator/sdk-attempt.ts:474` — releaseThread/pool release 同参数化（`keepForResume` 已有，pool 无需改） | app-server.test.ts 补「非终态不退订」+反向断言 |
| 8 | `core/types.ts:408` — `RunResult.endReason` 联合加 `"turn-limit"` | tsc |
| 9 | lease 接线：orchestrator.ts attempt 回调拿到 result.threadId 后 acquire（runId 用 p.runId），run 终态（报告已交/maxTurns/failed）release | 并发用例 |
| 10 | 文档：README（新配置字段）、TECHNICAL-DESIGN、TRACEABILITY B4 行、DEVLOG | check-readme |

## 新增标识符
- `readAgentMaxTurns(): number` / `AGENT_MAX_TURNS` — 多轮上限配置读取
- `ThreadLease` / `acquireThreadLease()` / `releaseThreadLease()` / `threadLeaseHolder()` — thread 级单一写者（磁盘 lease）
- `needsAnotherTurn` 新参数 `submittedReport` — 停轮判据
- `runSessionTurns` 新 options `submittedReport` / `maxTurns`；`runAppServerTurn` spec 新字段 `holdThread`
- `RunResult.endReason` 新成员 `"turn-limit"`

## 新增契约用例（`test/regressions/20261213-*.test.ts`）
1. ≥2 轮：turn1 completed 无报告→turn2 以 resume=threadId 发起；turn2 交报告→不再发 turn3（对账：发起 N 次=磁盘 N 条）
2. maxTurns 上限：恰好 N 次 attempt 后终态
3. 并发同 thread 被拒：第二个 acquire 失败→等待/拒绝，只有一个 holder
4. 退订只在终态：非终态不调 thread/unsubscribe（反向断言：completed-无报告不触发）
5. 与 continuation 分工：turn 内 timeout 先由 continueAfterCeiling 处理，completed 才轮到多轮判据

## 会红的既有用例
`run/session.test.ts:55-58`（needsAnotherTurn 签名变更，需**补**断言非削弱）；若默认 maxTurns=1 且 holdThread 默认 false，其余（app-server.test.ts:312/403、session-loop.test.ts、sdk-attempt、pool）全绿。

## 风险
1. 回归面：app-server writer 锁是全仓最脆处（adapters/app-server.ts:6「修了 3 轮」），改 startThread 撞锁分支可能复活 3 并行 failed（app-server.ts:390-393）。
2. 时序：lease 在 turn1 拿到 threadId 后才建立，turn1 进行中同 thread 无防护窗口；daemon 重启/老版本不认 thread/unsubscribe 的兜底已有（1s 超时）。
3. 跨机器：detach/恢复后判活靠 pid+hostname；thread 常驻占 daemon 内存（thread/loaded/list 可查）——由 opt-in 承担。

## 不做什么
不碰 B2 写端异步化；不做 agent 自续协议（判据 a）；不改 submit_report 契约（唯一终态信号）；首版不复制 continuation 的 idle/no-progress 关卡（登记后续）；不动 exec/SDK 既有 resume 逻辑；不做「会话只存指针」（另一 B4 项）。
## 与 continuation 的分工（必须守住）

| 机制 | 触发原因 | 判据 | 谁先 |
|---|---|---|---|
| continuation | **外部**把我们打断（上游 13 分钟上限） | `status==="timeout"` 且未交报告且有 threadId | 先 |
| multiTurn | **内部**还没干完（它自己没交报告） | `status==="completed"` 且 `readSubmittedReport` 为空 且 turn<maxTurns | 后 |

两者都会"再跑一次"，但**原因不同、计数不同**（`continuations` vs `turn`），回执里必须分开。
