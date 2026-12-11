import assert from "node:assert/strict";
import { test } from "node:test";
import { createLifecycleBus } from "./lifecycle-bus.js";

/**
 * 事件总线是"质控/可见性订阅"的地基。三条必须锁住：
 * ① 按 type 精确路由；② 订阅者抛错不影响发布者（否则门禁一坏，派发全挂）；③ 能取消订阅。
 */
test("按 type 路由：只收到订阅的类型", () => {
	const bus = createLifecycleBus();
	const completed: string[] = [];
	bus.subscribe(["TaskCompleted"], (e) => completed.push(e.runId));
	bus.emit({ type: "TaskCompleted", runId: "r1", summary: "ok", changedFiles: [] });
	bus.emit({ type: "TaskFailed", runId: "r2", error: "boom" });
	assert.deepEqual(completed, ["r1"]);
});

test("订阅者抛错不影响发布者，也不影响其他订阅者", () => {
	const bus = createLifecycleBus();
	let called = 0;
	bus.subscribe(["TaskStarted"], () => {
		throw new Error("quality hook blew up");
	});
	bus.subscribe(["TaskStarted"], () => {
		called++;
	});
	assert.doesNotThrow(() => bus.emit({ type: "TaskStarted", runId: "r1", taskId: "t1" }));
	assert.equal(called, 1, "另一个订阅者仍要被调用");
});

test("取消订阅后不再收到事件；size 反映订阅数", () => {
	const bus = createLifecycleBus();
	let hits = 0;
	const off = bus.subscribe(["TaskFailed"], () => hits++);
	assert.equal(bus.size, 1);
	bus.emit({ type: "TaskFailed", runId: "r1", error: "x" });
	off();
	assert.equal(bus.size, 0);
	bus.emit({ type: "TaskFailed", runId: "r1", error: "x" });
	assert.equal(hits, 1);
});
