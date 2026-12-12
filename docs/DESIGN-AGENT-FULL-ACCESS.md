# DESIGN：让外部 agent 跑满它的 harness（P1–P7）

> 本文是 `docs/PLAN-AGENT-THROUGHPUT.md` 的**实现级细化**：把已经实测到的问题逐个钉到
> 文件/行号，给出模块划分、时序、状态机、场景推演与验收判据，防止实现漂移。
>
> 一句话目标：**我调用外部 agent 时，它能做的事 = 你在终端里手动用它时能做的事。**

---

## 0 实测证据（不是推测）

| # | 现象 | 证据 |
|---|---|---|
| P1 | agent 的 shell 里**没有 node** | 探针 `node -v` → `exit 127 /bin/bash: line 1: node: command not found`；同一会话 `echo probe-ok` → `exit 0` |
| P2 | 复合命令仍需审批（管道/重定向） | 探针 `ls -1 \| head -3` → `this call requires approval, but this session has no approval surface` |
| P3 | qoder 的权限档位用错了词表 | 我们：`permissionModes = {read:"default", workspace:"acceptEdits", full:"bypassPermissions"}`；SDK 类型 `PermissionMode = 'default'\|'acceptEdits'\|'bypassPermissions'\|**'yolo'**\|'plan'\|'dontAsk'\|'auto'`；CLI 侧 `--permission-mode` 只认 `bypass_permissions\|dont_ask\|auto`，另有 `--dangerously-skip-permissions` |
| P4 | 单次 attempt 有 13 分钟**上游**上限，超时后从头重来 | `QODER_MAX_SEC=780`（注释：qoder 约 800s SIGTERM / exitCode 143）；mount 任务 2486s、两次 `SDK attempt timed out`、101 次工具调用里大量是重读 |
| P5 | 外派交付 3/3 带编译级缺陷 | `assertReceipts` 漏改、`fallback` 未赋值、prettier 未跑——因为它连 `tsc` 都跑不了（P1+P2） |
| P6 | 写任务只能串行 | `scripts/test.mjs` 固定 `/tmp/pi-multi-agent-test`，两个写者并发跑闸门互相覆盖（已实测） |
| P7 | 看不见它在干什么 | 只有看板一行；超时/重试只写在 `progress.log` |

**根因归类（这决定了改哪里）**：

```mermaid
flowchart LR
  A["prompt 够不够细<br/>（不是问题）"]:::no
  B["环境：PATH/HOME<br/>P1"]:::root
  C["权限：档位词表 + 审批面<br/>P2 P3"]:::root
  D["会话：13 分钟断 + 不续跑<br/>P4"]:::root
  E["并发：固定测试目录<br/>P6"]:::root
  F["可见性<br/>P7"]:::root
  B --> G["它跑不了 tsc/测试"]
  C --> G
  G --> H["交付带缺陷 → 我返工"]
  D --> I["长任务重做上下文"]
  E --> J["写任务排队"]
  classDef root fill:#ffe8e8,stroke:#c00
  classDef no fill:#eee,stroke:#999
```

---

## 1 不变量（任何实现都不许破坏）

1. **默认安全**：`PI_MULTI_AGENT_APPROVAL` 默认 `off`；`sandbox` 默认值改动必须写进 README。
2. **能力位单一来源**：一处算出"这条传输能不能审批/能不能写/能不能 exec"，其他地方只读它。
3. **放行必须可审计**（评审纠正过口径）：要么有**审批留痕**（`approvalDecisions`，我们参与了判定），
   要么有**执行留痕**（`result.commands` + `events.jsonl`，它自己跑的命令）。
   `never` / `bypassPermissions+skip` 之下传输根本不问，声称"每条都有审批记录"是假的；
   但"看不见它干了什么"永远不成立——命令与事件全量在盘上。
4. **可回滚**：每个开关关掉即回到今天的行为，不留半开状态。
5. **不伪造**：没有通道就说"没有通道"（`deny(no-backchannel)`），不许写成"已询问"。

---

## 2 框架图（谁负责什么）

