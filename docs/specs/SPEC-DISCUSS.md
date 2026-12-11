# SPEC-DISCUSS：多 agent 讨论（草案 v0.1，待评审）

> 状态：**定稿 v1.0（2026-12-10）**。实现按 P2~P5 分批，每批过四道闸 + 推送；默认关闭，不配置 = 行为零变化。
> 相关：`docs/ISSUE-WORKFLOW.md`（流程）、`docs/TECHNICAL-DESIGN.md`（分层）、`docs/DELEGATION-POLICY.md`（何时派）

## 1. 目标与非目标

**目标**：让多个 agent 就**同一个问题、同一份事实**给出立场，按固定议程收敛出一个可执行结论；
全过程有界（轮数/时间/预算）、可持久化、单方失败不阻塞，主上下文只收**决策卡**。

**裁判是必选件，不是可选项，而且裁判就是主 agent（Pi 自己）**：参与方（外部 agent）只负责给立场，
`decision` 只能由 Pi 落盘（`decide` 工具）。讨论可以有分歧、可以提前结束、可以降级，但**任何一条路径
都必须有明确的 `decision`**（包含显式的 `no-decision`）——"讨论完了没人拍板"是设计上的失败态。

**非目标**（明确不做，避免范围蔓延）：
- 不做自由聊天 / 无议程的多轮对话（发散与成本失控的来源）
- 不让 agent 互相读 thread（只通过结构化立场交换）
- 不把转录全文进模型上下文
- 不替代人的取舍：决策卡必须留出"未决分歧 + 翻转条件"
- 不用于实现类任务（那是 `chain` / `tasks` 的活）

## 2. 用户故事与适用判据

| 适用 | 不适用 |
|---|---|
| 架构取舍（拆不拆模块、换不换协议） | 实现类任务 |
| 跨仓契约该谁改、怎么改 | 事实查找（一个只读 agent 就够） |
| 根因有多个候选（锁 / 缓存 / 时序） | 时间敏感、必须几分钟出结果 |
| 方案 A/B 的技术风险对比 | 已有明确规范可查 |

**判据**：问题必须能写成"是否采纳某个 `option`"（决策型），否则退回普通派发。

## 3. 概念模型

| 概念 | 含义 | 谁负责 |
|---|---|---|
| **事实包 factPack** | 议程 + 事实 + 证据清单（`evidenceId` → `path:line` + 摘录）+ 约束 | 主 agent 一次采集，**所有参与者拿到字节相同的一份** |
| **议程 agenda** | `problem` / `options` / `criteria` / `mustAnswer` | 主 agent 写定，讨论中不可改（要改就重开） |
| **立场 position** | 五字段结构化回答（见 §5） | 每个参与者每轮一份 |
| **轮次 round** | R1 独立 →（如有分歧）R2 交叉 → 法官裁决 | 编排层 `run/discussion.ts` |
| **裁判（主 agent）** | **必选**。**Pi 自己**是唯一有权写 `decision` 的角色 | 不参战、不引入新事实、不给"各有利弊"式空结论 |
| **决策卡 decision** | 结论 + 证据 + 未决分歧 + 翻转条件 | 唯一进入主上下文的东西 |

角色差异只体现为 **lens**（事实相同、视角不同）：`reviewer`（挑刺）/ `implementer`（成本与可行性）/
`risk`（并发、回滚、迁移）/ `user-advocate`（体验与习惯）。

## 4. 状态机

