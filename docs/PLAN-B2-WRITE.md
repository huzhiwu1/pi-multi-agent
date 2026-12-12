# PLAN：B2 提问写端异步化（删 questions.json）

> 侦察（只读）产出 + Pi 裁决。目标：**日志是唯一真相，进程内缓存兜同步读端**，
> 然后 `questions.json`、`question-hydrate`、`question-reconcile`、`question-snapshot`
> 与 `PI_MULTI_AGENT_QUESTIONS_FROM_JOURNAL` 一起退役。

## 0 Pi 的裁决（4 个产品分叉，按 AGENTS.md 五条原则）

| 分叉 | 裁决 | 依据 |
|---|---|---|
| 端口不可用时 `finish` 怎么办 | **失败收尾**：run→`failed`、`retryable=false`、error 写明「提问通道不可用」；不再挂在 `awaiting` | 单一源 + 可回溯：没有账本就等于没有提问，装作在等是假状态 |
| `notifiedAt` 去重 | **加 `notified` 日志事实**（跨重启不重复通知），不用进程内标志 | 可回溯；进程内标志重启就丢 |
| 存量 `questions.json` 要不要迁移 | **不迁移、不读**（升级后旧待答不可见），README 写清代价 | 不做旧版本兼容 |
| 启动 hydrate 空窗（footer 短暂 0 待答） | **接受**，hydrate 完成后重画 footer | 逐帧正确不值得引入双读源 |

## 结论
写端改异步完全可行：日志（port.recordQuestion）已具备锁内追加与 seq 链，读端只有 footer/alt+a 两条必须同步的路径，进程内缓存可兜住；questions.json 与 question-hydrate/reconcile/snapshot 三件过渡件可整体删除。4 个产品分叉列为 blocker。

## A 读端盘点（同步，7 处）
| 读端 | 位置 | 动机 | 可否容忍异步 |
|---|---|---|---|
| footer 计数 | ui/agent-status.ts:95 `state.questions?.open?.()` | 渲染路径，同步 | 不能改 async；用缓存，降级=启动空窗显示 0 待答 |
| alt+a 选择器 | ui/answer-ui.ts:33 `questions.open()` | handler 虽 async，但 open() 本身同步 | 可改 async（调用点在 async 内），但保持同步成本更低 |
| /codex status 列表 | ui/commands.ts:181 `questions.listing()` | 展示 | 同上 |
| /codex answer 交互 | ui/answer-ui.ts:138、ui/answer-tool.ts:43 `answerQuestion`→peek:383/consume | 消费前查 | 全链路已 async，consume/peek 改 async 无阻力 |
| 回执/通知 | ui/receipt-view.ts:107,116、ui/commands.ts:99、run/detach-job.ts:111、ui/answer-tool.ts:51 `claimNotifications/renderNotification` | 结果渲染 | 读走缓存（同步）；notifiedAt 去重改日志事实或进程内 |
| /codex runs 回收 | ui/commands.ts:131 `recover()` | 启动/命令时回收 | 改 async（调用点 async） |
| 待裁决登记/答 | ui/discuss-decide.ts:148 `askDecision`、ui/decision-answer.ts:36 `markAnswered` | 写 | 改 async；registerDecisionQuestion 变 fire-and-forget（本就有 try/catch） |
另：`current()`（questions.ts:81-93）与 consume 的同 thread 冲突检查（questions.ts:278-283）仍读 meta.json——meta.json 本任务不删，保持同步可用。

## B 写端盘点（同步写 questions.json，5 处）
| 写端 | 位置 | 动作 |
|---|---|---|
| finish | ui/questions.ts:184-258，落盘 :238 | 取消旧 open + push 新问题（locked+atomic） |
| consume | ui/questions.ts:259-319，落盘 :305，另 patch meta.json :312 | 标 answered + enqueued |
| renderNotification | ui/questions.ts:320-334，落盘 :330 | 写 notifiedAt 去重 |
| askDecision | ui/questions.ts:345-380，落盘 :372 | 登记待裁决 |
| markAnswered | ui/questions.ts:389-410，落盘 :400 | 待裁决标已答 |
| recoverQuestions | ui/questions.ts:132-172 | 孤儿标 orphaned（meta.json）+ cwd 失效问题标 cancelled |
双写钩子已在各写端落盘后调用（onAsked/onAnswered/onCancelled → mirrorQuestion → port.recordQuestion，日志是第二份事实）。

