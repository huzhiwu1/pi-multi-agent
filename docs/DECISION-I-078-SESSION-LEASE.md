# 决策：I-078 会话级租约（A/B/C/D 供拍板）

> 状态：**待拍板**。只出方案、不改代码。拍板后按选定项单独提交，验收口径见 §6。
> 本文的机制描述取自代码与本机实测（2026-12-13），凡"未验证"的地方都显式标注。

## 0 场景推演（先看这条，再看方案）

设备事实（本机 `ps` 实测）：3 个活着的 Pi（pid 3054 / 7034 / 1198891），
它们名下共有 **23 个 `qoderclicn --sdk` daemon 进程**（3054 名下 18 个、7034 名下 2 个、1198891 名下 3 个），
其中 3 个最老的跑了 22 小时。`getDaemon` 的缓存是**进程内 Map**（`sdk-qoder.ts:367`），
所以 daemon **不是跨进程共享**的；注册表 `daemon-registry.json` 只用于回收孤儿，不用于选 daemon。

### S0 单进程、单任务、正常收工（基线）

`delegate` → `prepareRunDir`（`fenceRun` 写 `attempt.json`）→ `runSelectedAttempt` → `getDaemon`（起/复用本进程 daemon）
→ `query({resume?})` → 事件流 → `finalizeSpawnPhase`（日志 settled + 回执）→ `markReport`（identity `done`）→ `query.close()`。
**没有任何冲突**；A/B/C/D 在这一档完全等价。

### S1 单进程跑到 780s 上限 → 续跑同一 thread（I-077 现场）

attempt 1 到上限 → `attempt-watch` abort → `cancel()` = `interrupt()` + **`query.close()`**（I-077 加的）
→ `status=timeout` → `continueAfterCeiling` → 同 threadId 再 `query(resume)`。
`close()` 生效时正常续上；没生效时撞 `already open` → I-075 判可重试 → I-077 换新会话（上下文丢、产物在）。

- **A 的差别**：同一进程里自己持有租约，等于放行；收益很小（`close()` 已经修好这条路）。
- 真正价值在 S2/S5（跨进程）。

### S2（核心）两个 Pi：B 去 resume A 正在用/刚用过的那条 thread

触发路径都是真实的：`/codex resume <run|latest>`、回答一个旧提问（`spec.resume = question.threadId`）、
或 `codex_answer` 走同一条 resume。时间线（今天）：

1. A 在 Pi-3054 里跑 thread T（daemon D1，configDir=`~/.qoder-cn-profiles/agent`）；
2. B 在 Pi-7034 里 `resume: T` → 自己的 daemon D2 起会话，读**同一个 configDir 的会话文件** → `state=open` → **`already open`**；
3. B 走 I-075/I-077：判可重试 → 丢掉 resume → **换全新会话**。用户的答复被塞进一个没有上文的会话，
   agent 只能重读 brief；而 A 那边，B 的 `close()` 还可能把会话文件置为已关闭，让 A 后续的 turn 得到
   `aborted_streaming`（**这一条未验证**，见 §5 实测）。

- **A 之后**：B 先取 `(configDir, threadId)` 租约 → 拿不到（A 正持有）→ 有界排队（默认 30s，`progress.log` 留痕）→
  超时仍拿不到才换新会话。**至少不会打断 A**，且"为什么换了会话"有明确记录。
- **B / D**：B 换不换 daemon 都读同一个 configDir 会话文件，`already open` 照旧；D 多起 daemon 只会让实例数更失控。

### S3 进程被 kill -9 → 磁盘上留下 `state=open`

1. A 被 kill -9，daemon D1 也死（ppid=Pi），但**会话文件仍是 open**；
2. 新 Pi `resume: T` → `already open`；
3. 今天：重试 → 换新会话（上下文丢）。

