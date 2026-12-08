# SPEC-006 落盘与上下文的分界：什么记录、什么进模型

状态：已采纳 · 跨期约束（M1–M5 都遵守）· 关联 ADR-010

## 一句话

**磁盘记「可审计的事实 + 指针」，上下文只放「这一轮做决策必需的最小可执行信息」。**
能从磁盘/工具取回来的东西，一律不进上下文；进了上下文的东西必须有预算和淘汰策略。

## 三条判据（按顺序问）

1. **谁需要它做决策？** 只有模型当下要据此行动 → 进上下文；人/工具事后要查 → 只落盘。
2. **它多久变一次？** 每轮都变（时间、进度、计数）→ 只落盘或进 `runtime` 层；稳定不变 → 才能进 `stable` 前缀（否则缓存全失效）。
3. **它能不能重算？** 能（成本、统计、索引）→ 只落盘；不能（一次性的推理结论、人的口头裁决）→ 必须落盘，且要给指针。

## 六类信息与处置

| 类 | 例子 | 落盘 | 进上下文 | 进的方式 | 体积/保留 |
|---|---|---|---|---|---|
| **指令** instruction | 角色、`AGENTS.md`、prompt 各层、skills 索引 | ✅ 仓库文件 | ✅ | 每轮，**字节稳定**前缀 | 角色 ≤1.2k、skills 索引 ≤1.5k（只有 name+description） |
| **索引** index | 派发记忆块、未结算 run、可用 skills 清单 | ✅（由事实表重算） | ✅ | 会话开始时一次；状态变化时刷新 | ≤600 token，只留一行摘要 + 指针 |
| **事实** fact | `call.json`、`receipt.json`、`policy.jsonl`、`ledger.jsonl`、thread registry、capabilities | ✅ | ❌ | 模型需要时才用工具读 | 每 run 一条；ledger 7 天/5MB 轮转 |
| **证据** evidence | briefing 全文、仓库文件片段、diff、events.jsonl、`last.md` | ✅ | ⚠️ 只放**必需切片** | 派发时按行号区间摘录；失败续派只给 delta | brief ≤24k token；events 只落盘 |
| **遥测** telemetry | `heartbeat.json`、`progress.log`、耗时、排队位置 | ✅（短 TTL） | ❌ | 只给人和看板；模型不看 | heartbeat 7 天；progress 7 天 |
| **秘密** secret | API key、token、私钥、内网地址 | ❌ 明文禁止 | ❌ | 只允许 `${ENV}` 引用 | 命中即 `[redacted]`，落盘也不留原值 |

## 关键反模式（都已踩过或极易踩）

| 反模式 | 为什么会发生 | 后果 | 正确做法 |
|---|---|---|---|
| 把 `receipt.json` 全文塞进上下文 | "让模型自己判断上次成没成" | 每轮重复几十 KB，输出成本翻倍 | 上下文只放一行摘要；细节用工具查 |
| 把 `events.jsonl` 当记忆 | 事件流看起来信息最全 | 几千行，命中率极低 | 事件只落盘；需要时 grep/摘要 |
| `progress.log` 每轮注入 | "让模型知道进度" | 每次都是新的新鲜输入（最贵那一档） | 进度只在看板显示，人不看模型不看 |
| 把 `briefing.md` 全文写进会话 JSONL | "重启后好恢复" | 会话文件膨胀 + 泄密面扩大 | 只写摘要 + run 路径（SPEC-005） |
| 每轮 prompt 里带时间戳/runId | "方便定位" | 前缀缓存 100% 失效 | 变的放 `runtime` 层或只落盘 |
| 把 secrets 放进 `task`/`context` | 图省事直接贴 key | 进 brief → 进 events → 进外部 agent | `${ENV}` 引用；写入前 pattern 拦截 |

## 主 agent 自己的 token：回执要瘦，细节按需

这是之前没算的账：`delegate` 的**返回值会进 Pi 的上下文，而且每一轮都重读**。
一个 5k 字的报告返回给主 agent，等于把这个成本乘以之后的轮数。

| 规则 | 值 |
|---|---|
| `delegate` 默认回执 | **≤250 token**：`status / runId / 一行摘要 / artifacts 路径 / verify exitCode / next` |
| 全文报告 | 只在 `/codex-log <run>` 或 `delegate({ detail:"full" })` 时读 |
| 派发记忆块 | **条件注入**：只有未结算/失败的 run 才注入（≤200 token）；一切正常时 **0 token** |
| 能力/插件探测结果 | 只落 `capabilities.json`，不进上下文 |
| 长任务 | 默认 `detach`，主会话不等待、不重读过程日志 |
| steering | 只发 delta（≤2k），不重发历史 |

