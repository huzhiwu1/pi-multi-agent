# SPEC-004 能力探测与派发前预检（首次成功率）

状态：已采纳 · 实现期 M2 · 关联 ADR-005

## 背景与证据

事故：`codex exec resume` 不接受 `-C/-s`（实测 `grep -c "^-s, --sandbox"` = 0），
桥按旧假设只在「非 resume」时传，于是 **plan 阶段的 read-only 被静默带进实现阶段**——
模型两次都回 `blocked`，白烧 1.5M 输入 token（详见 pi-plan-cost `docs/ISSUES.md` 首条）。

这是一类问题，不是一个 bug：**我们把上游 CLI 的某个版本的参数形状当成了永久契约。**

## 范围

**做**：`probeAgentCapabilities`（版本 + `--help` 解析 + 缓存）、`validateArgvAgainstCapabilities`（spawn 前 dry-parse）、`lintDelegationBrief`（五项输入预检）、错误文案给可执行建议。
**不做**：不在派发时试跑会花 token 的命令；不因一次失败就判定某 flag 不存在；不通过删参数来"兼容"。

## 接口

```ts
type CliCapabilities = {
  resolvedBin: string; version: string; dialect: "codex-exec" | "qoder-cli";
  probeVersion: number; checkedAt: string;
  commands: {                       // 每个子命令支持哪些选项 + 作用域
    [sub: string]: { options: Record<string, { arity: 0 | 1; scope: "exec" | "sub" | "both" }> };
  };
};

probeAgentCapabilities(bin: string, opts?: { force?: boolean }): CliCapabilities;
validateArgvAgainstCapabilities(argv: string[], caps: CliCapabilities): { ok: true } | { ok: false; errors: string[] };
lintDelegationBrief(spec: TaskSpec): { ok: true } | { ok: false; errors: { field: string; message: string }[] };
```

缓存：`~/.pi/agent/capabilities.json`，键 = `resolvedBin + version + probeVersion`，任一变化即失效（原子写）。

## 预检五项（全部在 spawn 之前完成，毫秒级）

| 检查 | 失败文案（示例） |
|---|---|
| `cwd` 存在且可读 | `cwd: /x/y 不存在` |
| `files` 白名单路径存在 | `files[2]: src/a.ts 不存在` |
| `creates` 父目录可写 | `creates[0]: docs/changes/x/ 的父目录不可写` |
| `verify` 命令可解析 | `verify: 命令不存在或无法解析（node scripts/verify-by-name.mjs）` |
| 输出 JSON Schema 可解析 | `outputSchema: 不是合法 JSON Schema（第 3 行）` |

外加两条**意图校验**：写任务必须 `workspace-write`（不是 `read`）；`plan:true` 不允许携带写意图；
公司机（`PI_AGENT_FORBID_FULL=1`）拒绝 `sandbox:"full"`。

## 不变量

1. 未知 flag → **拒绝启动**，不静默过滤、不降级参数
2. `resume`/`fork` 必须显式携带 `sandbox` 与 `model`（不传 = 沿用上一轮，正是本次事故）
3. 能力缓存过期或缺失时重新探测。若能力仍未知，依赖该能力的派发（例如 app-server、skills/MCP 注入或显式要求的 flag）拒绝启动，其余派发跳过 argv 校验并记录 `skipped:true` 和 `reason`。
4. 探测只做「无副作用」动作：`--version`、`--help`、本地 dry-parse；不发模型请求

## 验收

```bash
node scripts/verify-by-name.mjs
# fixture 用例：
#  - codex 0.172 的 help → resume/fork 不含 -s；exec 含；组装结果匹配
#  - 伪造一个不支持的 flag → 派发前报错，进程未启动
#  - 版本变化使缓存失效 → 触发重新探测
#  - brief 五项逐项故障 → 报错字段路径正确
```

## 回滚

`PI_MULTI_AGENT_PROBE=0` → 跳过探测（回到旧行为），但仍执行 brief 五项预检。

## 未决

- `--help` 输出格式的稳定性（上游改版会导致解析失败）：失败时按 fail-closed 处理还是仅告警？
- 是否需要 `--help` 的 fixture 快照（每个已支持版本一份），以便回归解析器