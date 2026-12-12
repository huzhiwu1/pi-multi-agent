# SPEC-014 传输：app-server 与 sdk-qoder（双传输契约）

状态：**已收敛为两条**（2026-12-13）· 取代同文件旧版「codex-sdk + exec 降级链」
关联：`docs/TECHNICAL-DESIGN.md` §3.2.1、`docs/PLAN-DROP-EXEC.md`

## 结论先说

```
codex → app-server（唯一）
qoder → sdk-qoder（唯一）
```

`exec` 与 `sdk-codex` 已删除，**没有任何降级路径**。选路失败即硬失败，错误信息必须给出可执行修复动作。

| 传输 | 为什么留 | 被删的两条为什么不合格 |
|---|---|---|
| `app-server` | thread 可续 + 中途审批面 + 插话 | `exec`：无 threadId（到上游上限即死）、无审批面、无插话 |
| `sdk-qoder` | thread 可续 + 审批面 + 插话（daemon 常驻） | `sdk-codex`：有 thread 但无审批面与插话，且让 codex 出现第三条路 |

## 选路与预检（失败即失败，不换通道）

| 条件 | 失败时的动作 |
|---|---|
| CLI 不存在 | 提示 `/agent bin codex <路径>`（qoder 侧对应 `/agent bin qoder <路径>`） |
| 子命令缺失（如 `app-server` 不可用） | 提示升级 CLI |
| 未登录（`auth.json` 缺失/为空） | 提示 `codex login`；qoder 提示 `/agent setup` 重新登录 |
| agent 与 transport 不匹配（如 `sdk-qoder` 跑 codex） | 提示改派另一 agent |

## 契约

- `RunResult.transport` 只能取 `"app-server" | "sdk-qoder"`。
- 回执记录**实际生效**的传输；不再存在 fallback 字段（`transportFallback` 已删）。
- 上游失败原因必须保留可操作细节：codex 取 `turn.error.message`，qoder 取 result 的 `errors`
  摘要（截断 200 字、压平换行），认证类错误补一句修复命令。

## 验收

`bridge/transport.test.ts`（三种预检 + agent/transport 不匹配）、`bridge/app-server.test.ts`（默认派发、
握手失败、池化）、`run/orchestrator/sdk-qoder.test.ts`（daemon 复用与 env 指纹）、
`test/regressions/20261213-scenarios-s1-s7.test.ts`（S6 无 CLI / S7 降级已删）。