```mermaid
stateDiagram-v2
  [*] --> prepared: 议定 agenda + 采集 factPack
  prepared --> round1: 并行独立立场（互不可见）
  round1 --> judging: 全员 verdict 一致 且 无新证据
  round1 --> round2: 存在分歧 且 轮数未满
  round2 --> judging: 达轮数上限 或 已收敛
  judging --> awaiting-decision: 交给主 agent 裁决（Pi 调 decide 工具）
  awaiting-decision --> decided: Pi 落盘 decision（唯一出口）
  awaiting-decision --> decided: 超时 → 规则聚合接任（decidedBy=rule-based）
  judging --> awaiting: 缺关键事实，必须问人
  round1 --> degraded: 存活参与方 < quorum(2)
  round2 --> degraded: 同上
  degraded --> decided: 单方结论 + 明确标注"非共识"
  judging --> blocked: 全员失败 / 超预算
  decided --> [*]
  blocked --> [*]
```

状态与终态都要落盘（与回执同规则：**任何终态都必须有话说**）。

## 4.1 对账契约（新功能必须继承，不许例外）

讨论和派发同一套账：**每一次"发起"都必须在磁盘上留下一条对应的"结果"**，失败也算结果。
这条不是建议，是验收项（`docs/TECHNICAL-DESIGN.md` §3.4 的横切契约 + `AGENTS.md` 的 DoD）。

| 发起 | 对应结果（必须存在） | 缺失时 |
|---|---|---|
| 一轮讨论（第 n 轮） | `discussion/r<n>.jsonl` 里**每个参与方一条**（含 `status:"failed"` / `"unparsed"`） | 该轮判未完成，不许进下一轮 |
| 某个参与方的派发 | 该方一条立场（成功）、`{status:"failed", reason}`，或 `{status:"unparsed", rawText}` | manifest 的 `dispatches` 与 jsonl 行数**必须相等**，不等即 `blocked` |
| 进入「待裁决」 | 一条 **Question**（`kind:"decision"`，带 `options`，可答、可超时、可取消） | 不许只存在内存状态：进程一重启就没人知道有东西等人决定 |
| 裁决（Pi 或人） | `decision.json`（原子写）+ 回执里的 `decisionSource/decidedBy` | 缺则 `blocked`，并在 footer 常驻「待裁决」 |
| 讨论终态 | 回执（五态）里必带讨论摘要与 `discussion` 目录指针 | 违反 SPEC-001 的 call/receipt 成对契约 |

**反例（真实发生过）**：派发侧曾出现"作业失败但没有结果"，UI 上就成了"没人跑却一直在收尾"。
讨论最容易重演同一个坑——所以这里把它写成**计数对账**：`dispatches == 成功条目 + 失败条目`，
不等就是 bug，不是"部分完成"。

## 5. 契约

### 5.0 裁判 = 主 agent（必选，唯一决策者）

**为什么是 Pi 而不是再派一个"裁判 agent"**（用户决定，附理由复核）：

| 维度 | Pi 当裁判 | 另派裁判 agent |
|---|---|---|
| 上下文完整度 | **最好**：它写过议程、读过仓库、知道用户到底要什么 | 只看到我们喂给它的摘要 |
| 成本 | 0 次派发（一次主会话输出） | +1 次派发 + 前缀 |
| 速度 | 不用等一轮冷启动 | 多一个 RTT |
| 偏袒风险 | 议程是它写的，可能护自己的方案 | 中立，但可能不懂背景 |

取舍已定：**要上下文完整度**。偏袒风险用"机械校验"压住（不是靠提示词）：

**裁决入口**：`discuss` 默认登记后台作业并立即返回 `runId`，讨论跑完后通过 `pi.sendMessage({ triggerTurn: true })`
唤醒主 agent，消息带 **L1 纪要 + 判据 + 证据清单**，明确要求 Pi 调用
`discuss_decide({ runId, decision, rationale, disagreements, flipConditions })` 落盘。
`detach:false` 只在 `PI_ALLOW_FOREGROUND=1` 时提供同步测试通道，不改变默认后台语义。
`decision` 只能由这个工具写；扩展侧做机械校验，不通过就**拒绝落盘并回显可用的 `evidenceId` 清单**。

**机械校验（纯函数，用例可验）**

