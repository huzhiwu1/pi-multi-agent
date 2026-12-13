# B4 最后两项：会话只存指针 / 去硬报告 schema（先推演，再落地）

> 状态：**A 与 B 均已落地（2026-12-13）**：A = 会话只存指针；B = 去硬报告 schema（含 merge fail-closed）。
> 实施细节见 §6 与 DEVLOG；评审结论见 §8。
> 本文件只写推演与方案，未改代码。评审通过后按 §6 的顺序实现，每步独立提交。

## 0 两项各是什么（对齐 PROPOSAL §6.8.3 / B4 ①）

| 项 | 现在 | 目标 |
|---|---|---|
| **A. 会话只存指针** | 我们自己维护第二份会话索引 `~/.pi/agent/codex-threads.json`（`store/threads.ts`）：`name → {threadId, cwd, sandbox, lastActiveAt, runs}`，在每次 attempt 与 chain 收尾时写 | 删掉这份索引。会话事实只认**指针**：`attempt.json.threadId` / 回执 `evidence.threadId` / 编排日志 settled 的 `threadId`。名字→会话的解析改查日志。老文件不读不迁（原则 2） |
| **B. 去硬报告 schema** | `validateReport` 会把"答复不是合法 JSON / 缺字段 / 多字段 / 规则不符 / changedFiles 对不上"判成**失败**，然后走格式返工（`repairReport`，实测每条 qoder 任务多烧 3~5 credits） | 这些**形状类**判据不再判失败；只保留两条硬边界：**安全**（越界 / 改只读文件 / 基线漂移）与**验收**（verify 命令）。`submit_report` 通道保留（结构化更好用，但**不强制**）；格式返工相位删除 |

两项都不做兼容层（老 `codex-threads.json` 留在盘上但无人读）。

## 1 场景推演 A：会话指针

### A1 简报链（`chain: [...]`，带 `name`）
- **今天**：chain 收尾把 `name → threadId` 写进 `codex-threads.json`；下次 `resume: "<name>"` 由 `session-loop.resolveSessionResume` 查这个文件。
- **改后**：`resume: "<name>"` → 查编排日志 settled 事实（`name` + 最近一次 `threadId`）。命中就 resume，未命中报错并列出最近 N 个可用名字。
- **风险/降级（评审修正）**：日志 settled 是终态摘要（G14a：终态永久 + 归档），所以正常情况够用；但"回执兜底"**不成立**——回执按 runDir 键控，没有 name 索引，按名字查回执得全扫 `RUNS_DIR`。真实降级是：日志不可用 → 名字解析**直接失败**，错误文案指引用 runId 或 `/codex runs` 列表（该列表同样来自日志；日志没了就列 run 目录）。
- **实现捷径（评审建议）**：`resolveSessionResume` 与 `/codex runs` 列表都复用 `store/recent-runs.ts` 已有的同步日志读（`readAllJournalRootsSync`），不新写一套；`fork` 判定要的 `record.cwd` 用 journal settled 的 `cwd`（`finalize.ts` 已写）。

### A2 `/codex resume <run-id|latest>`
- **今天**：`core/resume-run.ts` 已经只读 `attempt.json` / 回执（C1 之后不再碰 threads.json）→ **改后无影响**。

### A3 多轮 turn（`maxTurns > 1`）
- **今天**：`session-loop` 每轮用上一轮 `result.threadId` 直接续，`loadThreads` 只用于 A1 的名字解析。
- **改后**：同上，无影响。

### A4 `/reload` 之后、老 `codex-threads.json` 还在
- **今天**：新会话继续读它（可能读到几天前的旧映射）。
- **改后**：不读。用户若用旧名字 resume，会得到"未找到会话「X」。最近可用：…"——这是**可见的行为变化**，必须写进 README 与回执 `next`。

### A5 提问/答案恢复（`question.threadId`）
- **今天**：`question.threadId` 在提问时写入日志账本，答复直接用 `spec.resume`。
- **改后**：不变（本来就不经过 threads.json）。

### A6 跨会话（两个 Pi）
- **今天**：两个 Pi 各写同一个 `codex-threads.json`（`saveThreads` 是整体覆盖，last-writer-wins）→ 名字映射会互相冲掉。
- **改后**：日志是多写者安全的（append-only + 每 owner 一个根）。**这是删除的额外收益**。

**A 的结论**：删除是净收益；唯一需要补的是"名字→会话"的解析路径（日志优先、回执兜底）与错误文案。

## 2 场景推演 B：去硬报告 schema

