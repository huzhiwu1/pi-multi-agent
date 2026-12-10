# SPEC-DISCUSS：多 agent 讨论（草案 v0.1，待评审）

> 状态：**草案**，未实现。评审通过后再分批落地（P1~P5）。默认关闭，不配置 = 行为零变化。
> 相关：`docs/ISSUE-WORKFLOW.md`（流程）、`docs/TECHNICAL-DESIGN.md`（分层）、`docs/DELEGATION-POLICY.md`（何时派）

## 1. 目标与非目标

**目标**：让多个 agent 就**同一个问题、同一份事实**给出立场，按固定议程收敛出一个可执行结论；
全过程有界（轮数/时间/预算）、可持久化、单方失败不阻塞，主上下文只收**决策卡**。

**裁判是必选件，不是可选项**：讨论可以有分歧、可以提前结束、可以降级，但**任何一条路径都必须由裁判
给出明确的 `decision`**（包含显式的 `no-decision`）。"讨论完了没人拍板"是设计上的失败态，不是正常终态。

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
| **裁判 judge** | **必选**。独立 profile，是唯一有权产出 `decision` 的角色 | 不参战、不引入新事实、不给"各有利弊"式的空结论 |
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
  judging --> decided: 裁判给出唯一结论（必选步骤，唯一出口）
  judging --> awaiting: 缺关键事实，必须问人
  round1 --> degraded: 存活参与方 < quorum(2)
  round2 --> degraded: 同上
  degraded --> decided: 单方结论 + 明确标注"非共识"
  judging --> blocked: 全员失败 / 超预算
  decided --> [*]
  blocked --> [*]
