# 决策：I-078 会话冲突与 daemon 泄漏（实测后修订版）

> 状态：**已采纳并落地**（2026-12-13，用户拍板"全部做"）。实测结论、被推翻的假设、
> 被采纳的三处评审改造见 §1/§2.5/§8；实施与验收见 §9。
> 实验脚本在 `~/.cache/i078-probe/`（一次性探针，不入仓）。

## 1 实测（直接走官方 SDK，不经过 Pi）

探针形态：独立 node 进程 → `sdk.startDaemon()` → `sdk.query()`，profile/configDir/凭据全从 `agents.json` 取。
每个进程各自一个 daemon（与生产一致：daemon 缓存是进程内 Map）。

| # | 场景 | 结果 |
|---|---|---|
| E1 | 同 configDir、**不同会话**、两侧都在跑长任务（5×`sleep 12`，75s 回合） | 双方都正常收工，**互不影响** |
| E2 | 同 configDir、**同一会话**、B 在 A 的回合中途 `resume` 同一条 thread | **成功**：两个 daemon 同时在同一 session 上各跑完一个 turn，**都没有报错** |
| E3 | A 跑到一半被 `kill -9` **整组**（Pi + daemon） | 会话状态随之清理，resume **正常** |
| E4 | B 附着 A 的会话，跑到一半 `interrupt()` + `close()` | A **不受影响**（继续跑完 DONE） |
| E5 | `/reload` 等效：query 起了但永不 close（进程仍活） | 新 daemon resume 该会话 **成功**（`already open` 未复现） |
| E6 | 只杀 Pi、留 daemon | daemon 随父进程一起死（SDK 侧绑定），会话状态清理 |
| E7 | **同一 daemon（同进程）** 内，A 正跑着某会话，B 用 `resume` 打开同一会话 | **`SESSION_ALREADY_OPEN`**（`session … is already open (state=open)`） |

E7 的机制在 SDK 源码里可直接读到（`dist/index.js`）：

```js
claimSessionId(sessionId) {
  const slot = this.sessionSlots.get(sessionId);
  if (!slot) { this.sessionSlots.set(sessionId, { state: "opening", waiters: [] }); return … }
  if (slot.state === "closing") { /* 排队等 close 完成 */ }
  throw new DaemonSessionAlreadyOpenError(sessionId, slot.state); // code=SESSION_ALREADY_OPEN
}
```
`sessionSlots` 挂在**每个 DaemonConnection（= 每个进程的 daemon 客户端）**上。

## 2 被推翻的假设（重要）

| 原假设 | 实测结论 |
|---|---|
| "同 profile 跨进程并发会互相打断"（I-078 原文） | ❌ 跨进程**没有**互斥，也不会因此打断（E1/E4）；daemon 也不共享 |
| "`already open` 是别的活进程持有会话" | ❌ 跨进程 resume 四种状态（跨会话/同会话/被杀/泄漏）**全部成功**（E2/E3/E5） |
| "另一进程的 interrupt/close 会打断我们"（`aborted_streaming` 的解释） | ❌ E4 直接否掉 |
| "会话级跨进程租约能治 `already open`" | ❌ 治不了：那个错误只在**同一个 daemon 客户端内**抛 |

**仍然成立的两条**：
1. `already open` = **本进程内**同一条会话被并发打开（同一 `sessionSlots`）——E7 + SDK 源码。
   现场路径：超时/续跑撞上"上一个 query 还没 close 完"（I-077 之前干脆不 close，所以必撞；I-077 已修）。
2. 跨进程**没有互斥**：两个 Pi 可以同时在同一会话上各跑一个 turn 且都成功（E2）。这不是报错，
   但**是语义污染**：历史/上下文被两个写者交叉写，"答复进了别人那一轮"这类现象有了机制解释。

**仍未定位**：`aborted_streaming: Operation aborted`（现场 `mxlmrzvl`，147s 整轮报废）。
E1/E4 已排除"别的进程打断"。剩余候选：本进程自己的 abort 路径（attempt-watch/cancel 竞态）、
SDK 心跳超时（`DAEMON_HEARTBEAT_TIMEOUT` → 连接 `fail()` 让所有 session 失败）、或 `session_updated` 状态事件。
→ 这一条建议**单独开 issue**，不要和本决策捆在一起。

## 2.5 codex（app-server）实测：结论相反，而且更难

codex 没有 daemon，是每个 Pi 进程 `spawn(bin, ["app-server"])`；`thread` 的写者互斥由服务端
（ad-store）管。等价错误原文是 `thread <id> already has an active writer`。

**实测（两个独立 app-server 进程，脚本 `~/.cache/i078-probe-codex/`）**：
A 起 thread 并跑一个 45s 的 commandExecution，B 在 A 的 turn 中途 `thread/resume` 同一条 thread：

