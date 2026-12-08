# SPEC-007 权限模型：仓库内自由 + 两点硬拦 + 可配置受保护清单

状态：已采纳（与现有 `run/sandbox-guard.ts` 对齐）· 实现期 M2.10 · 关联 ADR-014

## 背景

上一版把「白名单只能变小」写成了铁律，方向错了：**跨仓库/多包开发需要自由度**，
逐文件白名单会把正常重构（改调用点、顺手新建文件）全判成越界，agent 干脆干不了活。

正确的模型不是"允许清单"，而是"**默认自由 + 少数硬拦 + 事后审计**"——仓库里现有的
`run/sandbox-guard.ts` 其实已经是这么做的（注释里写着"白名单降级为审计"），只是文档口径没跟上。

## 模型（三层）

| 层 | 管什么 | 判据 |
|---|---|---|
| **意图** | 任务需要读、写、还是全权限 | `sandbox: read / workspace / full` |
| **边界** | 哪些目录算"里面" | `roots`（默认 cwd，可声明多个根做跨仓库开发） |
| **受保护** | 哪些路径**永不允许写** | `protected` 清单（默认见下），可扩展、可显式例外 |

## 允许 / 禁止

| 行为 | 判定 |
|---|---|
| 仓库（或任一已声明 root）内任意文件读写、新建、重构 | ✅ 放行 |
| 读取 `.git`、`node_modules` 等 | ✅ 放行（只读） |
| 写 `.git/`、`node_modules/`、`.env*`、`*.pem`、`id_rsa*`、`.ssh/`、`.aws/`、`credentials.json` | ❌ 硬拦（`protected`） |
| 逃出所有 root（`../`、绝对路径、符号链接指到外面） | ❌ 硬拦（`escaped`） |
| 在 root 内但不在 brief 声明的 `files/creates` 里 | ⚠️ **只记 `scope-drift`**，不拦 |
| `git push` / `git reset --hard` / `git clean -fdx` / 递归 777 | ❌ 禁止（由 runner 的命令守卫拦，桥自身也从不 commit/push） |

## 配置

```jsonc
// agents.json → permissions（缺省即用下列默认值）
{
  "permissions": {
    "roots": [],                                  // 额外合法根（多仓库开发在这里声明）
    "protected": [                                // 追加到默认清单
      "**/migrations/**", "docs/approved/**"
    ],
    "protectedAllow": [],                         // 显式例外（需人确认，写 policy.jsonl）
    "onDrift": "audit"                            // audit | warn | block
  }
}
```

默认 `protected`：
`.git/**`、`node_modules/**`、`.env`、`.env.*`（`.env.example` 除外）、`**/id_rsa*`、`**/id_ed25519*`、
`.ssh/**`、`.aws/**`、`**/credentials(.json)`、`**/*.pem`、`**/*.key`

## 强制点（三处，缺一不可）

1. **派发前**：`roots`/`protected` 与 `creates` 的父目录做静态检查；`full` 沙箱要显式授权
2. **运行期**：写守卫（`sandbox-guard.ts` 的 `checkWriteScope`）判 `escaped`/`protected`
3. **收尾**：`git status` + diff 复核；命中 `protected` → `receipt.status=blocked`，保留 worktree 供人看

## 不变量（替换掉旧的"白名单只能变小"）

1. **仓库内自由**：root 内的改动不作为失败依据（只审计）
2. **只有两类硬拦**：逃出 roots、命中 protected
3. **放宽要留痕**：新增 root 或 `protectedAllow` 例外必须显式声明，并写 `policy.jsonl`；
   `sandbox` 升到 `full` 需要人工确认，其余情况**不强制新 run**
4. **`.git` 保护是双向的**：不许写 `.git/`，也不许由 agent 执行 commit/push（桥自己也不做）
5. **例外可见**：`protectedAllow` 命中的改动在回执里单独列出，合并前必须人能看见

## 与跨仓库开发

```ts
delegate({ cwd:"/repo/a", roots:["/repo/b","/repo/shared"], task:"把 a 的调用点改到 b 的新 API" })
```

- `roots` 在派发时声明，守卫按"落在任一 root 内"判定
- 跨 root 的符号链接按解析后的真实路径判定（不许借链接绕过）
- 中途要加 root：允许，但记 `policy.jsonl` + 回执里标注（这是"放宽"，不是"提权"）

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - repo 内随手新建文件 → 不失败，只出 scope-drift 记录
#  - 写 .env / .git/config / id_rsa → blocked，回执列出 protected 命中项
#  - 两个 roots 之间互改 → 通过；第三个未声明目录 → escaped
#  - 新增 root 中途加入 → 放行但 policy.jsonl 有记录
#  - protectedAllow 例外 → 回执单列，需要人确认后才可 merge
```

## 回滚

`permissions.onDrift=block` 恢复"严格模式"（老行为）；`PI_MULTI_AGENT_FREE_WRITE=0` 等价。

## 未决

- 默认清单是否要加 `**/*.sqlite`/`data/**`（避免 agent 改生产数据文件）——按仓库类型再定
- 命令守卫的拒绝清单要不要可配置（当前硬编码在最保守的一侧）