```mermaid
flowchart TB
  subgraph PI["Pi 进程（我们）"]
    ORCH["run/orchestrator.ts<br/>派发编排"]
    POL["core/approval-policy.ts<br/>判定（纯函数）"]
    ENV["bridge/sdk-qoder.ts · daemonEnv()<br/>环境铺设（PATH/HOME）"]
    MAP["core/argv.ts · app-server.ts<br/>档位→传输参数映射"]
    WATCH["run/orchestrator/attempt-watch.ts<br/>该不该收工"]
    REC["run/orchestrator/recovery.ts<br/>收工之后：续跑/重试"]
    FOLD["orchestration/journal + receipt<br/>留痕"]
    VIEW["ui/follow-view.ts<br/>看它此刻在做什么"]
  end
  subgraph AG["外部 agent（它的 harness）"]
    CLI["qoderclicn / codex"]
    SH["shell（需要 PATH）"]
    APPROVE["审批请求（需要有人答）"]
  end
  ORCH --> POL
  ORCH --> MAP
  MAP -->|"permissionMode / approvalPolicy / -s"| CLI
  ENV -->|"PATH HOME QODERCN_CONFIG_DIR"| CLI
  CLI --> SH
  CLI -->|"需要审批的动作"| APPROVE
  APPROVE -->|"canUseTool / JSON-RPC handler"| POL
  WATCH -->|"到点/卡死"| REC
  REC -->|"续跑同一 thread"| ORCH
  POL --> FOLD
  REC --> FOLD
  CLI -.->|"events.jsonl / heartbeat / progress.log"| VIEW
```

**依赖方向**：`ui → run → {core, bridge, store}` 单向；`core/approval-policy` 是叶子（不 import 任何传输）。

---

## 3 模块划分

| 模块 | 职责 | 关键契约 | 文件 |
|---|---|---|---|
| 权限判定 | 命令 → `allow/deny/ask-human/allow-all` | 纯函数、无 I/O 副作用（只读 package.json 与 env） | `core/approval-policy.ts` |
| 权限接线 | 把判定接到三条传输，留痕进回执 | `approvalCollectorFor(transport)` / `noBackchannelDecisions()` | `bridge/approval-wiring.ts` |
| 档位映射 | 我们的 `read/workspace/full` → 各 CLI 的真实词表 | 一张表，禁止散落 | `core/argv.ts`、`bridge/app-server.ts`、`bridge/sdk-qoder.ts` |
| 环境铺设 | 给 agent 的 shell 一个能用的 PATH/HOME | 必须含 `dirname(process.execPath)` | `bridge/sdk-qoder.ts:daemonEnv` |
| 收工判据 | 上游上限 vs 真空闲 | reason 可区分 | `run/orchestrator/attempt-watch.ts` |
| 收工处置 | 续跑 / 重试 / 终止 | 续跑不重派、可区分 `continuations` 与 `automaticRetries` | `run/orchestrator/recovery.ts` |
| 观测 | 增量读盘渲染 | 只读、≤12 行、空闲停 | `ui/follow-view.ts` |
| 测试隔离 | 每次闸门独立输出目录 | `PI_TEST_OUT` | `scripts/test.mjs` |

---

## 4 逐问题方案

### P1 · PATH：agent 的 shell 里没有 node

**现状**（`bridge/sdk-qoder.ts:242`）：

```ts
function daemonEnv(options: QoderRunOptions): Record<string, string> {
	return { ...(options.envExtra ?? {}), ...(options.configDir ? { QODERCN_CONFIG_DIR: options.configDir } : {}) };
}
```

**根因**：SDK 起 daemon 时不继承 Pi 的进程环境，我们只塞了 token 与隔离根，
于是 daemon 的 shell 用默认 PATH（`/usr/local/bin:/usr/bin:/bin`），volta 装的 node 不在里面。

**改法**：

```ts
// 顺序固定：先铺继承项 → 再盖 profile envExtra → 最后压 configDir（隔离根优先级最高）
const inherited = {
	...(process.env.PATH ? { PATH: `${dirname(process.execPath)}:${process.env.PATH}` } : {}),
	...(process.env.HOME ? { HOME: process.env.HOME } : {}),
	...(process.env.LANG ? { LANG: process.env.LANG } : {}),
};
```

把 `dirname(process.execPath)` 放在最前是**反直觉但必要**：Pi 自己可能是被绝对路径拉起的，
它的 PATH 里未必有 node；用"Pi 正在用的那个 node 的目录"兜底，才能保证 `node scripts/*.mjs` 一定可解。

