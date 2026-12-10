import assert from "node:assert/strict";
import { test } from "node:test";
import { isQuotaExhaustedText } from "./quota-signal.js";

/**
 * 判据必须"有出处"，不能是想到哪写到哪的措辞表：
 * - 主清单照抄上游 Pi 的终止性限流表（packages/ai/src/utils/retry.ts:8-27）；
 * - 补充项只放**实测到的**具体原文（codex / qoder），并在注释里写明来源。
 * 反向断言同样重要：普通失败被误判成额度，会把正常任务关进冷却。
 */
test("识别上游登记的终止性限流 + 两家实测措辞", () => {
	for (const text of [
		"insufficient_quota: you exceeded your current quota",
		"quota exceeded: used 40000/40000",
		"Monthly usage limit reached",
		"GoUsageLimitError",
		"subscription_sharing_usage_limit_exceeded",
		"You’ve hit your usage limit. Upgrade to Pro … try again at Dec 14th, 2026 12:06 AM.",
		"Weekly quota included", // qoder 二进制内的字符串
	])
		assert.equal(isQuotaExhaustedText(text), true, `应识别：${text}`);
});

test("普通失败、限流（可重试）与空文本不算额度用尽", () => {
	for (const text of [
		undefined,
		"",
		"rate limit: too many requests", // 可重试的 429，不该进冷却
		"tests failed: 3 assertions",
		"spawn codex ENOENT",
		"connection reset",
	])
		assert.equal(isQuotaExhaustedText(text), false, `不该识别：${text}`);
});
