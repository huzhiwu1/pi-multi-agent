# SPEC-013 Provider 注册与登录引导（安装完就能用）

状态：已采纳 · 实现期 M2.19 · 关联 ADR-022

## 问题

现在注册外部 agent 靠手写 `agents.json` 或跑一个脚本：用户不知道**支持哪些**、**装没装**、**登录没登录**、
**这个账户能用哪些模型**。配错了只会在派发时炸（今天已经踩过：模型名不存在、profile 没注册）。

要的是：**注册 provider 时，把"我们支持什么"摆出来；需要登录就引导他登录；登完立刻验证。**

## 支持的 provider 清单（注册表，不是散落在文档里）

| id | 展示名 | 探测方式 | 登录方式 | 模型发现 | 传输 |
|---|---|---|---|---|---|
| `codex` | Codex CLI（ChatGPT 账户） | `command -v codex` + `codex app-server --help` | `codex login`（OAuth，浏览器） | `~/.codex/config.toml` | **只 app-server**（exec/sdk-codex 已删） |
| `qoder-cn` | Qoder CLI（国内版，多账户） | `command -v qoderclicn` | `qoderclicn --config-dir <dir> login`；**SDK 需 PAT** | `qoderclicn --list-models` | **只 sdk-qoder（需 PAT）** |
| `qoder-intl` | Qoder CLI（国际版） | `command -v qodercli` | 同上 | 同上 | 只 sdk-qoder |

> 表是**唯一事实源**：UI、文档、安装脚本都从这里读，不允许各自维护一份。

## 注册流程（`/agent setup`，也可 `pi-multi-agent setup` 非交互跑）

```
1) 探测       扫 PATH + 已知安装位置 → 列出：已安装（版本）/ 未安装 / 版本过低
2) 选 provider 用户选一个（或 --provider 指定）
3) 装/升级    未安装 → 给出官方安装命令（不代装，除非用户确认）
4) 登录（默认必经，不是可选）：
               把两条路都摆出来，让用户当场选一条完成：
               ① 本地登录：`codex login` / `qoderclicn --config-dir <dir> login`（OAuth，浏览器）
               ② PAT：**国内版** `https://qoder.cn/account/integrations` → `export QODERCN_PERSONAL_ACCESS_TOKEN=…`（国际版才是 qoder.com / QODER_PERSONAL_ACCESS_TOKEN）
                  （写 shell rc 或 secret manager，**我们不落盘**）
               登录成功后立刻跑一次最小调用验证；**验证没过不算成功**
               用户明确拒绝登录 → 直接失败（不再降级逐次命令执行），提示「不可派发 + 怎么登录」，
               并在每次回执里提醒"能力受限：无中途干预、无结构化控制面"，同时告诉他一键补登录：`/agent setup login <profile>`
              多账户：让用户指定 configDir（如 ~/.qoder-cn-profiles/be），命名 qoder-be
