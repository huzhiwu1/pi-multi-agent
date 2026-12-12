# 与 Pi 的适配契约（所有能力必须映射到 Pi 的原语）

> 结论先行：**我们不再发明"自己的 loop"**。凡是"异步交付、唤醒、状态显示、会话持久化"这类事，
> 一律先找 Pi 的原语（`pi.sendMessage` / `ctx.ui.*` / `pi.appendEntry` / 事件钩子），
> 找不到才允许绕行，且**必须在本文件登记理由**。新增能力时先读这份表，再写代码。

参考源码：`~/workspace/pi/packages/coding-agent/src/core/agent-session.ts:2280-2320`（投递语义）、
`core/extensions/types.ts:1564+`（ExtensionAPI）。

## 一、Pi 的投递语义（我们所有"等待/唤醒"的设计前提）

`sendCustomMessage(msg, { triggerTurn, deliverAs })` 有四种情况（源码注释原文）:

| 场景 | Pi 的行为 |
|---|---|
| 正在流式输出（streaming） | 消息进队列，loop 下一轮拉取 |
| streaming + `triggerTurn:false` | 当前 turn 结束后追加到 state/session |
| **空闲（not streaming）+ `triggerTurn:true`** | **追加并立即开新一轮** ← 我们所有"主动唤醒"靠这条 |
| 空闲 + 无 trigger | 只追加，不开轮（等用户下次说话才看到） |

另外：`isIdle` / `waitForIdle()` 是 Pi 提供的状态与等待原语。

**由此得出的硬规则**：
1. 长任务用 `detach` + `wakeOn:"done"`；完成时扩展调 `sendMessage(..., {triggerTurn:true})` 唤醒主会话。
2. **主 agent 不许 `sleep`/轮询等外部 agent**——等待由事件驱动，不由它自己花时间。
3. 前台派发（非 detach）天然阻塞（工具调用是同步的），所以**超过 2 分钟必须转后台**，
   这不是偏好，是唯一可行的路径。

## 二、能力 → Pi 原语 → 判定

| 我们的能力 | 用的 Pi 原语 | 判定 |
|---|---|---|
| 工具注册（delegate / discuss / discuss_decide / codex_answer / ask_user） | `pi.registerTool` + TypeBox schema | ✅ 原生 |
| 斜杠命令（/codex /agent） | `pi.registerCommand` | ✅ 原生 |
| 判据注入（每轮） | `on("before_agent_start")` → `systemPromptOptions.sections` | ✅ 原生（注意：**工具 schema 在会话开始冻结**，改 description 只对新会话生效——这是 Pi 的行为，文档里要写明） |
| 结果回传与唤醒 | `pi.sendMessage(custom, {triggerTurn / deliverAs})` | ✅ 原生（本轮修：自动 detach 默认 `wakeOn=done`） |
| 零上下文留档 | `pi.appendEntry(customType, data)` | ✅ 原生（不进 LLM） |
| 状态栏 / 面板 | `ctx.ui.setStatus(key, line)` / `ctx.ui.setWidget(key, lines, {placement})` | ✅ 原生 |
| 询问用户（选项/输入） | `ctx.ui.select` / `ctx.ui.input`（`ask_user` 工具） | ✅ 原生 |
| 定时重绘（时长、"静默 Ns"） | **无原生钩子** → 自建 1s ticker（`unref` 过） | ⚠ 必要绕行：Pi 没有"每秒重绘"事件，而时长是运行期唯一会变的信息。ticker 必须 `unref()`，否则钉住进程 |
| 拿到当前 ctx | **无 `getContext()`** → 事件回调里把 ctx 存进 `state.lastCtx`/`uiCtx` | ⚠ 必要绕行：异步完成（detach／ticker）时没有 ctx 参数。纪律：**每个入口回调都刷新 ctx** |
| 外部 agent 停下来问人的队列 | 我们的 `questions.json` + footer 计数 + `ctrl+q` | ⚠ 绕行但不可替代：Pi 的输入是"下一条用户消息"，没有"待答队列"概念；我们需要跨重启、可超时、可取消的队列。**提醒仍走 Pi 原语**（`ui.notify` / `sendMessage`），只是队列自建 |
| 外部 agent 会话内插话（steering） | 自建 `liveSessions`（对子进程/daemon 的投递） | ⚠ 绕行但不可替代：这是**对外部 CLI 进程**插话，不是对 Pi 会话；与 Pi 的 `deliverAs:"steer"`（对主 agent 自己）是两回事 |
| 会话持久化 | 我们自己的 run 目录 + `pi.appendEntry` 索引 | ⚠ 互补：Pi 的 session 存对话树，run 目录存派发产物（brief/report/receipt）。两者不要互相替代 |
| skills/MCP 共享给外部 agent | 不走 Pi 原语（这是对**外部 CLI 进程**的资源投递，Pi 没有"挂载到别的 CLI"概念）→ 派发时给只读根（`<AGENT_DIR>/skills` 进 `--add-dir`）+ 任务级 `withMcp` opt-in 快照 | ⚠ 必要绕行：默认 mount=none，不往对方 home 注入任何东西，因此不会和 Pi 的 loop / 对方 CLI 的 harness 打架；存量清理与所有权判定见 SPEC-015（2026-12-12 修订） |