**必须同时改 daemon 复用键**（评审实测出来的第二个坑）：复用键现在是
`profile::configDir::credentialFingerprint`（`sdk-qoder.ts:349`）——**不含 PATH/HOME**。
所以只改 `daemonEnv` 只对新起的 daemon 生效；已经跑着的 daemon 仍用旧 env（换 node 版本、
换 HOME 都感知不到）。改法：键里加一段 **env 指纹**（`sha1(PATH|HOME)[:8]`），
env 变了就是另一个 daemon；旧 daemon 由现有 idle 回收收走。

**验收**：探针 `node -v` 必须 `exit 0` 且输出与 `process.version` 一致；`pnpm -v`、`tsc -v` 同理
（用例：①断言 `env.PATH` 含 `dirname(process.execPath)`；②同一 profile 改 PATH 后再起
必须**不复用**旧 daemon——断言 key 不同）。

**这条缺口只在 qoder 的 SDK 路径上**（已核对，不要顺手去"修" codex）：

| 路径 | env 从哪来 | 有 PATH 吗 |
|---|---|---|
| qoder **SDK**（daemon） | `sdk-qoder.ts:242 daemonEnv()`：只拼 `envExtra` + `QODERCN_CONFIG_DIR` | ❌ 没有 |
| qoder **exec** | `transport.ts:230` `{ ...(options.env ?? process.env), ...spawn.envExtra }` | ✅ 继承 |
| codex **app-server / exec** | `transport.ts:212` / `:230` 同上 | ✅ 继承 |

差异的根源是"谁起进程"：daemon 由 SDK 起（不继承我们），exec 由我们 spawn（继承）。
所以修 P1 只需要动 `daemonEnv`，**不要把 `...process.env` 塞进 codex 的 launch.env**——那里已经是全量继承，
再拼一次反而会把 profile 的 token 覆盖顺序搞乱。

### P2 / P3 · 权限档位与审批面

**现状**：`full → bypassPermissions`；探针证明它**不够**（管道被拒）。SDK 类型里另有 `yolo`。

**先纠正我原先的处方（被 SDK dist 证伪）**：

我从 SDK 的 `.d.ts` 看到 `PermissionMode` 含 `yolo` 就以为 `full → yolo`，**错了**。挖 dist 得到两条铁证：

```
dist/index.js: permissionMode=${e} is not supported for daemon Queries;
              use default, acceptEdits, auto, or bypassPermissions.
dist/index.js: n.permissionMode === "yolo" ? e.push("--yolo") : e.push("--permission-mode", n.permissionMode),
              n.allowDangerouslySkipPermissions && n.permissionMode !== "yolo" && e.push("--dangerously-skip-permissions")
```

结论两条：
1. **daemon 查询（我们的传输）只认四个值**：`default | acceptEdits | auto | bypassPermissions`。
   `yolo` / `dontAsk` / `plan` 传进去会**直接抛错**（我原方案写的 `read → dontAsk` 会把只读任务打挂）。
2. **真正"全开"的开关不是 permissionMode，而是 `allowDangerouslySkipPermissions: true`**
   ——它才会给 CLI 加 `--dangerously-skip-permissions`；`bypassPermissions` 单独并不覆盖复合命令的审批。

**目标词表（唯一真源，取值必须来自上面的权威集合）**：

| 我们的档位 | qoder SDK（daemon） | codex exec | codex app-server | sdk-codex |
|---|---|---|---|---|
| `read` | `permissionMode:"default"` + `allowedTools` 白名单 + `canUseTool`（只读工具 allow / 写工具 deny） | `-s read-only -a never` | `sandbox:"read-only"`, `approvalPolicy:"on-request"`（off 档 `never`） | `sandboxMode:"read-only"` |
| `workspace` | `"acceptEdits"` + `canUseTool`（编辑类 allow，其余交策略） | `-s workspace-write -a never` | `sandbox:"workspace-write"`, 同上 | `"workspace-write"` |
| `full` | `"bypassPermissions"` **+ `allowDangerouslySkipPermissions:true`** + `canUseTool`（恒 allow） | `-s danger-full-access -a never` | `sandbox:"danger-full-access"`, `approvalPolicy:"never"` | `"danger-full-access"` |