- **A 之后**：租约的持有者是死 pid → 允许接管；resume 仍失败就把它判为"陈旧 open" → 新会话。
  **结局与今天一样（都是新会话）**，区别只在判据明确、留痕、且有界等待。除非拿到 CLI 的清理 API，A 不能保证原地续上。
- 这条要说清楚，避免拍板时高估 A。

### S4 同 profile、**不同** thread 并发（冲突粒度未定）

两个 Pi 各跑一条不同 thread 的长任务。今天实测里既出现过正常并行（多轮评审同时跑），
也出现过 `aborted_streaming`。**冲突到底是 thread 级还是 configDir 级，目前没有证据**：

- 若是 thread 级 → 租约键 = `(configDir, threadId)`，同 profile 仍可并行（推荐形态）；
- 若是 configDir 级（CLI 对同一 configDir 有独占保护，`--internal-process-guard` 可疑）→
  租约键必须升级为 `configDir`，即"同 profile 同一时刻只许一个 turn"——代价大得多（并发降为 1）。

**所以拍板前必须先做 §5 的 15 分钟实测。** 这也决定了 A 的实现量。

### S5 `/reload` 后 daemon 变孤儿（本机 23 个实例的直接来源）

`daemons` 是扩展模块级 Map；`/reload` 会重建模块状态 → Map 清空，但**进程还活着**。
注册表里这些 daemon 的 `ownerPid` 仍是活着的 Pi → `reap-daemons` 判"主人活着"→ 不回收。
于是同一个 Pi 名下堆了 18 个 daemon，多个绑定同一个 configDir → S2 的冲突概率随运行时长上升。

- 这与 A 正交，但**建议一起做**（先小步）：daemon 回收改用"注册表 + Map 合并"判活，
  或按 configDir 只保留最新一个。它不改变用户可见行为，纯粹降冲突概率。

## 1 两个症状、两个机制（不要把两件事混成一件）

| 症状 | 机制 | 证据等级 | 现有止血 |
|---|---|---|---|
| `session … is already open (state=open)` | **CLI 磁盘会话状态**（`<configDir>/projects/*/`）里那条会话仍是 open：可能是另一进程正在用，也可能是 kill -9/超时留下的 | 已核实（错误原文 + I-077 的 `close()` 修好后不再复现） | I-075 判可重试、I-077 `query.close()` + 撞上就换新会话 |
| `aborted_streaming: Operation aborted` | **同一条会话被另一个进程的收尾/开新会话打断**。daemon 本身不共享（进程内 Map），所以不是"共享 daemon 上的 interrupt"，而是"共享的会话文件被对方 close/顶掉" | **未验证**（机制上是唯一自洽解释；S4 的实测就是为它做的） | 无（现场：`mxlmrzvl-meta-retire-C1` 147s 被打断，工作区零改动） |

两条的共同缺口只有一个：**"这条 thread 此刻由谁持有"没有跨进程记录**。
`run/thread-lease.ts` 就是这个记录，但目前只在 `run/session-loop.ts:53` 取，且仅当 `maxTurns > 1`；
单次派发与续跑（`continuation` → `runOnce(threadId)`）都不取。

## 2 候选

### A. 复用 `thread-lease`，覆盖所有 resume 路径 + 陈旧 open 判据 + 有界排队

- **做什么**：`acquireThreadLease` 提到"每次拿 threadId 起 turn 之前"（含续跑、答案恢复）；拿不到 →
  有界排队（默认 30s）→ 仍拿不到走 I-077 换新会话；持有者已死 → 允许接管，resume 再失败即判陈旧。
  租约键随 §5 实测结论定（thread 级或 configDir 级）。
- **覆盖**：S2/S3/S5 的冲突面；S4 视粒度。
- **代价**：按 thread 串行（若实测下来是 configDir 级，则同 profile 串行）。
- **可关**：`PI_MULTI_AGENT_THREAD_LEASE=off`（关掉即今天的行为）。
- **失败模式**：持有者假活（pid 复用）→ 最多排队 30s 后换会话，不会卡死。

