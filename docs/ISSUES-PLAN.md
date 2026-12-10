# 未修问题聚类与修复方案（2026-12-10）

> 输入：`docs/ISSUES.md` 里所有 `open` / `mitigated` 条目（其中大部分由家里那台机器上的
> agent 记录，代码可能已经前进）。本文先**按共性聚类**，再给每类的根因、方案、测试与验收；
> 逐条修会把同一个根因修五遍。

## 0. 先做状态复核，别按旧描述动手

读完当前代码后，下列条目的描述已与实现不符（ISSUES.md 状态需要回填）：

| 条目 | 复核结论 | 证据 |
|---|---|---|
| I-002 footer 两条状态行 | 已修 | `ui/agent-status.ts:19` 单键 `agent-run`；`ui/commands.ts` 全部走它 |
| I-007 报告修复会改工作区 | 已修 | `core/report-repair.ts` 明确"重报以只读运行且跳过 verify"，并有 `repair-changed-workspace` 拒绝码 |
| I-014/I-015 模型兜底挂错层级 | 已修 | `bridge/app-server.ts:429-447` 把 `turn/completed{failed}` 的原因带出事件流，外层重开"不带 model"的会话 |
| ad-store writer 冲突 | 已修 | `bridge/app-server.ts:390` 撞锁退避重试 + `releaseThread()` 在 turn 结束时 `thread/unsubscribe` |
| `partial` + blocker 判 failed | 已修 | 提交 `971ba92` |
| Ark 400（tuple schema） | 已修 + 回归用例 | `test/regressions/20261210-ark-tool-schema.test.ts` |
| 测试污染真实 runs 目录 | 已修（闸门） | 提交 `4d6190c`；根因（runsDir 跨模块）见集群 D |
| 验收按 files/creates 白名单 | 已修 | 提交 `c0347f4` 改拒绝表 |

仍然真实的开放项，落到下面五个集群。

## 集群 A：派发"范围口径"三处不一致（最高频，一次派发全废）

三条独立记录其实是**同一个根因**：`delegate` 的三种形态（task / tasks / chain）对
"什么参数对整批生效"理解不一致。

1. `files` 相对 session cwd 解析，而不是传入的 `cwd`
2. chain 各步白名单互不继承，中间步骤连环 blocked
3. `files/creates` 校验按字面字符串比对，产生假警告

**根因（代码级）**

- `ui/tools.ts` 处理 `tasks` / `chain` 时是 `{ ...preflightOptions(p), ...step }`，
  而 `preflightOptions()` 只回填 `preflightParameters`（steer/handoff/inject/allowNonGit/
  transport/resumeRun/skills/mcp/requiredFlags）。**顶层 `cwd`、`files`、`creates`、
  `acceptance`、`context`、`verify` 在 tasks/chain 分支被整批丢弃** → `spec.cwd` 为
  `undefined` → `core/brief-lint.ts` 用 session cwd 解析 files → 全部"不存在或不可读"。
  执行侧同样没有 cwd，任务会跑到 session cwd（比报错更糟，只是先被预检拦下了）。
- chain 的 step schema 里**根本没有 files/creates 字段**，所以"哪一步改哪些文件"无法表达，
  只能靠每步正文重复列举。
- 比对逻辑：`declared` 用字面字符串、`mentioned` 从 task 正文抽，两者基准不同
  （一个有前缀、一个没有）→ 假警告。

**方案**

1. 新增 `core/dispatch-defaults.ts`：把"对整批生效的默认值"集中成一份白名单常量 +
   纯函数 `sharedDefaults(params)` / `mergeDispatchStep(params, step, role)`，
   `tasks` / `chain` / 单 `task` 三条路径都走它。
2. chain step schema 补 `cwd` / `files` / `creates` / `acceptance` / `context` / `verify`
   （步骤显式给了就覆盖默认值）。
3. 比对前规范化：`files`/`creates`/task 正文里的路径都按任务 `cwd` 解析成绝对路径；
   允许"段边界后缀匹配"（`docs/spec/x.md` 命中 `agent-desktop/.../docs/spec/x.md`）。
4. `files[i]` 报错回显解析基准（`resolved as <abs>`），并在 session cwd 下存在同名文件时
   给出纠正建议。

**测试**：`core/dispatch-defaults.test.ts`（纯函数：默认值继承、步骤覆盖、role 注入）；
`core/brief-lint.test.ts` 增三条（后缀命中的假警告消失、真遗漏仍然警告、报错带解析基准）；
`test/regressions/` 新增"顶层 cwd 传给 tasks/chain"的入口回归用例。

## 集群 B：`task` 超 2000 字符只有"硬拒"，没有可执行出路

**方案**：超限时把全文落到 `<tmpdir>/pi-task-<hash>.md`，错误信息直接给
`files:["<path>"]` 的写法；README/doc 写明 `files` 支持仓库外绝对路径（实测可用）。
**测试**：超限 → 错误里含落盘路径且文件内容等于原文；未超限 → 不落盘、无错误。

## 集群 C：沙箱禁 loopback，让 agent 的"测试失败"恒为假阳性

**根因**：codex 的 `workspace-write` 沙箱默认 `network_access=false`，本地起
`http.server` 的测试全部构造失败，表现为"25 个回归"。
**证据**：codex 二进制里 `SandboxWorkspaceWrite { writable_roots, network_access,
exclude_tmpdir_env_var, exclude_slash_tmp }`，配置键 `sandbox_workspace_write.network_access`。
**方案**：workspace 档显式打开 `network_access`（仅影响本机网络的测试；外网仍由
codex 自己的策略决定），exec 走 `-c sandbox_workspace_write.network_access=true`，
app-server 走对应 `sandboxPolicy` 字段（以 `codex app-server` 协议为准，需实测确认）。
**测试**：argv/config 组装单测（断言该键存在且 read-only 档不设）+ 一次真派发复现。

## 集群 D：测试隔离的根（runsDir 跨模块契约）

**现状**：`createExtensionState(undefined, { runsDir })` 只覆盖了 questions 的根，
`run/orchestrator.ts:112/191/357` 仍读模块常量 `RUNS_DIR`，两者不一致时
`finish()` 因 `mkdirSync(dir(runId)/.questions.lock)` ENOENT 失败（实测 3 个用例红）。
**方案**：把 `runsDir` 放进 `ExtensionState`，orchestrator / receipt / recent-runs 从 state 取根；
模块常量只作默认值。**这是跨模块契约改动，单独一轮，先补失败用例再改。**

## 集群 E：`cancel` 让调用方 shell 以 137 退出

**现状**：`/codex jobs cancel` → `job.abort()` → `agent-spawn` 已用
`signalProcessGroupVerified`；裸 `kill(-pgid)` 在仓库里已无残留。
**待办**：先在本机复现（`pi codex jobs cancel <id>` 后看 shell 退出码），
确认是 I-004 的遗漏分支还是 WSL 实例重启（I-008）。**没有复现不动代码**，
只补两件确定的事：取消路径统一走 verified 版、无论成败都打印一行结果。

## 执行顺序与验收

每批都必须过四道闸，然后单独 push（CI 会再验一遍）：

```bash
pnpm run check:fast
node scripts/verify-by-name.mjs
bash scripts/smoke.sh
```

| 批次 | 内容 | 状态 |
|---|---|---|
| 1 | 集群 A + B（同一入口，一起改一起测） | 进行中 |
| 2 | 集群 D（runsDir 进 state） | 待做 |
| 3 | 集群 C（沙箱 network_access） | 待做（需实测协议字段） |
| 4 | 集群 E（cancel，先复现） | 阻塞在复现 |