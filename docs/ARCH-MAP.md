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
  app --> ui
  app --> run
  app --> bridge
  app --> store
  app --> core
  bridge --> core
  bridge --> run
  bridge --> ui
  bridge --> store
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> bridge
  store --> core
  ui --> core
  ui --> run
  ui --> store
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- `bridge` → `run`（不允许）
- `bridge` → `ui`（不允许）
- `bridge` → `store`（不允许）

## 目录环

- run → bridge → run
- ui → run → bridge → ui

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `store/runs.ts` | 502 |
| `bridge/runner.ts` | 471 |
| `ui/commands.ts` | 465 |
| `run/orchestrator.ts` | 451 |
| `ui/tools.ts` | 451 |
| `store/memory.ts` | 450 |
| `core/types.ts` | 417 |
| `run/validation.ts` | 363 |
| `core/agents-config.ts` | 314 |
| `ui/agent-commands.ts` | 309 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 28 |
| `store/runs.ts` | 13 |
| `core/shell.ts` | 10 |
| `core/agents-config.ts` | 9 |
| `bridge/termination.ts` | 7 |
| `ui/report.ts` | 6 |
| `run/validation.ts` | 5 |
| `run/report.ts` | 4 |
| `store/job-snapshots.ts` | 4 |
| `core/sys.ts` | 4 |

## 文件数 / 总行数

- 文件 76 个，总行数 10728
- 目录分布：app 1 · bridge 12 · core 17 · prompt 7 · run 14 · store 13 · ui 12