### B. 每进程独占 daemon

- 今天**已经是**每进程独占（进程内 Map）。真实缺口是**每进程 18 个**、且都绑同一 configDir。
- **不覆盖** `already open`（会话文件按 configDir 走）；只可能降低 `aborted_streaming` 概率。
- 结论：不是选项，是现状；**建议否**。

### C. 保持共享 + 出错重试（现状）

- `already open` 有止血（丢上下文）；`aborted_streaming` **没有**止血（整轮报废、工作区零改动）。
- 零成本，代价转移给用户（重派）。接受"偶发整轮报废"就选它。

### D. 冲突时另起 daemon（注册表支持一个 profile 多条）

- `already open` **不覆盖**（同一 configDir 的会话文件仍共用）；`aborted_streaming` 只可能部分缓解。
- 实现量最大（注册表 + 选 daemon + 回收），进程数更不可控。
- 结论：**建议否**。

## 3 对比

| 项 | already open | aborted_streaming | 并发度 | 实现量 | 可关 |
|---|---|---|---|---|---|
| **A** 会话级租约（复用现有模块） | ✅ | 🟡（视实测粒度） | 按 thread（或按 configDir）串行 | 小~中 | ✅ 环境变量 |
| **B** 每进程独占 daemon | ❌（已是现状） | 🟡 | 不变 | 0 | — |
| **C** 现状 + 重试 | 🟡（丢上下文） | ❌ | 不变 | 0 | — |
| **D** 冲突时另起 daemon | ❌ | 🟡 | 不变 | 大 | 难 |

## 4 建议

**A（先实测定粒度）**，外加一件与 A 正交但便宜的事：**daemon 回收按 configDir 收敛**（S5）。
理由都是可核对的代码事实：租约模块与"持有者已死可接管"的判据已存在且有测试；
缺口在调用点，不在机制；A 可关、失败有界。

**不要顺手做的**：不要动 `daemon-registry` 的结构；不引入新的 run 级状态文件；
不做跨机强清（异机只按 TTL 接管）。

## 5 拍板前必做：15 分钟定性实测（决定 A 的租约键）

目的：冲突是 **thread 级** 还是 **configDir 级**？

1. Pi-3054 派一个 8 分钟的只读任务（thread T1，profile qoder-agent）；
2. 同时 Pi-7034 派一个 8 分钟的只读任务（thread T2 ≠ T1，**同 profile**），互不 resume；
3. 观察：两边是否都正常收工？有没有 `aborted_streaming`/`already open`？
   `~/.pi/agent/codex-runs/<run>/receipt.json` 的 `sourceStatus`/`bridgeError` 就是结论；
4. 反向验证：让 B 显式 `resume: T1`（A 正在跑）→ 必须复现 `already open`（这条已知，用作对照）。

- T1/T2 都正常 → 冲突是 thread 级 → A 按 `(configDir, threadId)` 实现（小改动）。
- 出现互相打断 → 冲突是 configDir 级 → A 要升级成"同 profile 串行"，先回到本文重新拍板（代价变化大）。

## 6 选 A 时的验收口径

1. 判定类用例走原始形态：真实 `already open` 原文 → 先排队/接管，**不是**立刻换会话；
   反向断言：普通失败不得被判成会话冲突（不许因此多跑一轮）。
2. 两个进程争同一 threadId → 只有一个拿到租约；另一个有界排队并在 `progress.log` 留痕。
3. 持有者 `kill -9` → 判死后可接管；**不许**误接管活着的持有者（异机按 TTL）。
4. 闸门：`quick-check` → `verify-by-name`（0 新增失败）→ `smoke`；跨环境核对：单进程 / 多进程 / 异机共用 `~/.pi/agent`。
5. 文档：README（开关与默认值）、ISSUES I-078 回填验证数据、DEVLOG 记"影响面 / 默认值 / 怎么关"。