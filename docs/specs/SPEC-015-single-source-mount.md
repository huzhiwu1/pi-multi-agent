# SPEC-015 单一真源：Pi 装一次 skills / MCP，挂载到所有外部 agent

状态：已采纳 · M2.20 实现 · 关联 ADR-023

## 问题

现在 skills 和 MCP 是**两份账**：Pi 一份、每个外部 agent 一份。
加一个 skill 要在三处重复；删了忘记清，外部 agent 还在用旧版本；公司三个 qoder 账户各挂一遍。

要的是：**在 Pi 这侧维护一次，其余位置全是派生（软链或生成配置）。**

## 真源（唯一事实源）

| 资产 | 真源 | 形态 |
|---|---|---|
| Skills | `~/.pi/agent/skills/<name>/SKILL.md` | 目录 |
| MCP servers | `~/.pi/agent/mcp.json` | JSON 配置 |

## 挂载策略：能软链就软链，不能软链就生成

### skills → 软链（目录级别）

| 目标 | 挂在哪 | 方式 |
|---|---|---|
| codex | `$CODEX_HOME/.agents/plugins/marketplace.json` + `plugins/pi-bundle/skills/*` | 软链到真源目录（SPEC-009 的本地 marketplace） |
| qoder | `<configDir>/skills/<name>` | 软链，失败时显示错误 |
| 未识别 CLI | — | 明确报「不支持挂载」，不复制文件假装成功 |

为什么软链：**改一处全端生效**，不会出现"Pi 里是 v2、qoder 里还是 v1"。

### MCP → 生成配置块（不能用软链）

codex 的 `config.toml`、qoder 的设置文件都是**聚合文件**，软链会覆盖用户自己的内容。所以：

```toml
# >>> pi-multi-agent managed (generated, do not edit) >>>
# source: ~/.pi/agent/mcp.json @ sha256:ab12…
[mcp_servers.fs]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/repo"]
# <<< pi-multi-agent managed <<<
```

规则：
1. 只维护**标记块内部**，块外内容一个字节都不动
2. 块头写来源文件 + sha256，便于 `--check` 判断是否漂移
3. 幂等：同一输入重复挂载 = 无变化（不产生 diff）
4. Qoder 将带 `_piManaged` 标记的 profile 配置快照放到 `run/config/mcp.json`。exec 使用 `--mcp-config <生成文件> --strict-mcp-config`，SDK 使用同一快照的 `mcpServers` 和 `strictMcpConfig`。用户的 Qoder 设置文件保持原样。
5. secrets 通过 `env` 声明，值必须为 `${ENV}`。Codex 同名变量使用 `env_vars`，Codex 别名和 Qoder 变量在启动 MCP 子进程时展开。本批支持 stdio，`command` 和 `args` 只用于非秘密的服务器启动参数。

上游契约见 [Codex 插件打包](https://developers.openai.com/plugins/build/plugins)、[Qoder CLI 参数](https://docs.qoder.com/cli/cli-reference) 和 [Qoder SDK MCP](https://docs.qoder.com/cli/sdk/mcp)。

## 命令

```text
/agent-mount --profile codex --dry-run
/agent-mount --profile qoder-be --apply
/agent-mount --profile qoder-be --prune --apply
/agent-mount --profile qoder-be --unmount --apply
```

默认 dry-run，`--check` 也只读。计划逐项显示新增、更新、冲突和删除的路径及原因。
Codex profile 需指定独立 `configDir`。Qoder skills 采用 profile 的 `configDir`，其次取 `QODERCN_CONFIG_DIR`，最后取 `~/.qoder-cn`。

## 冲突与安全

| 情况 | 处理 |
|---|---|
| 目标位置已有同名但非软链（用户手写） | **不覆盖**，报 conflict 并给路径 |
| 同名软链指向别处 | 报 conflict，由配置所有者处理 |
| 托管 MCP 内容已变 | 显示更新并在 `--apply` 时替换托管块 |
| MCP server 未审核（`trust: unreviewed`） | 默认不挂，`--include-unreviewed` 才挂 |
| 账号级隔离 | 挂载按 profile 落，不跨账户共享 configDir |

## 不变量

1. **一处真源**：skills/MCP 只在 Pi 侧维护；外部位置都是派生
2. **带标记才动**：我们创建/修改的一切都能被识别（软链 + 标记块），撤销后不留痕
3. **不改用户内容**：块外内容、用户自己的 skill 目录一律不碰
4. **幂等**：同一输入重复执行无 diff
5. **秘密不落地**：生成文件里只有 `${ENV}` 引用
6. **失败可见**：不支持挂载就报错，不静默跳过

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例（临时 PI_AGENT_DIR / CODEX_HOME / configDir）：
#  - 新增一个 skill → mount → 目标出现软链；删掉真源 → --prune 移除
#  - mcp.json 改一个 server → mount → 标记块更新，块外内容不变
#  - 目标已有同名手写目录 → conflict，不覆盖
#  - 重复 mount 两次 → 第二次无 diff（幂等）
#  - secret 值写成 ${ENV} → 生成文件里搜不到真值
#  - --unmount → 只删带标记的软链与块
```

## 回滚

`--unmount --apply` 撤销选定 profile 的已标记文件和软链。已启动的 Qoder run 保留自己的 MCP 快照。

## 未决

- Qoder skills 的版本兼容性和原生 `skills link` 回退待验证
- codex 的 marketplace 是否允许"只有 skills、没有 hooks"的最小插件（待实测）
- MCP 里 `http`/`sse` 传输的字段映射（各家字段名不同，要一张映射表）
- 是否需要"反向导入"：把外部 agent 已有的 skill 收进 Pi 真源（倾向不做，避免双写）