### B1 qoder 散文答复（最常见）
- **今天**：散文 → `invalid-json`/`missing-field` → 判 repairable → 返工一次（3~5 credits）→ 仍不合格则 `failed`，产物齐全却判废。
- **改后**：散文就是交付物。终态 `completed`；回执 `reportIndex` 为空；产物仍从 `validation.actualFiles`（git diff）与工作区快照生成。**省掉一次返工**。

### B2 codex 结构化报告（`--output-schema`）
- **今天**：JSON 合格 → 通过。
- **改后**：不变（结构化是"更好的输入"，但不再是门槛）。

### B3 agent 卡住要人决策（`status: blocked` + blocker + nextStep）
- **今天**：契约要求 `blocker`；`ui/questions.finish()` 解析后建提问 → `awaiting`。
- **改后**：**必须保住**。策略：`submit_report` 工具与 brief 里的报告契约**照旧告诉它怎么写**；`finish()` 仍按"解析到 blocker 就建提问"。区别只是"它不按格式写"不再判失败。
- **风险（对多 agent 协同最重要的一条）**：散文-only 的 blocked 答复不会生成提问，用户看不到"它在等人"。**缓解**：① 保留 `submit_report` 通道并在 brief 里说明"要人决策时请用它"；② 回执在"看起来像 blocked 但没有结构化 blocker"时写一条 `next` 提示把人引到 `/codex log`；③ 不做文本猜测（不拿散文关键词当 blocker，避免误建提问）。

### B4 agent 越界改动 / 改只读文件
- **今天**：`escape-repo` / `protected-path` / `read-only-changed` → 失败。
- **改后**：**不变**（安全边界保留）。这是"去 schema"与"去掉全部校验"的分界线。

### B5 验收命令失败
- **今天**：`verify-failed` → 失败。
- **改后**：不变。

### B6 格式返工相位删除后的连带
- `retry-phase.ts` 里 `repairReport` 的触发条件（`useV2 || repairable`）不再存在 → 删除该相位。
- `run/validation.checkRepairWorkspace` / `repair-changed-workspace` 随之无用 → 删除。
- `core/report-repair.ts`、`reportContractViolations`、`validateReportSchema/Rules`（若无人用）删除；`parseAgentReport` **保留**（展示、提问、立场解析都要它）。
- 回执字段 `reportRepairs` 变空（保留类型，老回执仍可读）。

### B7 合并门（`/codex merge`）
- **今天**：`merge-gate` 读 `validation.actualFiles`（C1 之后已改为 git diff 口径）+ `structured` 的 blocker/status 作补充。
- **改后**：只用 actualFiles；`structured` 缺失时不阻塞合并。需要确认 `core/merge-gate.ts` 里没有"必须有 structured"的分支（§3 待核）。

### B8 brief 与回执文案
- brief 现在写"按第 7 / 7.1 节交报告"。改后要改成"**建议**用 `submit_report` 交结构化报告（便于合并与提问）；不交也能完成，但会失去结构化字段"。措辞不能变成"必须"，也不能让 agent 以为"不交就失败"。

## 3 落地前必须核实的四件事（已核查，留证据）

**① `codex-threads.json` 的全部读写点**（`grep loadThreads|THREADS_FILE`）：
- 读：`run/session-loop.ts:210`（`resolveSessionResume` 按名字/ID 解析）、`ui/commands.ts:217`（`/codex runs` 尾部列出最近会话）
- 写：`run/orchestrator.ts:562`（chain 收尾）、`run/orchestrator/sdk-attempt.ts:163`（每 attempt）
- 类型/常量：`core/types.ts:453 ThreadRecord`、`core/config.ts:33 THREADS_FILE`
→ 删除要改 2 个读点（都改查日志）+ 2 个写点（直接删）+ 类型常量清理。

**② `validateReport` 的 code 分组**（逐条写死，不凭印象）：
| 组 | code | 出处 | 去 schema 后 |
|---|---|---|---|
| 形状 | `invalid-json` | validation.ts:252,260 | 不再判失败（写进 errors 作诊断） |
| 形状 | `missing-field` / `invalid-field` / `unexpected-field` / `report-rule` | validation.ts:117-132 | 同上 |
| 形状（**有争议**） | `changed-files-mismatch` | validation.ts:216 | 见下 |
| 安全 | `escape-repo` / `protected-path` / `read-only-changed` / `base-drift` / `repair-changed-workspace` | validation.ts / checkRepairWorkspace:347 | **保留**（同时 `repair-changed-workspace` 随返工相位一起删） |
| 验收 | `verify-failed` / `verify-changed-workspace` / `missing-final` | validation.ts:440,451,324 | **保留** |
| 审计（今天就不判失败） | `scope-drift` | validation.ts:186 | 保持审计 |