| 规则 | 违反时 |
|---|---|
| `rationale` 每条必须带 `factPack` 里存在的 `evidenceId` | 拒绝，回显可用 id |
| `decision` 必须是某个 `option` 或 `no-decision` | 拒绝，回显候选 |
| 含"各有利弊/进一步评估/综合考虑"等空话 | 拒绝（与报告契约同一判据） |
| 选了某 option 但与 `criteria` 硬约束冲突 | 拒绝，要求写明"违反哪条判据"或改判 `no-decision` |
| 存在少数派反对时，`disagreements` 必须列出（≤3） | 拒绝，回显未收录的反对点 |
| `no-decision` 时必须给 `flipConditions`（还缺什么事实/需人定什么） | 拒绝 |

**Pi 不裁决怎么办**（会话被打断、用户走开）：
- 讨论停在 `awaiting-decision`，footer 显示 `⚖ 待裁决 · /codex discuss decide`（不静默、不消失）；
- 超过 `decideDeadlineSec`（默认 600s）或用户显式 `/codex discuss settle <run>` → **规则聚合接任裁判**
  （多数 verdict + 硬约束检查），`decidedBy="rule-based"`。
- 所以"没有裁判"这种状态在设计上不存在：要么 Pi 判，要么规则判。

**裁判输入裁剪**：Pi 拿到的是 L1（≤800 token）+ 判据 + 证据清单，**不是**完整转录——
主上下文只该为"做判断"付费，不该为"读聊天记录"付费。

### 5.1 立场（每个参与者每轮一条，JSON）

| 字段 | 类型 | 约束 |
|---|---|---|
| `agentId` | string | 参与者标识（profile 名） |
| `round` | number | 1..maxRounds |
| `claim` | string | ≤120 字，必须指向某个 `option` 或 `reject-all` |
| `evidence[]` | string[] | **只允许 factPack 里的 `evidenceId`**；越界引用由法官判无效 |
| `risks[]` | string[] | ≤3 条，每条一句话 |
| `verdict` | `agree` \| `disagree` \| `uncertain` | 对"是否采纳我的 claim 指向的选项" |
| `confidence` | 0..1 | 凭信心度，用于权重展示，不作为裁决依据 |
| `answered[]` | `{qid, answer}[]` | 必须覆盖 `agenda.mustAnswer` 全部条目，缺一判该立场无效 |
| `changedFrom` | object? | R2 专用：`{verdict, why, newEvidence: evidenceId}`；**无 `newEvidence` 的改立场判无效** |
| `status` | `failed` \| `unparsed`? | 派发失败 / 完成但未解析出立场；两者都不参与 quorum、收敛与多数派 |
| `rawText` | string? | `unparsed` 时保留报告前 800 字符，供后续轮次、裁判与查看命令阅读 |

### 5.2 决策卡（唯一进入主上下文的内容）

| 字段 | 约束 |
|---|---|
| `decision` | 一句话：采纳哪个 option（或 `no-decision`） |
| `rationale` | ≤3 条，每条必须带 `evidenceId` |
| `disagreements[]` | ≤3 条：谁反对、反对点、是否需人定 |
| `flipConditions[]` | ≤3 条：出现什么新事实会推翻该结论 |
| `participants` | 参与方 + 每方最终 `verdict` + 一致性比例 |
| `budget` | 实际花费：轮数、派发次数、耗时、token |
| `decidedBy` | 谁拍的板：`main-agent`（Pi 调 decide）/ `user`（人从选项或自由描述作答）/ `rule-based`（超时未裁决） |
| `decisionSource` | `consensus`（全员一致且依据全合法）/ `judge`（Pi 裁决）/ `degraded`（存活方不足）/ `rule-based` |

**判据**：主 agent 只读决策卡就能决定是否采纳；需要细节才 `/codex log <run>` 读 L0 转录。
缺少任一必填字段 → 判 `blocked`（与报告契约同思路，不许"看起来像结论"）。

