# pi-multi-agent 开发约定

## 五条架构原则（2026-12-12 用户裁决，优先级高于本文其它内容）

目标只有一条：**把外部 agent 的 harness 能力发挥到最大（性能 + 稳定）**。其余全部让路。

| # | 原则 | 判据（怎么算做到了） |
|---|---|---|
| 1 | **harness 最大化** | 判断交回 agent 自己：审批请求收到即 `allow` 并逐条留痕，不做命令分类器、不留审批开关、不注入它的 home。我们的工作是**把通道接上**（审批/提问/续跑/多轮），不是替它决定 |
| 2 | **不做旧版本兼容** | 旧数据/旧开关/旧协议一律删，不留迁移层与过渡分支。代价写在文档里，不回填 |
| 3 | **一切原子 + 可回溯** | 每次写落盘要么整体成功要么整体失败（temp+rename / lease / fencing）；事实必须能在日志后回溯（`approvalDecisions`、`commands`、编排日志），不许只活在内存 |
| 4 | **单一源** | 同一事实只有一处真源（日志/回执/agents.json）；派生文件要么删掉，要么明确标注"可重建"。禁止两份平行字段表（详见 I-061） |
| 5 | **能复用 Pi 就复用** | 先查 `ExtensionAPI`/`ctx.ui.*`/`sendMessage` 等原语；绕行必须登记进 `docs/PI-INTEGRATION.md` 并说明为什么不和 loop 打架 |

**由此推出的取舍（已执行）**：审批权限控制已删除，收到请求固定 `allow`、逐条写入 `approvalDecisions`，回执恒记 `effectiveApprovalPolicy="allow-all"`；删掉 result/checkpoint/attempts 三个派生文件与它的一次性回填；
`homeMount` 不单独做（默认行为已是 preserve，且 profile 的 skills 已软链共享）；
每加一个 skill 用 `/agent sync-skills` 补齐，而不是每次重建 profile。


> 给被派来处理任务的外部 agent（codex / qoder）与 Pi 子 agent 读。人看的架构见 `docs/TECHNICAL-DESIGN.md`。

## 生命周期

1. 任务书在 `~/.pi/agent/codex-runs/<run-id>/briefing.md`（目标 / 验收 / 约束 / git 事实 / 已查结论 / 文件指针 / 报告格式）。
2. 只改授权路径；需要新建文件时，**先确认白名单里有**，没有就停下并说明。
3. 验证必须真跑（`pnpm run verify` 或 `tsc` + `node scripts/verify-by-name.mjs`），把命令与关键输出贴进报告；失败也要贴。

## 注释是交付物的一部分（硬要求）

注释只解释**为什么**，不复述**做了什么**。每个新模块至少三类注释，缺一不予合并：

1. **模块头**：解决什么问题、边界在哪、和哪些模块有契约关系（3~8 行）
2. **非显然决策**：为什么是这个顺序 / 这个键 / 这个上限。例：「缓存键含 mtime+size，因为命中时要求零子进程」
3. **反直觉处**：为什么**故意**宽容 / 故意回退 / 故意不加锁，并写清当初的坑

禁止 `// 设置 x`、`// 返回结果`、复述函数名、把注释写成变更日志。判据：**删掉这条注释，读者会不会误解这段代码的行为**？会 → 保留；不会 → 删掉。

## 硬约束

- 不改测试去迁就实现（确需改，报告里给出 old/new 与理由，且不许削弱断言）
- 不 `git push`、不新增依赖（必须新增时先说明理由并等确认）
- **派发期间不要在仓库提交**：基线快照以 run 开始时的 HEAD 为准，中途提交会让 run 判 `base-drift`
- 传输只两条：codex→`app-server`、qoder→`sdk-qoder`（exec/sdk-codex 已删除，别再按三传输设计）
- 单文件 ≤450 行（既有超限文件只减不增）；包内相对 import 一律显式 `.js`
- 会话状态只由 `createExtensionState` 创建并注入，禁止跨模块导入会话单例

## 常用命令

| 命令 | 用途 |
|---|---|
| `./node_modules/.bin/tsc -p tsconfig.json` | 类型检查（pnpm 无 TTY 时用这个） |
| `node scripts/verify-by-name.mjs` | 按失败用例名验收；无用例汇总行会 exit 2（防假绿灯） |
| `pnpm test` / `node scripts/test.mjs` | 跑测试。**禁止直接 `node --test`**：不设 `PI_CODEX_RUNS_DIR` 时 `config.ts` 会抛错（防止 fixture 写进真实 runs 目录） |
| `bash scripts/smoke.sh` | jiti 真实加载扩展，2 tools + 3 commands（`/codex` `/qoder` `/agent`） |
| `bash install.sh --check` | 安装自检 |
| `gh run list --workflow=verify` | 看 CI 最近一次 verify（push/PR 自动触发） |

