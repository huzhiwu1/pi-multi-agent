# SPEC-011 账户 × 模型：一个账户跑多个模型，多个账户各跑各的

状态：已采纳（核心解析已实现）· 实现期 M2 · 关联 ADR-019

## 问题

现在的配置把「账户」和「模型」绑在一起：一个 profile 一个 `model`。
但现实是：

- **codex 只有一个账户，却能用 `gpt-6-luna` / `gpt-6.2-sol`** —— 轻活给 luna，重活给 sol
- **qoder 一个账户能用 deepseek / qwen3.8 / glm** —— 按任务挑
- **公司有三个 qoder 账户** —— 三个账户都要能用上面这组模型

也就是说：**账户是"钱和额度"的单位，模型是"这一轮用什么脑子"的单位**，两者是二维，不该绑死。

## 设计：两个维度

```
account（profile）                          model（任务级选择）
├─ bin / configDir / 凭据  ← 决定钱与并发    ├─ 真实模型名
├─ quotaGroup              ← 额度归属        ├─ 默认 effort
├─ models: {别名 → 模型}   ← 这个账户能用哪些  └─ 可选 maxParallel
└─ 并发上限（按账户）
```

| 维度 | 决定什么 | 谁限制 |
|---|---|---|
| **账户** | 花谁的钱、占谁的并发/额度、缓存池 | 上游（额度/限流） |
| **模型** | 这一轮的推理能力与成本 | 我们的目录 + 上游可用性 |

## 配置

```jsonc
{
  "profiles": {
    // 一个 codex 账户，两个模型
    "codex": {
      "agent": "codex",
      "models": {
        "luna": { "model": "gpt-6-luna",  "effort": "high", "label": "轻活/长文" },
        "sol":  { "model": "gpt-6.2-sol", "effort": "low",  "label": "重活/写码" }
      }
    },

    // 公司三个 qoder 账户，各自都能开同一组模型
    "qoder-fe": {
      "agent": "qoder", "configDir": "~/.qoder-cn",
      "models": {
        "deepseek": { "model": "DeepSeek-Flash", "effort": "high" },
        "qwen3.8":  { "model": "Qwen3.8-Flash",  "effort": "medium", "maxParallel": 2 },
        "glm":      { "model": "GLM-5.4",        "effort": "medium" }
      }
    },
    "qoder-be":    { "agent": "qoder", "configDir": "~/.qoder-cn-profiles/be",    "models": { "...": {} } },
    "qoder-agent": { "agent": "qoder", "configDir": "~/.qoder-cn-profiles/agent", "models": { "...": {} } }
  }
}
```

调用：

```ts
delegate({ profile:"qoder-fe", model:"deepseek", task:"..." })   // 用 fe 账户 + deepseek
delegate({ profile:"qoder-be", model:"qwen3.8",  task:"..." })   // 并发跑，不抢 fe 的额度
delegate({ agent:"codex",      model:"luna",     task:"..." })   // 同一账户换模型
```

解析顺序（已实现，`resolveModelSpec`）：

```
task.model（别名，命中 profile.models 就展开）
  → profile.model
  → agents.json models.<agent>
  → 环境变量
  → CLI 自身配置
```

`strictModels: true` 时，`task.model` 不在目录里直接报错；默认关闭以兼容旧用法。

## 并发与额度：按账户算，不按模型放大

| 规则 | 说明 |
|---|---|
| 并发槽 | 以 **账户（quotaGroup）** 为单位；同一账户开 3 个模型 ≠ 3 倍并发 |
| 模型级上限 | `models[x].maxParallel` 可选，用于上游对单模型限流的场景 |
| 额度 | 按账户；多模型共享同一个池 |
| 成本记账 | 按 **模型** 记（同账户不同模型单价不同），汇总时能按账户与模型两个维度看 |

## 缓存（这条直接影响钱）

- **同一账户 + 同一模型** 才共享前缀缓存
- 换模型 = 冷缓存（codex 侧尤其明显：同一 thread 换模型后前缀不再命中）
- 所以：**同一任务里不要中途换模型**；要换就等 turn 边界，并接受一次冷启动（SPEC-002 已规定）

## 不变量

1. 账户决定预算与并发，模型只决定能力与单价；**不允许靠换模型绕过并发限制**
2. `strictModels` 开启后，未登记模型在**派发前**拒绝（不 spawn）
3. 同一账户的多个模型并行时，回执里必须能区分 `profile` 与 `model` 两个字段
4. 模型别名只做展开，不改写上游真实名（日志里同时留别名与真实名）

## 验收（已通过）

`extensions/multi-agent/core/model-catalog.test.ts`：

- 别名展开成真实模型 + 默认 effort
- 任务级 effort 覆盖目录默认值
- 目录外的名字原样透传（strict 关闭时）
- 同账户两任务各用各的模型，互不影响
- 未指定模型时回落 profile 默认，不随机挑目录项
- 多账户各持一份目录，互不覆盖

## 已验证的模型名来源（qoder）

- `qoderclicn --list-models` 直接列真实名：DeepSeek-Flash / DeepSeek-V4-Pro / Qwen3.8-Flash / Qwen3.8-Max / Qwen4-Max / GLM-5.4 / GLM-5.3 / Kimi-K3.1-Pro / MiniMax / Step-5 / MiMo …
- `-m "DeepSeek-Flash"` 实测可用；JSON 输出里的 `modelUsage` 显示内部别名（`dfmodel`），两者并存
- 所以目录里**写真实名**（可核对），内部别名只在日志里出现

## 未决

- qoder 同一账户并发两个模型是否受上游限流（需实测，M2.13 时抓真实样本）
- codex 同账户并发不同模型是否共享速率限制（未确证）
- `maxParallel` 目前只是声明，尚未接入 scheduler（M3.1 一起做）