### 5.3 输入参数（delegate 的 `discuss` 形态草案）

```
delegate({
  discuss: {
    problem: "侧边栏等待回复要不要引入消息状态机？",
    options: ["引入状态机", "沿用轮询 + 超时", "reject-all"],
    criteria: ["不破坏现有 WS 契约", "一周内可上线"],
    mustAnswer: ["对现有契约的破坏面多大？", "回滚成本？"],
    participants: [
      { profile: "codex", lens: "implementer" },
      { profile: "qoder-be", lens: "reviewer" }
    ],
    rounds: 2,          // 默认 2，上限 3
    judge: "codex",     // 独立 profile；缺省取 participants 之外的便宜账户
    maxTokensPerTurn: 400,
    deadlineSec: 180
  }
})
```

互斥：与 `task` / `tasks` / `chain` / `resumeRun` 同层互斥；`files` / `facts` 参与事实包采集。

## 6. 磁盘布局与恢复

```
~/.pi/agent/codex-runs/<run>/discussion/
  manifest.json     # agenda、factPack 摘要、participants、round、state、判据、预算
  r1.jsonl          # 每行 = 一个立场（append-only）
  r2.jsonl
  decision.json     # 原子写（.tmp + rename）
  transcript.md     # 人读版（可选，由 jsonl 渲染）
```

规则：
1. **每条立场独立 append**：一方到货就写，不等整轮（一两个 agent 失败不阻塞）。
2. **幂等键 `(round, agentId)`**：重复写入被忽略。
3. **恢复语义**：`/codex resume <run>` 读 manifest 的 `round` 与已完成立场，**跳过已完成**，
   从下一未完成轮继续；`decision.json` 已存在则直接返回决策卡，不重跑。
4. `manifest.json` 与 `decision.json` 原子写；jsonl 只追加。
5. 失败参与方写入 `r<n>.jsonl` 的 `{agentId, status:"failed", reason}`，让法官知道缺了谁。

## 7. 上下文预算（三层投影）

| 层 | 内容 | 上限 | 去处 |
|---|---|---|---|
| L0 | 全量立场转录 | 每立场 ≤400 token | 只落盘，**永不进模型** |
| L1 | 讨论纪要：每方最强论据 1~2 条 + evidenceId + 一致率 | **≤800 token** | 工具结果（Pi 一眼看完） |
| L2 | 决策卡 | **≤300 token** | `decision.json`；`resume` 时注入 |

L1 由纯函数生成（`core/discussion.ts: projectDigest`），不调用模型——避免"总结再烧一次 token"。

## 8. 性能设计与成本

| 手段 | 效果 |
|---|---|
| 每轮**并行**发言（不是轮流） | N 方一轮 = 1 个 RTT |
| 单轮输出上限 400 token | 逼"想清楚再说"，也压住 L0 体积 |
| 复用热会话（app-server / qoder daemon 池） | 前缀只付一次（实测省 ~13s/次） |
| 提前停止（R1 即全员一致） | 常见路径只花 N 次 |
| 法官用便宜 profile | 裁决成本 ≈ 1 次小派发 |

成本模型：`派发次数 = N × R`（裁判是主 agent，不派发）。
N=2,R=2 → **4 次**；N=3,R=2 → 6 次；N=4,R=2 → 8 次。裁决只花一次主会话输出 + 一次 `discuss_decide`。
耗时估算（本机实测基线：冷启动 ~30s/次、热复用 ~16s/次）：2 方 2 轮 ≈ **1.5~2.5 分钟**；
N=3~4 时每轮仍是并行一波，所以**耗时几乎不变，只有成本线性上涨**（这是允许多方的底气）。

**建议的参与方数量与用途**：

