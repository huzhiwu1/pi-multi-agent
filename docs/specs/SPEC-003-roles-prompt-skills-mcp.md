# SPEC-003 角色 / 提示词 / skills / MCP 注入

状态：已采纳（一手取证见文末）· 实现期 M1.9 + M2 · 关联 ADR-011/012/013

## 背景

「角色」现在只是 brief 里一段散文：不可复用、不可路由、无法测试；
Pi 的 skills 与 MCP 派发时**完全没传**，外部 agent 拿不到，能力凭空损失。

## 一句话设计

**Pi 负责「选谁 + 编译」，CLI 只负责「按自己的方言消费」。**
稳定前缀（global/profile/role）字节固定吃缓存；brief 与运行时事实放后部，每轮可变。

## 数据模型

```ts
type RoleDefinition = {
  name: string; description: string; version: number;
  responsibilities: string[]; stance: "worker" | "reviewer" | "adversarial" | "recon";
  defaultSandbox: "read" | "workspace" | "full";
  defaultModel?: string; defaultEffort?: string;
  allowedSkills: string[];        // namespace/name
  forbiddenActions: string[];     // 并集叠加，任何上层都不能删
  outputContract?: Record<string, unknown>;
  routing?: { tags: string[]; intent: "read" | "write"; languages?: string[] };
};

type PromptLayer = { name: "global"|"profile"|"role"|"task"|"runtime"; stable: boolean; text: string; source: string };
type CompiledPrompt = { text: string; stablePrefix: string; layerHashes: Record<string,string>; bytes: number; trims: string[] };
```

编译顺序（固定）：

```
global → profile → role → skills 索引 → task 契约/brief → runtime 事实 → 命中的 skill 全文
└────────────── stablePrefix（字节固定）──────────────┘ └──────── 每轮可变 ────────┘
```

预算（保守字符上限，上线前按 tokenizer 校准）：global 6k / profile 2k / role 4k / skills 索引 3k / 单个命中 skill 8k / task 12k / runtime 12k。
超限时按优先级裁「低价值引用」，**永不裁**：安全禁令、验收契约、用户明确约束。

## 优先级与冲突（安全第一）

| 规则 | 内容 |
|---|---|
| 权限 | 取最严：global 禁令不可被下层放宽；role 不能扩大 profile 的边界；task 只能缩小（sandbox、允许路径、输出要求） |
| 标量冲突 | 同层同字段冲突 → **报错**，不静默取其一 |
| 列表语义 | 禁令 = 并集；允许项 = 交集；章节顺序固定（不随内容变化） |
| 显式 > 隐式 | 显式安全策略优先于任何提示词文字；role 只是路由键，**不是安全边界** |

## 缓存稳定（stablePrefix）

规范化：UTF-8、固定换行、列表排序、去时间戳/随机 ID/绝对临时路径。
`stablePrefix` 拼接后再算 hash 写入 `meta.json`；`task` 层变化不得影响该 hash（有快照测试）。

## skills 注入

- 索引常驻（`name + description + 触发条件`，≤3k），全文按触发或显式选择注入
- 命名空间 `namespace/name`；重名必须限定 namespace，否则报错
- 全文附带 content hash 与「不可信内容边界」声明
- **能力不明就明说**：codex 是否读 `CODEX_HOME` 下 skills、qoder 的 `skills` 子命令语义均需按版本实测（见 SPEC-004）；探不到就退回「brief 里放索引 + 命中全文」，并在报告里列出未启用项

## MCP 注入

```jsonc
"mcp": { "policy": "disabled|allowlisted", "servers": [{
  "name": "fs", "transport": "stdio", "command": ["npx","..."],
  "env": { "TOKEN": "${MCP_FS_TOKEN}" },        // 只存引用，不存值
  "trust": "reviewed|unreviewed", "tools": ["read_file"], "timeoutMs": 15000
}]}
```

- 默认 `disabled`；未审核 server 默认拒绝（ADR-012）
- 工具名 `server/tool`，冲突报错或要求限定，不自动覆盖
- 启动失败/超时 → 按 profile 策略 **fail-closed**，报告里写"未启用的能力"，禁止悄悄换 server
- 落地：codex 走 `-c mcp_servers.*`（键名按版本核对）；qoder 走 `--mcp-config` + `--strict-mcp-config`