| 动作 | 结果 |
|---|---|
| B `thread/resume` 同一 thread | **报错**：`thread 01a26f06-… already has an active writer`（跨进程强互斥，与 qoder 相反） |
| B `thread/unsubscribe`（**我们代码在没有活租约时就是这么干的**） | **成功**——等于把 writer 从 A 手里抢走 |
| A 的 turn 是否立刻断 | 否：A 继续跑完了 `sleep 45`（这一步没被立刻打断） |
| **同一条连接内**（同进程）resume 正在跑的 thread | **成功**（`RESUME-OK`）——codex 的互斥是**按连接/进程**的，同进程不拦 |

**两个传输的锁粒度刚好相反**：qoder 锁在"进程内连接"，codex 锁在"进程"。
所以两边各有一半是敞开的——**同一条 thread 的并发在任一传输上都能发生**，只是发生在哪一半而已。

**因此 codex 侧的问题不是"没有互斥"，而是"我们的兜底会抢别人的 writer"**：
`bridge/app-server.ts` 的 `startThread` 对 `already has an active writer` 会退避重试
（500/1000/2000ms），并且**只有在 `hasLiveThreadLease(source)` 为假时**才 `thread/unsubscribe`。
而租约目前只在 `maxTurns>1` 时取（`run/session-loop.ts:53`）——续跑/答案恢复/单次 `resume`
都拿不到租约，于是"另一个 Pi 正在跑这条 thread"在我们看来就是"没有活租约"→ **直接抢**。
抢到之后 A 的 writer 没了：A 后续的 `turn/start`（多轮）或 `steer` 会报同一个 `active writer` 错误，
而 B 拿着一条 A 还在用的会话历史继续写——这就是 P2 在 codex 上的真实形态。

**两个传输的对照**：

| | qoder（sdk-qoder） | codex（app-server） |
|---|---|---|
| 同会话并发（同进程） | `SESSION_ALREADY_OPEN`（硬失败） | **允许**（同一连接内 resume 成功，实测）→ 两个 turn 交叉写 |
| 同会话并发（跨进程） | **允许**，两个写者交叉写（E2） | **报错** `already has an active writer`（实测） |
| 我们的兜底 | 换新会话（丢上下文） | `thread/unsubscribe` 抢 writer（更糟：把别人的会话抢过来） |
| 修法 | 租约 + 有界排队 | 租约 + **只在证明持有者已死时才 unsubscribe** |

## 3 因此真正的问题有两个（都不是"加锁排队"）

| 问题 | 证据 | 影响 |
|---|---|---|
| **P1 本进程内同会话并发** → `SESSION_ALREADY_OPEN` → 整轮报废（或被迫换新会话，丢上下文） | E7 + SDK 源码 | 高（整轮报废） |
| **P2 跨进程同会话并发被静默允许** → 两个写者交叉写同一会话历史 | E2 | 中（语义污染，难查） |
| **P4 codex 抢 writer**：无活租约时 `thread/unsubscribe` 会把别人的 writer 抢走 | app-server.ts `startThread` + 本次实测 | 高（跨进程互相踢） |
| **P3 daemon 泄漏**：本机 23 个 `qoderclicn --sdk`（一个 Pi 18 个，最老 22h） | `ps` + 注册表 | 中（内存/进程数、冲突面变大） |

P3 的来源：`daemons` 是**模块级 Map**，`/reload` 重建模块后 Map 清空，但进程还在；
注册表里 `ownerPid` 是活着的 Pi，所以 `reap-daemons` 判"主人活着"→ 永不回收。

## 4 方案（修订）

### A′（推荐，已按独立评审改造）：三步

> 独立评审（只读，2026-12-13）的结论是「方向对，不能照原文采纳」，三处必须改：
> ① 租约释放点要对齐 SDK 的 `query.close()`；② 陈旧判据不能用"租约在场"（单轮 run 不写租约，
> 会误伤在飞的 run）；③ daemon 收敛需要**模块实例标识**（`pid+processStart` 在 /reload 下不变，
> 不能当实例标识）。逐条依据见 §8。

1. **统一活持有者标记（治 P1/P2/P4）**
   - 所有拿 threadId 起 turn 的路径（单次带 `resume`、续跑、答案恢复）在 attempt 起点**无条件**
     写 `attempt.json{ownerPid,attemptId,threadId}`（`attempt.json` 已经由 `fenceRun` 写 owner/attempt，
     threadId 在建会话后补），并在**同一起点**取 `thread-lease`（去掉 `session-loop.ts:49` 的
     `maxTurns>1` 门控）。
   - **释放点对齐**：租约必须等 `query.close()` settle 之后才释放（现在 `session-loop.ts:167-170`
     的 `releaseThreadLease` 早于 `liveSession.close()`/SDK 会话槽真正释放 → "锁早放"会让 P1 复现）。
   - 拿不到租约 → 有界排队（默认 30s，写 `progress.log`）→ 仍拿不到走 I-077 换会话。
   - **codex 额外一条**：`thread/unsubscribe`（抢 writer）只有在"证明持有者已死"时才允许发。
     判据与第 2 步共用同一个函数，不另造一套。
