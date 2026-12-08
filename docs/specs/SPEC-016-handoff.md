# SPEC-016 agent 之间的上下文传递（handoff）

状态：已采纳 · 实现期 M2.21 · 关联 ADR-024

## 问题

前端 agent 发现"后端 `/api/orders` 返回里 `total` 变成了字符串"，要把这件事告诉后端 agent。

三种做法：

| 做法 | 代价 | 风险 |
|---|---|---|
| 把前端 agent 的**完整输出/transcript** 转给后端 | token 爆炸（对方每轮重读） | 前端的错误假设会传染；责任不清 |
| 只给一句**摘要** | 便宜 | 丢了错误码/字段名/行号，后端得重查 |
| **主 agent 重写 + 指针 + 少量逐字证据** | 多一步 | 需要主 agent 真的读懂了 |

**我们选第三种。**

## 业界是怎么做的（概括，未逐条核对版本）

| 来源 | 做法 | 对我们的启示 |
|---|---|---|
| Anthropic 上下文工程（compaction / 结构化笔记 / 子 agent） | 子 agent 回**压缩摘要**；长任务靠笔记与压缩，而不是堆历史 | 结论要压缩，证据要留指针 |
| MCP 规范 | Resource 是"可读取的上下文"，客户端按需取，支持分页 | 大材料给"引用 + 取用方式"，不继发内容 |
| A2A 规范 | 任务产出物用 **Artifact** 承载，而不是把整段对话发给对方 | 跨 agent 传的是"产物 + 任务描述"，不是聊天记录 |
| LangGraph | 节点间传**共享状态/检查点**，不是互相抄聊天记录 | 事实放共享存储，消息只带 delta |
| AutoGen / CrewAI | 消息/任务上下文传递，实践中都要裁剪 | 没有现成的"全量传"是划算的 |

共同点：**没有一家把完整轨迹当上下文传给下一个 agent。**

## 设计：三层，按内容类型选

```
① 证据（大块原文）  → 存 artifact 文件，传指针（path + sha256 + 行区间）+ 三行摘要
② 结论（主 agent 判断）→ 结构化 handoff（claim / impact / repro / ask / doNot / confidence）
③ 逐字引用（少量）  → 只在"必须逐字对齐"时附 ≤10 行（错误码、字段名、堆栈首行）
```

**默认是 ②+①；只有必要时加 ③。**

| 内容 | 传法 |
|---|---|
| 字段名变了（1 行） | 写进 `handoff.claim` + 附原文 1 行 |
| 500 + 堆栈 | 日志存 artifact → 指针 + **首错行**（≤3 行） |
| 一大段 UI 交互 | 主 agent 重写成"用户路径 + 触发条件 + 期望" |
| 设计决策（为什么这么改） | 给 SPEC/ADR 链接，不贴全文 |
| 两个 agent 互相扯皮的历史 | **禁止转发 transcript**，只传当前差异点 |

## Handoff 契约

```ts
type Handoff = {
  id: string;                     // h-<runId>-<seq>
  from: "pi" | string;            // 主 agent 或上游 runId
  to: string;                     // profile 名 / agent 名
  kind: "bug" | "contract" | "decision" | "repro";
  claim: string;                  // 一句话结论（可被证据支撑）
  impact: string[];               // 影响面：哪些接口/页面/任务受影响
  evidence: {
    path: string;                 // 仓库内路径或 run 产物路径
    sha256?: string;
    lines?: [number, number];     // 只让对方读这一段
    summary: string;              // 三行以内，人写的
  }[];
  repro?: string[];               // 可执行复现步骤（命令优先）
  ask: string[];                  // 需要对方做什么（可执行、可验收）
  doNot: string[];                // 明确不要做什么（防越界）
  confidence: "verified" | "suspected";
};
```

`delegate.handoff` 接收除 `id`、`to` 外的字段。编排根据目标 run 和 profile 生成这两个字段，每个 run 的第一份交接编号为 1。并行任务和顺序步骤可以覆盖顶层的交接默认值。

有交接时，brief 用 `## 9 上游交接` 承载正文，省略原 context 和历史记忆正文。续会话继续使用第 8 节。省略 handoff 时保持现有 brief 的字节。

落盘：`codex-runs/<runId>/handoff/<id>.json`，回执带 `handoffId` 和 `confidence`。专门记录 `A → B` 关系的台账和自动回传流程仍属于后续工作。

## 六条规则

1. **claim 必须能追到 evidence 或 repro**——"我觉得后端有问题"不算
2. **`suspected` 不许写成事实**：回执与 handoff 都带 `confidence`
3. **摘要不替代证据**：任何"字段/错误码/行号"级的事实，必须附指针或逐字片段
4. **禁止全量转发**：单次 handoff 正文 ≤2k token；证据一律走指针
5. **`doNot` 必填**：跨端改动最容易踩到对方边界（例如"不要改响应结构，只改序列化"）
6. **回传同理**：B 的结论回到主 agent 后，主 agent 再用同样的 handoff 形态回传 A，**不贴 B 的报告全文**

## 例子：前端 → 后端

```jsonc
{
  "id": "h-run7-1", "from": "pi", "to": "qoder-be", "kind": "contract",
  "claim": "GET /api/orders 的 total 由 number 变成 string，前端金额计算报 NaN",
  "impact": ["订单列表页", "结算页", "导出 CSV"],
  "evidence": [
    { "path": "docs/changes/fe-orders/response-sample.json", "lines": [12, 18],
      "summary": "第 14 行 total 为 \"128.00\"（带引号）" }
  ],
  "repro": ["curl -s localhost:3000/api/orders | jq '.total'"],
  "ask": ["确认是否有意改成 string", "若无意，回退序列化并在 /api/orders 加契约测试"],
  "doNot": ["不要改响应字段名", "不要动分页参数"],
  "confidence": "verified"
}
```

后端 brief 的第 9 节展示交接正文。产物文件额外保存 `id` 和 `to`，用于回执索引与归因。

## 反模式

1. **转贴 transcript**：把 A 的完整输出塞给 B（token ×N，且 B 会被 A 的错误假设带偏）
2. **摘要当事实**：只写"后端接口有问题"→ B 无法定位，最后还得重查
3. **双份真相**：证据既贴进 brief 又存在 artifact，改一处另一处没改
4. **无 `doNot`**：跨端任务最常见的翻车是"顺手把对方的结构也改了"
5. **把 confidence 抹掉**：`suspected` 被当成 `verified` 传下去，最后没人知道哪一步开始错的

## 验收

```bash
node scripts/verify-by-name.mjs
# 用例：
#  - handoff 无 evidence 且无 repro → 校验拒绝（claim 不可追）
#  - 单次 handoff 正文 >2k token → 拒绝并提示改成指针
#  - evidence.path 不存在 → 派发前报错（brief lint 的一部分）
#  - 回传路径：B 的 receipt 摘要经主 agent 重写为 handoff，不含 B 的报告全文
```

## 未决

- 是否允许 A 直接向 B 的 run 发 **steering**（绕过主 agent）：倾向不允许，主 agent 保持仲裁权
- handoff 的 `evidence.lines` 是否要自动切片成片段（现在只给区间）
- 多跳（A→B→C）时 claim 的溯源链怎么展示（暂定只保留相邻两跳）