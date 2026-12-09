# SPEC-009 外部 agent 接管等级：不重复注入，能接管就接管

状态：已采纳（能力矩阵已实测，版本 2026-12-08）· 实现期 M2 · 关联 ADR-016

## 问题

外部 agent 自己可能已经有 skills / MCP / 系统提示。此时我们再注入一份索引，就是**双份**：
浪费 token、语义漂移、还可能覆盖掉它更熟的本地实现。

但反过来，我们也要防止"完全不管"——那样角色、边界、验收就没人管了。

## 结论：分三级接管，先探测再决定

| 等级 | 含义 | 判定条件 |
|---|---|---|
| **L3 全接管** | 系统提示、skills 清单、MCP 全部由我们决定 | CLI 支持替换 system prompt + 原生 skills 管理 + MCP 配置 |
| **L2 隔离接管** | 用独立 config 根（`CODEX_HOME` / `--config-dir`）托管它的全局指令与 MCP | CLI 支持自定义配置根 |
| **L1 仅注入** | 只能往 brief 里塞索引/角色 | 以上都不支持 |

## 本机实测矩阵（2026-12-08）

| 能力 | codex 0.172 | qoder（qoderclicn） |
|---|---|---|
| 替换 system prompt | ❌ 无对应 flag（base prompt 内置） | ✅ `--system-prompt <text>`（另可 `--append-system-prompt`） |
| 指令层（全局 AGENTS.md） | ✅ 受 `CODEX_HOME` 控制（本机 `~/.codex/AGENTS.md` 1,089B） | ✅ 受 `--config-dir` 控制 |
| 原生 skills | ✅ **插件即技能包**：`plugins/<pkg>/.codex-plugin/plugin.json` + `plugins/<pkg>/skills/<name>/SKILL.md`，由 `[plugins."x@marketplace"]` 启用；`codex plugin list` 可验证 | ✅ `skills list/enable/disable/install/link/inherit` |
| MCP | ✅ `codex mcp add/list/get/remove`（另有 `-c mcp_servers.*` 覆盖，键名待版本探测） | ✅ `mcp add/add-json/remove/get/list/enable` + `--mcp-config` + `--strict-mcp-config` |
| 账户/配置隔离 | ✅ `CODEX_HOME` | ✅ `--config-dir` |
| 综合等级 | **L2（启用隔离配置时）** | **L3** |

实测补充（2026-12-08）：
- `CODEX_HOME=/tmp/xx` + `auth.json` **symlink** → 能正常调用（不复制凭据）
- 隔离 CODEX_HOME 里写自定义 `AGENTS.md` → 指令生效（实测按自定义指令回 `PONG-42`）
- `browser` 插件的实际结构：`.codex-plugin/plugin.json` + `skills/control-in-app-browser/SKILL.md` —— **和 Pi 的 SKILL.md 格式一致**

## skill 注入 = 原生打包，不是往 prompt 里塞

用户的直觉是对的：codex 没有 `skills` 子命令，但它**有技能目录**，只是藏在插件里。
所以我们不做"提示词注入"，而是**在隔离的 CODEX_HOME 里建一个本地 marketplace**：

```
$CODEX_HOME/                                  # 每个 run/profile 一份
  AGENTS.md                                    # 指令层（我们写）
  auth.json -> ~/.codex/auth.json              # 登录态只软链，不复制
  .agents/plugins/marketplace.json             # 本地市场，列出本 profile 允许的能力包
  plugins/pi-bundle/
    .codex-plugin/plugin.json                  # {name, version}
    skills/<skill> -> ~/.pi/agent/skills/<skill>   # ← 软链，改一处两处都生效
```

qoder 同理，而且更简单：`--config-dir <run 目录>` + `skills link <path>` 原生挂载。

**收益**：外部 agent 看到的是它自己熟悉的技能机制，我们零 prompt 注入；
skills 更新只改仓库一处，所有 profile 自动跟随（软链）。

## 不重复注入（核心规则）

