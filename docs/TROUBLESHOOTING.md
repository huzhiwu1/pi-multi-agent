# 为什么子 agent 会"报错"或"跑一半停住"

> 一句话：**人能跑通 codex/qoder，是因为人在终端里能回答交互式审批**；桥是无 TTY 的后台进程，
> 一旦 CLI 等一个永远没人按的回车，表现出来就是"卡住"，久一点就变成"超时/报错"。
> 本文按现象 → 根因 → 修法逐条列，并说明**最大自主模式为什么不会让 agent 失去提问能力**。

---

## 1. 现象与根因对照

| 现象（你看到的） | 真实原因 | 怎么修 | 状态 |
|---|---|---|---|
| codex 跑到一半**停住**，很久后超时 | CLI 的审批策略默认 `on-request`：模型想执行命令就弹审批，无 TTY → 无人回答 | 固定传 `-a never`；权限边界交给 `-s` 沙箱 | ✅ 已修 |
| qoder 同样停住 | `--permission-mode accept_edits` 遇到"要不要执行这条命令"仍要交互确认 | 写任务改走 yolo：`bypass_permissions` + `--dangerously-skip-permissions` | ✅ 已修 |
| 派发**立刻**以 `queue-timeout` 结束（0s） | ①额度耗尽后调度器把组**永久封锁**；②冷却到期没人重新唤醒队列 | ①封锁改成冷却期（`until`）；②唤醒时间包含 blocked 组的 `until` | ✅ 已修 |
| 回执 `failed`，但**任务其实干了一半**，重派后又干一遍 | 事件流断流 → 判成 bridgeError → 回退 exec **整单重跑** | 记录 `mayHaveRun`（拿到 session 即真）；只有"确定没跑到"才回退 | ✅ 已修 |
| `-a` 被能力预检判为"参数不存在" | codex 把 `-a/--ask-for-approval` 声明在**顶层 usage**，预检只查子命令作用域 | 预检找不到时回退查顶层（全局参数） | ✅ 已修 |
| Pi 崩了之后 `queue-timeout`，但 codex 进程还在跑 | app-server/SDK 子进程没写进租约记录，判不出"旧进程是否还活着" | 复用 exec 的 launching→running 契约，登记 PID + 启动标识；共享租约模式下**等子进程退出**才交还控制权 | ✅ 已修 |
| 同一 thread 之后一直进不去 | `launching` 状态卡死：owner 已死也不回收 | `launchingAt` + TTL：确认 owner 身份失效且无子进程记录才回收，并留诊断 | ✅ 已修 |
| 共享租约下偶发 100ms 卡顿 | 准入轮询里同步 `ps`/`git`（`spawnSync` 阻塞事件循环） | 每请求只解析一次仓库作用域，探测移出高频路径 | ⏳ 未修（只在开共享租约时走这条） |

### 为什么"人可以用，桥不行"

```
人：  codex exec "改这个模块"
      → CLI 问 "允许执行 npm test 吗？(y/N)"
      → 人敲 y                ← 桥缺的就是这一步
机器：stdin 不是 TTY，没人回答
      → CLI 挂着等 / 直接失败
```

所以"最大权限"在桥里不是一句口号，而是两个具体开关：

| agent | 开关 | 作用 |
|---|---|---|
| codex | `-a never` | 不再请求交互审批（审批策略关掉） |
| codex | `-s workspace-write` / `-s danger-full-access` | 真正的权限边界（沙箱） |
| qoder | `--permission-mode bypass_permissions` + `--dangerously-skip-permissions` | yolo：不弹任何确认 |
| qoder | `--permission-mode dont_ask`（读任务用） | 不弹确认，但不给写权限 |

**关键区别**：关掉的是**终端交互审批**，不是"不许它求助"。见下一节。

---

## 2. 最大自主 ≠ 失联：它照样能问主 agent

关掉交互审批只解决"没人按键"，求助走的是**另一条通道**（结构化问题，不依赖 TTY）：

```mermaid
sequenceDiagram
    participant U as 用户
    participant P as Pi（主 agent）
    participant C as codex / qoder
    U->>P: delegate({ task, sandbox: "workspace" })
    P->>C: 带着 brief 派发（-a never / yolo）
    C->>C: 发现brief 有歧义（比如"要不要删旧表"）
    C-->>P: 停下来提问（报告 status=awaiting + questions[]）
    P-->>U: 回执：?1 待回答 + 问题正文
    U->>P: /codex answer <id> 删，但要先备份
    P->>C: 带着答复 resume 同一 thread（等价 steer）
    C->>P: 继续执行 → completed
```

