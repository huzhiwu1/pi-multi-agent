# pi-multi-agent

**把 Pi 变成一个会调度外部 agent 的主控台**——派发、追踪、验收、合并，全程有回执、有边界、可撤销。

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-black)](https://nodejs.org)
[![Pi](https://img.shields.io/badge/pi-%E2%89%A51.7-black)](https://github.com/earendil-works/pi)

> 这套框架解决一个具体问题：**你不想让主对话被外部 agent 的输出淹没，也不想失去对它们的控制。**
> 于是每次派发都产出可机器判读的回执，大材料留在磁盘用指针引用，跨 agent 只传"结论 + 证据"。

---

## 目录

- [它做什么](#它做什么)
- [核心概念](#核心概念)
- [要求](#要求)
- [安装](#安装)
- [五分钟上手](#五分钟上手)
- [配置](#配置)
- [命令速查](#命令速查)
- [传输：app-server / sdk-qoder](#传输appserver--sdk-qoder)
- [安全模型](#安全模型)
- [常见问题](#常见问题)
- [开发](#开发)
- [文档地图](#文档地图)

---

## 它做什么

Pi 是主控台，`codex` / `qoder` 是干活的手。框架负责三件事：

| 关注点 | 做法 |
|---|---|
| **不被输出淹没** | 默认回执 ≤1000 字符，只给状态 / 回执路径 / 原因 / 下一步；全文留在磁盘 |
| **不失去控制** | 五态回执（`done` / `blocked` / `failed` / `stalled` / `cancelled`）+ 可取消 + 可中途插话 |
| **不重复烧钱** | 派发前预检（brief / 能力 / 配置）、额度冷却、结构化重报最多 3 次、跨 agent 只传指针 |

一句话：**结论进上下文，原件留在存储，指针必须可解析。**

## 核心概念

| 概念 | 含义 |
|---|---|
| **run** | 一次派发（一个任务 = 一个 run 目录） |
| **回执 `receipt.json`** | 唯一结论：五态 + 产物（含 sha256）+ 命令 + 原因 + 下一步 |
| **worktree** | 写任务在独立检出里做，补丁落盘，不直接动你的工作区 |
| **transport** | 每端一条协议：Codex 用 `app-server`（常驻 JSON-RPC），Qoder 用 `sdk-qoder`（常驻 SDK daemon） |
| **steering** | 给同一个会话追加指示，实时送达或在下一轮投递 |
| **handoff** | 跨 agent 交接：`claim` + 证据指针 + 复现步骤 + 禁区，**禁止转贴全文** |

## 要求

- Node.js ≥ 22
- [Pi](https://github.com/earendil-works/pi) ≥ 1.7
- 至少一个外部 agent CLI：`codex` 或 `qoderclicn`（官方 SDK 为可选依赖）
  - Codex：运行 `npm i -g @openai/codex` 安装，再运行 `codex login` 登录。
  - Qoder：中国版 CLI `qoderclicn` 装好后，在 Pi 里运行 `/agent setup qoder-cn`，按提示登录。

### 平台支持（2026-12-13）

| 能力 | Linux / WSL | macOS |
|---|---|---|
派发、评审、验收、合并、看板、运行卡 | ✅ 完整 | ✅ 完整 |
会话租约 / 关闭屏障 / 进程身份（PID 复用防护） | ✅ 读 `/proc` | ✅ 走 `ps -p <pid> -o lstart=` 兜底 |
孤儿 daemon 扫描（`/agent cleanup`、`/reload` 回收） | ✅ 全量扫描 | ⚠️ **只认已登记的 daemon**：macOS 没有 `/proc`，未知 daemon 扫不到（不会漏杀，也不会误杀） |
内存闸（并发上限按可用内存） | ✅ 读 `/proc/meminfo` | ⚠️ 关闭（读不到就"不限制"，与旧行为一致） |

CI 现在同时跑 **ubuntu-latest 与 macos-latest**；上面两处 ⚠️ 是设计取舍，不是缺陷——
真要补 macOS 的 daemon 扫描，等价物是 `ps -A -o pid,comm` + `lsof`（未做，需要时再开）。

## 安装

**一行装（推荐）：**

```bash
curl -fsSL https://raw.githubusercontent.com/huzhiwu1/pi-multi-agent/main/install.sh | bash
```

**或手动：**

```bash
git clone https://github.com/huzhiwu1/pi-multi-agent.git ~/workspace/pi-multi-agent
cd ~/workspace/pi-multi-agent
bash install.sh            # 幂等，可重复执行
```

**自检：**

```bash
bash install.sh --check    # 仓库是否最新 / Pi 是否加载 / 运行时依赖是否就绪
bash scripts/smoke.sh      # 真实加载扩展：8 tools + 2 commands
```

普通安装的 smoke 自检直接加载扩展。运行 `bash install.sh --with-dev` 后，自检也会执行类型检查和构建。

运行时依赖（`@earendil-works/pi-durable`，编排真相层与提问账本用）由 `install.sh` 自动装进仓库的 `node_modules`，
不依赖你本机有没有 Pi 源码。它装不上时 `delegate` 照常可用；提问通道（默认开）与编排真相层在需要落盘时会报不可用
（该次 run 失败收尾），可临时用 `PI_CODEX_QUESTIONS=0` 关掉提问通道。

装完在 Pi 里 `/reload`（或新开会话）生效。

> 卸载：`bash install.sh --uninstall`（不动仓库，也不删历史 run 数据）

## 五分钟上手

### 1. 让 Pi 认识你的 agent

用法：`/agent setup [codex|qoder-cn] [--check | --pat <token> | --profile <名>]`

```bash
/agent setup              # 四列状态：安装 / 登录 / 模型数 / 健康
/agent setup qoder-cn        # 未登录会打印具体步骤（PAT 页 + 环境变量名）
```

### 2. 派第一个任务

```
delegate({ task: "把这仓库的 CI 配置从 pnpm 9 升到 10，跑通测试" })
```

默认给你一条短回执：

```
状态：completed
回执：~/.pi/agent/codex-runs/<run-id>/receipt.json
下一步：无需操作
日志全文：/codex log <run-id>
```

要看细节：`/codex log <run-id>`、`/codex open`、`detail: "full"`。

### 3. 需要多轮 / 中途补话

```
delegate({
  task: "重构 auth 模块",
  steer: ["顺便把单测补上", "不要动 public API 的签名"]
})
```

这两句话会在**每轮结束的边界**投递给同一个会话（最多 4 轮、8 条），没送到的会记 `dropped` + 原因。

用 `/codex steer <run-id|latest> <text>` 给派发追加指示。`latest` 选最近开始且仍在运行的派发。
Codex app-server 的当前轮或 Qoder SDK 的输入流可接收实时指示；连接尚未就绪时，指示排到下一轮，页脚显示 `↳N 待投递`。
每条指示同时写入该 run 的 `messages/`。实时投递成功才写 `.sent`；已收工的 run 返回 `queued`，消息在下次 resume 时注入一次，不会自动重启。
agent 可用 MCP 工具 `pi_message` 发送 question / blocker / discovery；用 `/codex messages [run-id]` 查看。运行中的下游会通过同一 steer 通道收到发给它的 discovery。

同一 `threadId` 在任一时刻只允许一个 run 使用（跨进程也一样：租约在 `~/.pi/agent/thread-leases/`）。续跑/答案恢复撞上"另一轮还在用这条会话"时，会先排队等它收工，最多等 `PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS` 毫秒（默认 `30000`，设 `0` 表示不排队直接失败），等待会在 `progress.log` 留一行痕迹。

`resume` 可以写 runId、完整 threadId，或任务的 `name`。**名字 → 会话** 由编排日志的 settled 事实解析（取该名字最近一次带会话的 run），不再维护 `~/.pi/agent/codex-threads.json` 那份索引；日志不可用（未启用/被清理）时名字解析会失败，错误里会列出可用名字并提示改用 runId。

需要 agent 在正常结束一轮但未提交报告时自动继续，可在启动 Pi 前设置 `PI_AGENT_MAX_TURNS=N`（默认 `1`，即不自动续轮）。开启后，每轮 `completed` 且没有 `report.json` 就 resume 同一 thread；提交报告立即收尾，达到 N 轮仍未提交则以 `endReason: "turn-limit"` 收尾。上游超时仍先走 `PI_AGENT_MAX_CONTINUATIONS` 控制的 continuation，回执的 `continuations` 与 `turns` 分开计数。

### 4. 引用原文事实（避免"凭记忆复述"）

```ts
delegate({
  task: "按 SPEC-009 实现接管等级",
  facts: [{ path: "docs/specs/SPEC-009-agent-control-levels.md", lines: [14, 20] }]
})
```

`facts` 由系统按行号读取原文、原样嵌进 brief，并记 sha256 进回执——
主 agent 想说错也没有机会改写；事后还能核对"引的是哪一版"。

### 5. 跨 agent 交接

```
delegate({
  task: "确认 /api/orders 的 total 类型",
  handoff: {
    from: "pi", to: "qoder-be", kind: "contract",
    claim: "total 从 number 变成了 string",
    impact: ["订单列表页"],
    evidence: [{ path: "logs/b.txt", lines: [37,41], summary: "第 37 行是首错" }],
    ask: ["确认是否有意改类型"],
    doNot: ["不要改字段名"],
    confidence: "verified"
  }
})
```

规则是硬的：`verified` 但既无 `evidence` 也无 `repro` → **直接拒绝**；正文超 2000 token → 拒绝并让你改成指针。

### 5.1 角色文件：`roles/*.md` 与上游 `.pi/agents/*.md`

`delegate({ role: "reviewer" })` 会读角色文件决定"这活该怎么做"，文件来源按优先级：

```
<项目>/roles/*.md  →  扩展内置 roles/  →  ~/.pi/agent/roles/*.md  →  <项目>/.pi/agents/*.md
```

最后一级是 **`@tintinweb/pi-subagents` 的目录约定**，可以直接复用：它通常不写 `name`（用文件名当名字）、
`tools` 写成 CSV、`model` 写 Pi 的 `provider/model`。

frontmatter 字段（只列影响派发的）：

| 字段 | 作用 | 备注 |
|---|---|---|
| `name` / `description` / `sandbox` | 必需 | `.pi/agents/` 目录可省略 `name`（用文件名）与 `sandbox`（默认 `workspace`）；我们自己的 `roles/` 不许省 |
| `model` / `thinking` | 该角色默认模型与强度 | 优先级 **task > role > profile > agents.json**；含 `/` 的值视为 Pi 模型 id，**不传给 CLI**（否则 CLI 会因未知模型失败） |
| `tools` | 写进 brief 的工具白名单 | **提示词约束，不是进程级强制**——外部 CLI 没有 `--tools` |
| `skills` / `responsibilities` / `forbiddenActions` | 注入 brief 的技能索引与行为约束 | — |

### 5.1.1 作业收工通知会合批

多个后台作业在 **600ms 内**先后收工，只发**一条**消息、只唤醒一次（单条时文案不变）。
每个 run 的投递事实会写进 `<run>/wake.json`（`mode` / `idle` / `delivered` / `error`）——
"跑完了怎么没通知我"可以直接查这个文件，而不是靠猜。

### 5.2 两阶段：先计划，批准后再实现

```ts
delegate({ planOnly: true, task: "重构 X" })     // 1. 只读，产出一份计划
codex_plan({ run: "<run-id>", action: "inspect" })
codex_plan({ run: "<run-id>", action: "approve" })   // 2. 放行
delegate({ resumeRun: "<run-id>", task: "照着计划实现" }) // 3. 实现
```

**审批是派发闸门，不是提示词**：`resumeRun` 指向的 run 如果计划还停在 `planning/awaitingApproval/revising`，
不带 `planOnly` 的派发会被直接拒绝，并给出下一步该敲什么。退回修订最多 3 轮（跨 resume 累计），超了转 `cancelled`。

### 6. 批量任务与多步链

`tasks`（并行）和 `chain`（串行同会话）共享一批"对整批生效"的字段，写在顶层即可：

```ts
delegate({
  cwd: "/repo/pkgs/sender",          // 每个任务都跑在这里
  files: ["src/executor.py", "logs/DEVLOG.md"],  // 每个任务的重点文件（相对 cwd）
  tasks: [
    { task: "改一：修 executor 的等待逻辑" },
    { task: "改二：补它引用的调用点", files: ["src/caller.py"] }  // 这一步覆盖顶层 files
  ]
})
```

- 顶层 `cwd` / `files` / `creates` / `acceptance` / `context` / `verify` 会进**每一个** `task` / `chain` 步骤；
  步骤里写同名键就覆盖它。
- `files` 的相对路径按该步骤的 `cwd` 解析；`src/a.ts:120-180` 的行区间、以及仓库外绝对路径（如 `/tmp/brief.md`）都可以。
- `task` 超过 2000 字符会被拒，但**不会让你重写**：全文自动落到 `<tmp>/pi-agent-task/task-<hash>.md`，
  错误信息直接给出 `files:["<该路径>"]` 的写法。

### 7. 用哪个 agent：codex 还是 qoder

`agent` 不填默认 `codex`，但**两个都该用起来**——按活的性质选，不要一律 codex：

| 活的性质 | 选 | 为什么 |
|---|---|---|
| 多文件重构、跨模块契约改动、报告必须过严格 JSON schema、长工具链 | `codex` | 工具链与结构化回执更稳 |
| 大范围搜索 / 通读摘要 | `qoder`（`qoder-fe` 是 1M 上下文） | 便宜且窗口大 |
| 并行批次里边界清楚的小任务（一两个文件） | `qoder` | 订阅额度，不烧 ChatGPT 额度 |
| 要第二个模型的独立意见（同题各跑一次比对） | 两个都派 | 同源模型看不到自己的盲区 |
| 需要逐字段结构化报告的任务 | `codex` | qoder 常把 JSON 写成散文；B4 之后**形状不再判失败**，但结构化字段（changedFiles/blocker）缺了就少一层保障 |

账户/模型用 `profile` 选（`/agent profile` 看本机清单）；qoder 首次失败（未登录、额度、daemon 起不来）
就换 `codex` 并说明，不要在同一 profile 上连试三次。

### 7. 用哪个 agent / 哪个账户

`agent` 选 CLI，`profile` 选账户/模型实例。扩展**只把本机有什么列出来**，不替你（也不替模型）做选择：

```
本机已注册：qoder-fe（qoder · DeepSeek-V4-Pro · 1M 上下文）、
qoder-be（qoder · Qwen3.8-Flash · effort max · 128k 上下文）、
codex（codex · gpt-6.2-sol · effort low）；默认 qoder→qoder-fe、codex→codex。
```

清单里只有四个事实字段：**agent、模型、思考强度（effort）、上下文窗口**。没有"谁更适合什么"——
每家注册的账户与模型都不一样，任何能力判断都只对某一台机器成立。

机制上有两点要知道：

- 不写 `profile` → 用该 agent 的 `defaults` 账户；同 agent 的多个账户**各自独立额度与限流**。
- 想知道哪个账户在挨打：`/agent profile list` 会显示每个账户**近 24 小时派发次数**（只给你看，不进模型上下文）。

用户点名了模型/账户就照用；同一条传输或账户连续失败两次就换另一个，并在回执里说明原因。


#### 额度：`/agent quota`

codex 一侧直接读 app-server 的 `account/rateLimits/read`（与交互式 `/status` 的两行进度条同源）：

```
/agent quota
  额度（codex 来自 account/rateLimits/read，与交互式 /status 同源）
  codex（codex）：plan=plus · credits=0 · 5h: 65% left resets 12/10 19:30 · weekly: 0% left resets 12/14 00:06
  qoder-be（qoder）：额度未知——qoder 没有查询接口（status 只给账号/邮箱，看控制台）
```

- **qoder 的额度只能交互式看**：在 qoder 里输入 `/usage`，关注 `Org Resource Package: 已用/总量`。
  非交互调用会被明确拒绝（实测：`Exiting due to command result that is not supported in non-interactive mode`），
  `qoderclicn status --output json` 也只有账号类型/邮箱——所以这里只显示"未知"，不猜。
- 派发时若某个账户被判"额度用尽"，会记入本地冷却表（默认 30 分钟；provider 给了恢复时间就按它算），
  `routing.rotate` 选账户时跳过它；**全部在冷却时仍然照选**（不让"都没额度"变成"派不出去"）。

#### 功能开关

| 字段 | 默认 | 说明 |
|---|---|---|
| `questions` | **true** | 交互式提问通道：外部 agent 提问会落盘到编排日志（`/codex answer` 可查、可答），但**不再催促人**——agent 的问题一律由 Pi 答，真要人拍板的由 Pi 用 `ask_user` 带背景重写后去问。装完即可用：没开过编排真相层的会话会在**第一次真正落盘提问**时自动开启它并记住（随后各会话启动即可恢复待答）；不想用编排日志可用 `PI_MULTI_AGENT_ORCHESTRATION=0` 强制关（此时提问写端不可用）。`PI_CODEX_QUESTIONS=0/1` 可强制覆盖提问开关（排障/迁移用）。 |
| `reportTool` | **true** | 报告提交通道：给 qoder 挂一个 `submit_report` 的 MCP 工具，字段由函数调用强制（`status` 只能是 completed/partial/blocked…），不再靠提示词祈祷。只读任务不挂；关掉即回到"散文解析"（形状不判失败，但会失去结构化字段）。`PI_REPORT_MCP=0` 可临时关（排障用）。 |

审批已没有策略档位或环境开关：qoder / app-server 收到审批请求就放行，并逐条写入回执 `approvalDecisions`
（`verdict="allow"`、`reason="no-permission-control"`、`category="allow-all"`）；文件工具直接放行，不伪造审批条目。
回执恒写 `effectiveApprovalPolicy="allow-all"`；实际执行的命令另有 `result.commands` 与 `events.jsonl` 全量留痕。

`install.sh` 会在安装时把 `questions` 补成 `true`（只补缺失键，不覆盖你已有的选择）。

#### 想让某个 agent / 某几个账户用得多：写在 `agents.json`

提示词只陈述事实、不给推荐——"我有三个 qoder 账户，想把额度用起来"这类**运营目标**由配置表达：

```json
{
  "routing": {
    "prefer": "qoder",
    "rotate": ["qoder-be", "qoder-agent", "qoder-fe"],
    "note": "三个 qoder 账户额度想用起来",
    "enforce": true
  }
}
```

| 字段 | 作用 | 不设时 |
|---|---|---|
| `prefer` | 调用方没写 `agent` 时用哪个 CLI；**会写进工具参数说明**（"不填时默认 qoder"），模型不必再猜 | `codex`（历史行为） |
| `rotate` | 调用方没写 `profile` 时，在这些账户里挑**最近用得最少**的（按各 run 的编排日志 settled 事实统计）；只在本 agent 名下的账户间轮转 | 不轮转，用 `defaults` |
| `note` | 原样注入"本机配置"一行，说明你为什么这么设 | 无 |
| `enforce` | 连**显式指定**的其它 agent 也改写成 `prefer`（派发时改写，回执里会写明"配置把 codex 改成了 qoder"）；调用方传 `force: true` 可绕过 | `false`（尊重显式选择） |

配置会以"用户设定"的身份进入每轮提示词（不是扩展的推荐），下一条派发即生效，不用重启会话。
没开 `enforce` 时若模型仍显式指定了别的 agent，**派发结果里会带一行提示**（"本轮实际用了 codex，
要按配置走请传 agent:\"qoder\""）——工具结果是每轮新鲜的，这条能到达模型，而会话开始时冻结的
工具描述不能。
撤销就把这段删掉。

## 配置

配置在 `~/.pi/agent/agents.json`。用 `permissions.roots` 声明报告与工作区审计允许的额外根，每项须为绝对路径；它不再改变传输。用 `permissions.protected` 添加受保护模式，用 `permissions.protectedAllow` 为结构化写入审计配置逐路径例外。配置细节见 [SPEC-007](docs/specs/SPEC-007-permissions.md)。

配置示例：

```jsonc
{
  "profiles": {
    "codex": {
      "agent": "codex",
      "bin": "/usr/local/bin/codex",
      "model": "gpt-6.2-sol",
      "effort": "low",
      "transport": "app-server",       // app-server（不写也是它）
      "models": {                       // 账户 × 模型：一个账户挂多个模型
        "sol":  { "model": "gpt-6.2-sol",  "effort": "low",  "label": "写码/重活" },
        "luna": { "model": "gpt-6-luna",   "effort": "high", "label": "轻活/长文" }
      }
    }
  },
  "limits": {                           // 缺省值如下，都可省略
    "briefBytes": 262144,
    "contextBytes": 65536,
    "filesBytes": 131072,
    "maxFiles": 20
  }
}
```

传输的进程模型（决定"常驻还是每次新起"）：

| 传输 | 对应 agent | 进程 |
|---|---|---|
| `app-server` | Codex 唯一传输，默认且可显式选择 | **常驻**，可插话、可热启动。同一仓库共享连接时串行，跨仓库可并行 |
| `sdk-qoder` | Qoder 唯一传输，默认且可显式选择；`sdk` 是兼容别名 | **常驻**，可插话、可热启动 |

派发前会预检 Codex CLI、app-server 子命令与登录态。任一失败都直接返回错误和修复动作，不改走其他传输；Qoder 缺 PAT、SDK 加载失败或共享租约冲突也同样硬失败。

并行会先过内存闸门：每次派发前读 `MemAvailable`，按每个 agent 约 1.8GB（CLI + 它的 MCP 子进程）算这次最多并行几个；
不够就自动分批串行并提示（有依赖的批次不拆，直接让你降 `/agent parallel`）。WSL2 上 4 个 agent 同时起会把整机压进 swap，
最坏的结果是会话被回收、终端直接退出——这个闸门就是为它设的。

跨进程共享租约由 `agents.json` 的 `sharedLeases` 控制。实时看板固定显示 5 行。

传输不用手改文件：

```bash
/agent transport                     # 看每个 profile 的传输偏好和能力
/agent transport codex sdk --dry-run # 只看会怎么改
/agent transport codex sdk           # 写入，下一次派发生效
```


### 一个入口：`/agent setup`（菜单）

日常只用记这一条——不带参数会弹菜单，选一项就够，不必记子命令与参数顺序：

```
查看状态（安装 / 登录 / 认证来源 / 模型数）
配 PAT（粘贴一次，写进账户）
添加账户（自动扫描已登录目录）
添加账户（手动填目录）
切换默认账户
改模型 / 思考强度（四步：账户 → 模型 → 强度 → 上下文窗口）
改传输（app-server / sdk-qoder / auto）
删除账户
```

每一步都能退：选「← 返回上一步」或按 Esc 就退回上一步（子流程退回主菜单），
只有在主菜单按 Esc 才是整体取消——取消一律不写盘。

**选项由厂商 provider 提供，本项目只负责保存**（不维护任何模型/档位白名单）：

| 厂商 | 模型清单 | 思考强度集合 | 上下文窗口 |
|---|---|---|
| qoder | `qoderclicn --list-models` | `--reasoning-effort` 非法值报错里的 `Valid values are: …`（实测 `auto/none/low/medium/high/xhigh/max/ultracode`） | 数字，不枚举：从 `<configDir>/settings.json` 读账户已声明的 `contextWindow` 作为推荐值，其余手动输入 |
| codex | `<CODEX_HOME>/models_cache.json` | 同一文件里每个模型的 `supported_reasoning_levels`（含 `ultra`） | 不在这里设：写 `~/.codex/config.toml` 的 `model_context_window` |

探测结果按「CLI 版本 + 账户 configDir」缓存在 `~/.pi/agent/model-catalog.json`，CLI 升级自动失效。

qoder 的上下文窗口要单独设：`/agent model <账户>` 流程的第 4 步（或 `/agent profile set <账户> --context-window 1000000`）。
原因：实测（2026-12-09）我们用 `-m` 走 headless 时 qoder 日志是 `context_window=none`——**settings.json 里的窗口不会自动带到这里**，
而同一账户的交互会话是 `context_window=1000000`。不设就是用模型默认，长 brief 有被提前压缩的风险。
探测不到（旧版 / 未登录 / 离线）时就只剩「手动输入」，不会给你一张我们自造的表；脚本写错值则原样保存、由 CLI 自己报错。

下面的命令式写法全部保留（脚本 / CI 用），菜单只是并列入口。

### 公司机 / 多账户

qoder 一个账户 = 一个 profile：**独立 configDir + 独立 PAT**，互不覆盖。先注册账户目录：

```bash
/agent profile list                     # 每个账户都带「名字」列（取自 CLI status 的 Username）
/agent profile detect --save            # 扫本机已登录的 ~/.qoder-cn* 一次注册
# 或手填
/agent profile add qoder-b qoder --config-dir ~/.qoder-cn-b
/agent profile use qoder-b              # 切默认账户（默认账户决定 /agent setup 探谁）
```

然后配 PAT。交互里就一条命令，弹框粘进去即可（只回显掩码，不会写进会话记录）：

```bash
/agent setup qoder-cn                    # 弹框粘贴 PAT；多账户时会先问给哪个账户
/agent setup qoder-cn --profile qoder-b  # 指定账户：只写它，不改默认派发对象
```

写进去的是 `agents.json` 的 `profile.env`，持久生效，重启 Pi / 换终端都不用重配。脚本或 CI 可用：

```bash
/agent setup qoder-cn --pat pt-…   # 参数会进会话记录，交互环境不建议用
```

手写形式（只改文件时）：

```jsonc
{
  "profiles": {
    "qoder-fe":    { "agent": "qoder", "configDir": "~/.qoder-cn",
                     "env": { "QODERCN_PERSONAL_ACCESS_TOKEN": "pt-…" } },
    "qoder-agent": { "agent": "qoder", "configDir": "~/.qoder-cn-profiles/agent",
                     "env": { "QODERCN_PERSONAL_ACCESS_TOKEN": "pt-…" } }
  }
}
```

| 凭据 | 来源 | 能跑 sdk-qoder |
|---|---|---|
| PAT | `profile.env.QODERCN_PERSONAL_ACCESS_TOKEN`（`/agent setup` 写入） | ✅ |
| 本地登录 | `qoderclicn login` → `<configDir>/.auth/user` | ❌（仍需 PAT） |

PAT 明文存在 `agents.json`（默认 600），仓库里永不出现；泄露了就去 integrations 页吊销重发。
`/agent setup --check` 的「认证来源」列会显示 `PAT` / 本地登录；sdk-qoder 派发要求 PAT，缺失时会直接报错并给出设置入口。

其他公司机设置：

```bash
# 受限环境禁止 full 沙箱：桥会拒绝 sandbox:"full" 并说明原因
export PI_AGENT_FORBID_FULL=1

# 存量注入产物清理（默认 mount=none：Pi 不再往对方 CLI 的 home 写任何东西）
/agent mount --dry-run    # 先看要清理什么（默认 --prune：只收源已消失的悬空软链）
/agent mount --apply      # 清理；apply 前先备份到 <configDir>/backup-<ts>/manifest.json
```

**默认 mount=none**：启动 Pi 与派发都不会再修改外部 CLI 的配置根。共享能力改为两条显式路径：

- **skills 给只读根**：派发时把 `~/.pi/agent/skills` 追加进 `--add-dir`（目录存在才加；`sandbox=read` 时与其它根一样一律不加）。
- **MCP 显式 opt-in**：任务字段 `withMcp: ["<server 名>"]`，名字必须存在于 `~/.pi/agent/mcp.json` 的已审核 `mcpServers`（未知名字派发前报错）。qoder 按名单过滤后写 per-attempt 快照，经 sdk-qoder 的 `mcpServers` 投递；codex 没有 `--mcp-config`——只审计不投递，回执记 `capability.granted`。

`/agent mount` 现在只做**存量清理**（`--prune` 收悬空 / `--unmount` 全收 Pi 标记过的），清理幂等（跑两遍第二遍「无变更」）、apply 前强制备份；旧/未知 marker 一律视为用户所有，只报 conflict 绝不删。**本扩展不带任何 skill**：派单判据、工具指南与运行期事实全部由 `before_agent_start` 注入 system prompt，装完即生效。

### 在 tmux 里跑 Pi（关窗口不丢会话）

```bash
bash scripts/pi-tmux.sh          # 或把 scripts/pi-tmux.sh 装成 PATH 里的 pit
```

**语义与 `pi` 完全一致**（参数原样透传，不带参数就是"同目录开一个新会话"），唯一区别是跑在 tmux 里：

- 每个目录一个 tmux 会话，**每次 `pit` 开一个窗口**（一个窗口 = 一个 Pi 会话，等价于原生 `pi` 再开一个）；
- tmux 会话名复刻 Pi 自己的目录分桶规则（`--<cwd 去首斜杠、/ 与 : 换 ->--`，与 `~/.pi/agent/sessions/` 目录名同键）；
- 回到某个 Pi：`tmux attach -t <会话名>`，`Ctrl-b n/p` 切窗口；关窗口/断网不影响里面在跑的 Pi；
- 一次性命令（`-p` / `--list-models` / `--export` / `install` 等）与非 TTY 场景**直接跑 pi**，不经 tmux。

### 什么时候该派给外部 agent（判据随扩展走）

装好本扩展就会在系统提示词里注入 `<codex-delegation>` 段（何时派 / 何时自己做 / 拿不准先做一轮），
**不需要改任何 `AGENTS.md` 才生效**；完整判据与"要不要收敛自己 AGENTS.md"的说明见 `docs/DELEGATION-POLICY.md`。

### 外部 agent 停下来问你（交互式作答）

外部 agent 遇到必须人决定的事会停下（`status: awaiting`），状态栏会出现 `?1 待答 · /codex answer`。
**它可以一直搁置**——run 停在磁盘上，Pi 继续做别的活，不会阻塞。

回答方式有两种：

```bash
# 不用敲命令：按 alt+a（查看历史提问；agent 的问题由 Pi 自己答，不再有「待你回答」的催促）
/codex answer                    # 同一个交互：选问题 → 看完整原文 → 输入答复（Esc 取消，问题保留）
/codex answer q-xxxx <答复>       # 直接答，适合脚本或已知道 id
```

**问题可以一直搁着**：`awaiting` 只是磁盘状态，Pi 会继续做别的活，不会阻塞；
`recover` 只清理 `running` 的僵尸 run，`awaiting` 不会被判死。列表按等待时间排序，
最久没答的排最前（选择器里显示「2 小时前」）。

主 agent 也可以替你答：它先自己查代码/文档，查得到就用 `codex_answer` 工具直接答；
查不到才用 `ask_user` 弹窗问你。答复会 **resume 同一会话**，不重跑已做的工作。

### 改了配置却"看起来没生效"：先看是行为还是 schema

| 改动类型 | 何时生效 |
|---|---|
| 行为（选路、等待、回执、校验、brief 内容、`wakeOn` 默认值） | **下一条派发**就生效 |
| 注入的提示词（`<codex-delegation>` 那一段） | **下一轮**就生效（每轮重建） |
| **工具参数说明（schema）** | **新会话才生效**：Pi 在会话开始时冻结工具定义，改 description 不会回灌到正在跑的会话 |

所以「改了 `routing.prefer` 但 footer 还显示旧默认」这类现象，多半是在跑会话拿着旧 schema——
**重启会话**或 `/reload` 即可。这不是配置没生效：代码路径读的是实时配置。

### 跨 agent 中转（三端闭环）

前端 agent 发现接口问题，答案在后端 agent 那里时：

1. 前端停下提问（`awaiting` + `blocker`，需 `PI_CODEX_QUESTIONS=1`）
2. 主 agent 先自己查代码；查不到就向相关 agent 提问：
   ```
   delegate({ resumeRun: "<后端 run-id|name|latest>", task: "只回答下列问题，不要改代码：…" })
   ```
   它在**原会话**里回答，不重跑任务
3. 拿到答案后用 `codex_answer({ question_id, answer })` 转回前端，会话续跑

边界：目标 agent 还在跑时只能 `steer` 单向投递，回答要等它下一次收工；急的话挑一个已完成的相关 run 问。

### 一条命令诊断 codex 模型问题

```bash
node scripts/diagnose-codex-model.mjs --model gpt-6.2-sol
```

输出：所有 codex 二进制的版本 → 缓存 `client_version`/`fetched_at`/目标模型是否在缓存 → 版本对齐判定 → 三种结论与修法。
完整踩坑与通用排查法见 `docs/PITFALLS-model-catalog.md`。

## 命令速查

> **派发只走模型**（`delegate` 工具）；**观察不用命令**：派发即自动往对话里插运行卡（最多 3 张/批），
> 底部面板常显“谁在跑”，`alt+w` 在在跑的 agent 间循环。
> `/` 里只有两个入口：`/agent` 与 `/codex`（扁平别名 `codex-*` / `agent-*` 已删除）。

| 入口 | 作用 |
|---|---|
| `/agent setup [codex\|qoder]` | 登录 / 注册 / 自检（装完只有这一步必须做） |
| `/agent model` | 选账户 → 模型 → 强度（影响成本与质量） |
| `/agent config <key> ...` | 低频配置：`bin` `profile` `quota` `mem` `transport` `sync-skills` `mount` `parallel` |
| `/agent cleanup [--yes]` | 回收孤儿 daemon（Pi 被强杀后留下的） |
| `/codex` | 无参数列出全部子命令：`watch` `focus` `card` `runs` `jobs` `tasks` `messages` `steer` `answer` `resume` `merge` `orchestration` `cost` `budget` |
| `/codex watch [run\|latest\|off]` | 实时跟随某个 run（底部就地重绘）；快捷键 **`alt+w`** 在面板与各 run 之间循环 |
| `/codex focus` | 与 `alt+w` 等价：底部在「面板 ↔ 各个 run 的实时流」之间循环（终端把 alt+w 吃掉时的可靠入口） |
| `/codex card [run\|latest]` | 把某个 run 的快照存进对话（可回看、Ctrl+O 展开） |

**运行中看底部，不看对话**：
- 底部**面板**（常驻）= `agents N 个在跑` + 每个 run 一行 + **最新那个 run 的 6 行动作**（`→ Bash …`）；
- 按 `alt+w` 进入**跟随视图** = 某个 run 的完整事件流（最多 12 行，含结果行）；再按换下一个，走完回到面板。
- `/codex focus` 与 `alt+w` 等价（终端吞键时用）。

超宽动作以省略号结尾。运行卡、底部面板和跟随视图分别保留前 160、68 和 96 个字符。

**运行卡**只做存档：run **结束后**才插进对话（折叠显示动作、`Ctrl+O` 展开、每批最多 3 张），
`/codex card` 可手动补存。卡片是自定义条目，不进模型上下文、不花 token；`PI_CODEX_CARDS=0` 关闭。

## 传输：app-server / sdk-qoder

| 传输 | 形态 | 能做什么 | 失败语义 |
|---|---|---|---|
| `app-server` | Codex 常驻子进程 + stdio JSON-RPC | 会话续接、轮内插话、审批留痕、连接复用 | CLI/子命令/登录预检或握手失败即失败，不换通道 |
| `sdk-qoder` | Qoder 常驻 SDK daemon | 类型化事件、会话续接、输入流插话、审批留痕 | 缺 PAT、SDK 加载失败或租约冲突即失败，不换通道 |

Codex 默认并只能使用 `app-server`，Qoder 默认并只能使用 `sdk-qoder`；单次 `delegate` 可显式传对应值。Codex 预检依次执行 `app-server --help` 与 `auth.json` 检查：CLI 缺失时提示用 `/agent bin codex <路径>` 配置，子命令缺失时提示升级 CLI，未登录时提示运行 `codex login`。实现细节见 [TECHNICAL-DESIGN §3.2.1](docs/TECHNICAL-DESIGN.md) 与 [SPEC-014](docs/specs/SPEC-014-sdk-transports.md)。

已执行的派发在 `receipt.json` 的 `transport` 中记录 `sdk-qoder` 或 `app-server`。借到池化 app-server 连接后，`warm` 标记是否复用，`handshakeMs` 记录该连接首次建立的耗时（毫秒）。

Codex app-server 派发按 CLI 路径、CODEX_HOME 和启动目录复用连接。空闲默认保留 10 分钟，可用 `PI_MULTI_AGENT_APPSERVER_IDLE_MS` 按毫秒调整。切换或结束 Pi 会话时关闭空闲连接，正在运行的 turn 完成后关闭。共享租约模式下，每次派发结束后等待其子进程退出。

## 安全模型

- **权限默认给满但在边界硬拦**：逃出 `roots`、命中 `protected`（`.git`、`.env`、密钥）直接拒绝；write guard 在运行期校验
- **不代登录、不存 token**：只打印登录步骤与 URL；凭据只以 `${ENV}` 引用出现在子进程环境里
- **合并只落工作区**：桥**永不** commit / push / rebase
- **派发期间不要提交**：基线快照以 run 开始时的 HEAD 为准，中途提交会让 run 判 `base-drift`

## 常见问题

<details>
<summary><b>派发立刻返回 <code>queue-timeout</code></b></summary>

两种可能：① 额度耗尽后的冷却中（页脚会显示 `⏳冷却 Nm`）；② 并发满且排队超时。
冷却到点会自动解封（旧版本是永久封锁，需要重载）。
</details>

<details>
<summary><b>回执说 <code>stalled</code>，但进程还在</b></summary>

`stalled` 表示**心跳超时**，不是失败——可以 `resume` 续跑，不必重派。看 `heartbeat.json` 的 `phase` 判断卡在哪一档。
</details>

<details>
<summary><b>任务到上游单次会话上限（约 13 分钟）后会发生什么</b></summary>

自动**续跑同一 thread**（不从头重派）：`status: timeout` 且还没提交过报告时，用同一 `threadId` 继续，prompt 是"继续上一次未完成的同一任务"。续跑次数受 `PI_AGENT_MAX_CONTINUATIONS` 限制（默认 6，约 78 分钟），每次续跑在 `progress.log` 记一行 `[continuation N]`，回执 `continuations` 字段记次数（与传输层的 `automaticRetries` 分开）。

拿不到 `threadId` 时不续跑、直接失败，回执 `endReason: "upstream-ceiling"`，错误写明"无法续跑"。
</details>

<details>
<summary><b>为什么回执只有一行？我要看完整报告</b></summary>

默认 `detail: "brief"`（≤1000 字符，必保状态/路径/原因/下一步）。
要全文用 `detail: "full"`，或 `/codex log <run-id>`。
</details>

<details>
<summary><b><code>/agent mount</code> 会不会覆盖我自己的 MCP 配置？</b></summary>

不会。默认（mount=none）Pi 根本不往对方 home 写东西；`/agent mount` 只清理**历史注入的存量**，且只动带 Pi 标记的块/软链——没有标记或认不出的 marker 一律视为用户所有，报 `conflict` 跳过。默认 dry-run，`--apply` 才删，删前先备份到 `<configDir>/backup-<ts>/manifest.json`。
</details>

## 开发

```bash
pnpm install
pnpm run verify          # typecheck → lint → 注释守门 → format → test
node scripts/arch-map.mjs        # 架构地图（反向依赖/目录环/规模）
node scripts/review-chunks.mjs   # 全量评审分块
bash scripts/smoke.sh            # 真实加载冒烟
```

约定见 `AGENTS.md`（注释只写"为什么"、单文件 ≤450 行、派发期间不提交）；质量判据见 `docs/QUALITY.md`。

## 文档地图

| 文档 | 内容 |
|---|---|
| [`docs/TECHNICAL-DESIGN.md`](docs/TECHNICAL-DESIGN.md) | 技术方案：架构分层、一次派发的生命周期、状态机、19 张内嵌 Mermaid |
| [`docs/TRACEABILITY.md`](docs/TRACEABILITY.md) | 目标 → SPEC → 代码 → 验证证据 对齐表 |
| [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) | **为什么会报错/跑一半停住**：现象→根因→修法、诊断三步、配置建议 |
| [`docs/QUALITY.md`](docs/QUALITY.md) | 代码/架构质量判据与反例 |
| [`docs/PI-INTEGRATION.md`](docs/PI-INTEGRATION.md) | **与 Pi 的适配契约**：能力→Pi 原语对照表、绕行登记、loop 的四种投递语义 |
| [`docs/ISSUE-WORKFLOW.md`](docs/ISSUE-WORKFLOW.md) | **问题处理标准流程**：分级 → 产品视角 → 研发视角（含全局视角清单）→ 测试计划 → 开发 → 四道闸 → 上线回滚 → 复盘 |
| [`docs/PRODUCTION-CASES.md`](docs/PRODUCTION-CASES.md) | 20 个真实场景与高频问题 |
| [`docs/specs/`](docs/specs) | 16 份规格（调用契约、会话、传输、单真源、handoff…） |
| [`docs/DEVLOG.md`](docs/DEVLOG.md) | 按批次开发日志（含偏离与裁决） |
| [`docs/ARCH-MAP.md`](docs/ARCH-MAP.md) | 脚本生成的架构地图 |
| [`docs/PROPOSAL.md`](docs/PROPOSAL.md) | **架构提案（单一事实源）**：现状诊断 → 业界基线 → 差距 S/C/D → 目标架构（12 张图）→ 裁决 → 五批迁移 → 度量 |

## 贡献

1. 先开 issue 说清场景，再提 PR
2. `pnpm run verify` 必须全绿（含注释守门）
3. **改了用户可见的行为，必须同时更新 README 与相关文档**——`README` 的命令表由 `scripts/check-readme.mjs` 守着，漏了会 CI 失败

## License

[MIT](LICENSE)