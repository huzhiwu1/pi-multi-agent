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
  core --> store
  core --> run
  prompt --> core
  run --> prompt
  run --> core
  run --> store
  run --> ui
  run --> bridge
  store --> core
  store --> run
  ui --> core
  ui --> run
  ui --> store
  ui --> bridge
```

允许方向：`ui → run → {core, bridge, store, prompt}`；`bridge → core`；`store → core`；`core` 不依赖上层。

## 反向依赖（必须修）

- `core` → `store`（不允许）
- `core` → `run`（不允许）
- `run` → `ui`（不允许）
- `store` → `run`（不允许）

## 目录环

- core → store → core
- core → store → run → prompt → core
- core → store → run → core
- store → run → store
- core → store → run → ui → core
- run → ui → run
- store → run → ui → store
- bridge → core → store → run → ui → bridge
- bridge → core → store → run → bridge

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
| `run/orchestrator.ts` | 641 |
| `bridge/app-server.ts` | 517 |
| `run/orchestrator/sdk-attempt.ts` | 512 |
| `core/types.ts` | 487 |
| `core/mount.ts` | 478 |
| `ui/commands.ts` | 452 |
| `ui/questions.ts` | 434 |
| `ui/agent-commands.ts` | 433 |
| `run/validation.ts` | 425 |
| `ui/tools.ts` | 419 |

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
| `core/config.ts` | 44 |
| `core/agents-config.ts` | 17 |
| `core/sys.ts` | 14 |
| `store/runs.ts` | 13 |
| `core/shell.ts` | 12 |
| `bridge/termination.ts` | 10 |
| `run/report.ts` | 8 |
| `bridge/git.ts` | 7 |
| `store/receipt.ts` | 6 |
| `ui/report.ts` | 6 |

## 文件数 / 总行数

- 文件 126 个，总行数 19142
- 目录分布：app 1 · bridge 17 · core 39 · prompt 7 · run 17 · store 19 · ui 26