反例：把 `events.jsonl` 或整份 `report.md` 当工具返回值——那是一次性把几千 token 写进上下文，
后面每一轮都要重付一次。

## 业界怎么做：回传几乎都是「摘要 + 指针」，不是全文

| 系统 | 回传什么 | 对我们的启示 |
|---|---|---|
| Claude Code 子 agent（Task） | 只把**最终一条消息**交回主会话，过程在 UI 里看 | 子 agent 的中间过程不进上下文 |
| Codex CLI `exec` | `-o/--output-last-message` 只取最终消息，其余走 `--json` 事件流 | 我们已经用 `last.md`；事件流只用于状态机/看板 |
| MCP | 工具返回 content blocks；大结果用 **resource link / 分页**，客户端按需再读 | 大产物给“引用 + 可读入口”，不继发内容 |
| Anthropic 上下文工程实践 | compaction / 结构化笔记 / 子 agent **返回压缩摘要** | 摘要不是妥协，是设计目标 |
| OpenHands | 事件流 + **condensation**（观测/历史摘要） | 长会话必须能压缩而不是堆叠 |
| SWE-agent | 观测截断 + 分页重读 | 工具结果默认截断，允许指定行区间重读 |

共同结论：**没有任何一个把完整轨迹当返回值**。它们都有两层：给模型的“结论/摘要”，与给人/工具重新读取的“指针”。

## 我们的三档回传（落地口径）

| 档 | 内容 | 何时用 | 预算 |
|---|---|---|---|
| **L0 摘要**（默认） | `status / reason / next / 一行结论` | 每次派发默认 | ≤250 token |
| **L1 索引** | `artifacts[]`：path + bytes + sha256 + 一行描述；`checks[]`；`commands[]` 摘要 | 产物多或需人判断时，默认附上 | ≤150 token |
| **L2 全文** | report / 文件正文 | 仅 `/codex-log <run>` 或 `delegate({detail:"full"})` 显式请求 | 进上下文一次，之后只给指针 |

降级规则：
1. 默认回 L0+L1，**L2 永远不在默认路径**
2. 同一 `sha256` 的内容不重复进上下文（已在上下文里就只给指针）
3. 需要局部内容 → 切片读（`offset/limit`），不读整文件
4. 超预算时先砍 L1 的描述，再砍 L0 的 details，**不砍 `next`**（那是模型下一步唯一的行动依据）

## 预算表（每轮硬上限，超了先删"可从磁盘重算"的）

| 段落 | 上限 | 超限策略 |
|---|---|---|
| 角色 + 全局约束 | 1.2k token | 精简成表格/条目，不塞案例 |
| skills 索引 | 1.5k token | 只留 name + description；超出按使用频率裁剪 |
| 派发记忆块 | 600 token | 只留最近 10 条 + 未结算 run |
| 任务 brief | 24k token | 压缩 Pinned 段，**不动验收与白名单** |
| 增量/steering | 2k token | 只发 delta，不重发历史 |

## 不变量

1. **上下文可从磁盘重建，磁盘不可丢**：清空上下文后，凭 `ledger + receipt + 仓库文件` 必须能还原"发生了什么"
2. **一条信息只有一个权威位置**：进了 receipt 的，不再在 memory 块里重复
3. **落盘必带指针**：任何结论都要指到 runId / 文件路径 / SPEC 编号，避免"结论在，证据没了"
4. **秘密两边都不进**：落盘与上下文都只允许引用（`${ENV}`），违规视作 P0 bug
5. **进上下文的东西必须有预算与淘汰规则**（上表），没有预算的字段不许进

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - 一次会话压缩后，用 ledger 重建的摘要与压缩前一致
#  - 派发记忆块 token ≤600（用 tokenizer 估算，允许 ±10%）
#  - 在 task/context 里放 sk-xxx → receipt、ledger、会话条目、briefing 全部 [redacted]
#  - 连续两次同配置编译 prompt → stable 段字节一致（hash 相同）
```

## 未决

- 记忆块刷新时机与成本的平衡（每次 settle 后刷新 vs 会话开始一次）
- 是否给 `evidence` 类做自动切片（按行号区间 + 摘要），而不是让调用方手写
- token 预算的估算器：用 Pi 自带 tokenizer 还是字符数近似（当前用近似，误差 ±15%）