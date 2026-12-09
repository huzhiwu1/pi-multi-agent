# 踩坑实录：codex 模型目录（model catalog）拒绝与通用排查法

> 2026-12-09 本仓库（公司机 + 家机对照）实测沉淀。完整过程见 `docs/ISSUES.md` I-012 ~ I-016，
> 本文只保留"下次再遇到怎么查、怎么修"。所有结论后附证据来源；标注"未实测"的仅为推断备选。

## 1 现象与三处证据

表面现象：派发 codex 用 `gpt-6.2-sol`，app-server 报 400 `model_not_in_accessible_catalog`，
重试 3 次后放弃，看起来像"账号没有这个模型的权限"。**实际不是**（见 §2）。

定位靠三处互相独立的证据，缺一会误判：

1. **progress.log / app-server.stderr.log 的 fallback 警告**——本轮客户端没拿到模型目录：
   `Model metadata for gpt-6.2-sol not found. Defaulting to fallback metadata`
   （来源：`docs/ISSUES.md:146` 失败期连续 4 次；`docs/ISSUES.md:160` 修好后 0 次）
2. **turn.failed 里的 400**——服务端（而非本地）拒绝了该模型 id：
   `model_not_in_accessible_catalog`（来源：`docs/ISSUES.md:136、146`；事件流为
   `thread.started / turn.started / turn.failed`，拒绝走的是**通知**不是 RPC 回包，`docs/ISSUES.md:142-149`）
3. **models_cache.json 的 `client_version` 与 `fetched_at`**——缓存版本和正在用的二进制对不上、
   或 `fetched_at` 很旧：`docs/ISSUES.md:159-161` 实测失败期为 binary 0.175 + 缓存 0.173。

## 2 根因链

```
models_cache.json 的 client_version(0.173) ≠ 二进制版本(0.175)
  → 客户端判定缓存不可复用，去掉远端刷新模型目录
  → 公司网络刷新超时，拿不到目录
  → "Defaulting to fallback metadata"（退回内置的旧元数据）
  → 该旧元数据里没有 sol，turn/start 发出去的模型 id 不被服务端目录接受
  → 400 model_not_in_accessible_catalog
```

对照实验（同一台公司机、同一份代码）：把 `profiles.codex.bin` 指向 0.175 可执行文件
（缓存 `client_version` 也是 0.175.0、`fetched_at` 新鲜、含 sol）后派发 → **completed 28.4s，
fallback 警告 0 次**。来源：`docs/ISSUES.md:159-160`（I-016 定案）。

因此此前两个结论作废：I-012/I-013 的"账号套餐没有 sol"、I-015 的"公司账号目录差异"，
真实原因是**缓存版本与二进制不一致 + 刷新超时**（`docs/ISSUES.md:157-163`）。

## 3 通用排查 checklist：先分清三种可能

| 假设 | 判定证据 | 反例/陷阱 |
|---|---|---|
| A. 客户端拿不到目录（最常见） | stderr/progress.log 有 `fallback metadata` 警告；`client_version` ≠ `bin --version` | 警告只在 app-server 子进程 stderr 里，主进程日志看不到 |
| B. 账号确实无权限 | 版本已对齐、`fetched_at` 新鲜、**无** fallback 警告，仍 400；同网络换一台账号目录含该模型的机器能过 | 家机/公司机对照才是有效证据（`docs/ISSUES.md:150-151`） |
| C. 安装渠道（pnpm/volta 多份二进制） | 与渠道**无关**：三份二进制 exec 全部接受 sol（`docs/ISSUES.md:128-134`） | 但多份二进制会造成 A——缓存版本只跟"实际启动的那份"比 |

两条不能当证据的证据：

- **exec 通过 ≠ 有权用**。exec 路径不校验模型目录，`-m gpt-6.2-sol` 三份二进制都返回 OK
  （`docs/ISSUES.md:129-134`），拿它证明"账号能用 sol"是错的。
- **`model/list` 列出模型 ≠ 有权用**。0.175 的 `model/list` 列出 sol（含 low…ultra 档），
  `turn/start` 照样 400（`docs/ISSUES.md:105`）——列表是目录可见性，400 才是访问裁决。

## 4 可复制的诊断命令

