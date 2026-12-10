# Bailian Codex 集成实施计划

> 目标：让 pi-multi-agent 在用户使用 Bailian（百炼 Token Plan）作为 Codex 后端时，
> 能正确发现模型、通过模型校验、引导设置，且对传输层零影响。

## 一、现状 vs 需求

| | OpenAI Codex（当前支持） | Bailian Codex（目标） |
|---|---|---|
| 认证方式 | `codex login` | `OPENAI_API_KEY` = Bailian API Key |
| 模型配置 | `~/.codex/config.toml` 自动获取 | 同，但 `model_provider = "Token_Plan"` |
| 模型清单 | `models_cache.json`（服务端下发） | 可能没有此文件，或内容非 OpenAI 模型 |
| 模型名 | `gpt-6.2-sol`, `gpt-6-luna` 等 | `auto`, `qwen3-coder`, `deepseek-v3` 等 |
| 思考强度 | `low`, `medium`, `high` | 同 + `xhigh` |
| 模型元数据 | 无额外文件 | `model-catalog.local.json`（手动配才能 -m 切换） |
| 计费 | OpenAI credits | 百炼 Token Plan Credits |
| app-server | ✅ | ✅（协议相同） |
| exec | ✅ | ✅（codex 自读 config.toml） |

## 二、改动清单（按文件）

### 2.1 `core/model-catalog.ts` — 模型发现三源合一

**现状**：只从 `models_cache.json` 和 `config.toml` 读模型

**改动**：
1. 新增读取 `model-catalog.local.json`（Bailian 用户的模型元数据文件）
2. `catalogFor()` 三源合并：cache.json + local.json + config.toml
3. `catalogKey()` 加 Bailian 环境指纹（`config.toml` 的 `model_provider` + `base_url`）
4. 无法发现任何模型时，至少返回 `config.toml` 里当前配的那一个（兜底）

**约 40 行改**

### 2.2 `core/model-guard.ts` — 校验宽容化

**现状**：模型不在 catalog 就报错

**改动**：
1. `catalog.models` 为空时，不校验模型名（只校验 effort）
2. 错误提示里去掉「CLI 报的是：gpt-6.2-sol...」这种写死 OpenAI 模型名的措辞
3. 加一句「如果是 Bailian Token Plan，模型由 config.toml 决定，/agent model 可查看已发现清单」

**约 15 行改**

### 2.3 `core/providers.ts` — 认证检测兼容 Bailian

**现状**：`detectAuth()` 只检查 `codex login` 状态

**改动**：
1. 增加 Bailian API Key 检测：检查 `OPENAI_API_KEY` 是否存在 + `config.toml` 是否指向 Bailian 域名
2. `describeAuth()` 返回「百炼 API Key」vs「ChatGPT 登录」
3. `discoverModels()` 走新三源

**约 30 行改**

### 2.4 `ui/setup-menu.ts` — 引导文案更新

**现状**：引导用户 `codex login` + 补充模型/档位到 agents.json

**改动**：
1. 增加一条路径：「或使用百炼 Token Plan — 配置 API Key 到 config.toml」
2. `/agent setup codex` 的模型候选列表同时显示 Bailian 本地配置的模型
3. 保持向后兼容：已有的 OpenAI login 路径不改

**约 20 行改**

### 2.5 `ui/model-flow.ts` — 模型选择框

**现状**：从 catalog.models 构建候选

**改动**：
1. 展示时标注模型来源（Token_Plan / Model_Studio / OpenAI）
2. 空清单时提示「未发现模型缓存，将使用 config.toml 当前设定」

**约 15 行改**

### 2.6 `core/quota-signal.ts` — 计费模式识别

**现状**：只识别 OpenAI 的 quota 文案

**改动**：
1. 增加 Bailian Token Plan 的额度耗尽措辞识别

**约 10 行改**

## 三、改动统计

| 文件 | 改动量 | 风险 |
|---|---|---|
| `core/model-catalog.ts` | ~40 行 | 中：模型发现是入口，改了会影响所有 `catalogFor()` 调用 |
| `core/model-guard.ts` | ~15 行 | 低：只放宽不收紧 |
| `core/providers.ts` | ~30 行 | 中：认证检测和模型发现都在这里 |
| `ui/setup-menu.ts` | ~20 行 | 低：纯文案 + 展示 |
| `ui/model-flow.ts` | ~15 行 | 低：候选列表加标签 |
| `core/quota-signal.ts` | ~10 行 | 低：加一组识别词 |
| **总计** | ~130 行 | — |

## 四、不动传输层的原因

- `exec` 模式：`spawn(codex exec, ...)`，codex 自读 `config.toml`，不用我们管
- `app-server` 模式：daemon 启动时自己读 `config.toml`，`thread/start`、`turn/run` 协议不变
- `sdk-qoder` 模式：完全不相关
- writer 锁、信号安全、后台作业：全部无关

## 五、验证方式

1. **单元测试**：mock 三源（cache.json + local.json + config.toml），断言合并结果
2. **集成验证**：在有 Bailian 配置的机器上跑：
   ```
   /agent model      ← 应能列出 Bailian 模型
   delegate({task:"echo bailian ok"})  ← 应派发成功
   ```
3. **回归验证**：`verify-by-name` 失败集合不变（只改模型发现，不改传输）

## 六、不应做的事

- 不写死 Bailian 模型白名单（会跟 OpenAI 初期犯一样的错误）
- 不改 agents.json 格式（Bailian 只是 codex 的一个 profile 变体）
- 不限制 Bailian 用户只能用某个计费模式（Token Plan / Coding Plan 都支持）
- 不碰 app-server 线程协议（已验证，协议是 OpenAI 兼容的）