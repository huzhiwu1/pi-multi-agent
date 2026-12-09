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
// agents.json → permissions（缺省 = 能力给满）
{
  "permissions": {
    "roots": [],                                  // 额外合法根（多仓库开发在这里声明）
    "protected": ["**/migrations/**"],             // 追加到默认清单
    "protectedAllow": [],                         // 逐路径例外（主 agent 可当场授权，写 policy.jsonl）
    "onDrift": "audit",                           // audit | warn | block（默认最宽）
    "sandbox": "workspace"                        // 默认能写，不是 read
  }
}
```

**默认取向：能力给满，只保留不可逆的两道硬拦。**
- 默认 `sandbox=workspace`（能写就写）；写任务再加 worktree 隔离（SPEC-008）
- 默认 `onDrift=audit`：不在 `files/creates` 里**不算错**，只记录
- 默认 `roots=[cwd]`；跨仓库显式声明，**不算提权**
- 默认受保护只剩真的不能碰的：`.git`、凭据、密钥、`node_modules`

### 需要写 `.env` 时：主 agent 当场放开

```ts
delegate({ task:"把新变量写进 .env.local 并同步 .env.example",
           allowProtected:[".env.local"], reason:"用户要求新增环境变量" })
```

1. 只能**逐个路径**放行，不支持 `*`
2. 放行后仍写 `policy.jsonl` + 回执 `relaxed[]` 单列 + 合并前人必看见
3. `.git/**` 与私钥/凭据类**不可放行**（只能人手工做）
4. 同一路径反复放行 → 建议写成仓库级 `permissions.protectedAllow`（仍留痕）

默认 `protected`：
`.git/**`、`node_modules/**`、`.env`、`.env.*`（`.env.example` 除外）、`**/id_rsa*`、`**/id_ed25519*`、
`.ssh/**`、`.aws/**`、`**/credentials(.json)`、`**/*.pem`、`**/*.key`

## 强制点（三处，缺一不可）

1. **派发前**：`roots`/`protected` 与 `creates` 的父目录做静态检查；`full` 沙箱要显式授权
2. **运行期**：写守卫（`sandbox-guard.ts` 的 `checkWriteScope`）判 `escaped`/`protected`
3. **收尾**：`git status` + diff 复核；命中 `protected` → `receipt.status=blocked`，保留 worktree 供人看

## 不变量（替换掉旧的"白名单只能变小"）

1. **默认给满**：`workspace` + `audit`，不把"不在白名单"当失败
2. **只有两类硬拦**：逃出 roots、命中 protected（`.git`/密钥/凭据不可放行）
3. **放宽要留痕**：`roots` / `protectedAllow` / `full` 都要显式声明并写 `policy.jsonl`；
   `.env` 类单路径放行**不要求重派**，但回执必须单列
4. **`.git` 双向保护**：不许写 `.git/`，也不许 agent 执行 commit/push（桥自身也不做）
5. **例外可见**：`protectedAllow` 命中的改动在回执 `relaxed[]` 里单列，合并前必须人能看见

## 与跨仓库开发

```ts
delegate({ cwd:"/repo/a", roots:["/repo/b","/repo/shared"], task:"把 a 的调用点改到 b 的新 API" })
```

- 目标契约：`permissions.roots` 声明额外可写根。exec 写任务通过 `--add-dir` 授权，收尾守卫按声明的根检查路径。
- 主工作区有快照，记入 `auditedRoots`。额外根只检查报告中的 `changedFiles`，记入 `unauditedRoots`。需要严格审计实际改动时，请在单仓库内工作。
- 实现进度：exec 参数构造已支持额外根。派发接入、协议传输和回执字段仍待实现。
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