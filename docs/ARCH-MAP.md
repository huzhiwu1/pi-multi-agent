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
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> bridge
  store --> core
  ui --> core
  ui --> run
  ui --> bridge
  ui --> store
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- 无

## 目录环

- 无

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `ui/commands.ts` | 475 |
| `run/orchestrator.ts` | 451 |
| `ui/tools.ts` | 451 |
| `store/memory.ts` | 445 |
| `core/types.ts` | 422 |
| `core/mount.ts` | 373 |
| `run/validation.ts` | 366 |
| `ui/agent-commands.ts` | 359 |
| `core/agents-config.ts` | 314 |
| `ui/questions.ts` | 298 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 31 |
| `core/shell.ts` | 12 |
| `store/runs.ts` | 11 |
| `core/agents-config.ts` | 10 |
| `bridge/termination.ts` | 8 |
| `bridge/git.ts` | 7 |
| `core/sys.ts` | 7 |
| `run/validation.ts` | 5 |
| `core/report.ts` | 5 |
| `ui/report.ts` | 5 |

## 文件数 / 总行数

- 文件 87 个，总行数 11658
- 目录分布：app 1 · bridge 14 · core 19 · prompt 7 · run 15 · store 17 · ui 14
