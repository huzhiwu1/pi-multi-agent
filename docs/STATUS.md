# STATUS（压缩后从这里恢复上下文）

最后更新：2026-12-08

## 当前阶段

**M1 脚手架已跑通，进入 M1.7（install.sh）与 M1.9（配置 schema）。**
本轮产出以文档为先：先把计划、SDD 规范、四份 SPEC 落盘，再写代码。

## 已完成（可验证）

| 内容 | 位置 | 验证 |
|---|---|---|
| 代码迁移：core/bridge/run/store/ui 全量搬入 | `extensions/multi-agent/**` | `pnpm run typecheck` 通过 |
| 薄入口 + status-bar 依赖 | `extensions/pi-multi-agent.ts`、`extensions/status-bar.ts` | 同上 |
| 新仓工程骨架（package/tsconfig×3/eslint/prettier/LICENSE/测试脚本） | 根目录 | `pnpm run test` = 0 新增失败（verify-by-name） |
| 实施计划（M1–M4 + 状态账本） | `docs/PLAN.md` | — |
| SDD 开发规范（含**压缩协议**） | `docs/SDD.md` | — |
| SPEC-001 调用契约（调用↔回执） | `docs/specs/SPEC-001-*` | — |
| SPEC-002 会话/steering/热改策略 | `docs/specs/SPEC-002-*` | — |
| SPEC-003 角色/prompt/skills/MCP 注入（草案） | `docs/specs/SPEC-003-*` | — |
| SPEC-004 能力探测与预检 | `docs/specs/SPEC-004-*` | — |

## 进行中

- 无（本轮仅落盘文档 + 脚手架）

## 下一步（最多 3 条）

1. **M1.7 `install.sh`**：`curl|bash` 幂等安装 + 自检 + 失败回滚（再 `--check` 只读模式）
2. **M1.8 旧仓兼容**：`pi-plan-cost` 的 `codex.ts` 改为转发到新包，或明确弃用窗口
3. **M2.2/M2.4**：`probeAgentCapabilities` + `lintDelegationBrief`（这两项决定"首次调用成功率"）

## 已知问题

| 问题 | 状态 |
|---|---|
| `ui/questions.test.ts` 偶发失败（已在 `scripts/test-baseline.json`） | 已知不稳定，不阻塞 |
| 旧仓 `pkg/extensions/codex.ts` 仍指向旧目录 | M1.8 处理 |
| `docs/ARCHITECTURE.md` 尚未迁移到本仓 | M1.10 |
| 外部 CLI 行为未探测（codex app-server 能否即时注入） | SPEC-002/004 未决 |

## 未决问题（等研究结果或实测）

1. maf-prompt：角色/prompt/skills/MCP 的同业做法与 schema 细节（回来后补 SPEC-003）
2. maf-gaps：我们漏掉的能力与文档清单（回来后并入 PLAN）
3. codex `app-server` / `remote-control` 能否支持**本轮**steering（决定 SPEC-002 的"即时注入"分支）
4. 兼容窗口：旧 `codex.ts` 入口保留到 M3 完成，还是 M1 完成后立刻弃用