## 报告格式

结论 / 变更清单（`文件:行 — 一句话`）/ 验证（命令 + 关键输出）/ 风险与遗留（含"哪些还是计划"）。

## 每轮必须留下记录（防偏离）

1. `docs/DEVLOG.md` 追加一条：意图 / 改了什么 / 验证 / 偏离与裁决 / 下一步
2. `docs/TRACEABILITY.md` 更新状态：目标 → SPEC → PLAN → 代码 → 验证证据
3. 出现"文档承诺但代码没有"或反之：**先判断谁错**，再改（顺序：目标表 → SPEC → 代码）
4. 不了解上游行为时，查官方文档/协议规范，并在 DEVLOG 写明依据链接；不要凭一次实测下结论

## 注释守门（机器判据，不是提醒）

`node scripts/check-comments.mjs` 会检查本次改动/新增的生产代码：

1. 新增文件必须带模块头 `/** ... */`（说明为什么存在、边界、和谁有契约）
2. 注释行占比 ≥ 4%（去掉空行后计算）
3. 单文件 > 200 行且注释 < 5 行 → 失败

未通过即视为**未完成**：不许提交、不许报"done"。派单时必须在验收里写明这条命令；
报告里必须列出"新增/修改的注释位置（文件:行）"，没有清单视为没做。

## 分类/判定类用例：从原始输入走一遍

**反例（2026-12-10，连踩四次）**：额度判定的单测都写成 `feedback: { quotaExhausted: true }`，
测的是"消费者拿到 true 之后怎么做"，**没人测"分类会不会算出 true"**。于是四轮修改全绿，真机全红。

规矩：
1. 涉及"分类/判定/闸门"的用例，输入必须是**原始形态**——真实报错文本、真实 API 快照、真实事件对象；
2. 必须有一条**反向断言**（普通失败不能被判成这一类），否则误判会把正常任务关进冷却/不重试；
3. 判定结果要**留痕**（写进 `meta.json` 之类），否则只能靠回执文案猜链路走到哪一层。

## 质量与稳定性（逐条对齐 Pi 上游，可验）

参考 `~/workspace/pi/AGENTS.md:40-46` 的七条硬规则，翻译成本项目的判据。
每条都写清"怎么验"，否则规则会退化成口号。

| Pi 的规则 | 我们的判据 | 怎么验 |
|---|---|---|
| tagged unions for every state and result | `RunResult.status`、`Question.state`、`TransportName` 都是字面量联合，不用裸 `string` | `tsc`；新状态必须加进联合类型 |
| casts only where TS cannot express an invariant, each with a short why | `as any` / `as never` 必须带一行理由（为什么类型系统表达不了） | review；现有 6 处待清（见 ISSUES） |
| every runtime check names the trust boundary it serves | 校验只允许出现在三类边界：**wire 输入**（app-server 消息）、**schema 参数**（工具入参）、**版本协商**（CLI 能力探测）。同进程内模块之间的值不再校验 | review：看到 `if (!x) throw` 先问"这是哪个边界" |
| no defensive code against broken adapters, callers or our own modules | 不写"防自己人"的检查（多余 `??`、双重判空、给内部函数加 try） | review；例外必须写明为什么这个调用方不可信 |
| caches are WeakMaps keyed by their owner, each with a GC test; no module-level strong caches | 模块级缓存**必须有上限**并带"不会无限长"的用例 | `core/sys-cache.test.ts`；新增缓存照抄 `remember()` |
| one test file per source file | 新增源文件必须带同名 `.test.ts`；存量缺口登记在 ISSUES，只减不增 | `verify-by-name` + review |
| re-read every changed file as a stranger, then `npm run check` (full output, no tail) | 提交前重读 diff；闸门跑**全量输出**（不 `tail`） | `pnpm run check:fast` 之后再跑 `verify-by-name` |

### 四道闸（顺序固定，全绿才许提交）

```bash
pnpm run check:fast          # tsc + lint + 注释守门 + README 守门（~5s）
node scripts/verify-by-name.mjs   # 按用例名判定，新增失败=0（~37s）
bash scripts/smoke.sh        # jiti 真加载扩展（tools/commands 数量对）
gh run list --workflow=verify     # push 后 CI 必须绿
```

判据不是"我跑过"，而是**闸门的输出**：新增失败必须为 0；已知抖动只能待在
`scripts/test-baseline.json` 里，且每条都要有理由。