要点：

1. **`awaiting` 是一个正式终态**，不是失败：回执里写明问题、`next` 告诉你怎么办。
2. 答复走 `/codex answer`，内部是**同一个 thread 的续跑**——和 `delegate({steer:[...]})` 是同一条通道。
3. 所以：**yolo 只影响"要不要按键"，不影响"能不能问"**。它甚至更容易问——不用等人守着终端。

---

## 2.5 谁负责回答问题

| 层级 | 能答什么 | 答不了怎么办 |
|---|---|---|
| 子 agent 自己 | 有明确事实的部分 | 停下来，写 `questions[]` |
| 主 agent（Pi） | **有据可依**的（brief/代码/文档里能查到） | **不猜**：把问题原样转给人 |
| 人 | 决策、取舍、外部信息 | `/codex answer <id> <答复>` |

规则是硬的：**主 agent 不得代答"不确定"的问题**——代答等于替用户做决定，而且子 agent 会把它当事实继续执行。
回执在 `awaiting` 时除了问题正文，还会显式写一行"需要你回答"，就是提醒这条边界。


## 2.6 权限模型：仓库内自由 + 危险操作拒绝表

判据不是"谁批准"，而是**边界在哪**（业界对照：Codex `workspace-write`、Claude Code 的仓库内自由——
都是容器边界 + 危险路径拒绝，而不是逐文件点名；逐文件白名单的失败模式是"漏列一个就停工"）。

| 允许（默认全开） | 禁止（硬拦） |
|---|---|
| 仓库内任意读写、新建、重构 | `.git/`、`node_modules/`、`.env*`、密钥/凭据 |
| 查资料、联网、用 MCP（含 browser / 搜索类） | 逃出仓库根（`../`、绝对路径、软链指向外） |
| 跑测试、跑构建、装临时工具（不新增生产依赖） | `git commit/push/rebase`、改 CI 配置 |
| 组织自己的中间产物（放 `/tmp` 或 run 目录） | 删仓库外数据、生产部署、把本地凭据外传 |

两处实现细节：

1. **默认不再传 `--strict-mcp-config`**：它的语义是"只准用这份配置里的 MCP"，
   会把你自己配的 browser / 搜索类 MCP 全屏蔽——研究类任务直接不可用。
   需要完全隔离的机器用 `PI_MULTI_AGENT_STRICT_MCP=1` 显式打开。
2. **默认 sandbox = full**（`danger-full-access` / qoder yolo）；受限机器用 `PI_AGENT_FORBID_FULL=1` 拒绝，
   这个开关在唯一入口生效，绕不过去。


## 2.6.5 子 agent 的硬限制与卡死判据

这些数值模型不会主动查，但排查时必须知道；它们**不进系统提示词**——每轮常驻只是占位置。

| 事实 | 数值 | 出处 |
|---|---|---|
| Pi 原生 subagent 并发 | 排队 8 / 并行 4，超出直接报错不排队 | Pi 的 subagent 扩展（不在本仓库） |
| 外部 agent 并发 | `/agent parallel N`，默认 4，范围 1-16 | `core/config.ts:46-47` |
| qoder 长任务 | 本地 `QODER_MAX_SEC=780` 先到；上游 ~800s 会 SIGTERM（`exitCode 143`，实测） | `core/config.ts:90` |
| 事件流 | 单 run 超过 512KB 轮转新段，默认保留 8 段；单条超限事件会被截断停写 | `core/config.ts:118-120`、`bridge/event-log.ts` |
| 卡死判据 | `heartbeat.json` 的 `phase`；`finalizing` 阶段静默阈值翻倍（1200s），长时间静默是正常的 | `store/heartbeat.ts`、`bridge/termination.ts:11` |

## 2.7 并发上限 vs 跨进程锁：两件不同的事

| 问题 | 机制 | 默认 |
|---|---|---|
| 这个会话一次能跑几个外部 agent？ | **会话级并发上限**（`/agent parallel N`，默认 4，范围 1-16） | 开 |
| 另一个 Pi 会不会跟我抢同一仓库？ | 跨进程共享租约（`agents.json` 中的 `"sharedLeases": true`） | **关** |

