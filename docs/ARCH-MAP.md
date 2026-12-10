# 架构地图（脚本生成，勿手改）

> 由 `node scripts/arch-map.mjs` 生成：只看 import 关系与行数，不读实现。
> 用途：分块评审给出局部问题，这张图给出**全局形状**，架构决策看这里。

## 目录级依赖（Mermaid）

```mermaid
flowchart LR
  app["app"]
  bridge["bridge"]
  core["core"]
  prompt["prompt"]
  run["run"]
  store["store"]
  ui["ui"]
  app --> bridge
  app --> ui
  app --> run
  app --> store
  app --> core
  bridge --> core
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> bridge
  store --> core
  ui --> core
  ui --> store
  ui --> run
  ui --> bridge
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- 无

## 目录环

- 无

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `run/orchestrator.ts` | 644 |
| `bridge/app-server.ts` | 517 |
| `run/orchestrator/sdk-attempt.ts` | 512 |
| `core/types.ts` | 489 |
| `core/mount.ts` | 478 |
| `ui/tools.ts` | 454 |
| `ui/commands.ts` | 452 |
| `ui/agent-commands.ts` | 437 |
| `ui/questions.ts` | 434 |
| `run/validation.ts` | 425 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 44 |
| `core/agents-config.ts` | 19 |
| `core/sys.ts` | 14 |
| `store/runs.ts` | 13 |
| `core/shell.ts` | 12 |
| `bridge/termination.ts` | 10 |
| `bridge/git.ts` | 7 |
| `run/report.ts` | 6 |
| `store/receipt.ts` | 6 |
| `ui/report.ts` | 6 |

## 文件数 / 总行数

- 文件 128 个，总行数 19466
- 目录分布：app 1 · bridge 17 · core 40 · prompt 7 · run 17 · store 20 · ui 26
