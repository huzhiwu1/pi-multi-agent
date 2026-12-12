/**
 * 卡死判据的用例：**只要还在出事件就不该被打断**，只有真空闲/上游上限才收工。
 * 每条都是"判错就会出真事故"的方向：判太松 = 白等一整夜；判太紧 = 大任务被冤杀重来。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAttemptWatch } from "./attempt-watch.js";

test("一直在出事件：即使跑过上上限的时间，也不因空闲判定收工", async () => {
	let activity = Date.now();
	const reasons: string[] = [];
	const watch = createAttemptWatch({
		// 只设空闲判据、不设上游上限：模拟"上游不限时长"的传输
		ceilingMs: 0,
		idleMs: 1_000,
		activity: () => activity,
		startedAt: Date.now() - 60_000,
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: (reason) => reasons.push(reason),
	});
	try {
		// 持续"干活" 2.5s（远超 1s 空闲阈值）：只要活动在刷新就不该收工
		for (let index = 0; index < 5; index += 1) {
			await new Promise((resolve) => setTimeout(resolve, 500));
			activity = Date.now();
		}
		assert.deepEqual(reasons, [], "有活动就不许判卡死");
	} finally {
		watch.dispose();
	}
});

test("真空闲：超过阈值才收工，reason 能区分『卡死』", async () => {
	let activity = Date.now();
	const reasons: string[] = [];
	const watch = createAttemptWatch({
		ceilingMs: 0,
		idleMs: 200,
		activity: () => activity,
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: (reason) => reasons.push(reason),
	});
	try {
		await assert.rejects(watch.promise, /stalled: no events for \d+s/);
		assert.equal(reasons.length, 1);
	} finally {
		watch.dispose();
	}
});

test("上游上限：到点收工，reason 与『卡死』可区分", async () => {
	const reasons: string[] = [];
	const watch = createAttemptWatch({
		ceilingMs: 200,
		idleMs: 0,
		activity: () => Date.now(),
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: (reason) => reasons.push(reason),
	});
	try {
		await assert.rejects(watch.promise, /upstream ceiling/);
		assert.match(reasons[0], /upstream ceiling/, "两种收工原因必须能区分，否则回执说不清为什么被切");
	} finally {
		watch.dispose();
	}
});

test("两个判据都关：永不 settle（不许假装在场）", async () => {
	const watch = createAttemptWatch({
		ceilingMs: 0,
		idleMs: 0,
		activity: () => Date.now(),
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: () => assert.fail("不该收工"),
	});
	watch.dispose();
	await new Promise((resolve) => setTimeout(resolve, 50));
});