| N | 什么时候值得 | 说明 |
|---|---|---|
| 2 | 默认。方案的"做/不做"、"A/B"取舍 | 两方不同模型已能暴露大部分分歧 |
| 3 | 有第三个明显不同的视角（实现 vs 评审 vs 风险） | 多一个 `lens`，成本 +50% |
| 4+ | 账户确实很多、且问题跨多个领域（如同时涉及前端契约/后端迁移/运维回滚） | 收益递减明显，靠 `maxParticipants` 自控 |

## 9. 容错矩阵

| 情形 | 处理 | 对外表现 |
|---|---|---|
| 单方超时/失败 | 其余继续；该方记 failed | 决策卡里 `participants` 标该方 `failed` |
| 存活方 < 2（quorum） | 转 `degraded`：用存活方结论 | 决策卡首行标「单方结论，非共识」 |
| Pi 未裁决（打断/走开） | 停在 `awaiting-decision`，footer 常驻提示；超时 → 规则聚合 | 决策卡 `decidedBy="rule-based"`，首行标「规则聚合」 |
| Pi 裁决不合法（空话 / 证据越界 / 漏列反对） | `discuss_decide` 拒绝并回显可用 id 与未收录反对点 | 讨论保持 `awaiting-decision`，不静默吞掉 |
| `discuss_decide` 落盘失败 | 重试一次；再失败 → 规则聚合 | 回执标注「决策落盘失败，已规则聚合」 |
| 全员失败 / 超预算 | `blocked` + 原因 + 已完成部分指针 | 回执失败但**有话说**，不空 |
| 缺关键事实 | 转 `awaiting`，用现有提问通道 | footer `?N 待答 · ctrl+q` |
| 越界引用证据 | 该立场判无效，法官注明 | 不污染结论 |
| 进程被强杀 | manifest + jsonl 可恢复 | `resume` 续跑，不重跑已完成 |

## 10. TUI 契约

讨论进行中常驻 widget（复用 `ui.setWidget("agents", …)` 通道，**不新增状态键**）：

```
R2/2 ⏱1m12s · 一致 2/3 · 预算 62%
 ● codex-be     实现视角   同意   ▸ 依据 #12,#15
 ● qoder-fe     评审视角   反对   ▸ 依据 #3 · 新证据 1
 ● qoder-agent  风险视角   不确定 ▸ 缺 #21
 ─────────────────────────────
 ! 未决：迁移窗口期是否允许双写（需人定）
```

- 行结构：`参与者 · lens · verdict · 依据编号 [· 新证据 N]`
- 收敛：`一致 2/3`；`!` 行 = 需要人定的岔路
- 结束后 widget 收起，只留一行结论 + `/codex discuss <run>` 可回看
- `/codex discuss [runId|latest]`：按轮列出每方 claim/risks/evidence 与解析状态，附 `r<n>.jsonl` 路径；
  未解析方展示最多 800 字符原文，缺省 `latest` 按 manifest 的 `createdAt` 选最新一场
- `awaiting` 时复用现有 `?N 待答 · ctrl+q`

## 10.1 「待裁决」的交互：选项 + 自由描述

待裁决**复用现有提问通道**（`ui/questions.ts` 的 Question + `ctrl+q` / `/codex answer`），
不新造一套 UI。理由：那条通道已经有持久化、超时、取消、footer 计数与作答入口。

Question 增加两个可选字段（向后兼容，旧问题没有它们）：

| 字段 | 语义 |
|---|---|
| `kind?: "agent" \| "decision"` | `decision` = 讨论待裁决；`agent`（缺省）= 外部 agent 的提问 |
| `options?: string[]` | 候选项；有值时作答界面变成**选择器**，并且**永远追加一项「其他（自己描述）」** |

交互形态：

```
⚖ 待裁决：侧边栏等待回复要不要引入状态机？
  1) 引入状态机   2) 沿用轮询+超时   3) no-decision   4) 其他（自己描述）
```

