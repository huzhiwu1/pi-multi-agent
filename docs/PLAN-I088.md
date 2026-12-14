# PLAN-I088 · 观察面四条债的清理方案

> 状态：**待评审**（未动代码）。依据：`docs/ISSUES.md` I-088（两轮只读评审产出，每条带 文件:行）。
> 目标不是"重写观察面"，而是把四条会**持续放利息**的债清掉；观察面的产品口径（运行看底部、结束看存档卡）不变。

## 0. 目标与判据（可机器验，不靠"感觉快了"）

| # | 债 | 现在的证据 | 清掉的判据 |
|---|---|---|---|
| W1 | 尾读名不副实 | `ui/run-card.ts:71-78` `readFileSync(...).slice(start)` 整文件读；面板每 400ms 调一次（`ui/board.ts:207`） | 造 5MB `events.jsonl`，`readCardEvents` 实际读字节 ≤ 96KB（用读字节计数器断言），单次 < 5ms |
| W2 | 动作行三份实现 | 过滤：`run-card.ts:250`（tool/command）、`board.ts:207`（手抄同一规则）、`follow-view.ts:259`（call+result）；截断：160 / 68 / 96 三处 | 三处都调用同一对函数（`actionEvents` / `formatActionRow`），宽度来自 `core/config.ts` 常量；任一处改宽度会让对应用例红 |
| W3 | 卡片每帧读 header | `run-card.ts:313-320` 每帧 `readCardHeader`（读 `attempt.json` + `receipt.json`），`formatAgentTarget` 无 model 时还会同步读 CLI 配置（`core/agents-config.ts:372-390`，无缓存） | 组件 render 200 次后，header 读次数 = 首帧那 2 次（注入计数器）；CLI 默认模型读取命中带上限缓存 |
| W4 | `run → ui` 反向依赖 | `run/control-service.ts:15-16` 静态 `import { performMerge } from "../ui/merge-action.js"` | `grep -rn 'from "\.\./ui/' extensions/multi-agent/run` 为空（type-only 也要登记或消除）；`node scripts/arch-map.mjs` 重跑后反向边消失 |

## W1 · 真尾读（新增 `core/tail-read.ts`）

**做什么**：一个纯函数模块，供"只要文件最后 N 字节"的调用方使用。

```ts
/** 从文件尾部读最多 maxBytes 字节，丢弃被切断的半行；返回按时间顺序的行数组。 */
export function readTailLines(path: string, options?: { maxBytes?: number }): { lines: string[]; readBytes: number };
```

实现要点（每条都是坑，不是风格）：

1. `statSync` 拿 size → `offset = max(0, size - maxBytes)`；**用 `openSync/readSync` 定位读**（`follow-view.ts:81-110` 已有可照抄的写法，但那边是增量游标，语义不同，不直接复用）。
2. `readBytes` 必须真的等于读到的字节数：这是 W1 的验收判据，不允许只用 `size` 推算。
3. **UTF-8 边界**：从中间切进来时首个字节可能是多字节字符的尾巴。做法：从 `offset` 走到第一个 `\n` 之后才开始 `toString("utf8")`——否则中文用户名会变成 ``（`message.delta` 里全是中文）。
4. `offset > 0` 时首行必然是半行，丢弃；`offset === 0` 时保留首行。
5. 文件不存在 / 读失败 → `{ lines: [], readBytes: 0 }`，不抛（调用方是渲染路径）。
6. **不缓存**：缓存留在调用方（卡片已有 size+mtime 版本缓存、面板有单槽缓存），本模块只负责"一次便宜的正确读"。混进缓存会让两处缓存口径打架。

**替换点**：`ui/run-card.ts: readCardEvents` 内部改成 `readTailLines`（签名不变，`describeEvent` 不变）。`board.ts` 通过 `readCardEvents` 自动受益。

**备选与否决**：
- 复用 `follow-view` 的增量 reader → 否决：那是有状态的增量游标（offset/carry），而这里要的是"尾部快照"，两者混用会让卡片漏行。
- 直接上 `readFileSync + slice` 并只改注释 → 否决：面板每 400ms 一次 O(文件大小)，事件流到 MB 级时这就是主线程卡顿源。

**用例**（新文件 `extensions/multi-agent/core/tail-read.test.ts`）：
- 文件 < 窗口 → 全读，`readBytes === size`；
- 文件 > 窗口 → `readBytes <= maxBytes`，且首行不是半行；
- 切点落在多字节字符中间 → 输出无 ``；
- 无结尾换行 / 单行超长 / 文件不存在 → 各自有断言。

## W2 · 动作行单一实现

**做什么**：`ui/run-card.ts` 导出两个纯函数，三处共用：

```ts
/** 折叠视图口径：只保留"动作"（tool / command）。 */
export function actionEvents(events: readonly CardEvent[]): CardEvent[];
/** 一行动作的渲染（含截断）——宽度由调用方给，因为它属于布局而不属于数据。 */
export function formatActionRow(text: string, width: number, theme: CardTheme, prefix?: string): string;
```

宽度常量进 `core/config.ts`：`CARD_ACTION_WIDTH=160`、`PANEL_ACTION_WIDTH=68`、`FOLLOW_ACTION_WIDTH=96`。

