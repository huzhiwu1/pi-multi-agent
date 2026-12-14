# 架构地图（脚本生成，勿手改）

> 由 `node scripts/arch-map.mjs` 生成：只看 import 关系与行数，不读实现。
> 用途：分块评审给出局部问题，这张图给出**全局形状**，架构决策看这里。

## 目录级依赖（Mermaid）

```mermaid
flowchart LR
  root["(root)"]
  app["app"]
  bridge["bridge"]
  core["core"]
  prompt["prompt"]
  run["run"]
  store["store"]
  ui["ui"]
  app --> bridge
  app --> ui
  app --> root
  app --> core
  app --> run
  app --> store
  bridge --> core
  core --> store
  root --> core
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> ui
  run --> bridge
  run --> root
  store --> core
  store --> root
  store --> run
  ui --> core
  ui --> store
  ui --> bridge
  ui --> run
  ui --> root
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- `app` → `(root)`（不允许）
- `core` → `store`（不允许）
- `run` → `ui`（不允许）
- `run` → `(root)`（不允许）
- `store` → `(root)`（不允许）
- `store` → `run`（不允许）
- `ui` → `(root)`（不允许）

## 目录环

- core → store → core
- (root) → core → store → (root)
- core → store → run → prompt → core
- core → store → run → core
- store → run → store
- core → store → run → ui → core
- store → run → ui → store
- core → store → run → ui → bridge → core
- run → ui → run
- (root) → core → store → run → ui → (root)
- (root) → core → store → run → (root)

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `run/orchestrator.ts` | 634 |
| `core/types.ts` | 630 |
| `run/validation.ts` | 603 |
| `orchestration/port.ts` | 590 |
| `bridge/app-server.ts` | 579 |
| `ui/follow-view.ts` | 575 |
| `bridge/sdk-qoder.ts` | 569 |
| `ui/agent-commands.ts` | 501 |
| `run/discussion.ts` | 496 |
| `ui/tools.ts` | 494 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 60 |
| `core/agents-config.ts` | 21 |
| `core/sys.ts` | 17 |
| `core/shell.ts` | 15 |
| `store/runs.ts` | 11 |
| `store/receipt.ts` | 11 |
| `bridge/git.ts` | 9 |
| `core/run-identity.ts` | 9 |
| `orchestration/journal.ts` | 9 |
| `orchestration/journal-days.ts` | 8 |

## 文件数 / 总行数

- 文件 213 个，总行数 31173
- 目录分布：(root) 18 · app 1 · bridge 20 · core 57 · prompt 7 · run 37 · store 23 · ui 50