**P2 的真正根因**（评审指出，我原先归错因）：不是"档位词表写错"，而是
**full 档今天根本不挂 `canUseTool`** ——SDK 要审批却没人应答，于是"没有审批面 → 自动拒绝"。
所以修法的主线是"**每条写档都挂 canUseTool**"，而不是换枚举值；`allowDangerouslySkipPermissions`
只是把"根本不会问"的部分也一起放过。

**审批面仍要接**（yolo 之外的降级路径）：

```mermaid
sequenceDiagram
  participant A as 外部 agent
  participant T as 我们的传输层
  participant P as approval-policy
  participant R as 回执/日志
  A->>T: 要执行 `ls -1 / | head -3`
  alt 档位=full(yolo)
    T-->>A: 直接放行（无审批往返）
    T->>R: 记 allow-all（仍然留痕）
  else 档位=allowlist / ask-human
    T->>P: decideApproval({command})
    P-->>T: allow / deny / ask-human
    alt ask-human 且无人类通道
      T-->>A: deny(reason="ask-human-unavailable")
      T->>R: 记 deny/ask-human-unavailable
    else allow
      T-->>A: 放行
      T->>R: 记 allow/<category>
    end
  end
```

**`allow-all` 档**（用户明确要"不要卡住"）：`decideApproval` 恒 `allow`，`category:"allow-all"`，
**但每条仍进 `approvalDecisions`**。README 必须写：这等于把机器执行权交给 agent。

### P4-0 · 先修一个**设计缺陷**：per-attempt 的 idle 判据永远触发不到

评审按算术指出：`attempt-watch` 是**每次 attempt 重建**、`lastActivityAt` 是 attempt 内变量，
而 `idle(1800s) > ceiling(780s)` ⇒ 每个 attempt 必定先到 ceiling 走续跑，`idle-stalled` 不可达。
（我原方案 S3 写"30 分钟无事件 → idle-stalled"，与实现矛盾。）

**改法（三个闸，职责分开）**：

| 闸 | 观察对象 | 阈值 | 触发后 |
|---|---|---|---|
| ① 单次上限 `ceiling` | 单 attempt 墙钟 | 780s（上游） | 换气：续跑同一 thread |
| ② 跨 attempt 无活动 `idle` | **整条 run** 的最近事件时间（持久化在 meta/内存，跨 attempt 不重置） | 1800s | 收尾 `endReason="idle-stalled"` |
| ③ 无进展续跑 `no-progress` | 这次续跑**有没有产生新的工具调用/输出** | 1 次 | 立刻停，`endReason="no-progress"`，不烧完 6 次 |

闸②③ 必须在 `continuation.ts` 这一层判（它才看得见"跨 attempt"），不能在 `attempt-watch` 里判。
`attempt-watch` 只保留闸①。

### P4 · 13 分钟上游上限 → 换气续跑

**约束**：不能靠调大解决（调大拿到 exitCode 143 + 半份报告）。

```mermaid
stateDiagram-v2
  [*] --> Spawn
  Spawn --> Running: session.started（记 threadId）
  Running --> Running: 事件刷新 lastActivityAt
  Running --> Ceiling: 到上游上限（780s）
  Running --> Stalled: 无事件超过 idle 阈值（默认 1800s）
  Ceiling --> Continue: threadId 可得 且 continuations < 上限<br/>且跨 attempt 未超 idle
  Ceiling --> Fail: 拿不到 threadId（endReason=upstream-ceiling）
  Ceiling --> Fail: 续跑次数达上限（endReason=continuation-exhausted）
  Continue --> Running: 新 attempt 复用同一 thread<br/>prompt="继续，别重读"
  Continue --> Fail: 这次续跑无新工具调用（endReason=no-progress）
  Running --> Stalled: 跨 attempt 累计无活动超过 idle
  Stalled --> Fail: 记 endReason=idle-stalled
  Running --> Done: turn.finished
  Done --> [*]
  Fail --> [*]
```

**契约**：
- `endReason: "completed" | "upstream-ceiling" | "continuation-exhausted" | "no-progress" | "idle-stalled" | "cancelled" | "failed"`
- `continuations: number`（与 `automaticRetries` **分开**：一个是"换气"，一个是"失败重试"）
- `progress.log` 每次 continuation 一行：`continuation 2/6: 上游上限 780s，续跑 thread=<id>`