第二条是**用户自己的运维问题**，不是框架要解决的：本项目只保证"本会话内的并发可控 + 进程不泄漏"。
真要两个 Pi 同时改一个仓库，用 git worktree 或各自的 checkout 更简单可靠。

### 租约与连接池互斥（踩过的死锁）

开了跨进程锁（`agents.json: "sharedLeases": true`）时**不要同时用连接池**：

```
池保持 app-server 进程常驻 → 租约要求"子进程退出才释放槽位" → 槽位永不释放
→ 同仓库的下一次派发拿不到锁 → 排队 300s → queue-timeout
```

现在代码里两者互斥：`options.lease ? 逐次启停 : 池`。默认 `sharedLeases` 关，
所以默认复用连接。同一连接上的派发串行，跨连接可并行。

### 池进程的孤儿回收

Pi 被 `kill -9` 时，正常关闭路径（`session_shutdown`）不会执行，池里的 `codex app-server` 会残留。
所以池把"我起了哪些进程、主人是谁"写进 `~/.pi/agent/app-server-pool.json`，下次 `session_start` 时 `reapStale()` 保守回收：

| 情况 | 处理 |
|---|---|
| owner 进程**确认已退出** 且 子进程身份（pid + 启动标识）匹配 | SIGKILL + 删登记 |
| owner 还活着（哪怕是另一个 Pi） | **不动** |
| 身份无法确认（probe 返回 undefined） | **不动** |

为什么默认 4：每个 agent 都在跑自己的模型循环，并发越多单任务质量越容易漂；
要更多请显式 `/agent parallel 8`（上调后立刻放行排队任务）。

## 3. 出问题时的三步诊断

```bash
# 1) 看回执的状态与原因（唯一真相）
/codex log <run-id>          # 或直接看 ~/.pi/agent/codex-runs/<run-id>/receipt.json

# 2) 看它卡在哪个阶段（不是"卡住"就一定是审批）
cat ~/.pi/agent/codex-runs/<run-id>/meta.json | jq '{status, phase, attempt, transport}'
cat ~/.pi/agent/codex-runs/<run-id>/heartbeat.json | jq .   # phase 停在哪一档

# 3) 看后台任务视角
/codex jobs                  # 在跑/排队/卡住的都在这里
```

判读规则：

| 回执 | 含义 | 下一步 |
|---|---|---|
| `stalled` | 心跳超时，进程可能还活着 | `resume` 续跑，不要重派 |
| `failed` + `bridgeError` | 桥自身出错（含"曾可能已执行"） | 看 `threadId`，用 resume 而不是新派 |
| `blocked` + `reason: queue-timeout` | 没真正开始跑 | 看额度冷却/并发，不要重试 |
| `awaiting` + `questions[]` | 在等你回答 | `/codex answer` |

---

### 页脚显示「待投递」

用 `/codex steer <run-id|latest> <text>` 补话后，如果传输只能在下一轮接收，页脚会显示 `↳N 待投递`。若当前轮完成且能续接，下一轮会带上这些指示。达到四轮上限、取消或无法续接时，用 `/codex log <run-id>` 定位回执，查看 `dropped` 的原因。已经结束的 run 如需补话，请先从日志确认可续接的会话。

## 4. 配置建议（按"少停住"排序）

```jsonc
{
  "profiles": {
    "codex": {
      "agent": "codex",
      "transport": "sdk",      // SDK 有类型化事件；Codex 同轮 steer 需要 app-server
      "model": "gpt-6.2-sol",
      "effort": "low"
    },
    "qoder": { "agent": "qoder", "bin": "~/.local/bin/qoderclicn" }
  }
}
```

| 场景 | 建议 |
|---|---|
| 想少停住、少人工 | 写任务 `sandbox: "workspace"`（codex: `workspace-write`；qoder: yolo） |
| 公司机受限 | `export PI_AGENT_FORBID_FULL=1`，桥会拒绝 `sandbox:"full"` 并说明原因 |
| 只读审计 | `sandbox: "read"`（codex `-s read-only` / qoder `dont_ask`） |
| 要中途改需求 | 用 `delegate({steer:[...]})` 或 `/codex answer`，别重派 |

---

## 5. 已知边界（不在本轮修）