```bash
RUN=~/.pi/agent/codex-runs/<run-id>          # 换成实际 run 目录

# ① 本轮是否退回过 fallback 元数据（回执同款判定见 §5）
grep -ci "fallback metadata" "$RUN/progress.log" "$RUN/app-server.stderr.log"

# ② 缓存版本 / 新鲜度 / 是否含目标模型（不猜嵌套结构，整份 JSON 找子串）
python3 -c "import json,os;c=json.load(open(os.path.expanduser('~/.codex/models_cache.json')));\
print('client_version=',c.get('client_version'),'fetched_at=',c.get('fetched_at'));\
print('sol_in_cache=','gpt-6.2-sol' in json.dumps(c))"

# ③ 本次实际用的二进制版本（要和 ② 的 client_version 一致）
python3 -c "import json,os;print(json.load(open(os.path.expanduser(\
 '~/.pi/agent/agents.json')))['profiles']['codex'].get('bin','<未设置，走 resolveBin>'))"
<上面输出的bin路径> --version   # 未设置时先 which codex / ls ~/.codex/packages/*/*/bin

# ④ 回执上的两个字段：modelCatalog=ok|fallback（stderr 是否出现过 fallback 警告）、
#    modelFallback=去掉 model 重跑的退回原因
grep -o '"modelCatalog":"[^"]*"\|"modelFallback":"[^"]*"' "$RUN/events.jsonl" | tail
```

`modelCatalog` 的写入点：`extensions/multi-agent/run/orchestrator/sdk-attempt.ts:440`
（app-server 连接 `sawFallbackMetadata()` → "fallback"/"ok"，判据在
`extensions/multi-agent/bridge/app-server.ts:146`）；落回执在
`extensions/multi-agent/store/receipt.ts:179-180`，类型 `core/types.ts:277`。

## 5 三种修法与优先级

1. **对齐版本（首选，本仓库实测有效）**：让二进制与 `models_cache.json` 的 `client_version`
   同版本号。要么 `agents.json` 的 `profiles.codex.bin` 固定指向该版本
   （本机为 `~/.codex/packages/…/releases/0.175.0/bin/codex`），要么删掉 `bin` 让
   `resolveBin` 取版本最新的一份。实测 completed 28.4s（`docs/ISSUES.md:159-160`）。
2. **拷缓存并改 `client_version`（备选，本机未实测）**：从版本对齐、目录含目标模型的机器
   拷 `~/.codex/models_cache.json`，把其中 `client_version` 改成本机二进制版本号，
   绕过"缓存不可复用 → 刷新"这条路。风险：缓存内容与服务端实际目录脱节。
3. **配代理让刷新能成（治网络那一环）**：公司网下先设 `HTTPS_PROXY`（codex 走系统代理环境变量）
   再派发，使目录刷新成功、缓存自动写新。适合无法升级/降级二进制时。依据：根因链中
   "公司网超时"一环（`docs/ISSUES.md:161`）；具体代理地址按现场网络填，本仓库未留实测记录。

## 6 如何避免复发

- **固定 `profile.bin`**：`agents.json` 里 codex 的 `profiles.codex.bin` 指向与缓存版本一致的
  发布版（I-016 处置，`docs/ISSUES.md:164`）。
- **`resolveBin` 取版本最新**：多份安装时不再静默用旧的（代码
  `extensions/multi-agent/core/agents-config.ts:210-223`，决策记录 `docs/ISSUES.md:108`）。
  注意：升级二进制后旧缓存立刻"版本不一致"，首次派发要走一次目录刷新，网络差时就是本坑。
- **启动/派发前比版本（计划，未实现）**：派发前检查 `models_cache.client_version` 与所选 bin
  的 `--version` 是否一致，不一致提示"可能触发刷新超时"，结论写进回执
  （待办原文：`docs/ISSUES.md:166`）。
- **兜底已就位**：`turn.failed` 通知命中模型拒绝时，重开一轮"不带 model"的
  thread+turn，并把退回原因写进 `modelFallback`（提交 9fa5acb，`docs/ISSUES.md:142-154`
  记录了为什么兜底必须挂在通知消费处而不是 RPC catch）。

## 7 一句话总结

`400 model_not_in_accessible_catalog` 先查"缓存版本 == 二进制版本？stderr 里有没有
fallback metadata？"两个问题，都过了再谈账号权限；exec 和 model/list 都不能证明有权用。