**用例**：①假 CLI 出事件后挂住 → 两次 attempt、同 threadId、第二次 prompt 含"继续"、`continuations=1`；
②拿不到 threadId → 不续跑、`endReason="upstream-ceiling"`、error 说明原因；
③`AGENT_MAX_CONTINUATIONS=1` → 只续一次就收尾并写明。

### P5 · 外派自验（P1+P2 修好后才成立）

```mermaid
sequenceDiagram
  participant D as 我（派单）
  participant W as 外部 agent
  participant S as shell
  D->>W: brief + acceptance（含 quick-check/verify-by-name）
  W->>S: node scripts/quick-check.mjs
  S-->>W: exit 0（PATH 修好 + 档位放行）
  W->>W: 自己修到绿
  W-->>D: 回执：闸门输出 + 未核实清单
```

派单约定（写进 AGENTS 与 brief 模板）：**验收命令仍由我复跑**；它跑绿只减少返工，不替代验收。

### P6 · 测试隔离 → 真并行

两处都要改（评审指出我只写了 test.mjs）：

- `scripts/test.mjs`：`const output = process.env.PI_TEST_OUT ?? "/tmp/pi-multi-agent-test"`
- `scripts/verify-by-name.mjs:19`：现在**硬编码** `rm -rf /tmp/pi-multi-agent-test && tsc ...`，
  必须改成用同一个 `PI_TEST_OUT`（否则两个写者仍互毁）

之后多 worktree 并行时，闸门互不覆盖。

### P7 · 观测

见 `PLAN-AGENT-THROUGHPUT.md` W1；数据源只有三个文件，增量 offset 读，超时行置顶。

---

## 5 场景推演（端到端，全部要能跑）

| # | 场景 | 期望结果 | 关键断言 |
|---|---|---|---|
| S1 | 写任务 + 自验 | agent 跑 `quick-check` 绿后交付，我复跑仍绿 | 回执 `approvalDecisions` 有 allow 记录；`endReason:"completed"` |
| S2 | 长任务（40 分钟） | 40/13≈3 口气 = **初跑 + 2 次续跑** | `continuations=2`、threadId 同一个、第二次 prompt 含"继续" |
| S3 | 真卡死（网络黑洞） | 跨 attempt 累计 30 分钟无事件 → `idle-stalled`（**不是**单 attempt 判据，见 P4-0） | `endReason="idle-stalled"`；且续跑期间若某次无新工具调用 → 更早以 `no-progress` 收尾 |
| S4 | 拿不到 threadId | 不假装续跑，明确失败 | `endReason="upstream-ceiling"`、error 含"无法续跑" |
| S5 | 两个写任务并行 | 各自独立 `PI_TEST_OUT`，闸门互不干扰 | 两个 run 的闸门输出都完整、无互相覆盖 |
| S6 | node 版本/平台差异 | `dirname(process.execPath)` 保证**至少 Pi 自己在用的那个 node** 可解；Windows 用 `path.delimiter`（`;`）与 `USERPROFILE` 而不是硬编码 `:` 与 `HOME` | 用例断言拼接用 `delimiter`、HOME 回退到 `USERPROFILE` |
| S7 | 审批降级（exec 传输） | 记 `deny(no-backchannel)`，不伪造 | 回执 `category="deny-no-backchannel"` |

---

## 5.1 评审补出的 6 个分支（原方案没写）