`changed-files-mismatch` 的**最终口径（评审拍板后）**：**按来源分流**，不搞一刀切——
`parseAgentReport` 让 `proseFallback` 的产物带上"来源=散文"，散文兜底时**跳过**该判据（散文本来就没有 changedFiles，拿它比对是错标尺）；
显式结构化报告仍保留**硬失败**（它是"改了不报"的唯一拦截点：`actualFiles` 只能证明盘上有什么，证明不了它有没有诚实自报）。
另补一条计划漏项：`report-not-completed`（`validation.ts:291`，自报 partial/blocked 时推入）归**形状组**——不再让 `ok=false`，但 blocked 的解析要照旧进提问。

**③ `structured` 为空时的降级（评审逐处核完；前提本身要修正）**：
先修正前提：`proseFallback`（`core/report.ts:243-257`）对任何 >20 字符的散文都合成 `status:"completed"`、`changedFiles: []`，
所以**"structured 为空"几乎不发生**，真问题变成"散文被合成为 completed"。逐处结论：`core/merge-gate.ts`、`store/memory.ts:119`、`store/ledger.ts:68`、`store/receipt.ts:289`、`run/orchestrator/finalize.ts:101`、`run/report.ts:118/163/170` 都读 `structured.changedFiles`。| 处 | 评审结论 | 修法 |
|---|---|---|
| `core/merge-gate.ts` + `ui/merge-action.ts:71` | **确认静默放行，且比预想更糟**：`declared` 取 `receipt.reportIndex.status`（散文合成 completed）→ blocked 的散文答复**带补丁会被自动合入主干** | 回执加 `reportIndex.statusSource`（prose/structured）；merge 门对"prose-completed 且 actualFiles/patch 非空"**fail-closed**，要求 `--force` 并引导看 report.md |
| `orchestrator/finalize.ts:101` | 确认静默零（TaskCompleted.changedFiles 只取 structured） | 改 `actualFiles` 口径 |
| `run/report.ts:118` | **误分类**：`isReadOnlyProbe` 用 structured.changedFiles，散文任务真改了文件却被判"只读探针"，把 partial 告警静默压掉 | 改 `actualFiles` 口径 |
| `run/report.ts:163,170` | 纯展示层静默零（不显示改动） | 改 `actualFiles` 口径 |
| `store/ledger.ts:68` | 台账"改动："行丢失（status 行还在） | 回退 `actualFiles` |
| `store/memory.ts:119` | 无问题（已是并集） | — |
| `store/receipt.ts:289` | 产物索引不丢（artifacts 走 actualFiles）；风险在 status 合成（见上表第 1 行） | 见第 1 行 |

**④ 散文-only 的 blocked（评审：原三条缓解不足，已改）**：
`ui/questions.finish()` 只认 `parseAgentReport` 出的 `blocker/nextStep`，散文兜底 blocker 为空、status 被合成 completed → 不建提问；
而 `next` 是 `NEXT_BY_STATUS` 静态映射（completed → null），所以"回执 next 提示"**在代码里没有实现点**。换成三条只用磁盘事实的补法：
a) brief 里把"**要人决策/未完成时必须用 `submit_report` 声明 blocked/partial**"保留为硬要求（放宽的只是"完成汇报"的形状，不是"状态声明"）；
b) 回执 `reportIndex.statusSource` + merge 门对 prose-completed（有改动/补丁）fail-closed（同 ③ 第 1 行）；
c) `questions.finish` 增确定性判据：completed 且没有显式 submit_report 且 `actualFiles` 为空且无 patch → 按 §4 的"产物存在性"口径处理（`noArtifactByDesign` 只能显式声明）。零文本猜测。

## 4 反证/止损条件（命中就停手回到本文件重定）

- 删掉 `codex-threads.json` 后，`/codex resume <name>` 的失败率上升（日志解析不到名字），且没有可接受的错误文案 → 回滚 A。
- 去 schema 后出现"任务 completed 但工作区零改动、也没有任何产物"的比例上升（说明我们在把"没干活"当成功）→ 必须补一条**产物存在性**判据（`noArtifactByDesign` 只能由 agent 显式声明）。
- 越界/只读/验收三条中任一条被误放宽 → 立刻回滚 B 的对应部分。
- **合成 completed 放行合并**：任何"终态 completed 且 reportIndex 来自散文兜底、且实际有改动/补丁"的 run 在 `/codex merge` 未被拦 → 停手回滚 B 的 merge 部分（这是 blocked-被-当-completed 的唯一出口）。
- **prose 任务的改动被当成零**：`/codex runs`、台账、TaskCompleted 事件里散文任务显示"零改动"而盘上确有改动 → 停手修口径（已在 ③ 逐处列出）。
- **提问静默消失**：出现"agent 明明在等决定、但既没有提问也没有 failed"的 run → 停手补 ④c。

