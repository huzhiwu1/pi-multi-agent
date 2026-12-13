/**
 * 回归：提交完报告之后的 780s 上游上限，不能把整轮判废。
 *
 * 现场（2026-12-13，run mxlfvt60-board-awaiting）：agent 用 MCP 交了完整报告
 * （事件里就是 "报告已接收，本轮结束。"），随后 daemon 侧会话撞上 QODER 的 780s 上限，
 * 于是 result.status 落成 timeout、整轮记 failed，产物齐全却只能人工重派。
 *
 * 契约：**报告已提交 = 交付完成**。上游上限打的是残留会话，不是 agent 的工作。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReceipt } from "../../extensions/multi-agent/store/receipt.js";
import { continueAfterCeiling } from "../../extensions/multi-agent/run/orchestrator/continuation.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";

const timedOut = (): RunResult =>
	({
		id: "r1",
		name: "board-awaiting",
		agent: "qoder",
		status: "timeout",
		error: "SDK attempt hit upstream ceiling 780s",
		threadId: "thread-1",
		commands: [],
		messages: [],
		usage: { input: 0, output: 0, cached: 0, reasoning: 0 },
	}) as unknown as RunResult;

test("已交报告 + 上游上限 → 判完成，不再续跑也不判废", async () => {
	const outcome = await continueAfterCeiling(timedOut(), {
		runDir: "/tmp/does-not-exist", // submittedReport 由 stub 提供，这里不读盘
		submittedReport: () => true,
		setPrompt: () => {},
		continueAttempt: async () => assert.fail("报告已交，不该再续跑"),
	});
	assert.equal(outcome.result.status, "completed");
	assert.equal(outcome.result.error, undefined);
	assert.equal(outcome.continuations, 0, "没续跑");
	// 契约变更（C2 / meta 退役）：终态不再回写 run 目录，结论只在结果上——它随后进回执。
	// 旧断言查的是"磁盘 meta 跟着改"，而 meta.json 已没有写者，那条断言保证的东西
	// 现在由回执承担（见 20261213-meta-retire-c2.test.ts）。
	assert.equal(buildReceipt(outcome.result.id, outcome.result)?.status, "done", "结果必须能被回执如实写成 done");
});

test("反向：没交报告 + 有 thread → 仍然续跑（这条不能被上面的宽容吃掉）", async () => {
	let continued = 0;
	const outcome = await continueAfterCeiling(timedOut(), {
		runDir: "/tmp/does-not-exist",
		submittedReport: () => false,
		maxContinuations: 1,
		setPrompt: () => {},
		continueAttempt: async () => {
			continued += 1;
			const next = timedOut();
			next.commands = [{ command: "x", ok: true } as never];
			return next;
		},
	});
	assert.equal(continued, 1, "没交报告就必须续跑");
	assert.equal(outcome.continuations, 1);
});