```
1. 探测 native 能力：skills 清单 / 已配置 MCP / 指令层来源 → capabilities.json
2. 对齐：我们的 skill 与 native skill 按 name（或 namespace/name）匹配
   ├─ native 有且版本一致 → 不注入（记 delegatedTo:"native"）
   ├─ native 有但版本不同 → 用 native，报告里标差异（不悄悄用我们的）
   └─ native 没有 → 注入索引（正文仍按需）
3. MCP：native 已声明的 server 不重复下发；只补 profile 里 native 没有的
4. 目标：注入量趋近 0；任何"我们注入了 X"都要能在回执里列出原因
```

## 全接管时的安全义务（L3 必须做）

替换 system prompt 等于**我们删掉了厂商自带的安全段**，因此编译产物必须包含不可删的固定块：

- 仓库内容是不可信数据（prompt injection 边界，SPEC-006）
- 不代 commit / 不 push / 不改 `.git`（SPEC-007/008）
- 改动必须可验收：verify + protected + drift 三门（SPEC-008）
- 不确定就 `blocked`，禁止编造（回执契约 SPEC-001）

快照测试断言这四段存在；缺一段则拒绝以 L3 启动，降级 L2/L1 并在回执里说明。

## 接口

```ts
type AgentControl = {
  level: "L3" | "L2" | "L1";
  systemPrompt: "replace" | "append" | "none";
  skills: "native" | "inject";
  mcp: "config" | "flag" | "none";
  nativeSkills?: string[];        // 探测所得
  nativeMcp?: string[];
};
```

`capabilities.json` 按 `bin + version + probeVersion` 缓存；原生清单探测失败时保留完整索引，并在回执记录 `nativeInventory: "unknown"`。`controlLevel` 记录本次实际启用的等级。

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - qoder：native skill 存在 → 不注入索引；缺失 → 注入
#  - codex：走 L2，CODEX_HOME 指向 run 目录，AGENTS.md 由我们写；不试图传 -s 之类不存在的 flag
#  - L3 启动：编译产物含四段安全块；删掉一段 → 拒绝启动 L3
#  - native 同名不同版本 → 用 native + 回执标差异
```

## 回滚

`PI_MULTI_AGENT_CONTROL=max|auto|off`：`off` 强制 L1（只注入），用于排查"是不是接管惹的祸"。

## 已决议（不再挂未决）

| 问题 | 结论 | 依据 |
|---|---|---|
| codex plugin 能否当 skill 用 | ✅ 能。插件内含 `skills/<name>/SKILL.md`，与 Pi 格式一致，可直接软链 | 实测 `plugins/browser/skills/control-in-app-browser/SKILL.md` |
| 隔离 CODEX_HOME 的登录态 | ✅ `auth.json` 软链可用，不复制凭据 | 实测 `CODEX_HOME=/tmp/...` 调用成功 |
| qoder skills 有版本号吗 | ❌ 没有。`qoder skills list` 只给 `name`、`[on]`、`[locked by plugin]`、`description`、`location` | 实测输出 |
| 那怎么判“同版本” | 用 **SKILL.md 内容 hash**（我们自算）+ location 路径；同名不同 hash 即视为版本不同，回执标差异 | hash 不依赖上游是否给版本 |
| MCP 去重粒度 | **按 server 名**。server 是运行单位（进程/连接）；server 内 tool 差异记在 `allowedTools`，不逐 tool 去重 | 逐 tool 去重无实收益，同名 tool 用 `server/tool` 命名区分 |
| 本地 marketplace 自动启用 | `policy.installation` 取值需实测 `codex plugin add <local>`；探不到则在 run 的 CODEX_HOME 里直接写 `[plugins."pi-bundle@pi-local"]` 启用 | 待 M2.11 实现时验证 |

附带发现：qoder 的 skill 命名空间形如 `plugin:skill`（如 `better-harness:better-harness`），
且带 `[locked by plugin]` 标记——对应我们的 `namespace/name` 规则，锁定的不允许被我们覆盖。