## C 每个读端怎么办（写端异步后的选择）
统一方案：**进程内缓存 + 启动 hydrate + 写后失效**。
1. 同步读端（open/listing/peek/claimNotifications/footer）：服务缓存 Map<questionId, Question>。降级：hydrate 完成前 open()=[]（footer 短暂 0 待答）；hydrate 完成后调 refreshAgentStatus 重画。最坏：端口不可用时缓存永远空、提问通道不可用（见 blocker 1）。
2. 写路径：**先写日志、成功才更新缓存**（durability-first）。finish 里「取消旧 + 问新」需要 port 新增批量写（单锁内多事实追加），否则崩溃在两步之间会残留旧 open（多催）。
3. consume：answered 事实必须在 port 锁内 check-and-append（新方法 claim），否则两个 Pi 会话会重复消费同一问题、重复派发。
4. recover：孤儿判定（meta.json+process.kill）保持同步；cwd 失效取消改 async 写日志。
5. notifiedAt：两个选择——加 `notified` 事实（跨重启不重复通知，推荐）；或进程内去重（重启后可能重复通知一次）。
6. 纪元校验：questionsFileEpoch 删除，改进程内单调写计数（hydrate 完成时若期间有写则丢弃快照重读）。

## D 最小改动面（签名变化）
| 函数 | 变化 | 调用方 |
|---|---|---|
| `finish(result,args)` | → async | runner-settlement.ts:103（finishRun → async）；runner.ts:234-244（onFinish 改 await）；orchestrator.ts:419 + result-post.ts:77-80（settleAwaiting 回调改 async）；测试 |
| `consume(ref,answer,…)` | → async | answerQuestion（ui/questions.ts:450，已 async）；测试 |
| `askDecision(input)` | → async | discuss-decide.ts:148（改 void+catch）；测试 |
| `markAnswered(ref,answer)` | → async | decision-answer.ts:36（answerDecisionQuestion → async，调用点 answerQuestion 已 async）；测试 |
| `recover()` | → async | answerQuestion:446、answer-ui.ts:61、commands.ts:131（全 async）；测试 |
| `createQuestions(root, source?, hooks?)` | deps 改 `{ write(facts[]), claim(runId,qid,answer), hydrate(), ensure() }` | state.ts:65-93（唯一装配点）；测试 fixture |
| `Questions` 类型形状 | **保留**同名同成员（open/listing/peek/claimNotifications/renderNotification/settleDag 签名不变；finish/consume/askDecision/markAnswered/recover 返回值变 Promise） | runner-hooks.ts、runner.ts、runner-settlement.ts、receipt-view.ts、decision-answer.ts、answer-ui.ts、answer-tool.ts、core/types.ts 均为类型引用，编译期自动跟 |

## E 删掉清单
1. questions.json 读写：questions.ts:51-58（read/atomic）、61-63（path/load）、64-72（locked）、75-80（all）、132-172（recoverQuestions 文件段）；净减约 170 行（现 540→约 370，回到 450 上限内）。
2. orchestration/question-hydrate.ts + test（reconcile 闸门与文件纪元全废）。
3. orchestration/question-reconcile.ts + test（readFileQuestions/reconcileQuestions/backfillQuestions 全废）。
4. orchestration/question-snapshot.ts + test（toQuestion 映射并入 questions.ts）。
5. enable.ts:78-88 启动自动回填；orchestration-command.ts:17-39（questions 分支）与 64-73（backfill 分支）。
6. state.ts:26、46-49、91 快照装配；core/types.ts:558-559 `orchestrationQuestions` 字段；环境开关 PI_MULTI_AGENT_QUESTIONS_FROM_JOURNAL（README.md:252、state.ts:47）。
7. mirror.ts:129-135 `mirrorQuestion` + `MirrorQuestionFacts`（改装配后无调用方；ensureOrchestrationPort/flushMirror/track 留给派发用，不动）。
8. question-journal.ts:120-125 `QuestionJournalHooks`（被新 deps 取代）。
9. b3-audit.ts:36 DERIVED_FILES 移除 questions.json；b3-audit.test.ts:23-26、101、159 更新。
10. 文档同步：README、TRACEABILITY B2、TECHNICAL-DESIGN:680-682、PI-INTEGRATION.md:42。

## F 风险与契约用例（每类一条）
| 风险 | 契约用例（test/regressions/ 或同名 .test.ts） |
|---|---|
| 答复丢失：answered 写日志失败 | consume 写失败 → 抛错、问题保持 open、可重试；反向断言：普通校验失败不得改变状态 |
| 重复消费：两会话同答 | claim 并发两次同一 questionId → 恰好一个 claimed=true 且不派发第二次 |
| 崩溃后「已答」：写日志成功后崩溃 | answered 事实落日志、缓存未更新 → 重启 hydrate 读回 answered（不复活、不多催） |
| 离线/端口不可用 | finish 的 record 失败 → run 置 failed + retryable=false + error 写明「提问通道不可用」（不再是 awaiting 挂着） |
| 启动空窗 | hydrate 完成前 open()=[]；await ready() 后 open()=N；ready 后触发 refresh |
| finish 原子性（取消旧+问新） | 批量写中途失败 → 不留「旧的已取消新的没出现」半状态 |
| 跨传输一致性（AGENTS.md:151） | 同一 finish 输入在 exec（runner-settlement）与 app-server（orchestrator settleAwaiting）两条路径产生同一日志事实与缓存条目 |

