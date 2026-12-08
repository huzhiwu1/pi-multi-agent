import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlanFirst } from "./chain-plan.js";

test("planFirst 在 chain 前面插只读计划步，并给实现步补 {previous}", () => {
	const steps = withPlanFirst([{ task: "给侧栏恢复加分段计时" }], { name: "sidebar-speed", planFirst: true });
	assert.equal(steps.length, 2);
	assert.equal(steps[0].name, "sidebar-speed-plan");
	assert.equal(steps[0].planOnly, true);
	assert.match(steps[0].task, /先只出计划，不改任何文件/);
	assert.match(steps[0].task, /给侧栏恢复加分段计时/);
	// 实现步必须自动拿到计划，否则计划白做
	assert.match(steps[1].task, /\{previous\}/);
	assert.doesNotMatch(steps[1].task, /先只出计划/);
});

test("已手写 {previous} 时不重复追加", () => {
	const steps = withPlanFirst([{ task: "按计划实现：{previous}" }], { planFirst: true });
	assert.equal(steps.length, 2);
	assert.equal(steps[1].task, "按计划实现：{previous}");
});

test("多步 chain 保留后续步骤原样", () => {
	const steps = withPlanFirst(
		[{ task: "实现 A" }, { name: "second", task: "实现 B" }],
		{ name: "job", planFirst: true },
	);
	assert.equal(steps.length, 3);
	assert.equal(steps[0].name, "job-plan");
	assert.deepEqual(steps[2], { name: "second", task: "实现 B" });
});

test("未开 planFirst 或没有步骤时原样返回", () => {
	const steps = [{ task: "实现 A" }];
	assert.deepEqual(withPlanFirst(steps, { planFirst: false }), steps);
	assert.deepEqual(withPlanFirst([], { planFirst: true }), []);
});