2. **陈旧兜底（判据换成 attempt.json，不用租约）**
   - `already open` / `already has an active writer` 时读 `attempt.json` 的 `ownerPid`：
     同机 `processAlive===true` → 有活持有者 → 排队；同机 pid 已死 → 判陈旧 → 直接新会话，
     回执写 `sessionRecovered`。**不许**用"租约表里查不到"当陈旧依据（单轮 run 不写租约，会误杀）。
   - 异机/无法探活 → 按"有活持有者"保守处理（排队上限后换新会话），不做 TTL 强夺。
3. **daemon 收敛（治 P3）**
   - `daemon-registry.json` 已存 `configDir`；现回收要求 `ownerGone`，而 `/reload` 后
     `ownerPid/ownerProcessStart` 都不变 → 永不回收。给它增一个**模块实例标识**字段，
     回收判据加一条"owner 活着但 instanceId ≠ 当前模块实例，且 configDir 不在当前在用集合里"。
   - 风险：instanceId 必须每次模块初始化唯一；必须知道"当前在用哪些 configDir"，否则会误杀
     别的 profile 的活 daemon（`warm=true` 复用被破坏）。

### B（否）：每进程独占 daemon —— 已经是现状（进程内 Map）

### C（否）：保持共享 + 重试 —— P1 已有止血（丢上下文），但 P2/P3 完全不管

### D（否）：冲突时另起 daemon —— E1/E2 证明冲突与 daemon 数量无关，且 P3 说明 daemon 已经太多

## 5 对比

| 项 | P1 同进程同会话 | P2 跨进程同会话 | P3 daemon 泄漏 | 实现量 | 可关 |
|---|---|---|---|---|---|
| **A′**（租约覆盖 + daemon 收敛 + 陈旧兜底） | ✅ | ✅ | ✅ | 小~中 | ✅ |
| B | ❌（已是现状） | ❌ | ❌ | 0 | — |
| C | 🟡（I-077 换会话） | ❌ | ❌ | 0 | — |
| D | ❌ | ❌ | ❌（更糟） | 大 | 难 |

## 6 拍板与验收

**拍板项**：是否采纳 A′ 三件套；以及 **P1 排队上限**（默认 30s）与**跨进程是否也排队**（建议是，代价是同会话串行）。

验收口径（选 A′ 后照此落地，判定类用例走原始形态）：

1. 同进程两个 run 争同一 thread：一个拿到、另一个排队并在 `progress.log` 留痕；
   反向断言：普通失败不得被判成会话冲突（不许因此多跑一轮）。
2. 跨进程（两个独立 node 进程，同 configDir、同 threadId）：只有一个拿到租约，另一个排队；
   反向：不同 thread 并行不受影响（E1 已证明现状可并行，不许回归）。
3. daemon：`/reload` 后不得新增存活 daemon；`ps` 计数在 Pi 结束后回落；
   反向：同一 configDir 的正常派发仍复用 daemon（`warm=true` 不被破坏）。
4. 陈旧 slot：持有者已死时直接新会话且回执写明 `sessionRecovered`。
5. **codex 抢 writer 反向用例**：另一个进程持有活租约时，我们的 resume 只退避、**不许**发 `thread/unsubscribe`；
   只有持有者 pid 已死/租约过期才允许解锁（用例里用注入的 lease 表模拟两种状态）。
6. 闸门：`quick-check` → `verify-by-name`（0 新增失败）→ `smoke`；文档同步 README/ISSUES/DEVLOG。

## 7 不做

- 不做跨机强清，也不做"按 TTL 接管"：`thread-lease` **当前没有 TTL**，`ownerAlive` 对异机恒为 true。
  异机持有者的处置是"保守当活 → 排队上限后换新会话"，不抢、不强清（抢 writer 的代价见 P4）。
- 不为老目录写迁移。
- 不把 `aborted_streaming` 塞进本决策（另开 issue，先定位是 abort 竞态还是心跳超时）。

## 8 独立评审结论（只读评审 agent，2026-12-13）

采纳的三处改造（其余照原文）：

