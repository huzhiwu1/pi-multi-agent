/**
 * "额度用尽"的判定依据：优先**结构化数据**，其次**上游登记的终止性错误清单**，不靠自创措辞。
 *
 * 三层来源（按可信度）：
 * 1. codex app-server 的 `account/rateLimits/read`（`/status` 显示的就是它）——看某个窗口 usedPercent=100
 *    或 credits 已用尽，见 `bridge/quota-probe.ts` 的 `isExhausted`。派发前就能判定，不必先撞墙。
 * 2. 上游 Pi 自己登记的"终止性限流"清单：`~/workspace/pi/packages/ai/src/utils/retry.ts:8-27`
 *    （`GoUsageLimitError` / `FreeUsageLimitError` / `insufficient_quota` / `quota exceeded` /
 *    `billing` / `subscription_sharing_usage_limit_exceeded` …）。这份清单是"代码里有明确定义"的那份，
 *    我们照抄而不是另编。
 * 3. codex 实测原文 `You've hit your usage limit … try again at <时间>`、qoder 的 `quota exceeded: used …`。
 *    这两条是**观测到的**具体措辞，用来补清单覆盖不到的账号类型；注释里写明来源，便于以后核对。
 */
const TERMINAL_QUOTA_PATTERNS: RegExp[] = [
	// 1) 上游 Pi 的终止性清单（照抄，见文件头引用）
	/GoUsageLimitError/,
	/FreeUsageLimitError/,
	/Monthly usage limit reached/i,
	/available balance/i,
	/insufficient_quota/i,
	/out of budget/i,
	/quota exceeded/i,
	/subscription_sharing_usage_limit_exceeded/i,
	/\bbilling\b/i,
	// 2) 观测到的具体措辞（codex 2026-12 实测 / qoder 二进制内字符串）
	/You['’]ve hit your usage limit/i,
	/weekly quota/i,
	/resource package/i,
];

/** 文本是否表示"额度用尽（重试无意义）"。 */
export function isQuotaExhaustedText(text: string | undefined): boolean {
	if (!text) return false;
	return TERMINAL_QUOTA_PATTERNS.some((pattern) => pattern.test(text));
}

/** 供文档/排障输出：这套判据从哪来。 */
export const QUOTA_SIGNAL_SOURCES = [
	"codex app-server: account/rateLimits/read（与交互式 /status 同源，结构化）",
	"Pi 上游终止性限流清单: packages/ai/src/utils/retry.ts:8-27",
	"实测措辞: codex `You've hit your usage limit` / qoder `quota exceeded: used …`",
] as const;