- **共享租约下的同步探测**：`ps`/`git` 用 `spawnSync`，每 ~100ms 一次，会短促阻塞事件循环。
  仅在开启共享租约时走这条路径；单机默认关。要长期多 Pi 并发同仓库，必须改成异步。
- **app-server 的 `turn/steer` 还没接到 Pi 命令层**：适配器已导出，缺一个"本轮插话"的入口。
- **knownFlaky 用例**：11 条时序类用例在默认环境偶尔失败；判据是 `verify-by-name`（按用例名比对），
  不是"失败数量为 0"。

---

## 6. 这份文档怎么维护

现象表里的每一行都必须能指到**一处代码或一条提交**；修完把 ✅ 写上，未修的留在表里。
新增"卡住/报错"类问题时先写进这里，再改代码——否则下次还会从零排查一遍。
## qoder 的上下文窗口显示 `context_window=none`

见 `~/.qoder-cn/logs/runs/*/qodercli.log` 里 `[session.runtime_config] transcript.recorded …` 行：

- 交互会话：`model=dfmodel reasoning_effort=max context_window=1000000`（来自 `settings.json` 的 `model.preferences["qoder/<别名>"].contextWindow`）
- **我们派发（`-m` + headless）**：`context_window=none` —— 账户里声明的窗口**不会**自动带过去

对齐办法：`/agent model <账户>` 第 4 步选「沿用账户设置」，或 `/agent profile set <账户> --context-window 1000000`。
之后我们会在 argv 里加 `--context-window <n>`（qoder SDK 走 `extraArgs["context-window"]`），日志应显示该数字。

## 手改 agents.json 被"吃掉"字段

运行中的 Pi 进程用的是**它启动时**加载的扩展代码。如果旧代码不认识的字段（例如新增的 `contextWindow`）
在这个过程中被 `/agent setup` / `/agent model` 的某次保存覆盖，字段会消失。改完配置或升级扩展后，
先重启 Pi 再做配置操作，避免新旧代码互相覆盖。

## qoder 一直在跑 exec，明明配了 PAT

先看 `/agent setup --check` 末尾的 `SDK=`：`未装` 就会退回 exec（exec 能用，但不是常驻）。
`/agent setup` → 「安装 SDK（让传输走常驻进程）」装到 `~/.pi/agent/sdk`，装完下一次派发即生效。
回执里若是 `SDK 未安装（@qoder-ai/qoder-agent-sdk），已用 exec`，就是这个原因（不是凭据问题）。

## 派发多个 agent 时终端直接退出

先怀疑内存，不是 bug 在杀进程。这台机器是 WSL2（19GB），实测并行 4 个 agent 时：
每个 qoder CLI 0.3~1GB，再加它拉起的 MCP 子进程（chrome-devtools 那类 node 进程 500MB+），瞬时新增 4~8GB；
当时 `MemAvailable` 只剩 6.4GB、swap 已用 11GB —— 系统进 swap 抖动，最坏的结果是整个会话被回收。

现在的防护：
1. **派发前内存闸门**：`core/memory-guard.ts` 读 `MemAvailable`，按 1.8GB/agent + 2GB 余量算最大并行数，超了自动分批串行并提示。
2. **孤儿 daemon 回收**：`/agent cleanup`（Pi 被强杀后 SDK daemon 会以 ppid=1 留好几天）。实测这台机器回收后 `MemAvailable` 从 6.4GB → 11.7GB。
   判据分两档，写在这里是因为它决定"哪些能自动杀、哪些必须人点头"：
   - **registry 档**（可自动回收）：`~/.pi/agent/daemon-registry.json` 里有我们起的记录 ——
     owner Pi 已退出（pid 不在了，或 `processStart` 变了 = pid 被复用）、daemon 自身 `processStart` 与登记一致、
     父进程是 1 或那个已死的 owner。三条全中才动手，任何一条**读不到就按"不回收"处理**。
   - **ppid1 档**（只报告）：本次修复之前泄漏的 daemon 没有登记，只能凭"裸 `qoderclicn` + ppid=1 + 跑够 1 小时"认。
     这档**默认不杀**——机器上有些 `qoderclicn` 是别的 bot 常驻的，杀了是打断别人的活；
     确认是自己的就敲 `/agent cleanup --yes`（清单里会标 `[仅启发式]`）。
   两档发信号前都会再核一次启动标识，先 SIGTERM、5s 没走才 SIGKILL（`core/reap-daemons.ts`）。
   新会话启动时还会自动做一次 registry 档回收（`extensions/pi-multi-agent.ts`，不阻塞启动，结果写状态栏一行）。