**必须保留的差异**（写进注释，避免后人"统一"掉）：
- 卡片折叠 = 只有动作行；展开 = 动作 + 结果 + 文本（存档要能复盘）。
- 底部面板 = 动作行（6 条），结果行不进（大段原文会把面板淹掉）。
- follow 视图 = 事件流（call **和** result 都进），因为它回答的是"这一秒在发生什么"。

**影响**：`board.test.ts` / `run-card.test.ts` / `follow-view.test.ts` 里关于截断长度的断言要跟着改（**改断言值，不删断言**）。

## W3 · header 缓存 + CLI 默认模型缓存

**做什么**：
1. `createRunCardComponent` 内对 `readCardHeader` 也做 `size:mtime` 版本缓存（`attempt.json`、`receipt.json` 各一个键）。
2. `core/agents-config.ts: readCliDefaultModel` 加缓存：key = `agent|configDir|mtime(config.toml|settings.json)`，命中即返回。
   仓库现有的有上限原语是 `core/sys.ts:73` 的 `remember()`（**私有**，逐出最旧条目到 `CACHE_LIMIT`），
   本次要么把它导出复用，要么在同模块内照抄同一形态；**不许新增无界 Map**。
   GC 用例照抄 `core/sys-cache.test.ts` 的形态（只锁「不会无限长」，不锁具体数字）。

**为什么 key 要含 mtime**：用户 `/agent model` 改完配置后卡片必须立刻反映；只按 agent 缓存会让改配置像没生效。

**用例**：
- 卡片组件：同一文件连续 render 200 次 → header 读计数 = 2（首帧）；
- 文件 mtime 变化 → 下一次 render 读到新值；
- `readCliDefaultModel`：改 config.toml 后（临时 home）返回新模型；缓存条数有上限（照抄 `core/sys-cache.test.ts` 的 GC 断言形态）。

## W4 · 拆掉 `run → ui` 反向依赖

**做什么**（选 A）：

- A. **注入**：`createControlService` 的依赖里加 `merge(rawArgs, ui, state): Promise<MergeOutcome>`；`ui/merge-action.ts` 的 `performMerge` 由装配根（`app/state.ts` 或 `registerTools`）注入。与本次新增的 `archiveCard` 同一模式（`run/detach-job.ts:28-34`），方向正确、不加新层。
- B. 把 `merge-action.ts` 下移到 `run/` → 备选：`MergeUi`（`ui/merge-action.ts:23`）只依赖 `notify/setStatus/cwd/runsDir`，
  不直接持有 `ctx.ui`，所以纯类型下移**确实能**消掉反向边；但 `performMerge` 的实现在 `run/` 里做「检查状态→跑 verify→导补丁」，
  属于编排动作，方向上比 A 更靠上。若评审认为 A 多了一层间接，就改走 B（移动实现 + 注入 `MergeUi`）。

**影响面**：
- `run/control-service.ts` 少两个 import；
- 装配处多一行注入；
- 用例：`control-service` 的既有用例改成注入 stub（断言"没注入就不许调"，让漏接必然红）。

**验收**：`grep -rn 'from "\.\./ui/' extensions/multi-agent/run` 为空；`scripts/arch-map.mjs` 重跑无反向边；`control-service.test` 全绿。

## 执行顺序与并行度

```
W1 (core/tail-read + run-card.readCardEvents)   ─┐
W3 (run-card 组件缓存 + agents-config 缓存)      ─┼→ W2（收敛三处渲染，改 run-card/board/follow）
W4 (control-service 注入 merge) — 独立 ─────────┘
```

- W1、W3 都动 `ui/run-card.ts` → 串行做（同一人）；
- W2 跨 `run-card/board/follow` → 必须排在 W1 之后（同一文件）；
- W4 与上面文件不重叠 → 可与 W1 并行。

**外部 agent 分工（按用户指示）**：
- 方案评审：外部 reviewer（只读）先审本文件，逐条给"可做/有风险/应撤"。
- 实现：W1+W3+W2 一组（写 run-card 主导）、W4 一组（写 control-service），两组文件不相交。
- 代码评审：再做一轮只读 review，重点看"注释与实现是否一致""用例是否真锁行为"。

## 验收（四道闸，全绿才 push）

```bash
pnpm run check:fast                 # tsc + lint + 注释 + README + 格式
env -u NODE_PATH node scripts/verify-by-name.mjs   # 0 新增失败
bash scripts/smoke.sh               # 10 tools + 2 commands
node scripts/arch-map.mjs           # W4 后反向边消失，ARCH-MAP 更新
```

外加本方案的判据表（§0）逐条给证据：5MB 文件读字节数、200 次 render 的读计数、反向依赖 grep 输出。

## 不做什么（明确否决，避免范围膨胀）

1. **不给 follow 视图加"完整工具输出正文"**：那是另一条产品需求，需要按 run 轮转的 `output.log`，与本次四条债无关。
2. **不做"三处渲染完全统一"**：三者语义不同（存档 / 摘要 / 事件流），强行统一会做出一个谁都不像的组件；本方案只统一"过滤与截断"这两个可复用的纯函数。
3. **不动 `events.jsonl` 契约**：字段、轮转、seq 语义一律不变——改了会让既有 run 的卡片全部读不出。
4. **不顺手改 `follow-view` 的 `ctrl+shift+w` 绑定**：只对 kitty 协议终端有效，注释已写清；删掉会损失那部分终端的可用性。