## G 不做什么
1. 不删 meta.json 及其 questionRevision/status（consume 的 patch 与 current() 仍依赖；属 B3 后续批次）。
2. 不动派发侧 mirror（mirrorIntent/mirrorSettled/ensureOrchestrationPort/flushMirror 全保留）。
3. 不读/不迁移存量 questions.json（用户已裁决不做旧版本兼容；升级后旧待答不可见，代价写 README）。
4. 不把 footer/alt+a 改成 async（缓存保持同步读）。
5. 不做 B2 其余项：requestId 去重、dropped 进回执、steer/ask/answer 全量改 Submission。
6. 不动 settleDag（写 DAG manifest，非提问存储，finalize.ts:22 继续用）。

## H 执行步骤（照做顺序）
1. port.ts:560-590：新增 `recordQuestions(facts: QuestionFacts[]): Promise<void>`（单 withAppendLock 内批量续 seq）与 `claimQuestionAnswer(runId, questionId, answer): Promise<{claimed: boolean}>`（锁内读 fold 判定 open 才追加 answered）——验证：port.test.ts 新增批量原子性与并发单赢家两用例。
2. question-journal.ts：QuestionPayload 加 `kind:"notified"` 事实，foldQuestions 补 notifiedAt（若选事实方案）——验证：question-journal.test.ts。
3. ui/questions.ts：删 A/E 所列文件 IO；内建 Map 缓存 + 写计数 + `ready()`；finish/consume/askDecision/markAnswered/recover 改 async；open/listing/peek/claimNotifications 保持同步读缓存；新增 `QuestionsDeps` 类型与 `mapQuestionState`（吸收 snapshot 的 toQuestion）——验证：questions.test.ts 重写（fixture 改为真实 port + 临时 storage）。
4. state.ts:65-93：deps 闭包内用 ensureOrchestrationPort 惰性开端口，write 走 port.recordQuestions/recordQuestion、claim 走 claimQuestionAnswer、hydrate 走 port.journalQuestions→foldQuestions；删快照与开关——验证：state.test.ts/wiring.test.ts。
5. runner-settlement.ts:103 finishRun→async；runner.ts:234-244 onFinish await；result-post.ts:77-80 settleAwaiting 回调→async（orchestrator.ts:419 跟）——验证：对应单测。
6. decision-answer.ts:16-50、discuss-decide.ts:145-158 改 async 调用。
7. 删 question-hydrate/reconcile/snapshot 三模块+测试；enable.ts 回填段；orchestration-command.ts 两分支；mirror.ts mirrorQuestion；b3-audit 更新。
8. README（删 252 行开关、写升级代价）/TRACEABILITY B2/TECHNICAL-DESIGN/PI-INTEGRATION 同步。
9. 闸门：pnpm run check:fast → node scripts/verify-by-name.mjs → bash scripts/smoke.sh → CI。

## I 新增标识符
- `recordQuestions`：port 方法，批量追加提问事实（finish 的原子取消+提问）。
- `claimQuestionAnswer`：port 方法，锁内判定 open 后追加 answered，返回 claimed（跨进程防重复消费）。
- `QuestionsDeps`：ui/questions.ts 类型，createQuestions 的注入契约 {write, claim, hydrate, ensure}，替代 QuestionJournalHooks。
- `mapQuestionState`：QuestionState→Question 映射（原 snapshot.toQuestion 迁入）。
- `ready()`：缓存 hydrate 完成的 Promise，answerQuestion/recover 先 await。

## J 验证
本轮只读，未跑命令（任务要求不改文件、不跑写盘命令）。tests 字段见下。

## K blocker（必须由人裁决）
1. 提问通道从此依赖编排开关（默认关）：编排关时 finish 是置 failed（提问不可用），还是自动惰性开启（ensureOrchestrationPort 已有）？推荐惰性开启，失败才判 failed。
2. 只读模式（journal 被别的活进程占用）：提问无法落盘，finish 置 failed——接受吗？
3. 存量 questions.json 待答升级后永久不可见（不做兼容的代价）：README 怎么写迁移提示（升级前先 /codex orchestration on + backfill --apply）？
4. notifiedAt 去重：加 `notified` 日志事实（跨重启不重复）还是进程内去重（重启后可能重复通知一次）？推荐加事实。