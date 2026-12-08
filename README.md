# pi-multi-agent

**Pi 优先的多 agent 编排框架**：把活派给 codex / qoder，带派发前预检、能力探测、worktree 隔离、验收门禁和**可干预的会话**（取消 / steering / 热改策略）。

> 状态：M1 脚手架完成，尚未发布。安装脚本与文档正在补齐，见 [`docs/STATUS.md`](docs/STATUS.md)。

## 为什么

- `delegate` 一把派出去就没法管：派错模型、发现方向错、想加一条约束，只能取消重来
- 上游 CLI 的坑不探测就踩：`resume` 不接受 `-C/-s`，于是 plan 阶段的只读被带进实现阶段，两次派发白烧 1.5M token
- 一次调用失败后，磁盘上同时存在 `completed` 和 `failed` 两个真相，自动处置无从谈起

## 三条设计主线

1. **调用 ↔ 回执成对闭环**：每次派发一份 `call.json` + `receipt.json`，五态终态，commands/checks/artifacts 全部落盘 —— [`SPEC-001`](docs/specs/SPEC-001-invocation-contract.md)
2. **会话而不是一次性调用**：可取消、可插话、可热改模型/工具/边界/提示词，策略只允许单调收紧 —— [`SPEC-002`](docs/specs/SPEC-002-session-steering.md)
3. **先探测再派发**：CLI 方言能力探测 + argv 预检 + brief 五项检查，把失败挡在启动之前 —— [`SPEC-004`](docs/specs/SPEC-004-capability-probe-preflight.md)

## 文档

| 文件 | 内容 |
|---|---|
| [`docs/PLAN.md`](docs/PLAN.md) | M1–M4 分期、文件级任务、状态账本（唯一进度来源） |
| [`docs/STATUS.md`](docs/STATUS.md) | 现在在哪、下一步做什么、未决问题 |
| [`docs/SDD.md`](docs/SDD.md) | 规范驱动开发：spec 先行、压缩协议、验收与提交规范 |
| `docs/specs/SPEC-*.md` | 接口与不变量（001 回执 / 002 会话 / 003 注入 / 004 预检） |

## 安装（未发布，当前用本地路径）

```bash
git clone https://github.com/huzhiwu1/pi-multi-agent.git ~/workspace/pi-multi-agent
cd ~/workspace/pi-multi-agent && pnpm install && pi install .
```

## 开发

```bash
pnpm run typecheck     # tsc
pnpm run test          # 编译到 /tmp/pi-multi-agent-test 后跑 node:test
pnpm run verify        # typecheck → lint → format:check → test
node scripts/verify-by-name.mjs   # 按失败用例名验收（失败数会漂移）
```

## 许可

MIT