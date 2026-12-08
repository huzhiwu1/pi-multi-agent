# 架构地图（脚本生成，勿手改）

> 由 `node scripts/arch-map.mjs` 生成：只看 import 关系与行数，不读实现。
> 用途：分块评审给出局部问题，这张图给出**全局形状**，架构决策看这里。

## 目录级依赖（Mermaid）

```mermaid
flowchart LR
  bridge["bridge"]
  core["core"]
  prompt["prompt"]
  run["run"]
  store["store"]
  ui["ui"]
  bridge --> core
  bridge --> store
  bridge --> ui
  bridge --> run
  core --> bridge
  core --> ui
  core --> run
  core --> store
  core --> prompt
  prompt --> core
  run --> core
  run --> ui
  run --> store
  run --> prompt
  run --> bridge
  store --> core
  store --> run
  ui --> core
  ui --> run
  ui --> bridge
  ui --> prompt
  ui --> store
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- `bridge` → `store`（不允许）
- `bridge` → `ui`（不允许）
- `bridge` → `run`（不允许）
- `core` → `bridge`（不允许）
- `core` → `ui`（不允许）
- `core` → `run`（不允许）
- `core` → `store`（不允许）
- `core` → `prompt`（不允许）
- `run` → `ui`（不允许）
- `store` → `run`（不允许）

## 目录环

- 无

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `store/runs.ts` | 503 |
| `bridge/runner.ts` | 471 |
| `ui/commands.ts` | 465 |
| `ui/tools.ts` | 451 |
| `run/orchestrator.ts` | 450 |
| `store/memory.ts` | 450 |
| `core/types.ts` | 402 |
| `ui/report.ts` | 388 |
| `run/validation.ts` | 363 |
| `core/agents-config.ts` | 314 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/types.ts` | 44 |
| `core/config.ts` | 28 |
| `store/runs.ts` | 14 |
| `ui/report.ts` | 11 |
| `core/shell.ts` | 10 |
| `core/agents-config.ts` | 9 |
| `run/leases.ts` | 9 |
| `bridge/termination.ts` | 8 |
| `ui/questions.ts` | 6 |
| `run/validation.ts` | 6 |

## 文件数 / 总行数

- 文件 70 个，总行数 10633
- 目录分布：bridge 12 · core 15 · prompt 7 · run 12 · store 12 · ui 12