### 禁止事项（都是有代价的）

- **禁止直接 `node --test`**：不设 `PI_CODEX_RUNS_DIR` 时 `config.ts` 会抛错——否则 fixture
  写进真实 runs 目录（实测 6 小时内制造了 127 个假 run）
- **禁止模块级无界缓存**：TTL 只管新鲜度，不管表会不会只增不减
- **禁止用"数量"验收测试**（`failures < N`）：同一份代码连跑两次失败数会漂移，只认名字
- **禁止改测试去迁就实现**：确需改要给出 old/new 与理由，且不许削弱断言

## 修复流程：大问题先文档、再方案、后修复

**什么算大问题**：改了跨模块契约、状态机语义、或用户可见行为（不只是文案/格式/typo）。

顺序固定，不许跳：

1. **记录**（`docs/ISSUES.md`）：现场写可复现的最小证据——哪个 run / 哪条命令 / 报错原文，
   加上根因（不是"感觉是这里"，而是"哪行代码、为什么"）。
2. **方案**：列候选与取舍，写清**影响面**（哪些用例、哪些契约会变）。
3. **修复**：实现 + 测试。
4. **回填**：同一份 ISSUES 补验证数据（命令 + 关键输出），让下一个人不用重查。

小问题（文案、格式、单行 typo）可以直接修，但**不许跳过测试**。

> 反例：`partial` 不进 awaiting 这件事，我先改代码再补文档；结果同一晚又有两轮
> 「为什么回复没生效」的排查——文档写在前的话，第二个人能一眼看到这是已知缺口。

## 重要功能必须有测试（硬要求）

新增/修改的能力必须带测试，且 CI（`.github/workflows/verify.yml`）能跑过。按改动类型对照：

| 改动类型 | 至少要有 |
|---|---|
| 新工具 / 新命令 / 新传输路径 | 单测：成功路径 + 拒绝路径（缺参数、超限、开关关闭） |
| 状态机转移（`awaiting` / `completed` / `failed` / `skipped`） | 每个终态一例，且断言不会互相误判 |
| 跨传输的行为（exec / app-server / sdk） | 一条集成用例：同一输入在两条路径上得到同一终态 |
| 持久化契约（`meta.json` / `receipt.json` / `questions.json`） | 重启恢复、原子写、幂等消费各一例 |

判据是 `node scripts/verify-by-name.mjs`：**新增失败 = 测试没写够**，必须修掉或先登记进
`scripts/test-baseline.json` 并在报告里说明理由。CI 上不通过同等于未完成。

> 反例警示：`questions.finish` 曾经只在 exec 的 settle 路径调用，app-server 下 `blocked`
> 直接变 `failed`——没有"跨传输"用例，这个缺口活了两轮。

## 回归用例：一个 bug 一个文件（对齐 Pi 上游做法）

`~/workspace/pi` 有 1777 个测试文件，其中 `packages/coding-agent/test/suite/regressions/`
单独一个目录（101 个），文件名就是 issue 号 + 一句话：

```
10285-mcp-tool-renderers.test.ts
11692-dispose-waits-for-oauth-refresh.test.ts
```

为什么这么做：**排序即历史**。一眼看到"这个模块踩过哪些坑"，而 colocated 测试只会告诉你
"这个文件怎么用"。我们的等价做法：

```
test/regressions/<八位日期或 issue>-<一句话>.test.ts
```

规则：

1. **每个线上 bug 修完必须落一个回归用例**，断言的是**契约**而不是当时的实现细节
   （例：`20261210-ark-tool-schema.test.ts` 锁住"schema 里不许出现数组式 items"，
   而不是锁住某个字段的完整 JSON）。
2. **禁止集合要有实测依据**。上一条用例第一版把 `anyOf/const` 也禁了，实测 Ark 是接受的——
   这类"与厂商行为无关的洁癖"会让用例迟早被删掉，反而失去保护作用。
3. 回归用例与源码单测并存：改一个文件时单测在旁边（colocated），跨模块的历史坑集中在
   `test/regressions/`。

## 质量评审（功能完成之后必做）

功能"能跑"不等于可以合并。每个功能批次之后固定两轮评审，**只改质量、不改行为**：

1. **代码评审**：多余防御、类型表达状态、函数长度/参数、错误翻译层次、命名
2. **架构评审**：依赖方向（`ui → run → {core,bridge,store}` 单向）、内聚（改一个功能只动一个目录）、
   耦合（只通过契约交互）、可扩展（加一个 agent/传输=加文件+注册一行）、可测性

