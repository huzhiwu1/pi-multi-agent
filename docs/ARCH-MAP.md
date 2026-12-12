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
  root --> core
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> ui
  run --> bridge
  run --> root
  store --> core
  ui --> core
  ui --> store
  ui --> bridge
  ui --> run
  ui --> root
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- `app` → `(root)`（不允许）
- `run` → `ui`（不允许）
- `run` → `(root)`（不允许）
- `ui` → `(root)`（不允许）

## 目录环

- ui → run → ui

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `run/orchestrator.ts` | 605 |
| `core/types.ts` | 604 |
| `orchestration/port.ts` | 590 |
| `bridge/sdk-qoder.ts` | 586 |
| `ui/questions.ts` | 540 |
| `bridge/app-server.ts` | 537 |
| `ui/tools.ts` | 517 |
| `ui/follow-view.ts` | 516 |
| `run/orchestrator/sdk-attempt.ts` | 503 |
| `run/discussion.ts` | 496 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 57 |
| `core/agents-config.ts` | 22 |
| `store/runs.ts` | 17 |
| `core/sys.ts` | 17 |
| `core/shell.ts` | 15 |
| `bridge/termination.ts` | 10 |
| `bridge/git.ts` | 9 |
| `core/report.ts` | 8 |
| `core/model-catalog.ts` | 7 |
| `run/validation.ts` | 7 |

## 文件数 / 总行数

- 文件 212 个，总行数 30742
- 目录分布：(root) 16 · app 1 · bridge 25 · core 58 · prompt 7 · run 35 · store 23 · ui 47
