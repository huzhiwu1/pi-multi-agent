import assert from "node:assert/strict";
import test from "node:test";
import { buildReceipt } from "../store/receipt.js";
import type { RunResult } from "../core/types.js";
import { skipResult } from "./report.js";
import { createSteeringQueue } from "./session.js";
import { runSessionTurns, runTaskSession } from "./session-loop.js";

const run = { runId: "session", runDir: "/nonexistent/session", name: "session" };
const completed: RunResult = {
	...skipResult(run.name, ""),
	id: run.runId,
	runDir: run.runDir,
	status: "completed",
	threadId: "session-thread",
	exitCode: 0,
};
const makeQueue = (...messages: string[]) => {
	const queue = createSteeringQueue();
	for (const message of messages) queue.push(message);
	return queue;
};

test("session loop stops after one turn when the queue is empty", async () => {
	const result = await runSessionTurns({ run, queue: makeQueue(), attempt: async () => completed });
	assert.equal(result.turns, 1);
	assert.deepEqual(result.steering, []);
});

test("session loop delivers steering only on the next turn of the same thread", async () => {
	const result = await runTaskSession(["check edge cases"], {
		run,
		attempt: async ({ turn, prompt, resume }) => {
			if (turn === 1) assert.equal(prompt, undefined);
			else {
				assert.match(prompt ?? "", /check edge cases/);
				assert.equal(resume, completed.threadId);
			}
			return completed;
		},
	});
	assert.equal(result.turns, 2);
	assert.deepEqual(buildReceipt(run.runId, result)?.steering, [{ turn: 2, status: "applied" }]);
});

test("session loop caps turns at four and explains undelivered steering", async () => {
	const queue = makeQueue();
	const result = await runSessionTurns({
		run,
		queue,
		attempt: async ({ turn }) => {
			queue.push(`message from turn ${turn}`);
			return completed;
		},
	});
	assert.equal(result.turns, 4);
	assert.deepEqual(result.steering, [
		{ turn: 2, status: "applied" },
		{ turn: 3, status: "applied" },
		{ turn: 4, status: "applied" },
		{ turn: 4, status: "dropped", reason: "session reached the turn limit" },
	]);
});

test("session loop cancellation stops dispatch and produces a cancelled receipt", async () => {
	const controller = new AbortController();
	const result = await runTaskSession(["pending"], {
		run,
		signal: controller.signal,
		attempt: async () => {
			controller.abort("user cancellation");
			return completed;
		},
	});
	const receipt = buildReceipt(run.runId, result);
	assert.equal(result.turns, 1);
	assert.equal(receipt?.status, "cancelled");
	assert.equal(receipt.cancelReason, "user cancellation");
	assert.deepEqual(receipt.steering, [{ turn: 1, status: "dropped", reason: "session cancelled before delivery" }]);
});

test("session loop preserves a failed turn and drops pending steering", async () => {
	const result = await runTaskSession(["pending"], {
		run,
		attempt: async () => ({ ...completed, status: "failed", exitCode: 1, error: "runner failed" }),
	});
	assert.equal(result.turns, 1);
	assert.equal(result.status, "failed");
	assert.equal(result.error, "runner failed");
	assert.deepEqual(result.steering, [{ turn: 1, status: "dropped", reason: "session ended with status failed" }]);
});

test("session loop without steering preserves legacy result and receipt bytes", async () => {
	for (const steer of [undefined, []]) {
		const prepared = { ...run, resumeThread: "legacy-thread", forkFrom: "legacy-fork" };
		const attempt = async () => ({ ...completed, threadId: undefined });
		const legacy = await attempt();
		const result = await runTaskSession(steer, {
			run: prepared,
			attempt: (input) => {
				assert.deepEqual(input, { turn: 1, resume: prepared.resumeThread, forkFrom: prepared.forkFrom });
				return Promise.resolve(legacy);
			},
		});
		assert.equal(result, legacy);
		assert.equal(JSON.stringify(result), JSON.stringify(await attempt()));
		// `endedAt` 是 wall-clock（receipt.ts:254 用 new Date()），两次 buildReceipt 若跨毫秒就必然不等。
		// 这条用例要锁的是"不插话时结果与回执字段不变"，所以要剔掉这个天然不确定的字段，
		// 而不是让它在慢机器上随机红（CI 实测为此红过 4 次）。
		const stable = (value: unknown) => ({ ...(value as Record<string, unknown>), endedAt: "clock" });
		assert.deepEqual(
			stable(buildReceipt(run.runId, result)),
			stable(buildReceipt(run.runId, legacy)),
			"除时间戳外，回执字段必须逐项相同",
		);
	}
});