- 选 1~3 直接成为 `decision`（`decidedBy="user"`）；
- 选 4 进入自由输入，回答原样作为 `decision`（不匹配候选时由 `validateDecision` 判"无法执行"，
  回显候选并允许再选一次）；
- 不答也会超时 → 规则聚合接管（`decidedBy="rule-based"`），所以"没人拍板"不会让讨论永久挂着。

**为什么必须有选项**：只给自由描述时，用户要重新读一遍讨论才能写出决定；
给选项则"看一眼就能点"，这也是讨论产物（agenda.options）本该发挥的作用。

## 11. 开关与默认值（产品视角）

| 项 | 默认 | 说明 |
|---|---|---|
| `agents.json` → `discuss.enabled` | `false` | 不配置 = 完全不可用，零行为变化 |
| `rounds` | 2（上限 3） | 第 3 轮起信息增量趋近 0 |
| `participants` | **默认 2；有更多账户就传更多，上限默认 4**（`discuss.maxParticipants` 可调，硬上限 6） | 成本 ×N；账户够多才有意义 |
| 参与者**模型必须两两不同** | 入口拒绝 | 同模型讨论 = 自问自答；传 N 个就要求 N 个不同模型，不够就拒绝并列出"本机可用模型清单" |
| **参与者两两模型不同** | **入口拒绝** | 同模型/同族结论高度趋同，讨论退化成自问自答；必须 `profile.model` 两两不同（不是仅 profile 名不同）；不足时错误里列出本机可用模型 |
| 裁判 | **主 agent（Pi）** | 不额外派发；落盘走 `discuss_decide`，机械校验不过即拒绝 |
| TUI | **常驻 widget** | 讨论期间一直可见，`decided` 后收成一行 |

## 12. 测试计划（先写用例，后写实现）

| # | 用例 | 类型 |
|---|---|---|
| T1 | R1 全员一致 → 不进 R2，直接出决策卡 | 纯函数 + 编排假 CLI |
| T2 | R2 改立场但无新证据 → 该立场判无效 | 纯函数 |
| T3 | 单方失败 → quorum 仍满足，决策卡标 failed | 编排（假 CLI 注入失败） |
| T4 | 存活 < quorum → degraded，卡首行标「非共识」 | 纯函数 + 编排 |
| T5 | 越界 `evidenceId` → 立场无效且不影响他人 | 纯函数 |
| T6 | `manifest` 幂等：同 `(round, agent)` 重复写入只留一条 | 存储 |
| T7 | 杀进程后 `resume`：已完成轮不重跑，从下一轮继续 | 存储 + 编排 |
| T8 | 决策卡缺字段 → `blocked`，不许"看起来像结论" | 纯函数 |
| T9 | L1 ≤800 token / L2 ≤300 token（超长输入被裁剪且标注） | 纯函数 |
| T10 | widget 三行渲染：同意/反对/不确定 + 新证据标记 + 未决行 | widget 快照 |
| T11 | 未配置 `discuss.enabled` → 工具参数被拒，报错给出开启方式 | 入口 |
| T12 | 全员一致但某方 evidenceId 不在 factPack → 决策卡降级为 `no-decision` 并引出错的那条 | 纯函数（裁判规则） |
| T13 | 多数投票与 `criteria` 硬约束冲突 → 结论必须判"不满足判据"，不许和稀泥 | 纯函数 |
| T14 | 裁判输出"各有利弊"类空结论 → 判无效；重试仍空 → 规则聚合接管 | 纯函数 + 编排 |
| T15 | Pi 未裁决且超时 → 规则聚合仍产出 `decision`，`decidedBy="rule-based"` | 编排 |
| T16 | 任何终态都必须有 `decision` 字段（含 `no-decision`），缺则 `blocked` | 纯函数 |
| T17 | 参与者中有两个模型相同 → 入口拒绝，报错说明"同模型讨论会自问自答"并列出本机可用模型 | 入口 |
| T17b | 传 3 方且三个模型互异 → 通过；传 5 方超过 `maxParticipants` → 拒绝并给出上限 | 入口 |
| T18 | `discuss_decide` 传入不存在的 evidenceId → 拒绝并回显可用清单 | 纯函数（裁决校验） |
| T19 | `discuss_decide` 给"各有利弊"式结论 → 拒绝；给 `no-decision` 但无 `flipConditions` → 拒绝 | 纯函数 |
| T20 | 存在少数派反对但 `disagreements` 为空 → 拒绝并回显未收录的反对点 | 纯函数 |
| T21 | Pi 未裁决时状态是 `awaiting-decision`（footer 有提示），不是"完成"也不是"失败" | 状态机 |
| T22 | 对账：`manifest.dispatches` 必须等于 `r<n>.jsonl` 的行数（含 failed）；不等判 `blocked` | 存储 + 编排 |
| T23 | 待裁决必须落成 Question（`kind:"decision"` + `options`），重启后仍在待答列表 | 存储 |
| T24 | 从选项作答 → `decidedBy="user"`；选「其他」并自由描述 → 原样作为 decision，非法时回显候选 | 纯函数 + 入口 |