3. 降并发：`/agent parallel 2`；或用 `detach:true` 让任务排队跑而不是一次性全起。

## 并行派发后终端消失 / Pi 进程被杀

不是某个任务报错，而是**整机内存压力**。依次看：

1. `/agent mem`：可用内存、swap 使用量、裸 `qoderclicn` daemon 数量与占用（只读，不会杀进程）
2. 单次派发实测增量 ≈350~500MB（跑单 +230MB、它那份 MCP +130MB）；并行 N 个 ≈ N×600MB
3. 常见底噪：泄漏的 SDK daemon（Pi 被强杀时不会 `shutdownAll()`，可累积到 GB 级）、qoder 自带服务、webpack、多个 Pi 实例
4. 现在派发前会按 `MemAvailable` 自动降并发并提示；要手动限就是 `/agent parallel 2`

## 并行派发后终端自己关闭（已修）

不是内存：用户单独开 6~7 个 qoder/codex 都没事。

真因是进程组信号的误杀——清理子进程时用 `kill(-pgid)`，组长退出后 pgid 可能被内核复用（很可能落到终端自己的 shell 进程组上），
迟到的 SIGKILL 就打到了别人身上。现在所有组信号前都会核对组长启动标识（`core/sys.ts:signalProcessGroupVerified`），
不一致就不发；宁可留下残余子孙进程，也不误杀别人的进程组。

## 终端"自动退出"：先看 uptime

如果退出后 `uptime` 只有几秒/几分钟、`SwapFree` 又回到满值，那不是我们的进程被杀，而是**整个 WSL 实例被重启**：

1. `grep -E 'SwapTotal|SwapFree|MemAvailable' /proc/meminfo` —— 重启会把这些计数清零
2. `cat /mnt/c/Users/*/.wslconfig` —— 本机是 `memory=20GB` + `swap=16GB`（宿主机压力大时 vmmem 会杀掉实例）
3. 建议：`memory=12GB`、`swap=8GB`（够用即可），有条件加 `autoMemoryReclaim=gradual`
4. 我们这侧：swap 使用率 ≥30% 时派发会自动降到串行（`core/memory-guard.ts`）

## 历史记录变少 / resume 后看不到旧 run

`~/.pi/agent/codex-runs` 是按数量与天数清理的。默认已放宽到 **200 条 / 30 天**；
要更长用 `PI_CODEX_KEEP_RUNS=1000 PI_CODEX_KEEP_DAYS=90` 覆盖后重启 Pi。

## 长任务占前台

未显式传 `detach` 时，多任务 / 多步链 / planFirst / timeoutSec>180 会自动转后台作业（立即返回，可用 `/codex jobs` 查看）；
要前台等待就显式传 `detach:false`。

## "一个外部 agent 怎么会吃这么多内存？"

对照实验（2026-12-09）：

| 场景 | 峰值增量 |
|---|---|
| 纯 `qoderclicn -p` 单次跑单 | qoder 进程总 RSS **+232MB** |
| 我们的派发（同样一次） | 同量级；`~/.pi/agent/mounts/` 为空 → 我们**不注入** MCP |
| 界面上看到的 chrome-devtools MCP ≈130MB | 是 qoder 读自己 `settings.json` 拉起的，和你手动开一个 qoder 一样 |

所以别把锅算在派发逻辑上；真正吃内存的是：

1. 历史遗留的裸 `qoderclicn` daemon（本次实测 15 个 ≈3.7GB；已加 `session_shutdown` 回收 + `/agent mem` 只读盘点）
2. qoder 自带服务 `qoder-cn-server` ≈1.6GB
3. 多个 Pi 实例 + webpack 等常驻进程
4. **WSL 2.0.5 不主动回收内存**：`.wslconfig` 的 `memory=20GB swap=16GB` 一旦被吃满，宿主机会重启整个实例（`uptime` 归零）

## codex 报 model_not_in_accessible_catalog

**症状**。派发指定模型时，app-server 的 `turn/start` 返回 400 `model_not_in_accessible_catalog`。

**先看两处**。

