# SPEC-012 传输层：app-server 与 sdk-qoder

状态：已采纳 · 2026-12-13 删除 exec / sdk-codex · 关联 ADR-020

## 决策

每端只有一条传输，不再自动换通道：

| agent | 唯一传输 | 形态 | 会话能力 |
|---|---|---|---|
| Codex | `app-server` | 常驻子进程 + stdio JSON-RPC | thread/resume/fork、轮内 steer、审批请求、连接池 |
| Qoder | `sdk-qoder` | 官方 SDK + 常驻 daemon | resume/fork、输入流 steer、审批回调、daemon 复用 |

删除 exec 与 sdk-codex 的原因是能力不足：exec 没有 threadId、审批面和轮内插话；sdk-codex 有 thread，但没有审批回调与 steer。自动降级会把同一任务在另一条传输上重放，既降低 harness 能力，也可能重复写副作用。

## 选路与预检

`bridge/transport.ts` 是唯一选路入口：

1. Codex 拒绝 `sdk-qoder`，Qoder 拒绝 `app-server`；错误文案给出应改的 transport 或 agent。
2. Codex 对本次实际启动的二进制执行 `app-server --help`。ENOENT 与“不支持子命令”分别报错，不使用成功缓存掩盖后续失败。
3. Codex 检查本次 `CODEX_HOME` 下的 `auth.json` 存在且非空。预检不读取 token。
4. Qoder 要求 PAT，加载官方 SDK，并拒绝未被 daemon 生命周期支持的共享租约。
5. 任一失败直接成为本次派发结果；`runSelectedAttempt` 不再持有 exec 回调，`runSdkAttempt` 的初始化或事件流错误保留原传输。

三种 Codex 预检错误必须分别包含修复动作：配置 CLI 路径、升级 Codex CLI、运行 `codex login`。Qoder 错误包含设置 PAT、检查 SDK 或关闭 sharedLeases 的动作。

## app-server 协议契约

握手顺序为 `initialize` → `initialized`。根据续接意图调用 `thread/start`、`thread/resume` 或 `thread/fork`，再用 `turn/start` 提交 prompt。

已使用的上游方法：

| 方法 | 用途 |
|---|---|
| `turn/start` | 开一轮，携带 input、effort 与 outputSchema |
| `turn/steer` | 向当前活跃 turn 注入消息，要求 expectedTurnId 匹配 |
| `turn/interrupt` | 中断当前轮 |
| `thread/start` / `thread/resume` / `thread/fork` | 新建、续接或分叉会话 |
| `thread/unsubscribe` | 释放终态 thread writer |

通知映射为统一 `AgentEvent`：`item/completed`、`thread/tokenUsage/updated`、`turn/completed` 分别形成消息/工具、usage 与终态。上层状态机与回执不随传输改变。

## 连接与取消

- 池键由 CLI 路径、CODEX_HOME 与启动目录决定；不同账户不能共享连接。
- 空闲连接默认保留 10 分钟；会话退出与终态清理遵循 `app-server-pool.ts`。
- 取消信号同时关闭未完成请求与子进程；已开始的事件流失败不得换传输重放。
- 共享租约要求等待子进程退出，因此该模式不保留池化连接。

## 报告修复

`reportOnly` 不再是独立传输。报告修复在原 thread 上再发一轮只读 prompt：Codex 使用 `thread/resume` + `turn/start`，Qoder 使用 SDK resume 输入；两条路径都复用同一套 steering/会话生命周期。修复轮检测到工具结果仍按原契约失败，禁止借“修报告”继续改工作区。

## 已删除配置

- `extraWriteRoots`：不再把 `permissions.roots` 转成 exec 参数；roots 仍用于 brief 与工作区审计。
- `maxTools` / `PI_QODER_MAX_TOOLS`：没有统一协议实现。防跑飞由墙钟、no-progress 与 idle-stalled 三道闸负责。
- `approvalCapability`、`noBackchannelDecisions`、`deny-no-backchannel`：两条保留传输都有审批面，请求固定 allow 并写入 `approvalDecisions`。

## 不变量与验收

1. `TransportName = "sdk-qoder" | "app-server"`。
2. 默认 Codex 派发必须走 app-server；任何探测、登录、握手或事件流失败都不得产生 exec/sdk-codex 结果。
3. 一条会话不中途换传输；报告修复必须保持 threadId。
4. 回执、事件、审批与命令仍落盘，可回答每次调用对应哪个结果。

```bash
PI_TEST_OUT=$HOME/.cache/pi-test-x node scripts/quick-check.mjs
PI_TEST_OUT=$HOME/.cache/pi-test-x node scripts/verify-by-name.mjs
bash scripts/smoke.sh
```

历史 run 的 `events.jsonl` 与回执可能仍含 exec/sdk-codex；日志查看器只读解析这些历史事实，不代表可以再次选择旧传输。