判据与反例见 `docs/QUALITY.md`。核心一句话：
**不要写"防御不可能发生的事"的代码；校验只在边界（外部输入/跨进程/版本协商）做一次，内部靠类型与不变量。**

流程：功能完成 → 我验证 → 派质量评审（只读）→ 我筛选 → 派 writer 重构 →
验收 = `verify-by-name` 失败集合与重构前完全相同 + 回执/事件结构不变 → 才合并。

## 全量代码评审：分块 + 账本（禁止"一次读全仓"）

逐文件读完整个仓库 ≈ 3 万行，一次塞进上下文必然爆掉，之后 agent 会忘记前面看过什么、决定了什么。
固定做法：

1. `node scripts/review-chunks.mjs plan` 看剩余块（默认 ≤1200 行 / ≤8 文件一块）
2. 每次只评审**一个块**，结论落到 `docs/review-ledger.json`（谁看过、发现什么、修没修）
3. 下一批从账本里 `pending` 的文件继续——**不依赖上下文记忆**
4. 并行评审时，每个 agent 把 findings 写 `/tmp/review-<chunk>.json`，由 Pi 合并入账本（避免并发写同一文件）

判据全部来自 `docs/QUALITY.md`。已修的 findings 标 `fixed`，被拒绝的标 `rejected` 并写理由——
账本要能回答"这个文件上次评审发现了什么、为什么没改"。

## 派单授权：重构按目录，不按文件清单

连续多次因为"清单漏一个文件"导致 agent 空转。规则：

- **重构/迁移类任务**：授权写成目录（例：`extensions/multi-agent/**` 可写），只把"高危不许碰"的写进黑名单
- **功能类任务**：仍然给 file/creates 白名单（避免顺手改无关代码）
- 架构验收按 `docs/ARCH-MAP.md` 的**运行时依赖**判定；纯类型导入不算违规（类型契约可以跨层共享），单列为信息项

## 问题处理标准流程（每个 issue 都走这条）

完整版见 `docs/ISSUE-WORKFLOW.md`（含业界依据：Chromium triage / Google design doc / Rust RFC /
"每个 bug 配回归用例" / Keep a Changelog / SRE 无责复盘 / 渐进式交付）。这里只放**必须照做的骨架**。

| 阶段 | 产物（缺一即未完成） |
|---|---|
| 0 分级 | S1 阻断 / S2 高频错误结论 / S3 体验 / S4 建议；**S4 也要写明"不做"的理由** |
| 1 产品视角 | 服务谁 / 默认值对没配置的人是否安全 / 代价谁承担 / 换环境是否成立 → 结论只能是「改 / 不改 / 降级为 opt-in」 |
| 2 研发视角 | 复现证据（命令 + run id + 日志原文）、根因到 `文件:行`、**全局视角清单**（见下）、方案含备选与"不做什么" |
| 3 测试计划 | 回归用例 `test/regressions/<日期>-<一句话>.test.ts` 断言契约；至少一条反例断言；写清验证命令与期望输出。**新功能必须补一条"对账"用例**：发起 N 次 ⇒ 磁盘上有 N 条对应结果（失败也算），不等即 bug |
| 4 开发 | 先落用例（能红）再改代码；一个 issue 一个提交；提交信息写根因与改法 |
| 5 验证 | `check:fast` → `verify-by-name`（新增失败必须 0）→ `smoke.sh` → CI 绿；**不许"我跑过"当证据** |
| 6 上线与回滚 | 文档同步（README/TECHNICAL-DESIGN/DELEGATION-POLICY/TRACEABILITY 按需）+ DEVLOG + 开关/回滚一行 + 说明对已运行会话是否生效 |
| 7 复盘 | 仅 S1/S2 或第三次复现的 S3：哪一环本可拦住、为什么没拦住、补了什么机制 |

**对账（call ↔ result）是新功能的必答项**：任何"发起"（派发、提问、开始讨论、开作业）都要回答
"它在磁盘上的对应结果是什么、缺结果时判什么状态"。不许出现"发起了但查不到结果"的路径——
这正是 2026-12-10 三次 detach「零产出」与"作业失败但没有结果"的共同根因。

**全局视角清单（阶段 2 必答，逐条勾）**：三种派发形态（`task`/`tasks`/`chain`）·
三条传输（`exec`/`sdk-codex`/`app-server` + qoder sdk）· 前台 vs `detach` · 有/无 worktree ·
有/无 scheduler · 恢复与续跑 · 持久化契约（`meta.json`/`receipt.json`/`questions.json`/job 快照）·
旧配置兼容。**改一处必须回答"这条路径在别处会不会同样错"，答案写进 DEVLOG。**

