# SPEC-008 worktree 隔离与合并

状态：已采纳（代码已有 `git apply --3way` 与 worktree 创建，需按本规范硬化）· 实现期 M4 · 关联 ADR-015

## 背景

并行派发时，多个 agent 改同一个工作区会互相踩：A 改一半，B 的 verify 读到 A 的半成品。
现有实现已经会为写任务建 worktree、合并时走 `git apply --3way`，但**缺三条前置门**（verify / 受保护路径 / 基线漂移）
和一条清理策略，出了问题只能靠人肉判断。

## 流程

```mermaid
flowchart LR
  T[TaskSpec] -->|sandbox 含写| W[createWorktree<br/>baseSha = HEAD]
  W --> R[agent 在 worktree 里改]
  R --> V{verify 通过?}
  V -->|否| K[保留 worktree<br/>receipt=blocked]
  V -->|是| P{protected / drift 命中?}
  P -->|命中| K
  P -->|干净| M[生成 patch]
  M --> G{merge gate<br/>人工确认}
  G -->|apply --3way 成功| C[人执行 commit + push]
  G -->|冲突| K
  C --> L[ledger 记账 + 7 天后清理 worktree]
```

## 范围

**做**：写任务默认 worktree、并行多 worktree、基线漂移检测、合并三门（verify / protected / drift）、冲突保留、
worktree 清理与 ledger 记账。

**不做**：桥**永不** commit / push / rebase；不做自动解决冲突；不跨机器同步 worktree。

## 不变量

1. **写任务默认隔离**：`sandbox ∈ {workspace, full}` 且未显式 `worktree:false` → 建 worktree（路径含 runId 与 baseSha）
2. **基线绑定**：worktree 记录 `baseSha`；合并前若主仓 HEAD 已移动 → 判 `base-drift`，不静默 3way
3. **合并三门**：`verify` 通过 + 无 `protected` 命中 + 无 `escaped`/越界 root → 才允许 `/codex merge`
4. **冲突不丢**：3way 失败一律保留 worktree 与 patch，回执给出可复制的修复指引
5. **不代提交**：合并只落到工作区（`git apply`），commit/push 由人做；ledger 记 `merged` 事件与 patch hash
6. **目录所有权**：并行写任务的 `files` 第一层目录不得重叠；重叠 → 拒绝并行，降级串行
7. **worktree 即 root**：worktree 路径是 SPEC-007 权限模型的合法根（不是"逃逸"）

## 接口

```ts
createWorktree(repo: string, runId: string): { path: string; baseSha: string };
checkBaseDrift(repo: string, baseSha: string): { drift: boolean; head: string };
mergeGate(run: RunResult, policy: { verify?: string; protected: string[] }):
  | { ok: true; patch: string }
  | { ok: false; why: "verify" | "protected" | "drift" | "conflict"; detail: string };
```

## 配置

```jsonc
{ "worktree": { "mode": "auto|always|never", "cleanupDays": 7, "keepOnFailure": true } }
```

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - 两个并行写任务各建 worktree，互不可见；先合并哪个都不影响另一个
#  - verify 失败 → 不生成可合并 patch，worktree 保留
#  - 主仓 HEAD 移动后再合并 → 报 base-drift，不静默 3way
#  - 改动命中 .env/.git → 合并被拒，回执列出命中项
#  - 3way 冲突 → 保留现场 + 给出修复命令
#  - 合并成功后 ledger 有 merged 事件（patch hash + 文件列表）
```

## 回滚

`worktree.mode=never` → 回到"直接改主工作区"（只建议单人串行时用）。

## 未决

- 合并后是否自动 `git worktree remove`：默认保留 7 天（出错时还能看现场）
- 多 root 跨仓库场景：patch 如何跨仓库合并（当前只支持单仓 3way）
- 是否给 merge gate 增加"仅改动声明过的 files"的可选严格模式（与 SPEC-007 的 audit 口径互补）