| # | 分支 | 为什么会塌 | 处置 |
|---|---|---|---|
| E1 | daemon 长存活 × env 只在首启生效 | 复用键 `profile::configDir::凭据指纹`（`sdk-qoder.ts:349`）不含 PATH/HOME；换 node 版本或 HOME 后仍连旧 daemon | 复用键加 env 指纹（见 P1） |
| E2 | 同一账户两个 Pi 并发 | 同 key ⇒ **共享一个 daemon**：一方 shutdown 会杀另一方活会话（`sdk-qoder.ts:375`）；且第二个 Pi 因 `owner.lock` 降级只读（`port.ts`），`approvalDecisions`/meta 写不进去，留痕不变量破 | 只读实例必须显式报"本次留痕只在本机内存、不落盘"；daemon shutdown 改为"只关自己借的槽" |
| E3 | agent 能读到什么 | 凭据本来就在 env（`orchestrator.ts:375`），加 HOME 后还能读 `~/.ssh` | 口径改成"只给它自己需要的"，不再声称"不带 token"；需要更严时用 `homeMount=strict` |
| E4 | 跨平台 | 硬编码 `:` 拼 PATH、只用 `HOME`；Windows 是 `;` 与 `USERPROFILE`；pnpm 是 corepack shim（Windows 是 `pnpm.cmd`） | 用 `node:path` 的 `delimiter`；HOME 回退 `USERPROFILE`；验收命令按平台选 |
| E5 | 续跑 6 次仍未完成 | 状态机缺"达上限→Fail"的边，`endReason` 取值未定义 | 补 `continuation-exhausted`（已进 §4 状态机） |
| E6 | 只读任务绕过 add-dir 读家目录 | `read` 档只是"不加只读根"，但 shell 有 HOME ⇒ `cat ~/...` 是否被拦取决于 SDK 权限模式，没有证据 | **未验证项**：需要两条探针（read 档下 `cat ~/.bashrc`、`cp ~/x .` 再读）；结论出来前不要在文档里写"只读任务读不到家目录" |

## 5.2 评审指出的"靠假设"句（已按事实改写）

| 原句 | 事实 |
|---|---|
| "verify-by-name 同样透传" | `verify-by-name.mjs:19` 硬编码 `/tmp/pi-multi-agent-test` 且 `rm -rf`，必须同改 |
| "只传 PATH/HOME/LANG…避免把 token 带进去" | token 经 `envExtra` 本就在 daemon env（`orchestrator.ts:375`）；改成"只给它自己需要的" |
| "30 分钟无事件 → idle-stalled" | per-attempt watch 下不可达（idle 1800 > ceiling 780）→ 改为跨 attempt 判据（P4-0） |
| "S2 3 次换气 / continuations=2" | 自相矛盾 → 澄清为"初跑 + 2 次续跑" |
| "threadId 可得 → 续跑一定成功" | resume 也可能连不上（daemon 重启/黑洞）→ 续跑失败要单独一条边 |
| "无 node 的机器" | Pi 本身必在 node 上，该场景造不出来 → 改为"node 版本/平台差异" |

## 6 流程图（一次派发的判定链）

```mermaid
flowchart TD
  A["收到派发 spec"] --> B{"sandbox?"}
  B -->|read| C["只读根：不加 add-dir"]
  B -->|workspace| D["允许写仓内"]
  B -->|full| E["yolo / danger-full-access"]
  A --> F{"approvalPolicy?"}
  F -->|off| G["不挂 canUseTool；off 档回执不加字段"]
  F -->|allowlist| H["三类白名单 → allow；其余 ask-human"]
  F -->|ask-human| I["分类同 allowlist，文案区分"]
  F -->|allow-all| J["恒 allow，但逐条留痕"]
  A --> K["铺 env：PATH/HOME/configDir"]
  K --> L{"node 可解?"}
  L -->|否| M["fail-fast：报 command not found + 建议"]
  L -->|是| N["启动 attempt"]
  N --> O["attempt-watch：上游上限 / 真空闲"]
  O -->|ceiling| P["续跑同一 thread（≤AGENT_MAX_CONTINUATIONS）"]
  O -->|stalled| Q["收尾：endReason=idle-stalled"]
  O -->|turn.finished| R["终态 + 回执 + 留痕"]
```

---

## 7 验收矩阵（机器判据）

| 项 | 命令 / 判据 |
|---|---|
| 类型与规范 | `node scripts/quick-check.mjs`（tsc + eslint max-lines + 注释守门 + README 守门 + prettier） |
| 用例名 | `node scripts/verify-by-name.mjs`（新增失败必须 0） |
| 真实加载 | `bash scripts/smoke.sh` = `10 tools + 26 commands` |
| CI | `gh run list --workflow=verify` 绿 |
| P1 | 探针 `node -v` exit 0；用例断言 `env.PATH` 含 `dirname(process.execPath)` |
| P3 | 用例：`full` → `yolo`（映射表被断言，写错名字编译期/用例期报错） |
| P4 | 用例 3 条（换气 / 无 threadId / 达上限） |
| P6 | 用例：两个不同 `PI_TEST_OUT` 并发跑闸门互不覆盖 |
| P7 | 用例：offset 增量、文件变小时重置、≤12 行、空闲停 |