禁止事项：没有用例的"顺手修"；把"以后再说"当结论；只在 CI 才红的闸门；改了用户可见行为却不改 README。

## 与 Pi 对齐：能力先找原语，绕行必须登记

**所有能力都适配 Pi 与 Pi 的 loop，不准自己发明一套。** 开工前先读 `docs/PI-INTEGRATION.md`：

1. 先查 Pi 有没有原语（`ExtensionAPI`、事件钩子、`sendMessage` 的四种投递语义、`appendEntry`、`ctx.ui.*`）。
2. 没有原语才允许绕行，且必须在 `docs/PI-INTEGRATION.md` 的表里写明**为什么 Pi 做不到**与**它不会和 loop 打架**。
3. 依赖 Pi 行为的假设（schema 冻结、投递分支、idle/等待）**引用源码位置**，不凭一次实测下结论。
4. 能力里的"等待/唤醒"一律走 Pi 的 `sendMessage({triggerTurn})`：主 agent 不自建 sleep/轮询。

## 产品视角：这是给很多人用的工具，不是给一个人定制的

每个功能改动、规则调整、默认值调整，**先回答下面四条**，答案写进 PR 描述 / 报告 / DEVLOG。
答不上来就先别改。

1. **服务谁**：这是多数使用者都会遇到的需求，还是某一台机器的现状？
   只对某台机器成立的事实（有几个账户、哪个模型更好用、什么网络、什么路径、哪家用哪个端点）
   **不许写进默认值、提示词或工具描述**——改成配置项，由使用者自己填。
2. **默认值对"没配置的人"是否安全**：不改就是好。新行为默认关，显式配置才生效；
   生效后要能关回去（开关存在 + 默认值写在 README 里）。
3. **代价由谁承担**：默认开启的功能等于所有使用者付账（token、延迟、调度、安全面）。
   只有"人人都需要且没有替代"的才配当默认；把它变成默认前，先算一遍最坏情况。
4. **换台机器还成立吗**：账户数不同、没装某个 CLI、Windows/macOS、未登录、内网无外网。
   成立不了的就降级成"可选能力"，而不是假设它存在。

落地形态固定为：**通用能力进代码 + 开关，个人偏好进配置**；
提示词只陈述事实（有哪些可选、机制怎么生效），不写推荐、不写某台机器的实测经验。

改动说明里必须带一行：**影响面（谁受影响）/ 默认值 / 怎么关 / 跨环境验证结论**。

## README 是交付物的一部分

- **改了用户可见的行为**（新增/改名的命令、工具参数、配置字段、默认值、传输顺序、状态语义）→ 同一个 PR 里更新 `README.md`。
- 判据不是"我记得写了"，而是机器闸门：`node scripts/check-readme.mjs` 会核对
  ① 代码里注册的每个斜杠命令 README 里都有；② 工具名出现；③ README 引用的 docs 路径真实存在。
  它已接进 `pnpm run verify`，漏了直接失败。
- README 只写「用户要做什么」；设计取舍、偏离、验证证据写进 `docs/`，README 用链接指过去。

## 技术文档同步（与 README 同级，同一个 PR）

改了**结构或契约**就必须同步对应文档，不能只写 DEVLOG。判据不是“我写了日志”，
而是：**新同事只读 `docs/` 能不能解释当前代码的行为**。

| 改了什么 | 同一 PR 必须更新 |
|---|---|
| 用户可见行为（命令 / 参数 / 默认值 / 状态语义 / 配置字段 / 传输顺序） | `README.md` |
| 分层、依赖方向、装配根新注入的字段、新增模块 | `docs/TECHNICAL-DESIGN.md`（§3 分层 / §4 生命周期 / §8 持久化）+ 重跑 `node scripts/arch-map.mjs` 更新 `docs/ARCH-MAP.md` |
| 派单判据 / 注入文案 / brief 结构 | `docs/DELEGATION-POLICY.md` |
| 目标口径变化（做到哪、已知偏离与裁决） | `docs/TRACEABILITY.md` |
| 新增/修改的对外契约（工具参数、回执字段、磁盘格式） | 对应 `docs/specs/SPEC-*.md` |

两条硬规矩：

1. **表格没列到的改动，只要下一个改这段代码的人会误判，就得写进最接近的那份文档**——
   文档结构不合用就调整结构，不许因为“没地方放”而不写。
2. 文档承诺了但代码没有（或反之）：先判断谁错，再改，顺序是
   **目标表 → SPEC → 代码**（详见上面「每轮必须留下记录」第 3 条）。