5) 模型发现   qoder: --list-models 解析；codex: config.toml + SDK；失败则退化为手填
6) 写配置     生成 profile（agent/bin/configDir/models 目录），已存在则合并，不覆盖用户自定义
7) 健康检查   一次最小只读调用（或 `--version` + auth 查询），失败给出下一步
8) 摘要       打印：新增/更新的 profile、可用模型别名、默认档位、下一步（/reload）
```

每一步的失败文案必须**可操作**（"没装"给安装命令、"没登录"给登录命令、"没权限"给代理/证书排查）。

## 交互与数据

```ts
type ProviderDescriptor = {
  id: "codex" | "qoder-cn" | "qoder-intl";
  label: string;
  bin: string[];
  probe: { version: [string, string[]][]; auth: [string, string[]][] };
  login: { command: string[]; hint: string; timeoutSec: number };
  models: { list: [string, string[]] | { fromConfig: "codex" }; parser?: (stdout: string) => string[] };
  transports: ("sdk-qoder" | "app-server")[];
  configRoot?: (account: string) => string;
};
```

写进 `agents.json`：

```jsonc
"profiles": {
  "codex": { "agent": "codex", "bin": "/…/codex", "models": { "sol": {...}, "luna": {...} } },
  "qoder-be": { "agent": "qoder", "bin": "/…/qoderclicn", "configDir": "~/.qoder-cn-profiles/be", "models": {...} }
}
```

## 为什么登录是默认路径（产品决定）

能力差距不是一点点：

| 维度 | 已登录（SDK 传输） | 未登录（硬失败 + 修复入口） |
|---|---|---|
| 本轮 steering | ✅（qoder daemon 的 async iterable / codex app-server 的 `turn/steer`） | ❌ 只能 turn 边界接力 |
| 事件 | 类型化事件（`item.started/updated/completed`） | 解析 `--json` 文本 |
| 参数正确性 | SDK 负责映射（模型/沙箱/目录） | 我们自己拼 argv（踩过 `resume` 丢 `-s`） |
| 成本/用量 | 结构化 usage | 从事件里抠 |

所以：**先引导登录，登不上才降级**；降级必须是用户显式选择，且回执里长期可见。

## 五条规则

1. **不存 token**：只复用 CLI 自己的登录态（`codex login` / qoder 的 config-dir）；需要显式凭据时只允许 `${ENV}` 引用
2. **不代登录**：只打印命令并等待，不代用户输密码/点浏览器
3. **不覆盖**：已有 profile 的自定义字段（models/effort/label）合并保留
4. **先验证再宣告成功**：健康检查没过就是"已写入但未验证"，不许显示 ✅
5. **可脚本化**：所有交互都要有等价的 `--flag`（`--provider --account --config-dir --yes`），公司机首装能一条命令跑完

## 验收

```bash
# 干净 HOME 模拟（不改真实配置）
PI_AGENT_DIR=/tmp/setup-test bash scripts/setup-demo.sh --provider qoder-cn --dry-run
node scripts/verify-by-name.mjs
# 用例：
#  - 未安装：输出安装命令，退出码 3，不写配置
#  - 已安装未登录：输出登录命令，写配置前停在"未验证"
#  - 登录后：拉模型列表 → 写 profile → 健康检查通过 → 打印别名
#  - 重复注册同一账户：自定义 models 保留
#  - 多账户：第二个 configDir 生成独立 profile，默认值不变
```

## 登录态与降级的边界

| 情况 | 处理 |
|---|---|
| 未登录 | **阻塞**：不写"可用"状态，只给登录入口 |
| 用户明确拒绝登录 | **不可派发**：直接失败，回执写明"未登录，无法派发"并给补登录命令（不再降级逐次命令执行，`loginSkipped` 字段已删） |
| 登录了但 SDK 验证失败 | 不假装成功：**硬失败**并附上游原因（codex 取 `turn.error.message`，qoder 取 result.errors 摘要）+ 修复命令 |
| 之后补登录 | `/agent setup login <profile>` → 重新验证 → 切回 SDK |

## PAT 获取（SDK 传输的必要条件，实测）

qoder-agent-sdk 的 daemon **不接受匿名**：没有凭据时会返回
`auth_required` / `Authentication required. Log in with qodercli login or provide valid SDK credentials.`
（实测两次，连 `pathToQoderCLIExecutable` + `env.QODERCN_CONFIG_DIR` 都试过，本地登录态没被接上）。

官方 README 给的三条路：

| 方式 | 适用 | 我们要做的 |
|---|---|---|
| **PAT** | 个人账户，自动化 | **国内版**：`https://qoder.cn/account/integrations` → 环境变量 **`QODERCN_PERSONAL_ACCESS_TOKEN`**（官方 CN 文档原文）；国际版才是 qoder.com + `QODER_PERSONAL_ACCESS_TOKEN` |
| Service Account | 组织工作负载 | 只支持显式传入（secret manager），不做默认 |
| 本地 `qodercli` 登录态 | 开发机交互 | 目前 CN 版未接上；继续作为待验证项 |

UI 上必须把这条写成**可选步骤**：qoder 的 sdk-qoder 传输需要 PAT；没有 PAT 时该账户不可派发（不降级）。
接入后立刻用一次最小 query 验证，并把 `transport` 写进回执。

## 未决

- codex 的"登录状态"怎么可靠探测（`codex login status` 是否存在？待查；退路是跑一次最小调用）
- qoder 国际版 `qodercli` 与国内版 flag 差异（官方 CN 文档用 `QODERCN_` 前缀，说明两套构建有差异）
- 是否提供 `pi-multi-agent setup --list` 之外的可编程 API（供其他扩展调用）