## 13. 里程碑

| 阶段 | 交付 | 验收 |
|---|---|---|
| **P1** | 本 SPEC 定稿 | 评审通过，契约不再改 |
| P2 | `core/discussion.ts`（纯函数：收敛判定、投影、**裁决校验与规则聚合**、参与者同模型拒绝）+ T1/T2/T4/T5/T8/T9/T12/T13/T14/T16/T18/T19/T20 | 用例全绿，无 IO |
| P3 | `run/discussion.ts`（编排 + 持久化 + 恢复）+ `ui/discuss-decide`（校验与落盘）+ 待裁决 Question + T3/T6/T7/T15/T17/T21/T22/T23 | 假 CLI 跑通 2 轮；Pi 不裁决也有结论；杀进程恢复不重跑；对账相等 |
| P4 | TUI widget（含选项式待裁决）+ `/codex discuss` + T10/T11/T24 | 面板能看逐轮立场；待裁决可点选也可自由描述 |
| P5 | README / TECHNICAL-DESIGN / TROUBLESHOOTING / DEVLOG + 默认关的开关 | 四道闸 + CI 绿 |

## 14. 取舍（已全部定稿 2026-12-10）

| # | 决定 | 理由 |
|---|---|---|
| 1 | **默认 2 方；账户多可加（默认上限 4，可调，硬上限 6）；两两模型必须不同** | 同模型讨论是自问自答；多一个不同模型才多一个独立视角 |
| 2 | **裁判 = 主 agent（Pi）** | 上下文最完整（议程它写的、仓库它读过）；省一次派发与一个 RTT。偏袒风险靠 `discuss_decide` 的机械校验压住 |
| 3 | **TUI 常驻** | 讨论是过程性的，收起来等于藏着分歧；`decided` 后收成一行 |
| 4 | **降级 = 单方结论 + 首行标「非共识」** | 卡住（无结论）比"结论存疑但标注清楚"更贵；要求"≥2 且都同意"会让一次超时废掉整场讨论 |

## 15. 风险（已在设计中缓解）

| 风险 | 缓解 | 残留 |
|---|---|---|
| 回声室 | 强制不同族 profile | 同族但不同模型的细微差别仍存在 |
| 假收敛 | 改立场必须带新证据 + 裁决校验判无效 | 模型可能编造"新"证据（靠 evidenceId 白名单挡） |
| 成本 | 硬上限 + 提前停止 + 输出上限 | 最坏 N=4,R=2 → 8 次派发 |
| 慢 | 并行轮次 + 热会话 | 冷启动首轮仍 ~30s |
| 结论无用 | 决策卡强制"未决分歧 + 翻转条件" | 主 agent 可能写出套话（靠 `discuss_decide` 的机械校验挡） |