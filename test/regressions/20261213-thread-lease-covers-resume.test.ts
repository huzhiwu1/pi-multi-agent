/**
 * 回归（I-078 P1/P2）：**单次 resume 也要取会话租约**，拿不到要有界排队，释放要晚于会话关闭。
 *
 * 现场：租约原来只在 `maxTurns > 1` 时取（`run/session-loop.ts`），于是单次 resume / 续跑 /
 * 答案恢复完全没有保护——qoder 在同进程内会硬撞 `SESSION_ALREADY_OPEN`（整轮报废），
 * codex 跨进程则被我们自己的兜底抢走 writer。独立评审还指出第二处：租约释放早于会话关闭，
 * 属于"锁早放"，下一个 resume 拿到租约仍可能撞上仍在打开的会话槽。
 *
 * 用例锁三件事：① 单次 resume 期间租约在；② 别人持有时排队（progress.log 有痕）后失败，
 * 且**一次 attempt 都不许发起**；③ 释放发生在会话关闭之后。反向断言：不同 thread 互不影响。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireThreadLease, releaseThreadLease, threadLeaseHolder } from "../../extensions/multi-agent/run/thread-lease.js";
import { runSessionTurns } from "../../extensions/multi-agent/run/session-loop.js";
import { createSteeringQueue } from "../../extensions/multi-agent/run/session.js";
import { skipResult } from "../../extensions/multi-agent/run/report.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";

const thread = (suffix: string) => `11111111-1111-4111-8111-0000000000${suffix}`;

function runDirFor(name: string, context: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), `lease-${name}-`));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function resultWith(runDir: string, id: string, threadId: string | undefined): RunResult {
	return {
		...skipResult(id, ""),
		id,
		runDir,
		status: "completed",
		threadId,
		lastMessage: "done",
		exitCode: 0,
		durationMs: 1,
	} as RunResult;
}

function attemptArgs(runId: string, runDir: string, resumeThread: string) {
	return {
		queue: createSteeringQueue(),
		// 单轮派发：maxTurns 不传 = 旧代码里"不取租约"的那一支
		run: { name: runId, runId, runDir, resumeThread },
	};
}

test("单次 resume（maxTurns 不传）也必须持有租约，并在会话关闭后才释放", async (t) => {
	const runDir = runDirFor("single", t);
	const target = thread("01");
	let leaseDuringAttempt: unknown;
	let leaseDuringClose: unknown;
	const outcome = await runSessionTurns({
		...attemptArgs("run-single", runDir, target),
		liveSessions: {
			open: () => ({
				settle: async () => {},
				confirmDelivery: () => {},
				close: () => {
					// ③ 关闭时租约必须还在：先放租约再关会话就是"锁早放"
					leaseDuringClose = threadLeaseHolder(target);
				},
			}),
			notify: () => {},
		} as never,
		attempt: async () => {
			leaseDuringAttempt = threadLeaseHolder(target);
			return resultWith(runDir, "run-single", target);
		},
	});
	assert.equal(outcome.status, "completed");
	assert.ok(leaseDuringAttempt, "① attempt 期间必须持有租约（旧代码在这里是空的）");
	assert.ok(leaseDuringClose, "③ 租约必须晚于会话关闭释放");
	assert.equal(threadLeaseHolder(target), undefined, "收工后必须释放，否则下一条 resume 会被自己挡住");
});

test("别人持有：有界排队后在 progress.log 留痕并失败，一次 attempt 都不许发起（②）", async (t) => {
	const runDir = runDirFor("queued", t);
	const target = thread("02");
	const previous = process.env.PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS;
	process.env.PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS = "150";
	t.after(() => {
		if (previous === undefined) delete process.env.PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS;
		else process.env.PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS = previous;
	});
	const held = acquireThreadLease({ threadId: target, attemptId: "other-run@1" });
	assert.ok(held, "夹具：先由另一个 run 持有");
	try {
		let attempts = 0;
		const outcome = await runSessionTurns({
			...attemptArgs("run-queued", runDir, target),
			attempt: async () => {
				attempts += 1;
				return resultWith(runDir, "run-queued", target);
			},
		});
		assert.equal(attempts, 0, "拿不到租约就不许发起 attempt（否则就是 P1 的硬撞）");
		assert.equal(outcome.status, "failed");
		assert.match(outcome.error ?? "", /仍被另一个活跃 run 持有/);
		const progress = existsSync(join(runDir, "progress.log")) ? readFileSync(join(runDir, "progress.log"), "utf8") : "";
		assert.match(progress, /被另一个活跃 run 持有，排队等待/, "排队要留痕，事后能回答「为什么等了/为什么换了会话」");
	} finally {
		releaseThreadLease(target, "other-run@1");
	}
});

test("反向断言：不同 thread 各持各的租约，不许互相排队", async (t) => {
	const runDir = runDirFor("independent", t);
	const mine = thread("03");
	const theirs = thread("04");
	const held = acquireThreadLease({ threadId: theirs, attemptId: "other-run@1" });
	assert.ok(held);
	try {
		const outcome = await runSessionTurns({
			...attemptArgs("run-independent", runDir, mine),
			attempt: async () => resultWith(runDir, "run-independent", mine),
		});
		assert.equal(outcome.status, "completed", "别人占的是另一条会话，我却因为排队失败 = 误伤");
	} finally {
		releaseThreadLease(theirs, "other-run@1");
	}
});
