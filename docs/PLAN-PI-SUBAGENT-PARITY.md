# PLAN：对照 Pi 原生 subagent 的显示层补齐

> 侦察产出（job `mxle6esr-pa`）+ Pi 的裁决。**不抄架构，只抄显示层三处**。

## 0 结论：我们领先的部分（明确不抄）

| 维度 | Pi subagent | 本仓 | 取舍 |
|---|---|---|---|
| 超时/卡死 | 无 wall-clock、无重试续跑 | `timeout/stalled/capped` 一等终态 + `resume`/`attempt`/`steer` | **本仓领先，不动** |
| 传输 | 前台 spawn 子进程 | 两传输铁律（app-server / sdk-qoder） | **不抄**（抄了就破铁律） |
| 能力描述 | md persona（`scout.md`） | 注入块 `<codex-delegation>` + 带补救的 lint | **不抄**（本仓更强） |
| 并行实时流 | 前台并行 + onUpdate 事件流 | 一律后台 detach + `/codex follow` 轮询读盘 | **不抄**（见 §2） |

## 1 立刻做（三条，纯显示层，各配一条用例）

**评审（`review-board-parity`）否决了原三条的原始写法**，理由都是真的：

| 原写法 | 缺陷 | 修正后的做法 |
|---|---|---|
| done 行显示 token/cost | **未知即 0**：usage 全 0 与"没有数据"在 UI 上同形 | 只在**存在且非零**时显示；未知一律不显示（宁可缺也不编造） |
| 增加 `◐ partial` 图标 | **分支不可达**：`RunResult.status` 里没有 partial（partial 是**报告**里的 status） | **撤销**。要显示就得先给 Status 加 partial 并贯通状态机，属功能而非显示 |
| 错误后内联完整 agent/profile 清单 | **答非所问**：用户遇到的是"形态互斥"，不是"不知道有哪些 agent" | 两行：①冲突是什么 ②怎么改（换 `tasks: [...]` 或单独派发） |

## 2 不做的产品取舍（Pi 已裁决，理由写死）

**不引入"前台并行 / 实时面板"**。原因不是难做，是它与本仓的核心取舍冲突：

- Pi 的 N 路实时流依赖**前台 spawn 子进程**；本仓派发**一律后台 detach**（`DELEGATION-POLICY.md:67-80`），
  因为外部 agent 单次可能跑 40 分钟以上，前台会占住 Pi 的 turn。
- 运行中的观感已经由 `/codex follow` 提供（增量读盘、250ms、空闲自动停），
  与工具卡是**互补**关系：卡看结论，follow 看过程。

若将来真要做，必须走 ISSUE-WORKFLOW 阶段 1（产品视角：服务谁 / 默认值安全 / 代价谁付），
不得当作显示层改造顺手引入。

## 3 验收

- 各条自带断言：`board.test.ts`（done 行含 cost/token、partial 图标）、`tools.test.ts`（错误文本含可用清单）
- 三道闸：`quick-check` → `verify-by-name`（0 新增失败）→ `smoke.sh`
