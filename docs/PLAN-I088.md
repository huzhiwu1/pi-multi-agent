# PLAN-I088 · 观察面四条债的清理方案

> 状态：**待评审**（未动代码）。依据：`docs/ISSUES.md` I-088（两轮只读评审产出，每条带 文件:行）。
> 目标不是"重写观察面"，而是把四条会**持续放利息**的债清掉；观察面的产品口径（运行看底部、结束看存档卡）不变。

## 0. 目标与判据（评审后修订：可重复验证的行为断言，不是"更快"）

| # | 债 | 现在的证据 | 判据（**行为断言**，不依赖机器速度） |
|---|---|---|---|
| W1 | 尾读名不副实 | `ui/run-card.ts:71-78` 读整串再按**字符索引** `slice(start)`；`start` 由**字节** size 算出 → 字节/字符混用 | 5MB 夹具：`readTailLines` 返回的最后 N 行 == 夹具里最后 N 行**逐字相等**（含中文）；`readBytes ≤ maxBytes + 1 行`；切点落在多字节字符中间时输出无 `` |
| W2 | 动作行三份实现 | 过滤：`run-card.ts:250`、`board.ts:207`（手抄）、`follow-view.ts:259`；截断 160/68/96 | 同一条**混合事件流**（call/result/message/thinking）喂三个视图：断言各自**行内容、顺序、截断宽度**；把截断原语改成 `slice(0,0)` 时三个视图的用例**同时红**（证明共用）；三个视图的输出差异（结果行是否出现）也各有断言 |
| W3 | 卡片每帧读 header | `run-card.ts:313-320` 每帧 `readCardHeader`（`attempt.json`+`receipt.json`） | ① 同一文件 render 200 次 → 读次数 == 首帧 2 次；② **回执迟到**（先只有 attempt.json，后写入 receipt.json）→ 下一帧读到新状态；③ 回执被**替换**（内容变但大小相同、mtime 变）→ 下一帧读到新值 |
| W4 | `run → ui` 反向依赖 | `run/control-service.ts:16` 静态 import `performMerge`；两个 merge 入口都在 UI（`ui/commands.ts:332`、`ui/merge-tool.ts:39`） | ① `run/control-service.ts` 不再 import `ui/merge-action.js`；② `scripts/arch-map.mjs` 重跑后 **`run → ui` 运行时边消失**（纯类型边单列为信息项）；③ 两个 merge 入口的既有行为用例全绿（`merge-action.test` / `merge-tool` 相关） |

> 为什么删掉原来的 `<5ms`：那是机器速度门槛，CI 负载一高就假红；改成"读了多少字节 + 取回的行对不对"。
> 为什么删掉"单一 grep 反向边为空"：grep 会漏 `import type`、动态 import、再导出三种形态，也会把允许的类型边算进来；
> 以 ARCH-MAP 的运行时边为准，类型边单独列。

## W1 · 真尾读（新增 `core/tail-read.ts`）

**做什么**：一个纯函数模块，供"只要文件最后 N 字节"的调用方使用。

```ts
/** 从文件尾部读最多 maxBytes 字节；返回完整的行（丢弃被切断的半行）与真实读取字节数。 */
export function readTailLines(path: string, options?: { maxBytes?: number }): { lines: string[]; readBytes: number };
```

实现要点（每条都是评审指出或实测的坑）：

1. `statSync` 拿 size → `offset = max(0, size - maxBytes)`；用 `openSync/readSync` **定位读**。
   `follow-view.ts:81-107` 已有可照抄的定位读，但那边是**增量游标**（offset/carry 跨帧状态），
   这里是**尾部快照**——只借它的读法，不借它的状态机。
2. `readBytes` 必须是真的读到的字节数（判据要用），不许用 size 推算。
3. **边界判定不能"offset > 0 就丢首行"**（评审指出：切点恰好落在换行后时会把一行完整的内容丢掉）：
   - 多读 1 个字节（`offset-1`..`offset`）判断 `offset` 前一个字节是否为 `\n`；
   - 若 `buf[0] === 0x0a` → 首行是完整的，保留；否则才丢弃首个半行。