1. 在失败任务的 `<runDir>/progress.log` 搜索 `Defaulting to fallback metadata`。如果出现，再查看 `<runDir>/app-server.stderr.log` 是否有模型目录刷新超时。
2. 查看 `~/.codex/models_cache.json` 的 `client_version`，与派发实际使用的二进制执行 `codex --version` 时显示的版本比较。若设置了 `profiles.codex.bin`，用该路径执行 `--version`。

**按结果处置**。

1. **版本不一致**。先把 `profiles.codex.bin` 指向与缓存版本一致的可执行文件，再用同一模型重试。I-016 记录了公司机对齐至 0.175.0 后的结果，派发 `completed`，耗时 28.4s，fallback 警告 0 次。
2. **版本一致、目录刷新成功且无 fallback，但仍被拒**。排查当前账号的模型权限，并换成该账号在 app-server 上实测可用的模型。`model/list` 列出模型后，`turn/start` 仍返回 400 的情况见 I-013。
3. **只有 exec 成功**。用同一账号、二进制和模型走 app-server 复测，查看该轮的 `progress.log` 和回执。I-014 记录了同机 exec 成功而 app-server 返回 400 的情况。

实测记录见 [ISSUES.md](ISSUES.md) 的 I-013、I-014 和 I-016。

## 关 Pi 时整个终端一起消失

**先看证据，别猜**：`~/.pi/agent/shutdown-trace.log` 每次退出都会追加几行（带相对耗时 `+Nms`）：

```
11:34:09.856 +0ms   begin
11:34:09.856 +0ms   interrupted=0
11:34:09.857 +1ms   closeAllNow
11:34:09.857 +1ms   markSessionEnd
11:34:09.859 +3ms   signal=SIGHUP     ← 关键：它出现在 markSessionEnd 之后
```

判读表：

| trace 内容 | 结论 |
|---|---|
| 四行齐全、**没有** `signal=` | 你自己 `/quit`；终端消失是**启动方式**的副作用（终端 profile 直接把 `pi` 当命令跑，进程退出→tab 关闭） |
| 先有 `signal=SIGHUP` 再有四行 | 终端先断，Pi 跟着优雅退出 → 不是我们的信号 |
| 有 `begin` 没有 `markSessionEnd` | 我们的关闭流程中途被打断 → 代码问题，请带 trace 反馈 |
| 什么都没有 | 被 `SIGKILL`/OOM 带走（`SIGKILL` 记不下来） |

**结论（2026-12-09 实测 5 次）**：关闭流程稳定在 **1~3ms** 内完成，`SIGHUP` 总是出现在 `markSessionEnd` **之后** → 终端挂断是"Pi 退出后启动器关掉 tab"的结果，不是我们发的信号。

**解法**：用 tmux 把"关窗口"和"退出会话"分开（`~/.local/bin/pi-tmux`，别名 `pit`）：

```bash
pit              # 有会话就接回，没有就新建（内部是 tmux + pi --resume）
pit ls           # 看有哪些会话
pit kill         # 关掉（Pi 跟着退出）
Ctrl-b d         # 离开但保留会话
```

离开后关掉终端窗口，Pi 仍然活着；下次 `pit` 接回原画面。

## qoder daemon 会跟着宿主一起退出（反直觉，但实测如此）

排查"Pi 被强杀后 daemon 会不会变孤儿"时得到的结论：**不会**。

实验：用一次性 node 进程 `startDaemon()`（它会登记 pid），然后让该进程退出：

```
owner 58058：已退出
daemon 58089：alive = false     ← daemon 自己死了
```

原因：daemon 的 stdio 是**管道**，宿主一死管道 EOF，daemon 随之退出。所以"Pi 崩了留下一堆 qoder daemon 吃内存"这个假设，在当前 SDK + 我们的启动方式下不成立（历史长命进程多半是别的 bot 的，例如 `node bridge.mjs` 的 daemon）。

登记 + 回收（`core/daemon-registry.ts` / `core/reap-daemons.ts`）仍然保留，作为"哪天真出现不随宿主退出的 daemon"的兜底；它只回收**登记过、其 owner 已死、且 ppid=1 或等于 owner** 的进程，绝不猜。

踩过的坑（已修）：`isBareQoder` 曾要求"命令行只有一个词"，而 SDK 实际起的是
`qoderclicn --dangerously-skip-permissions --sdk` → pid 永远匹配不上 → **登记表从来没被写过**。
现在判据是"首词以 `qoderclicn` 结尾 且 含 `--sdk`"（交互式会话没有 `--sdk`，不会误登记）。

