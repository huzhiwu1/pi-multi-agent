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