4. **UTF-8 边界**：先按字节找到第一个 `\n`，从它之后开始 `toString("utf8")`；
   多字节字符的尾巴不会被 decode 成 ``。
5. 无末尾换行：最后一段也算一行（不能丢）。
6. 短读（`readSync` 返回值 < 请求长度）：只用真正读到的字节，不假设读满。
7. 文件不存在 / 读失败 → `{ lines: [], readBytes: 0 }`，不抛（调用方是渲染路径）。
8. **不做缓存**：缓存留在调用方（卡片已有 `size:mtime` 版本缓存、面板单槽缓存），本模块只负责一次便宜的正确读。

**替换点**：`ui/run-card.ts: readCardEvents` 内部改用 `readTailLines`（签名与 `describeEvent` 不变）；
`board.ts` 通过 `readCardEvents` 自动受益。

**用例**（`extensions/multi-agent/core/tail-read.test.ts`）：
- 文件 < 窗口 → 全读，`readBytes === size`；
- 文件 > 窗口 → `readBytes <= maxBytes + 1`，且返回的最后 N 行与夹具逐字相等（**中文**）；
- 切点落在多字节字符中间 → 输出无 ``；
- 切点恰好落在换行后（边界行完整）→ 该行**不许被丢**（评审要求的反例）；
- 无结尾换行 / 单行超长 / 文件不存在 → 各自断言。

## W2 · 动作行：只共用「截断原语」

**评审否定的是"共用过滤+渲染"，不是共用本身**。修订后的边界：

| 视图 | 保留它自己的 | 共用 |
|---|---|---|
| 会话存档卡（折叠） | 过滤（tool/command）、纯文本兜底（没有动作行时显示最近 message） | `truncateAction(text, width)` |
| 会话存档卡（展开） | 结果行与正文都进，200 条上限 | 同上 |
| 底部面板 | 只看动作、6 行、`dim` 着色 | 同上 |
| 跟随视图 | call **和** result 都进、失败标红、8 行 | 同上 |

```ts
/** 动作/事件行统一截断：省略号与宽度由调用方给，本函数只做"截到 width 个字符 + …"。 */
export function truncateAction(text: string, width: number): string;
```

**不做**（评审意见）：不把 `actionEvents()` 抽成三视图共用——follow 需要 result、卡片折叠需要兜底，
强行共用会做出"谁都不像"的组件。**宽度常量保留现值** 160/68/96，只把它们从散落处收进 `core/config.ts`
（`CARD_ACTION_WIDTH` / `PANEL_ACTION_WIDTH` / `FOLLOW_ACTION_WIDTH`），这样改宽度时三个视图各自红。

**用例**（同一条混合事件流喂三处）：分别断言行内容、顺序、宽度；把 `truncateAction` 改成恒等函数时
三处用例同时红（证明真的共用）。

## W3 · header 缓存（本批只做这一半）

**评审意见**：CLI 默认模型缓存会改变"所有默认模型读取者"的时效语义，不该混进这批。采纳——
本批只做 header 单槽缓存，CLI 缓存单独登记进 I-088 待办。

**做什么**：
- `createRunCardComponent` 内保存 `attempt.json` / `receipt.json` 各自的 `size:mtime` 版本 + 解析结果；
  命中就不读、不解析。
- `readCardHeader` 保持纯函数（自己不做缓存），缓存只在组件实例里——测试与其它调用方仍拿到即时值。

**为什么版本 key 要两个文件各一个**：`attempt.json` 是派发期写的（状态/模型/threadId），
`receipt.json` 是**结算后**才出现的（终态/耗时/token）。共用一个版本会让"回执迟到"被当成"没变化"，
卡片永远停在 ⏳。

**用例**：
1. 同一文件 render 200 次 → header 读计数 == 首帧 2 次；
2. **回执迟到**：先只有 `attempt.json`（render），随后写 `receipt.json` → 下一帧必须读到 `done`；
3. **回执被替换**：内容不同但大小相同、mtime 变 → 下一帧读到新值。

