# SPEC-001 调用契约：每次派发「调用 ↔ 回执」成对闭环

状态：已采纳 · 实现期 M1/M3 · 关联 ADR-003

## 背景与证据

同一次失败 run（`~/.pi/agent/codex-runs/mxeaj5wk-*`）磁盘上同时存在：

```
meta.json.status   = failed
result.json.status = completed
heartbeat.detail   = completed
validation.json    = 只有 history，没有结论
report.md          = 只写了一半
```

两个真相互相矛盾 → 任何自动处置（重派/合并/告警）都失效，人只能翻 `events.jsonl` 猜。
代价：34s × 2 次派发 + 1.5M 输入 token，换不回一句可机器处置的结论。

根因不是模型不听话，而是**契约允许"没有结果"存在**。

## 范围

- 每次派发（同步 / detach / chain / DAG / subagent）都产出 `call.json` + `receipt.json`
- 终态只有五种：`done | blocked | failed | stalled | cancelled`
- 回执里必须带 artifacts、checks、commands、reason、next

**非范围**：不改上游 CLI 行为；不引入数据库（JSON + 原子 rename 即可）；历史 run 不补写 receipt（缺 receipt 的视为 orphan），仅将旧 `result.json` 的缺失字段一次性回填到 `meta.json`。

## 接口

Pi 扩展注册 `/codex`、`/qoder`、`/agent`。Codex 首词优先匹配子命令，其余输入继续直接派发。关闭功能时，`cost` 和 `answer` 保留为命令名并提示不可用。Qoder 继续直接派发。Agent 无参数列出子命令，未知子命令返回提示。子命令参数见 [README 命令速查](../../README.md#命令速查)。

```jsonc
// call.json —— 派发前落盘
{
  "callId": "c-<runId>", "runId": "...", "sessionId": "...", "turn": 1,
  "agent": "codex", "profile": "codex", "dialect": "codex-exec",
  "cwd": "/abs/path", "sandbox": "workspace-write",
  "model": "gpt-6.1-sol", "effort": "low", "resumedFrom": null,
  "capabilitiesFingerprint": "sha256:…", "createdAt": "ISO8601"
}

// receipt.json —— 结束必写
{
  "callId": "c-<runId>", "status": "done|blocked|failed|stalled|cancelled",
  "startedAt": "…", "endedAt": "…", "durationMs": 34700,
  "artifacts": [{ "path": "…", "bytes": 1970, "sha256": "…", "kind": "file|json|report" }],
  "artifactsEmptyReason": null, "noArtifactByDesign": false,
  "checks":   [{ "name": "verify-by-name", "argv": ["node","scripts/verify-by-name.mjs"], "exitCode": 0, "ms": 4210 }],
  "commands": [{ "argv": ["codex","exec","…"], "exitCode": 0, "timedOut": false, "signal": null }],
  "steering": [{ "ts": "…", "source": "user", "text": "…", "applyAt": "next-turn", "deliveredAtTurn": 2, "outcome": "applied" }],
  "policyChanges": [{ "ts": "…", "actor": "user", "field": "model", "from": "gpt-6-luna", "to": "gpt-6.1-sol", "effectiveAtTurn": 2 }],
  "reason": "沙箱只读，无法写入", "next": "reload 后重派 / 改 sandbox=workspace"
}
```

## 不变量（每条都要有单测）

| # | 不变量 | 违反后果 | 保证手段 |
|---|---|---|---|
| 1 | 一次调用**恰好**一条 receipt | orphan：看板标红、退出码非 0 | runner `finally` + 启动 reconciler |
| 2 | 只允许五种终态，禁 `partial`/`running` 留存 | 半途状态被当成功 | 状态机只认五态 |
| 3 | `commands[]` 每条 argv 必有结局（超时 → `exitCode:null` + `timedOut:true`） | 与 tool_call 无 result 同罪 | 子进程包装器统一出口 |
| 4 | `done` 必须有非空 artifact，或显式 `noArtifactByDesign` | 空手而归却报成功 | receipt 校验器 |
| 5 | **先写 receipt，再改终态**；反序算竞态 bug | 崩溃后磁盘与状态不一致 | 原子 rename + fsync |
| 6 | `checks[]` 只来自本 run 真跑的命令 | 模型自报"测试通过"骗过门禁 | 与 validation 交叉比对 |
| 7 | 每条 steering / policy 变更都要有落盘结论 | 消息发出去了没人知道有没有送到 | 见 SPEC-002 |

## 落地

- `call.json` / `receipt.json` 写进 `~/.pi/agent/codex-runs/<runId>/`，与 `meta.json` 并存，不破坏旧字段
- 子进程被 SIGKILL/超时：由 orchestrator 补写 `stalled|failed` + `commands[].timedOut=true`，**绝不留空**
- reconciler：Pi 启动与 `/codex jobs` 时扫一遍，`call` 无 `receipt` → 写 `orphan.json` 并在看板标红
- `delegate` 返回值恒为「receipt 摘要 + artifacts」，不再返回半截报告；detach 唤醒前同样必须有 receipt
- `report.md` / `validation.json` 降级为回执附件；`result.json` 已停写，仅保留为历史元数据回填来源

## 验收

```bash
node scripts/verify-by-name.mjs
# 必过的新用例：
#  - 子进程崩溃 → receipt 存在且 status=failed
#  - 只读任务成功 → artifacts 非空或 noArtifactByDesign=true
#  - 超时 → commands[].timedOut=true 且 exitCode=null
#  - 磁盘残留 call 无 receipt → reconciler 产出 orphan.json
```

## 回滚

`PI_MULTI_AGENT_RECEIPT=0` 时退回旧行为（只写 meta），仍写 `call.json` 便于事后补账。

## 未决

- 多 attempt（传输重试 / 格式修复）时：receipt 按 attempt 一份 + run 级汇总一份，还是只保留汇总？（倾向：两者都要，汇总引用 attempt 列表）
- `cancelled` 是否需要区分「用户取消 / 上游 SIGTERM / 预算耗尽」：倾向放进 `reason.code`