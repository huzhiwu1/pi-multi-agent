# SPEC-015 单一真源：Pi 装一次 skills / MCP，挂载到所有外部 agent

状态：已采纳 · 实现期 M2.20 · 关联 ADR-023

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
| qoder | `<configDir>/skills/<name>` | 软链；失败时退回 `qoderclicn skills link <path>` |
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
4. qoder 优先走 `--mcp-config <生成文件> --strict-mcp-config`（把生成物放 run/config 目录），**不碰**用户配置根
5. secrets 只写 `${ENV}` 引用；真值永不进生成文件

## 命令

```bash
pi-multi-agent mount --profile qoder-be --skills all --mcp all      # 挂载
pi-multi-agent mount --profile codex --skills plan-cost,multi-agent # 只挂指定 skill
pi-multi-agent mount --check                                        # 只读：列出漂移/缺失/冲突
pi-multi-agent mount --prune                                        # 删除真源里已不存在的项
pi-multi-agent mount --profile qoder-be --unmount                   # 撤销本次挂载（只删带标记的东西）
```

`--check` 输出三列表：`资产 | 目标 | 状态（in-sync / missing / stale / conflict）`。

## 冲突与安全

| 情况 | 处理 |
|---|---|
| 目标位置已有同名但非软链（用户手写） | **不覆盖**，报 conflict 并给路径 |
| 同名软链指向别处 | 报 conflict，要求显式 `--force` |
| 同名不同内容 hash | 报 stale，提示重新挂载 |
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

`--unmount` 全量撤销；或删除 `$CODEX_HOME/.agents/plugins/pi-bundle` 与配置里的标记块。

## 未决

- qoder 的 skills 目录约定需按版本核对（`<configDir>/skills` 还是必须走 `skills link`）
- codex 的 marketplace 是否允许"只有 skills、没有 hooks"的最小插件（待实测）
- MCP 里 `http`/`sse` 传输的字段映射（各家字段名不同，要一张映射表）
- 是否需要"反向导入"：把外部 agent 已有的 skill 收进 Pi 真源（倾向不做，避免双写）