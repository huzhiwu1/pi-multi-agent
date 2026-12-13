import assert from "node:assert/strict";
import { test } from "node:test";

/**
 * 报告返工对两家都生效（I-003 / GLM-5.4 不守 schema v2）。
 *
 * 之所以敢放开给 qoder：repair 那一轮是 `reportOnly`（检测到任何工具调用立即中断），
 * 只读属性由**同一条代码路径**保证，已有 codex 侧的用例覆盖（"format repair has zero tool permission"、
 * "rejects non-command tools as well"）。这里只锁"谁有资格返工"这件事。
 */
test("报告返工：codex 与 qoder 都允许，其它 agent 不允许", async () => {
	const { shouldRepairReport } = await import("./policies.js");
	const base = {
		status: "completed",
		validation: { ok: false, repairable: true, errors: [] },
		lastMessage: "not-json",
	} as never;
	const policy = { retryTransport: true, schedulerEnabled: false };
	assert.equal(shouldRepairReport(base, "codex", undefined, policy), true);
	assert.equal(shouldRepairReport(base, "qoder", undefined, policy), true, "qoder 之前被这个条件排除，只能整轮重派");
	assert.equal(shouldRepairReport(base, "unknown", undefined, policy), false);
	// 反向：不可返工/被中止时谁都不返工
	const notRepairable = {
		status: "completed",
		validation: { ok: false, repairable: false, errors: [] },
		lastMessage: "not-json",
	} as never;
	assert.equal(shouldRepairReport(notRepairable, "qoder", undefined, policy), false, "不可返工的失败不该再烧一轮");
});

test("already open 属于可恢复的传输问题（否则整轮直接报废）", async () => {
	const { isTransportFailure } = await import("../../bridge/termination.js");
	const stale = {
		id: "r1",
		name: "x",
		agent: "qoder",
		status: "failed" as const,
		error: "session 1234 is already open (state=open)",
		lastMessage: "",
		commands: [],
		messages: [],
		usage: { input: 0, output: 0, cached: 0, reasoning: 0 },
	} as never;
	// 判据：必须被当作可重试的传输问题（实测 2026-12-13 连续 6 个长任务死在 already open，
	// 由于原文不在传输失败的正则里，一次就整轮报废）。
	assert.equal(isTransportFailure(stale), true);
	// 反向：额度用尽不能被当成可重试（重试只是把同一句话再说三遍）。
	// 用真实原文（quota-signal.ts 里登记的上游措辞），不要自创字符串。
	const quota = { ...(stale as object), error: "You've hit your usage limit. Try again at 2026-12-14 08:00." } as never;
	assert.equal(isTransportFailure(quota), false);
});