## agent 报几十个 `Operation not permitted`：先怀疑沙箱拒网，不要当成回归

**现象**：外部 agent 自报「Ran 538 tests … 25 × PermissionError: [Errno 1] Operation not permitted」，
而你在同一台机、同一个 venv 复跑全过。

**根因**：codex 的 `workspace-write` 沙箱默认不允许 bind/listen。任何用 `http.server`、
`uvicorn`、本地端口 fixture 的测试都会成片失败——**这不是代码回归**。

**现在的行为**（2026-12-10）：回执里会自动追加一句提示（`core/sandbox-diagnosis.ts`），
说明"很可能是沙箱不允许 bind/listen，先用本机复跑再判断"。判据是"≥2 处权限错误 + 端口上下文"，
单条无关的 EPERM 不会触发（避免噪音）。

**真要跑端口测试时**（默认关，代价自付：等于给任务开网络出口）：

```jsonc
// ~/.codex/config.toml —— 仅影响 codex 自己的 sandbox，不是本扩展的配置
[sandbox_workspace_write]
network_access = true
```

或者把这类测试在 brief 里列为"允许失败"，让 agent 别把它当回归。


## 额度用尽（usage limit / 429）

**先看** `/agent quota`：
- codex：显示 `5h`/`weekly` 剩余百分比与重置时间（读 app-server 的 `account/rateLimits/read`，与 `/status` 同源）；
- qoder：没有非交互接口（`-p "/usage"` 会被拒），要在 qoder 交互式里 `/usage` 看 `Org Resource Package`。

**回执特征**（已实现）：`额度用尽（不是代码问题）：重试 N 次无意义，请换 agent/账户或等额度重置（provider 说 <时间> 恢复）。原文：…`

处理顺序：
1. 换账户：`routing.rotate` 会自动跳过冷却中的；要指定就 `delegate({ profile: "qoder-be" })`；
2. 换 agent：`delegate({ agent: "qoder" })`（codex 周额度用尽时这是唯一出路）；
3. 等重置：回执里有 provider 给的时间；本地冷却表到期自动恢复（`~/.pi/agent/quota-cooldown.json`，可删）。

## 外部 agent 要用浏览器（chrome-devtools MCP）

**能力从哪来**：`~/.pi/agent/mcp.json` 是唯一真源，`/agent mount --profile <名> --apply` 同步到各 agent。

| agent | 现状 | 怎么用 |
|---|---|---|
| codex | 自己 `config.toml` 里已有 `chrome-devtools`（经 `~/.codex/chrome-devtools-mcp.sh` 连本地 CDP relay） | 直接派 |
| qoder | 走本仓挂载：`~/.pi/agent/mounts/<profile>.qoder-mcp.json`，派发时作为 `mcpServers` / `--mcp-config` 传入 | 直接派（已挂好） |

**⚠ MCP server 的启动命令必须是"绝对 node + 绝对 entry"**

实测（2026-12-10，连续四轮才定位）：用 shell 包装脚本（`#!/usr/bin/env bash` + `npx` 查缓存）在
qoder daemon 环境下**起不来**，且失败被静默吞掉——表现是"配置里有 `MCP: chrome-devtools` 写进日志了，
但会话的 `mcp_list` 里只有 `pi-report`"。改成与 `pi-report` 同形态后立刻连通：

```json
{ "command": "/home/administrator/.volta/bin/node",
  "args": ["<绝对路径>/chrome-devtools-mcp.js", "--browserUrl=http://127.0.0.1:9222", "--no-usage-statistics"] }
```

排查顺序（别再靠猜）：
1. `progress.log` 里的 `MCP: …` 行 → 配置有没有下发；
2. CLI 的 **stderr**（现在会进 run 日志）→ server 起不来的真实原因；
3. `mcp_list` 的工具面 → 有没有连上。

**两个坑**
1. `sandbox: read` 可能拒绝 **loopback** 连接（CDP 在 `127.0.0.1:9222`）→ 症状是成片
   `Operation not permitted` / `ECONNREFUSED`。要真的操作页面，任务用 `sandbox: workspace`。
2. 浏览器里有你的登录态：外派这种任务等于把会话交给外部 agent（见 ISSUES I-042）。
   建议只给它"这一个站点 + 只读操作"，高风险的（付款、发布、删除）自己做。