---

## 8 风险与"不做什么"

| 风险 | 处置 |
|---|---|
| `yolo` + `allow-all` = 机器执行权完全交给外部 agent | 默认关；README 写明；即使 allow-all 也逐条留痕；保留 `PI_AGENT_FORBID_FULL=1` |
| 把 PATH/HOME 传进 agent 后，它能读到什么 | **事实**：profile 的凭据本来就经 `envExtra` 进 daemon env（`orchestrator.ts:375` ← `prof.profile.env`），agent `echo $QODERCN_PERSONAL_ACCESS_TOKEN` 就能拿到——那是它的登录态，删了它就不工作。加 `HOME` 后它也能读 `~/.ssh`、`~/.codex/auth.json`。所以口径是：**只传它自己需要的（PATH/HOME/LANG + 它自己的凭据），不整包 `process.env`**——避免把 Pi 自己的其它密钥带进去；不要写成"避免把 token 带进去"，那是假的 |
| 续跑让"失败"看起来像"成功" | 回执必须写 `continuations`；连续 N 次仍未完成 → 判失败并说明 |
| 并行后资源争抢（CPU/daemon） | `PI_TEST_OUT` + 现有 scheduler 并发上限，不另开池 |

**不做什么**：不改 qoder/codex 的私有协议；不自己实现审批 UI（复用 SDK 的 `canUseTool` 与
app-server 的 handler）；不为了"看起来通过"把闸门放宽（判据只认用例名与命令输出）。
---

## 9 已否决的方案：改用「用户手动开 N 个终端 + 我们 send-keys 派发」（2026-12-12）

**提议**：不 headless 起进程，让用户自己开多个终端跑 qoder/codex（交互式 = 天然拥有完整 harness：
审批面、会话连续、多轮、自己的 home、能跑命令），我们用程序向这些终端投递任务并取回结果。

**为什么这个提议有道理**（先认下来）：今天七个问题里有三个正是"headless 起进程"自己造的——
P1（PATH 没传）、P2（没有审批面）、P3（档位词表）。交互式终端里这三条统统不存在。

**为什么最终否决**——不是"抓不到屏幕"（`tmux capture-pane` 技术上一路可用），而是**终端没有机器可判的终态**：

| 我们依赖的信号 | 来源 | 终端里有吗 |
|---|---|---|
| 这一轮结束了 | `turn.finished`（`bridge/state-machine.ts:63`） | ❌ 只能等提示符出现，会和模型输出撞车 |
| 命令成败 | 事件里的 `event.ok` → `exitCode`（`:25`、`receipt.ts:27`） | ❌ 只有渲染文本 |
| 进程是否还活着 | `heartbeat.json` + `reconcile-runs.ts:103` | ❌ 没有我们的 beat |
| 这一笔是哪个账户 | 复用键 `profile::configDir::凭据指纹`（`sdk-qoder.ts:349`） | ❌ 靠用户开窗口时 export 对了没有 |
| 可回放的事实 | `receipt.json` + 编排日志（log is truth） | ❌ 在滚动缓冲里，被 TUI 重绘覆盖 |

也就是说：换终端方案要重写 `state-machine`、`receipt`、`heartbeat`+`reconcile`、fencing、profile 归属，
以及 B3 之后所有"日志即真相"的判据——**不是简化，是把已付过的成本再付一遍**，且换来的是更弱的判据。

**附加否决理由**（各自都有实测支撑）：`send-keys` 无事务无 ack，两个 Pi 派同一终端会交错输入；
模型生成期间的按键会被 CLI 当 UI 指令处理，语义随版本变；跨平台（Windows 原生无 tmux）；
审批仍要人坐在旁边——与"长任务无人值守"直接冲突。

**留下的是什么**：如果以后要做，唯一可接受的形态是 `transport:"pty"` 作为**第四条传输**，明写
「不产出终态回执（`status` 只能是 `unknown`），不进对账、不进丢写检测」，且不得成为默认。

**结论**：保留 headless 做真相层；把交互式体验用 `follow` TUI + P1/P2/P3 三处修复补齐。

---

## 10 权限模型裁决（2026-12-12，用户）：**从"拦截式"改为"声明式"**