| # | 评审指出的问题 | 采纳后的做法 |
|---|---|---|
| R1 | **租约释放点与 SDK 会话槽释放不同步**：`session-loop.ts:167-170` 的 `releaseThreadLease` 早于 `liveSession.close()`，而 SDK 的 `sessionSlots` 是在 `query.close()`（`sdk-qoder.ts:471/535`）里释放的 → 锁已放、槽仍 open，下一个 resume 拿到租约照样撞 `SESSION_ALREADY_OPEN` | 租约释放挪到 `query.close()` settle 之后；验收里加一条"关闭未完成时第二个 run 必须排队而不是拿到租约" |
| R2 | **陈旧判据不能用"租约在场"**：单轮派发/续跑**不写租约**，一个真在飞的 run 在租约表里查无 → 被判陈旧 → 直接新会话（丢上下文 + 与在飞 run 双写） | 判据换成 `attempt.json.ownerPid + processAlive`；日志 phase 只作留痕 |
| R3 | **daemon 收敛缺实例标识**：`reap` 判孤儿要 `ownerGone`，而 `/reload` 后 `ownerPid/ownerProcessStart` 不变 → 永不回收；原文只说"owner 活着但不属于当前模块"没指明标识来源 | `DaemonRecord` 增模块实例标识；回收判据 = owner 活 + instanceId ≠ 当前 + configDir 不在当前在用集合；收之前仍按 `processStart` 二次核对防 pid 复用 |

评审同时确认（与本文 §1/§2.5 一致）：`already open` 只在同进程同 `DaemonConnection` 内抛；
`runQoderSdk` 经模块级 `daemons` Map 复用同一连接（`sdk-qoder.ts:274/367-402/458`）；
`thread-lease` 是 `openSync(...,"wx")` 的跨进程文件锁，扩到所有 resume 路径后跨进程互斥成立；
租约键用 `threadId` 单键就够（sessionId 是 UUID 全局唯一），`(configDir, threadId)` 只是冗余。

评审未覆盖、由本轮补测的：codex 的 `already has an active writer` 是**跨进程**互斥、
同一条连接内 resume 同一 thread 是**允许**的（§2.5），所以 codex 侧真正要治的是 P4（抢 writer）。

## 9 实施记录（2026-12-13，三个提交）

| 步 | 提交 | 内容 | 验收 |
|---|---|---|---|
| ① codex 不许抢 writer | `c82163b` | 新增 `run/thread-holder.ts`（本机活持有者的唯一判据：租约 → `attempt.json` ownerPid+判活）；`app-server.ts` 的注入点 `hasLiveThreadLease` → `hasThreadHolder` | `thread-holder.test.ts`（5 条，含 4 条反向）+ `20261213-codex-writer-steal.test.ts`（有持有者 0 次 unsubscribe / 证明没人持有则解锁 / 非 writer 冲突不解锁） |
| ② 租约覆盖所有 resume 路径 + 关闭屏障 | `344242d` | `session-loop.ts` 去掉 `maxTurns>1` 门控、键统一 runId、有界排队（`PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS`，默认 30s，0=不排队）、释放挪到 `liveSession.close()` 之后；新增 `bridge/session-close-barrier.ts`（把 `cancel` 在飞那段也纳入屏障）；`daemonEnv`/两指纹抽到 `daemon-env.ts`（该文件超 450 行，只减不增） | `20261213-thread-lease-covers-resume.test.ts`（持有/释放顺序/排队留痕 0 次 attempt/不同 thread 不互扰）+ `session-close-barrier.test.ts` + `daemon-env.test.ts` |
| ③ daemon 收敛 | `3083445` + `14190a7` | registry 增 `REGISTRY_INSTANCE_ID`/`instanceId`；回收增两条判据：①本进程的上一个模块实例（/reload）遗留 ②本进程子 daemon 且未登记当前实例（老版本连登记都没有，原本两档都够不到） | `reap-daemons.test.ts` 新增 4 条（含"另一个活着的 Pi 绝不许碰"反向断言） |

**实施中发现的额外事实（已写进代码注释）**：
- `sdk-attempt` 的收尾有 `Promise.race([cancelSession(), 5s])`——超时后 cancel 仍在飞、会话槽还是
  `open`。SDK 只对 `state==="closing"` 排队，所以这段必须由我们自己的屏障兜住（②的第二项）。
- 跑完才拿到 threadId 的全新会话，租约是**后续**保护；claim 失败不能把已经干完的活判废
  （否则"活干完了却记 failed"）。该分支只留 `progress.log` 痕迹。

**未覆盖/遗留**：
- 本机现存 19 个"老代码起的、连登记都没有"的 daemon：新判据只在**同一个 Pi 进程**下次加载时
  才够得到它们（需要那个 Pi `/reload` 到新代码）。旧 Pi 退出后它们会落进 heuristic 档（手动
  `/agent cleanup --yes`）。
- `aborted_streaming` 仍未定位（本决策已排除"别的进程打断"），另开 issue。
- 跨机持有者仍按"保守当活 → 排队上限后换新会话"处理，不做跨机 TTL 强夺。