## W4 · 拆掉 `run → ui` 反向依赖（评审后的最小改法）

**事实核对**（评审核对，确认）：
- `MergeUi`（`ui/merge-action.ts:23`）只依赖 `notify/setStatus/statusKey/cwd/runsDir`，**已是纯类型**；
  运行时反向边来自 `run/control-service.ts:16` 的 `import { performMerge }`。
- 两个 merge 真实入口都在 UI：`ui/commands.ts:332`（`/codex merge`）、`ui/merge-tool.ts:39`（`codex_merge` 工具），
  两者都是 `createControlService().merge(...)` 绕一圈回到 UI。
- `ui/plan-tool.ts:15` 另建一个 service，只用 approve/reject/inspect——**与 merge 无关**。

**做什么（最小）**：
1. 两个 UI 入口**直接调 `performMerge`**（去掉 `createControlService().merge` 这层中转）。
2. `run/control-service.ts` 删掉 `merge` 操作与 `performMerge` import，
   `CONTROL_OPERATIONS` 从 `["merge","approve","reject","cancelPlan","submitPlan"]` 收成计划审批四项。
3. 核对 `ControlService` 的调用契约：确认没有别的调用方依赖 `.merge`（当前只有上面两个，已核）。
4. 若评审/用例显示"统一门面"有别的价值（比如将来要给 MCP 暴露），再改成**必填注入**
   `createControlService({ merge })`，并在装配根明确所有构造点——不作为本批默认。

**影响面**：`merge-action.test` / `merge-tool` 相关用例；`run/control-service` 无 merge 后，
`codex_control` 类文案若提到 merge 需同步（当前没有这样的遍历注册，已核）。

**验收**：见 §0 W4 三条（arch-map 运行时边消失 + 两个入口行为不变）。

## 执行顺序与并行度

```
W1 (core/tail-read + run-card.readCardEvents)
  → W2 (truncateAction 收敛 + 三个视图接线)
    → W3 (run-card 组件 header 单槽缓存)     —— 同一写入者串行
W4 (两个 UI 入口直调 performMerge + service 去掉 merge) —— 文件不重叠，独立并行
```

- 先锁输入（W1 决定"读到什么"），再改输出（W2 决定"怎么显示"），最后按稳定下来的 render 路径量 header 读量（W3）。
  反过来会白量两次。
- 评审顺序与原方案一致处：W4 独立。修正处：原图的汇合箭头是错的——W2 不等 W4，W4 也不进 W2。

**外部 agent 分工（按用户指示）**：
- 方案评审：外部 reviewer（只读）先审本文件，逐条给"可做/有风险/应撤"。
- 实现：W1→W2→W3 一组（同一写入者，文件集中在 core/tail-read + ui/run-card + ui/board + ui/follow-view）、
  W4 一组（ui/commands + ui/merge-tool + run/control-service），两组文件不相交。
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
---

# PLAN-I088 第二阶段（2026-12-14 续）：③ CLI 模型缓存 → ① 每帧读的成本

> 状态：待评审。顺序按"代价直接程度"：③ 改动最小、调用方最多；① 需要实测数据支撑取舍。
> ② （`store → run`、`core → store` 反向依赖）不在本阶段——它横跨三层，需要独立方案与评审。

## ③ `readCliDefaultModel` 加有界缓存

**现状**（`core/agents-config.ts:372-390`）：函数体就是同步 `readFileSync`（codex `config.toml` / qoder
`settings.json`），无缓存。调用方：`ui/agent-status.ts:44`（页脚）、`core/agents-config.ts:403`
（`formatAgentTarget`，卡片与面板每帧都会走）。底部面板 400ms 一帧 → 每秒十几次文件读。

**做法**（按评审修订：版本不放进键，而是放进**值**）：
1. `core/sys.ts` 把私有的 `remember()` 导出成 `rememberBounded(cache, key, value)`（固定上限，**不开放任意 limit**）；
   缓存 Map 由 `agents-config.ts` 自己持有，`sys.ts` 不接管别人的缓存所有权。