**决定**（用户原话意译）：`allow-all` 常开、发挥最大 harness 能力；不需要权限控制，删掉也行；
改成**说明"不能做什么、不能改什么"**即可。

### 10.1 采纳

| 项 | 落法 |
|---|---|
| `allow-all` | 该档恒 `allow`（连黑名单也不看），仍逐条进 `approvalDecisions`；**2026-12-12 用户裁决：设为代码默认值**（不设 env 即 allow-all）。收回去用 `PI_MULTI_AGENT_APPROVAL=off`（全拒）或 `=allowlist`。代价写进 README：程序不再替你把关命令本身，但它跑过什么仍有 `result.commands` + `events.jsonl` 全量留痕 |
| 最大 harness | `sandbox=full` 已是默认；补 `allowDangerouslySkipPermissions` 与 `canUseTool`（P2/P3） |
| 删除拦截式校验 | 删掉"命令分类 → 拒绝"这条主路线的**默认阻断**：默认不再 deny，只记录。保留 `deny-blacklist` 仅作为**显式配置**（`PI_MULTI_AGENT_APPROVAL=allowlist`）下的行为 |

### 10.2 审批模型的最终形态：**不做分类器，只接"咨询 Pi"这条通道**

（用户裁决 + 评审教训）我原来的设计是"我们写分类器替它判断能不能跑"——这是**错的**，两个理由：

1. **不可靠**：评审实测抓出两处漏判（`git log --output=<任意路径>` 被判只读、换行注入绕过元字符闸门）。
   任何"命令文本分类器"都迟早被绕过，而它一旦误判就是**放行**（危险）或**拒绝**（挡活儿）。
2. **越权**：判断该由 agent 自己做。yolo 模式下它自己会按任务上下文决定该不该删、该不该改；
   真需要人拍板时，它自带 `blocked` 报告通道。

所以最终形态：

| 层 | 做什么 | 我们做什么 |
|---|---|---|
| 传输权限 | `--dangerously-skip-permissions` / `approvalPolicy:"never"` | **全开**，不插分类器 |
| agent 自己的判断 | 它决定要不要删/改 | 什么都不做（这正是"发挥最大 harness"） |
| **需要人决策** | 它会 `blocked` + `nextStep`（已有通道） | **接住并转给 Pi**：写 `questions` → Pi 用 `codex_answer` 作答 → 同一 thread 续跑（已实现，B2 收尾） |

**分类器保留但不进默认路径**：`approvalPolicy=allowlist` 作为**可选 opt-in**（给"想拦一类命令"的人），
默认 `relay`（= 全开 + 只接咨询）。这样：
- 默认不卡任何人（用户要的）；
- 想收紧的人有开关（产品守则要求）；
- 我们不再假装能靠正则判断安全。

### 10.3 必须保留的三样（不是权限，是防数据损坏）
### 10.4 声明式契约（替代权限控制）

把约束从"程序拦你"改成"brief 里写清、回执里回引"：

```ts
// core/types.ts（拟定）
forbidden?: {
  paths?: string[];      // 不许改的路径（如 .env*、migrations/、.git/）
  commands?: string[];   // 不许执行的命令（如 git push、rm -rf /）
  effects?: string[];    // 不许产生的副作用（如改 CI 配置、发网络请求）
};
```

- 来源：`delegate` 的 `constraints` 参数 + 仓库级默认（`agents.json` 的 `forbidden`）；
- 落地：渲染进 brief §3（现有 `run/brief.ts` 已有白名单位置，改为"禁区清单"语义）；
- 复核：回执回引本轮 `forbidden` 与 agent 自报的 `changedFiles`，**不一致就标红**（不改行为，只做对账）；
- 判据：`brief-lint.ts` 增加"声明了约束就必须渲染进 brief"，`check-comments` 同级闸门。

**代价（明写）**：声明式 = 事后可查，不是事前阻断。它能回答"它改了不该改的东西吗"，
不能回答"它没碰过不该碰的东西"。用户已接受这个交换。

### 10.5 与"默认安全"的关系

代码默认值仍是 `off`（不配置的人拿到的是保守行为）；本机通过 `agents.json` 开到 `allow-all`。
如果以后要把 `allow-all` 变成产品默认，那是另一个决策，需要先回答"换台机器/换个人用会怎样"。
