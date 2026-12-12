# PLAN：steer 生效可观测（方案 B）

> 讨论 `f459fcf0` 由规则聚合裁决为 **B**；只有 1/3 方存活（另两方 unparsed，见 I-070），
> 因此本文不称"共识"，结论由主 agent 依据 e1/e4/e5 自判，理由写在 §1。

## 1 为什么是 B（不是 A / C / E）

| 方案 | 否决理由 |
|---|---|
| A（steer 文本尾附 id，要求 agent 引用） | **给外部 agent 增加输出格式负担**——它已经要交结构化报告；且要改投递协议 |
| C（统一通信回执层，四类消息×三态） | 迁移与幂等成本最高，且与既有 message-channel 重复建设 |
| E（只追踪"有明确动作指向"的 steer） | 需要引入分类器判断"是否是命令式"——违反五条原则第 1 条（不做分类器） |
| **B（机器判据）** | 不改投递文本、不新建真相表；差异化基线本就存在（e4 那次就是人肉比出来的） |

## 2 三层落点（不新增真相）

| 层 | 记什么 | 为什么在这层 |
|---|---|---|
| `core/message-channel.ts` | 同一条消息记录扩展 `effect?: "applied" \| "no-visible-effect" \| "unknown"` | 消息是唯一真源；effect 是**同一条消息**的状态演变，不是新表 |
| 编排日志 | steer 投递事实（已有 fact 机制）+ 基线快照（事件序号/toolCount/changedFiles） | 可回溯：事后能重算 |
| 回执 `steerEffect` | 有界聚合：`{ total, applied, noVisibleEffect, unknown }` | 照 `approvalDecisions` 模式（e5），上限 20 条明细 |

## 3 判据（必须可证伪）

| 结论 | 判定 | 不许 |
|---|---|---|
| `applied` | steer 之后的事件流出现**与指示方向一致**的新动作（新 Edit/工具调用/changedFiles 命中） | 只"有动作"就判 applied |
| `no-visible-effect` | 从 steer 投递到 run 终态，**没有**任何新工具调用 | — |
| `unknown` | 基线取不到 / 事件流不可比（跨 run 重派、日志缺失）/ 有动作但无法归因 | **绝不许把 unknown 算成 applied** |

`unknown` 是这套设计的核心：没有它就会重演今晚 `orchestrator-invariants` 把 `lastActivityAt`
误当真实活动的假绿灯。

## 4 幂等与原子

- 幂等键 = `msg.id`（同一 steer 重投不产生第二条结论）；
- 判定写盘走 `atomicClaim`（与消息同一条写路径），写失败就保持 `unknown`，不伪造 applied。

## 5 与既有机制的分工

| 机制 | 回答的问题 | 不混用 |
|---|---|---|
| `steerEffect` | "我插话后它改主意了吗" | 不是审批、不是成败判据 |
| `approvalDecisions` | "谁批准了这条命令" | 权限已删，只剩审计 |
| 多轮/续跑 | "它还想继续吗 / 被外部打断了吗" | 判据是"未交报告 / timeout" |
| discovery 白板 | "上游发现了什么"（内容通道） | 与 ack（投递质量）正交 |

## 6 用例（契约）

1. steer 后产生了对应改动 → `applied`
2. steer 后到终态无任何新工具调用 → `no-visible-effect`
3. 基线缺失（日志被清/跨 run 重派）→ `unknown`，且**不计入 applied**
4. 同一 msg.id 重复投递 → 只有一条结论（幂等）
5. 回执 `steerEffect` 上限生效（超 20 条丢弃最旧）
6. 跨传输一致：app-server 与 sdk-qoder 同一输入得到同一结论

## 7 落地路径（侦察结论：别建在没接线的地基上）

**发现**：`bridge/message-relay.ts` 的 `createSteerRelay` 目前**只有测试在用**（`grep -rn createSteerRelay` 只命中定义与用例）。
生产上真正会插话的两条路径是：
1. `codex_steer` 工具（`ui/steer-tool.ts`）与 `/codex steer`（`ui/steer-command.ts`）——**Pi 手动插话，正是"是否生效"最需要判定的场景**；
2. 重派边界的 brief 注入（`boundary-step.ts:50`）——那是"下次派发才读到"，不属于运行期插话。

所以本方案**先只覆盖路径 1**（steer 工具/命令），把 `message-relay` 的接线作为独立后续项（它属于"agent↔agent 消息"能力，与 steer 观测正交）。

### 落点（4 个文件，尽量不新增概念）

| # | 文件 | 动作 |
|---|---|---|
| 1 | `bridge/bridge-events.ts` | `BridgeEvent.type` 增加 `"steer"`；payload 加 `steerText?`。**复用已有的 per-run 事件日志，不新建表** |
| 2 | `ui/steer-tool.ts` + `ui/steer-command.ts` | 投递成功后追加一条 `steer` 事件，payload 带上投递时刻的 `tools`（现有字段）作为基线 |
| 3 | `core/steer-effect.ts`（新，纯函数） | `classifySteerEffect(steers, finalTools)`：`finalTools > baseline` → applied；相等 → no-visible-effect；取不到基线 → unknown。**纯函数，无 IO，易测** |
| 4 | `store/receipt.ts` + `core/types.ts` | 回执新增 `steerEffect?: { total, applied, noVisibleEffect, unknown }`；`finalize` 时用 bridge-events 的 steer 事件 + `result.commands.length` 算出 |

### 判据的诚实边界（必须写进 README/回执注释）

`applied` 只说明"插话之后确实多了工具调用"，**不证明它按我说的方向改了**。
要证明方向一致需要语义比对，那是分类器——已被明确否决。所以字段命名用 `steerEffect: applied`，
文档里写清"这是**可见效果的粗判**，不是服从性判定"。