```

状态与终态都要落盘（与回执同规则：**任何终态都必须有话说**）。

## 5. 契约

### 5.0 裁判（必选，唯一决策者）

**职责**：读 L1 纪要（不是 L0 全文），按 `agenda.criteria` 裁决，产出决策卡。参与方只能"建议"，
`decision` 只能由裁判写。

**输入裁剪（防止被长篇带偏）**：只给 `agenda` + `factPack` 的证据清单 + L1 纪要（每方 claim/risks/
最终 verdict）。**不给**完整转录，也不给各方的 confidence 数值（避免被"自信度"牵着走）。

**裁决规则**（写进裁判 prompt，且可被用例检验）：

| 情形 | 必需行为 |
|---|---|
| 全员一致 | 仍然逐条验收据；只要有一条依据在 factPack 里找不到，结论降级为 `no-decision` 并写明 |
| 多数 vs 少数 | 不机械从众：必须说明"少数方的哪条风险被采纳/被驳回，为什么" |
| 分歧涉及 `criteria` 的硬约束 | 硬约束优先于多数票；冲突时结论只能是"不满足判据"，不许和稀泥 |
| 存活方 < quorum（降级） | 允许给结论，但首行必须标「单方结论，非共识」，且 `decisionSource="degraded"` |
| 证据不足以判定 | 允许 `no-decision`，但必须给出"还缺哪一条事实"（转 `awaiting`）或"必须由人定的岔路" |

**禁止输出**：`综合来看各有利弊`、`建议进一步评估` 这类无法执行的结论；出现即判该次裁决无效，重试一次。

**裁判失败/不可用**：由**规则聚合**接任（多数 verdict + 硬约束检查），`decidedBy="rule-based"`。
规则聚合也是裁判的一种，所以"没有裁判"这种状态不存在。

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

### 5.2 决策卡（唯一进入主上下文的内容）

| 字段 | 约束 |
|---|---|
| `decision` | 一句话：采纳哪个 option（或 `no-decision`） |
| `rationale` | ≤3 条，每条必须带 `evidenceId` |
| `disagreements[]` | ≤3 条：谁反对、反对点、是否需人定 |
| `flipConditions[]` | ≤3 条：出现什么新事实会推翻该结论 |
| `participants` | 参与方 + 每方最终 `verdict` + 一致性比例 |
| `budget` | 实际花费：轮数、派发次数、耗时、token |
| `decidedBy` | 谁拍的板：裁判 profile 名 或 `rule-based`（裁判不可用时的规则聚合） |
| `decisionSource` | `consensus`（全员一致）/ `judge`（裁判裁决）/ `degraded`（存活方不足）/ `rule-based` |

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

成本模型：`派发次数 = N × R + 1`（法官）。N=2, R=2 → **5 次**；N=3, R=2 → **7 次**。
耗时估算（本机实测基线：冷启动 ~30s/次、热复用 ~16s/次）：2 方 2 轮 ≈ **2~3 分钟**。

## 9. 容错矩阵

| 情形 | 处理 | 对外表现 |
|---|---|---|
| 单方超时/失败 | 其余继续；该方记 failed | 决策卡里 `participants` 标该方 `failed` |
| 存活方 < 2（quorum） | 转 `degraded`：用存活方结论 | 决策卡首行标「单方结论，非共识」 |
| 裁判失败 | 换账户重试 1 次；仍失败 → **规则聚合接任裁判**（不是"没有结论"） | 决策卡 `decidedBy="rule-based"`，首行标「规则聚合」 |
| 裁判给出空结论（各有利弊类） | 判无效，重试 1 次；再犯 → 规则聚合 | 决策卡标「裁决无效，规则聚合」 |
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
- `/codex discuss <run-id>`：面板（每方 claim/risks、证据指向 `path:line`、逐轮 diff）
- `awaiting` 时复用现有 `?N 待答 · ctrl+q`

## 11. 开关与默认值（产品视角）

| 项 | 默认 | 说明 |
|---|---|---|
| `agents.json` → `discuss.enabled` | `false` | 不配置 = 完全不可用，零行为变化 |
| `rounds` | 2（上限 3） | 第 3 轮起信息增量趋近 0 |
| `participants` | 2（上限 3） | 成本 ×N |
| 法官 | 独立 profile | 与参与方不同族时优先 |
| 同族校验 | 拒绝 | 至少一个不同族 profile，否则回声室 |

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
| T15 | 裁判不可用 → 决策卡仍有 `decision`，`decidedBy="rule-based"` | 编排（假 CLI 注入失败） |
| T16 | 任何终态都必须有 `decision` 字段（含 `no-decision`），缺则 `blocked` | 纯函数 |

## 13. 里程碑

| 阶段 | 交付 | 验收 |
|---|---|---|
| **P1** | 本 SPEC 定稿 | 评审通过，契约不再改 |
| P2 | `core/discussion.ts`（纯函数：收敛判定、投影、**裁判规则与规则聚合**、决策卡校验）+ T1/T2/T4/T5/T8/T9/T12/T13/T14/T16 | 用例全绿，无 IO |
| P3 | `run/discussion.ts`（编排 + 裁判调用与 fallback + 持久化 + 恢复）+ T3/T6/T7/T15 | 假 CLI 跑通 2 轮；裁判失败仍有结论；杀进程恢复不重跑 |
| P4 | TUI widget + `/codex discuss` + T10/T11 | 面板能看逐轮立场；未开启时拒绝可操作 |
| P5 | README / TECHNICAL-DESIGN / TROUBLESHOOTING / DEVLOG + 默认关的开关 | 四道闸 + CI 绿 |

## 14. 待你定的取舍

1. **默认参与方**：2（快、5 次派发）还是 3（多一个视角，7 次）？建议默认 2、可传 3。
2. ~~法官是否必要~~ → **已定：必选**（见 §5.0）。
   仍需定：**谁来当**——独立便宜账户（公正、裁决质量一般）还是复用参与方之一（省钱但偏袒自己）？建议独立。
3. **TUI**：讨论期间常驻 widget（随时可见）还是只在 `/codex discuss` 里看（更干净）？建议常驻、结束收起。
4. **失败阈值**：存活 < 2 就降级「单方结论」，还是要求 ≥2 且都同意才叫"共识"？建议前者 + 显式标注。

## 15. 风险（已在设计中缓解）

| 风险 | 缓解 | 残留 |
|---|---|---|
| 回声室 | 强制不同族 profile | 同族但不同模型的细微差别仍存在 |
| 假收敛 | 改立场必须带新证据 + 法官判无效 | 模型可能编造"新"证据（靠 evidenceId 白名单挡） |
| 成本 | 硬上限 + 提前停止 + 输出上限 | 最坏 7 次派发 ≈ 一轮重活的价钱 |
| 慢 | 并行轮次 + 热会话 | 冷启动首轮仍 ~30s |
| 结论无用 | 决策卡强制"未决分歧 + 翻转条件" | 法官可能写出套话（靠字段约束与用例挡） |