## 5 验收（选做后逐条给证据）

| 步 | 用例 |
|---|---|
| A | ① chain 写名字后 `resume: "<name>"` 能续上（日志解析）；② 删掉 `codex-threads.json` 后同一用例仍过（对账）；③ 未知名 → 错误文案列出最近可用名字；④ 老文件存在但无人读（反向断言：写入它不影响行为） |
| B | ⑤ 散文-only completed → `completed`、无 repair（`reportRepairs` 空）、回执有 actualFiles；⑥ 结构化 JSON 仍 `completed`；⑦ blocked + `submit_report` → 仍 `awaiting` 并建提问；⑧ 越界 / 只读 / verify 失败三条**仍判 failed**（反向断言，防"去校验"过头）；⑨ repaired 相位删除后不再出现 `report-repair` 目录与 `report-attempt-2.md` |

闸门：`node scripts/quick-check.mjs` → `PI_TEST_OUT=$HOME/.cache/pi-test-<x> node scripts/verify-by-name.mjs`（0 新增失败）→ `bash scripts/smoke.sh`。

## 6 实施顺序（各一个提交）

1. ~~**A**~~ ✅（`b4a`: 新增 `store/session-index.ts`；`resolveSessionResume`/`/codex runs` 改日志投影；
   删 `store/threads.ts`、`THREADS_FILE`、两处写端、`ThreadRecord`/`resumeRecord`；README 与错误文案；
   用例 `20261213-session-pointer.test.ts` 四条含两条反向）。
2. ~~**B1**~~ ✅ 形状组不再进 `ok`/`accepted()`（只留诊断）；`changed-files-mismatch` 按来源分流；回执加 `statusSource`；合并门对散文 completed fail-closed；4 处改 `actualFiles` 口径。
3. ~~**B2**~~ ✅ 删返工相位（`report-repair.ts`、`reportRepairPrompt`、`shouldRepairReport`、两处 ctx.repair、prompt 追加）；brief 7.1 改"建议 + 状态声明是硬要求"。
4. **B3**（部分随 B1 完成）：4 处口径已改 actualFiles；`memory.ts` 原本就是并集；`receipt` 走 artifacts。
   剩余：`questions.finish` 的"completed 但零产物/无显式报告"确定性判据（见 §3④c），单列。

## 7 影响面 / 默认值 / 怎么关 / 跨环境

- **谁受影响**：所有派发（回执字段变少、格式返工消失）；用 `resume: "<名字>"` 的人（解析改走日志）。
- **默认值**：两项都**默认生效、无开关**（用户明确"不做兼容"）。
- **怎么关**：A 靠保留日志即可回退（threads.json 不再写，但代码里恢复写端是一次 commit 的事）；B 的"形状判据"保留在 `validation.errors` 里，真要收紧只需让它重新进 `accepted()`。
- **跨环境**：A 依赖编排日志可用（日志未启用时退化为"只能用 runId 或 UUID 形式的 threadId resume"）；B 对两传输一致（codex 的结构化只是更自愿）。

## 8 评审结论（已并入，2026-12-13）

评审（只读 agent，run `mxlrlr53`）**推翻了本文件一个前提**，其余四问给了可执行修正：

| # | 评审结论 | 并入位置 |
|---|---|---|
| R1 | **"structured 为空"几乎不发生**：`parseAgentReport` 的 `proseFallback`（`core/report.ts:243-257`）对任何 >20 字符散文合成 `status:"completed"`；真风险是"散文 blocked 被当 completed 通过 merge 门" | §3③（逐处表格）+ §2-B3 + §4 止损 |
| R2 | `changed-files-mismatch` **按来源分流**（结构化硬失败、散文跳过）；`missing-final` 归验收正确；漏了 `report-not-completed` | §3② |
| R3 | A 的"日志 → 回执"降级顺序不成立（回执无 name 索引）；降级应为"日志不可用即失败 + 指引用 runId"；两处读点复用 `recent-runs.ts` 现有同步日志读 | §1-A1 |
| R4 | 六处降级里 5 处有问题（merge 放行、finalize 零改动、report.ts 误判探针、ledger 丢改动、receipt 靠 artifacts 兜住）；memory 无问题 | §3③ |
| R5 | 多 agent 协同的原三条缓解不足（`next` 无实现点），换为 a/b/c 三条确定性补法 | §3④ |

**评审本身的教训**（记入 I-080）：这一轮 review run 又被判 `failed`（`missing-field: blocker/nextStep` + `changed-files-mismatch`），
报告正文完整但形状不合契约——**这正是本计划要去掉的那把标尺打在评审自己身上**。I-080 的优先级因此上调：
它挡住"用外部 agent 做评审"这条最常用的路。

