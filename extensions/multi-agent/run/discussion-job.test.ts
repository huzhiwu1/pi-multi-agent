import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import type { DiscussionRun } from "./discussion.js";
import { runDiscussion } from "./discussion.js";
import { startDetachedDiscussion } from "./discussion-job.js";

/** 后台契约：调用方拿到 runId 时讨论 Promise 必须仍未结算，完成后才登记结果并唤醒。 */
test("后台讨论立即返回 runId，完成后写作业结果并主动唤醒", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "discussion-job-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const state = createExtensionState(undefined, { runsDir: root, questions: false });
	const finishedRun = await runDiscussion({
		runsDir: root,
		runId: "known-run",
		agenda: { problem: "是否后台执行", options: ["后台", "前台"], criteria: ["不阻塞"], mustAnswer: ["为什么"] },
		participants: [
			{ profile: "one", model: "model-one", lens: "implementer" },
			{ profile: "two", model: "model-two", lens: "reviewer" },
		],
		evidence: [{ id: "e1", ref: "ui/discuss-decide.ts:1" }],
		dispatch: async (request) => ({
			agentId: request.participant.profile,
			round: request.round,
			claim: "后台",
			evidence: ["e1"],
			risks: [],
			verdict: "agree",
			confidence: 0.9,
			answered: [{ qid: "q1", answer: "主 agent 可以继续工作" }],
		}),
	});
	let resolveDiscussion!: (run: DiscussionRun) => void;
	const pending = new Promise<DiscussionRun>((resolve) => {
		resolveDiscussion = resolve;
	});
	const messages: { text: string; triggerTurn?: boolean }[] = [];
	const pi = {
		sendMessage: (message: { content: { text: string }[] }, options: { triggerTurn?: boolean }) => {
			messages.push({ text: message.content[0].text, triggerTurn: options.triggerTurn });
		},
		appendEntry: () => undefined,
	};
	const started = startDetachedDiscussion({
		pi: pi as never,
		state,
		runId: "known-run",
		label: "测试后台讨论",
		cwd: root,
		execute: () => pending,
		render: () => "讨论纪要已就绪",
		snapshotsDir: join(root, "job-snapshots"),
	});
	assert.deepEqual(started, { jobId: "discuss-known-run", runId: "known-run" });
	assert.equal(state.jobs.get(started.jobId)?.status, "running");
	assert.equal(messages.length, 0, "未完成的讨论不能提前唤醒");

	resolveDiscussion(finishedRun);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(state.jobs.get(started.jobId)?.status, "done");
	assert.equal(state.jobs.get(started.jobId)?.results[0]?.id, "known-run");
	assert.equal(messages.length, 1);
	assert.equal(messages[0].triggerTurn, true);
	assert.match(messages[0].text, /讨论纪要已就绪/);
});
