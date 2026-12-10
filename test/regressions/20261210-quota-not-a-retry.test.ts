/**
 * 回归：额度用尽不该被折叠成「已自动重试 3 次后放弃」（ISSUES 2026-12-10）。
 *
 * 现场（job `mxh5r24v-7jn`）：回执只有 `failed · 4.3s · ↑0k ↓0 · 摘要：已自动重试 3 次后放弃`。
 * 真实原因躺在 events.jsonl 里：`You've hit your usage limit ... try again at 2:17 PM`。
 * 于是「0 token + 4 秒失败」与真实的代码问题在回执上长得一样，用户先怀疑 brief、怀疑环境，
 * 而实际只要换个 agent/账户。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyTransportRetryNotice } from "../../extensions/multi-agent/bridge/termination.js";
import { shouldRetryTransport } from "../../extensions/multi-agent/run/orchestrator/policies.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";

const failure = (over: Partial<RunResult> = {}): RunResult =>
	({
		id: "r",
		name: "chain-1",
		status: "failed",
		exitCode: 1,
		durationMs: 4300,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		runDir: "",
		truncated: false,
		error: "You've hit your usage limit. Upgrade to Pro or try again at 2:17 PM.",
		feedback: { transport: true, quotaExhausted: true },
		...over,
	}) as RunResult;

test("额度用尽：任何策略下都不重试", () => {
	for (const policy of [
		{ validationEnabled: false, retryTransport: true, schedulerEnabled: false },
		{ validationEnabled: true, retryTransport: true, schedulerEnabled: false },
		{ validationEnabled: false, retryTransport: true, schedulerEnabled: true },
	]) {
		assert.equal(shouldRetryTransport(failure(), undefined, policy), false, `不该重试：${JSON.stringify(policy)}`);
	}
});

test("放弃的说明要写明'额度用尽'并保留 provider 原文", () => {
	const result = applyTransportRetryNotice(failure(), 3);
	assert.match(String(result.error), /额度用尽/);
	assert.match(String(result.error), /换 agent\/账户/);
	assert.match(String(result.error), /usage limit/, "原文要留，否则用户还得去翻 events.jsonl");
	assert.doesNotMatch(String(result.error), /^已自动重试 3 次后放弃$/, "不能只剩一句无信息量的话");
});

test("传输类失败仍然走通用文案（带最后一次原因）", () => {
	const result = applyTransportRetryNotice(failure({ error: "connection reset", feedback: { transport: true } }), 2);
	assert.match(String(result.error), /已自动重试 2 次后放弃/);
	assert.match(String(result.error), /connection reset/);
});

/**
 * 第四次真机验证暴露的根因：`isTransportFailure` 里"lastMessage 为空就当传输失败"这条
 * 排在额度判断之前，而额度被拒时 agent 一个字都没回 → 整条链把它当抖动，重试三次。
 * 契约：额度失败无论长什么样（error 字段、空 lastMessage）都不是传输失败。
 */
test("额度失败不算传输失败（空 lastMessage 也不行）", async () => {
	const { isTransportFailure, quotaFailureMessage } = await import("../../extensions/multi-agent/bridge/termination.js");
	const emptyReply = failure({ lastMessage: "", error: "额度用尽（不是代码问题）", feedback: { quotaExhausted: true } });
	assert.equal(isTransportFailure(emptyReply), false, "空 lastMessage 不能盖过额度分类");
	const genericShape = failure({ lastMessage: "", error: undefined, feedback: { quotaExhausted: true } } as never);
	assert.equal(isTransportFailure(genericShape), false);
	// 反向：真正没回话的失败仍然算传输失败（否则断链就没人重试了）
	assert.equal(isTransportFailure(failure({ lastMessage: "", error: "spawn codex ENOENT", feedback: {} } as never)), true);
	assert.match(quotaFailureMessage(failure({ error: "usage limit ... try again at Dec 14th, 2026 12:06 AM." })), /换 agent\/账户/);
});
