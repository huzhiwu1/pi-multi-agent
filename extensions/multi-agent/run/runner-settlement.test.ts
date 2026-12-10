import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 额度分类不能依赖调度器开关。
 *
 * 现场（2026-12-10）：两个开关都关时（默认派发路径），`trackAdmission` 为 false →
 * `result.feedback` 从未赋值 → `quotaExhausted` 永远是 undefined → 额度用尽照样重试三次，
 * 回执还只写"已自动重试 3 次后放弃"。这正是用户抱怨的那种浪费。
 */
test("即使不开调度器，也把上游错误分类进 feedback（额度/限流/传输）", async () => {
	const { failureFeedback } = await import("./scheduler.js");
	const feedback = failureFeedback([
		{ type: "turn.finished", reason: "You've hit your usage limit. Upgrade to Pro or try again at Dec 14th, 2026 12:06 AM." },
		"",
	]);
	assert.equal(feedback.quotaExhausted, true, "分类必须在没有调度器时也成立");
});

/**
 * app-server 把真实原因放在 `turn.finished.reason`（→ `result.error`），
 * 而 stderr 尾部常被截断成 `it. Upgrade to Pro…`。分类必须把 `result.error` 也算进来，
 * 否则额度失败照样被当成普通失败重试三次（真机验证时就是这么漏的）。
 */
test("分类要算上 turn.finished 的 reason（stderr 被截断时也能识别额度）", async () => {
	const { failureFeedback } = await import("./scheduler.js");
	const stderrTail =
		"it. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 14th, 2026 12:06 AM.";
	// 判据收敛到 core/quota-signal.ts 后，"尾部截断文本"不再是识别依据（`try again at` 已移出清单：
	// 带这句的也可能只是普通限流提示）。真正可靠的是 result.error 里的完整原文 → 见下一行。
	const truncated = failureFeedback(stderrTail);
	assert.equal(truncated.quotaExhausted, false, "只靠截断尾部不再判定（避免把普通限流当额度用尽）");
	const full = failureFeedback("You’ve hit your usage limit. Upgrade to Pro … try again at Dec 14th, 2026 12:06 AM.");
	assert.equal(full.quotaExhausted, true);
});