## 反模式

1. 把全部 skill 全文灌进 prompt（贵且干扰）
2. 抄 persona/backstory 花架子（跨 CLI 语义无法保持）
3. 每轮把时间戳/临时绝对路径放进前缀（缓存全废）
4. 随任务动态注册/重排工具 schema（工具漂移，结果不可复现）
5. 把 MCP server 的自然语言描述当信任验证（描述不能证明来源）

## 不变量

1. `stablePrefix` 在相同配置下两次编译字节一致（hash 相同）
2. role 不能放宽 sandbox / 允许列表（编译期拒绝）
3. skills 只出现索引，正文只在命中时出现
4. secrets 只以 `${ENV}` 引用出现于配置与 argv，不进入 prompt 文本与 hash
5. 并发 run 的临时 MCP 配置、`CODEX_HOME`、`--config-dir` 必须按 run/profile 隔离，结束后清理

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - 同配置两次编译 → stablePrefix hash 相同；只改 task → hash 不变
#  - role 放宽 sandbox → 编译期报错
#  - 同层冲突字段 → 报错并给字段路径
#  - skills 索引不含正文；命中后才出现全文
#  - MCP 默认 disabled；unreviewed 被拒；${ENV} 未设 → fail-closed 且报告写明
```

## 回滚

`PI_MULTI_AGENT_ROLES=0` → 退回「brief 里一段散文」，其余行为不变。

## 取证（一手链接）

| 来源 | 可确认 | 未确证 |
|---|---|---|
| [Claude Code subagents](https://docs.anthropic.com/en/docs/claude-code/sub-agents) / [skills](https://docs.anthropic.com/en/docs/claude-code/skills) / [mcp](https://docs.anthropic.com/en/docs/claude-code/mcp) | frontmatter 承载 name/description/tools/model；SKILL.md 按 description 发现、正文按需；`.mcp.json` 与 `--mcp-config` | 触发算法细节 |
| [Codex instructions](https://developers.openai.com/api/docs/guides) / 本机 `codex exec -h`、`codex --help` | `-c key=value`、`-p/--profile` 叠加 `$CODEX_HOME/<name>.config.toml`、`CODEX_HOME`；AGENTS.md 分层 | `mcp_servers` 精确键名、`project_doc_max_bytes`（待版本核对，用 SPEC-004 探测） |
| 本机 `qoderclicn --help` | `--system-prompt`、`--append-system-prompt`、`--mcp-config`、`--strict-mcp-config`、`--allowed-mcp-server-names`、`skills` 子命令 | skills 子命令语义、config-dir 内配置文件 schema |
| [OpenHands microagents](https://github.com/All-Hands-AI/OpenHands/blob/main/microagents/README.md) | triggers 命中才载入，无 frontmatter 可常驻 | 版本行为差异 |
| [CrewAI agents](https://docs.crewai.com/en/concepts/agents) | role/goal/backstory 字段分离 | — |
| [AutoGen AssistantAgent](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/agents.html) | system_message 注入身份 | AG2 差异 |
| [LangGraph prompts](https://docs.langchain.com/oss/python/langgraph/graph-api#prompts) | 模板 + state 动态拼接 | — |
| [Goose recipes](https://goose-docs.ai/docs/guides/recipes/) | recipe/subrecipe 可复用指令 | — |
| [Cline rules](https://docs.cline.bot/features/cline-rules) / [Roo modes](https://docs.roocode.com/features/custom-modes) | 规则文件与模式限定工具 | 优先级规则 |
| [Cursor rules](https://docs.cursor.com/context/rules) | `.mdc` 的 globs / alwaysApply 显式作用域 | 完整冲突表 |
| [MCP spec 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25) | Tools/Resources/Prompts 语义；stdio 与 HTTP 传输 | 本地 CLI 配置文件格式（协议不规定） |
| [A2A AgentCard](https://a2a-protocol.org/latest/specification/agent-card/) | 能力与 skills 声明可用于发现 | 不做网络服务 |

## 未决

- codex `-c` 可覆盖的完整键集合：由 SPEC-004 的能力探测在本机版本上实测并缓存
- 技能索引在超长对话里是否仍被遵守（可能需要每 N 轮重申一次）
- `role` 路由接入 delegate 公开参数后，旧调用省略字段必须保持字节级兼容（基线快照先做）