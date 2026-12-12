/**
 * 单次 attempt 只守上游上限；无活动判据已上提到 continuation.ts，
 * 这里的反向用例锁住"未到上限不误杀"，跨 attempt 空闲由 continuation-gates.test.ts 覆盖。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAttemptWatch } from "./attempt-watch.js";

test("未到上游上限：不收工", async () => {
	const reasons: string[] = [];
	const watch = createAttemptWatch({
		ceilingMs: 200,
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: (reason) => reasons.push(reason),
	});
	try {
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.deepEqual(reasons, [], "未到上限不许误判");
	} finally {
		watch.dispose();
	}
});

test("上游上限：到点收工并写明原因", async () => {
	const reasons: string[] = [];
	const watch = createAttemptWatch({
		ceilingMs: 200,
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: (reason) => reasons.push(reason),
	});
	try {
		await assert.rejects(watch.promise, /upstream ceiling/);
		assert.match(reasons[0], /upstream ceiling/, "收尾原因必须写明是上游上限");
	} finally {
		watch.dispose();
	}
});

test("上游上限关闭：永不 settle（不许假装在场）", async () => {
	const watch = createAttemptWatch({
		ceilingMs: 0,
		startedAt: Date.now(),
		label: "sdk-qoder",
		intervalMs: 20,
		onExpire: () => assert.fail("不该收工"),
	});
	watch.dispose();
	await new Promise((resolve) => setTimeout(resolve, 50));
});
