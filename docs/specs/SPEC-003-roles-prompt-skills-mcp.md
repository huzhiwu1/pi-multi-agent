# SPEC-003 角色 / 提示词 / skills / MCP 注入

状态：草案（等 maf-prompt 研究结果补一手证据）· 实现期 M1.9 + M2 · 关联 ADR-004

## 背景

现在「角色」只是 brief 里一段散文：不可复用、不可路由、无法测试；
Pi 的 skills 与 MCP 在派发时**完全没传**，外部 agent 拿不到，能力凭空损失。

已实测的落地手段（`--help`，2026-12-08）：

| CLI | 关键注入能力 |
|---|---|
| codex | `-c key=value`（TOML 覆盖）、`-p/--profile <name>`（叠加 `$CODEX_HOME/<name>.config.toml`）、`CODEX_HOME`、AGENTS.md 分层 |
| qoder | `--system-prompt`、`--append-system-prompt`、`--mcp-config <file>`、`--strict-mcp-config`、`--allowed-mcp-server-names`、原生 `skills` 子命令 |

## 范围

**做**：role 文件（可复用）、prompt 五层编译（`global → profile → role → task → runtime`）、skills 索引注入、MCP 按 profile 透传、编译产物 hash 与快照测试。
**不做**：不把 skill 全文灌进 prompt；不伪造上游不支持的透传；不假设外部 CLI 会读 `~/.pi/agent/skills`。

## 接口（草案）

```jsonc
// profiles.<name> 新增字段
{
  "agent": "codex", "bin": "…", "dialect": "codex-exec",
  "prompt": { "prependFiles": ["roles/reviewer.md"], "appendFiles": [] },
  "skills": ["plan-cost", "multi-agent"],          // 允许列表（默认空 = 不注入）
  "mcp": { "policy": "disabled", "servers": [] },   // 默认 disabled
  "sandbox": { "read": "read-only", "workspace": "workspace-write", "full": "danger-full-access" }
}
```

```markdown
<!-- roles/reviewer.md（frontmatter + 正文） -->
---
name: reviewer
description: 只读复核，只报阻断项
stance: adversarial
sandbox: read
model: gpt-6.1-sol
effort: low
skills: [multi-agent]
mcp: []
output: { blocking_only: true }
---
你只做一件事：找出会导致返工的阻断项。不提出风格建议，不改文件。
```

## 不变量

1. **层间只收紧不放宽**：role 不能把 profile 的 sandbox 放宽，task 不能把 role 的允许列表放大
2. **稳定前缀**：`stable:true` 的层（global/role）编译后字节稳定；任何每轮会变的字段（时间、runId）只进 `runtime` 层
3. **索引优先**：skills 只注入 `name + description`（≤1.5k token），正文由 agent 自行 `read`
4. **透传要么真通要么明说**：探测不到对应 CLI 能力 → 报「不支持透传」并给替代（写进 brief 附件），不静默复制配置
5. **产物可审计**：编译结果写 `prompt.hash` + 快照进 `meta.json`；hash 变化必须对应一次有意的 SPEC/ADR 变更

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - 同一配置编译两次，hash 相同（除 runtime 层外字节一致）
#  - role 尝试放宽 sandbox → 编译期拒绝
#  - skills 只出现索引，不出现正文
#  - qoder 走 --append-system-prompt + --mcp-config；codex 走 -c/-p，且 argv 顺序正确
```

## 回滚

`PI_MULTI_AGENT_ROLES=0` → 退回「brief 里一段散文」，其余不变。

## 未决（等一手证据）

- codex 的 `-c` 能覆盖哪些键（`mcp_servers.*`？instructions 文件？），需按版本实测并写进 capabilities
- qoder 的 `skills` 子命令与 `--config-dir` 内 skills 目录的优先级
- skills 索引在超长对话里是否仍被遵守（可能需要每 N 轮重申）
- MCP 不可信 server 的默认策略：`disabled` 起步是否足够