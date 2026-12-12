# SPEC-015 单一真源：发现 + 显式 opt-in + 给根（注入式挂载已退役）

状态：已修订（2026-12-12，B4 用户批准）· 原「注入式挂载」降级为「存量清理」 · 关联 ADR-023 / PROPOSAL §6.9

## 修订结论（替代原「挂载策略」）

原方案把 `~/.pi/agent/skills` 软链进各 CLI 的 home、把 `mcp.json` 生成托管块写进
`config.toml` / marketplace / plugin.json。实测使用率近零（`~/.pi/agent/mounts/` 常年为空），
且与「保留对方 CLI 自己的 harness」矛盾——**默认值改成 mount=none：Pi 不再往对方 home 写任何东西**。

| 维度 | 原方案（注入） | 现方案（发现 + opt-in + 给根） |
|---|---|---|
| 共享 skills | 软链进 `<configDir>/skills`（marker 记归属） | 派发时把 `<AGENT_DIR>/skills` 作为只读根追加进 `--add-dir`（存在才加；`sandbox=read` 一律不加，与其它根同一闸门） |
| MCP 投递 | 生成托管块 + profile 级挂载文件 | 任务字段 `withMcp: string[]` 显式 opt-in，从 `<AGENT_DIR>/mcp.json` 按名单过滤；未声明 = 不投递 |
| qoder | mounts/<profile>.qoder-mcp.json → per-attempt 快照 | 直接 per-attempt 快照（`run/config/mcp.json`，带 `_piManaged`），exec `--mcp-config` / SDK `mcpServers` 同源 |
| codex | config.toml 托管块 + marketplace/plugin | **只审计不投递**（codex 没有 `--mcp-config`）：回执记 `capability.granted`；不生成临时 CODEX_HOME、不碰 auth.json |
| `/agent mount` | dry-run/apply 同步注入 | 只剩**存量清理**：`--prune`（收源已消失的悬空软链）/ `--unmount`（收全部 Pi 标记产物），apply 前强制备份 |
| CODEX_HOME | `resolveMountedCodexHome`：挂过才直通 | 派发前置校验：`configDir/auth.json` 存在才直通，否则退回默认 home（不是兼容层） |

## 真源（不变）

| 资产 | 真源 | 用途 |
|---|---|---|
| Skills | `~/.pi/agent/skills/<name>/SKILL.md` | 只读根直接给 agent，不再复制/软链 |
| MCP servers | `~/.pi/agent/mcp.json` | `withMcp` 名单的唯一候选池；`trust: "unreviewed"` 不进候选 |

## withMcp 语义（core/types.ts → core/mount.ts）

1. 名字必须在 `mcp.json` 的已审核 `mcpServers` 里；未知名字在**派发边界**报错（`checkMcpRequest`），
   不静默丢弃——回执的 `capability.granted` 不许撒谎。
2. qoder：`prepareQoderMcp` 过滤名单后写 per-attempt 快照；SDK 与 exec 回落消费同一份，
   run 中途改 `mcp.json` 不影响已固定快照。默认不加 `--strict-mcp-config`（隔离用 `PI_MULTI_AGENT_STRICT_MCP=1`）。
3. codex：不投递。`capability.granted` 进 RunAudit 与 receipt.json，回答「当时到底给没给」。
4. 秘密仍只允许 `${ENV}` 引用；env 展开在 MCP 子进程边界（node adapter），明文拒绝且不回显。

## 存量清理（core/mount.ts + ui/mount-command.ts）

```text
/agent mount --profile codex --dry-run            # 默认 --prune
/agent mount --profile qoder-be --unmount --apply # 全收；apply 前先备份
```

规则：

1. **marker 驱动**：只清理 Pi 自己记录过的产物——`_piManaged` JSON、`config.toml` 托管块、
   `.pi-multi-agent/skill-links/<name>` 里 `{target, identity}` 与现场软链完全一致的链接。
2. **旧/未知 marker 视为用户所有**：认不出来就报 conflict，绝不删；用户替换过的软链（identity 不符）同样 conflict。
3. **幂等**：清理后再 plan 必须为空（「跑两遍第二遍无变更」是回归用例
   `test/regressions/20261212-mount-cleanup-idempotent.test.ts` 锁的契约）。
4. **备份先行**：apply 前把每个变更的 before 字节（文件内容 / 软链 `{target, identity}`）写进
   `<configDir>/backup-<ts>/manifest.json`；无变更不建备份目录。
5. 托管块摘除后还原块外原始字节（`outsideBlock`）；标记不完整/重复 → conflict。

## 不变量

1. **默认零写入**：不配置任何东西的用户，Pi 启动与派发不碰任何外部 CLI 的 home
2. **带标记才动**：清理只收 Pi 可证明所有的产物；其余一律 conflict
3. **幂等 + 可回滚**：清理跑两遍第二遍无变更；备份 manifest 存下全部 before 状态
4. **秘密不落地**：投递与错误信息里都只有 `${ENV}` 引用
5. **授予留痕**：`withMcp` 的授予结果（含 codex 的只审计不投递）在回执 `capability.granted` 可查

## 验收

```bash
node scripts/verify-by-name.mjs
#  - 存量注入产物（marketplace/plugin/托管块/软链+marker/qoder 挂载文件）→ unmount 全收，第二遍无变更
#  - prune 只收悬空软链，源仍在的不动
#  - 用户软链 / 被替换软链 / 未知 marker → conflict，字节不动
#  - withMcp 未声明 → 不投递；未知名字 → 派发前报错；明文秘密 → 拒绝且不回显
#  - configDir 无 auth.json → 不直通 CODEX_HOME
#  - skills 只读根：存在才加，sandbox=read 一律不加（qoder/codex 两方言）
```

## 回滚

清理动作的回滚依据是 `<configDir>/backup-<ts>/manifest.json`（before 字节 + 软链身份）。
行为整体回滚：本 SPEC 的修订只删注入路径，不迁移数据；旧版本注入的产物由清理命令收走。

## 未决

- codex 若未来提供 MCP 投递通道（等价 `--mcp-config`），把「只审计」升级为真实投递
- 备份的自动恢复命令（现在是 manifest 人工恢复）