2. `readCliDefaultModel` 实现：
   ```
   键   = `${agent}|${解析出的绝对路径}`
   值   = { version: <读取时的 dev:ino:size:mtimeNs>, model, effort, source }
   预检 = fileVersionOf(路径)          // 复用 core/tail-read.ts 的版本口径
   ```
   - 预检版本与条目里的 version 相同 → 命中；
   - 不同（或没有条目）→ 真读一次；读成功就用**读取后的版本**写条目，读失败不写（下次还会试）；
   - stat 失败（文件不存在）→ **绕过缓存仍尝试原读路径**，真读失败才返回 `source: "未配置"`。
   - 版本放在值里而不是键里：否则每次编辑配置都会新增一个键，把别的路径的条目挤出 256 上限。
3. `/agent model` 写的是 `agents.json`（显式覆盖），**不经过**这条缓存：两条要分别验
   （显式 model 必须立刻生效；CLI 文件改动必须让缓存失效）。

**判据**：
- 同一配置连续调用 200 次 → 实际 `readFileSync` 次数 = 1（注入计数器）；
- 改文件内容（mtimeNs 必变）→ 下一次调用拿到新模型（反向断言：缓存不许让改配置失效）；
- **原子替换同路径**（换 inode、mtime 可相同）→ 也必须失效（复用 `fileVersionOf` 的 ino 口径）；
- `CODEX_HOME` 指到另一个目录 → 键不同、读到另一份配置，且**互不挤出**（编辑 A 不影响 B 的命中）；
- 显式 `options.model` 存在时不读 CLI 配置（这是①里"频率估算"的前提，评审要求核对）；
- 缓存条数有上限（照抄 `core/sys-cache.test.ts` 形态，只锁"不会无限长"）。

## ① 卡片每帧的 96KB 读：改成乐观锁

**现状**（`ui/run-card.ts` `createRunCardComponent.render`）：为了拿"读到的那个描述符"的版本（第三轮评审 R2 的要求），
把读放在了版本比较之前 → **每帧一次定位读**（≤96KB + open/close），即便内容没变。6 张卡 × 2.5 帧/秒 ≈ 1.4 MB/s。

**做法**（乐观锁，两个版本都留着）：
1. 每帧先 `fileVersionOf(eventsPath)`（复用 tail-read 的版本口径，便宜）；
2. 与缓存版本相同 → **直接返回缓存，不读**；
3. 不同 → `readTailLines` 读一次：完整就用**快照自带版本**写缓存（不能用预检版本——轮转时那是别的内容）；
   不完整 → 保留上一帧且不推进版本。
4. 预检命中后、读之前恰好发生轮转 → 这一帧可能显示旧一帧，下一帧版本不同自然重读（评审认可的取舍）。
5. **命中分支仍要执行两个头槽查询 + `formatRunCard`**：否则回执/耗时不会刷新，运行中的秒数会冻住。

**为什么这样不会回到 R2 的老问题**：缓存键始终是"实际读到的内容"的版本（快照提供），
stat 只用来决定"要不要读"。两者不一致时我们不会把内容记在错误的版本下。

**判据**（用例；需要给组件再加一个 `versionOf` 注入点，默认 `fileVersionOf`）：
- 文件不变时连续 render 200 次 → `versionOf` 200 次、`readTail` **1 次**（首帧；首帧尾读内部还有一次 `fstat`）；
- 文件追加后下一次 render 读到新行；
- **注入"预检版本 ≠ 快照版本"** → 缓存键必须记成快照版本；下一帧预检等于快照版本时**跳过尾读**；
- 命中分支仍反映回执变化（先只有 attempt，随后写 receipt → 下一帧必须显示 done）。

## 不做什么

- 不动 `events.jsonl` 契约；不改三视图的渲染口径；不做 CLI 缓存的 TTL（mtime 已是失效依据，TTL 只会让"改完配置"多等一会）。