## 三、已知偏差与整改项（按 SOP 分级）

| # | 偏差 | 级别 | 动作 |
|---|---|---|---|
| P1 | 自动 detach 时 `wakeOn` 默认 `fail`（成功不唤醒，结果只能等用户下次说话） | S2 | **已修**：自动 detach 默认 `done`；提示词写明"不要 sleep 轮询" |
| P2 | 提示词里同时写着"用 `codex_job` 查进度"与"不要轮询"，自相矛盾 | S3 | **已修**：统一为"完成会唤醒；只在需要立刻确认时查一次" |
| P3 | 工具 schema 冻结导致"改了却对在跑会话无效"，用户反复以为功能没生效 | S2（认知成本） | **已修**：README 新增「改了配置却看起来没生效」对照表（行为→下一条派发生效 / 提示词→下一轮 / schema→新会话） |
| P4 | `state.lastCtx` 是"最近一次事件"的快照，异步路径用它渲染可能已经过期 | S3 | **已修**：`ui/agent-status.ts` 的 `render` 在 `ctx` 缺失或不带 `ui.setStatus` 时直接返回（宁可这一帧不画，也不要拿旧 ctx 写别人的状态栏） |
| P5 | 讨论的 `awaiting-decision` 依赖我们的 questions 队列；若通道关掉则静默跳过 | S2 | **已修**：通道默认开；未开时 discuss 返回里明确提示"不会出现在 ctrl+q，请直接裁决或等超时" |

## 三·补 同一种"形状强制"，两条传输两种机制

有人会问："我们不是常驻 app-server 吗，怎么还能用 `--output-schema`？" —— 因为那是 **exec 传输**的 CLI flag；
常驻传输把同一份 schema 放在 **JSON-RPC 参数**里，效果相同：

| 传输 | 形状强制的机制 | 位置 |
|---|---|---|
| `codex exec` | CLI flag `--output-schema <file>` | `bridge/transport.ts`（exec 分支） |
| `codex app-server`（常驻） | `turn/start` 的 JSON-RPC 字段 `outputSchema` | `bridge/app-server.ts:419` |
| `qoder sdk` | **没有**任何 provider 级 schema 支持（`Options` 里没有 `outputSchema`/`response_format`） | 只能用 MCP 工具提交：`bridge/report-mcp.ts`（默认关，`PI_REPORT_MCP=1`） |

推论：谁有"硬接口"，谁就不需要"提示词 + 返工"。qoder 侧的正解是工具调用，不是更好的提示词。

## 四、决策点（改这些函数前先读这一段）

这几个函数决定"后面整条链走哪条路"，改错不会报错，只会出错结论。改动必须跑全量用例。

| 决策点 | 位置 | 决定什么 | 踩过的坑 |
|---|---|---|---|
| `isTransportFailure` | `bridge/termination.ts` | 这次失败要不要重试 | `if (!lastMessage) return true` 排在额度判断之前，把额度用尽当成网络抖动，重试 3 次 |
| `failureFeedback` 的输入 | `run/runner-settlement.ts` | 分类看哪些文本 | 只喂 `stderrTail`（尾部 2KB 截断）→ 关键字被切掉；必须加 `result.error` |
| `trackAdmission` | `bridge/runner.ts` | 上游错误要不要收集 | 它绑在 scheduler 开关上，导致默认路径**从不分类** |
| `isQuotaExhaustedText` | `core/quota-signal.ts` | 什么算"额度用尽" | 自创措辞（`try again at`）会误伤普通 429；判据要有出处 |
| 重试预算 | `run/orchestrator/recovery.ts` | 最多重试几次 | 额度类失败重试纯浪费，必须在决策点前拦掉 |

## 五、新增能力时的自检（照抄即可）

1. 这件事 Pi 有没有原语？（查 `core/extensions/types.ts` 的 ExtensionAPI + 事件列表）
2. 没有的话，绕行是"Pi 没这个能力"还是"我没找到"？（后者不许绕行）
3. 绕行必须回答：**它凭什么不会和 Pi 的 loop 打架**（例如 ticker 必须 `unref`、ctx 必须是回调给的）。
4. 依赖 Pi 行为的假设（冻结的 schema、投递的四种情况）**必须引用源码位置**，不要凭一次实测下结论。
5. 落一份用例：把"我们依赖的 Pi 语义"写成断言（例：`sendMessage` 的四分支各一条）。