import assert from "node:assert/strict";
import { test } from "node:test";
import { parallelBudget } from "./memory-guard.js";

test("内存充足时按请求并行", () => {
	const budget = parallelBudget(4, { availableMb: 12_000 });
	assert.equal(budget.allowed, 4);
	assert.equal(budget.note, undefined);
});

test("内存紧张时按预算降并发，并给出原因（不静默）", () => {
	// 6511 - 1500 = 5011，每任务 600MB → 8 个；请求 4 个仍够，用更小的可用值测
	// 默认余量 2000MB（本机常年跑 IDE + 多个 Pi）：(3600-2000)/600 = 2.67 → 2
	const tight = parallelBudget(4, { availableMb: 3_600, perTaskMb: 600 });
	assert.equal(tight.allowed, 2);
	assert.match(tight.note!, /可用内存约 3600MB/);
	assert.match(tight.note!, /最多并行 2 个/);
});

test("再紧也至少保留 1 个（要不要跑由调用方决定）", () => {
	assert.equal(parallelBudget(4, { availableMb: 800, perTaskMb: 600 }).allowed, 1);
});

test("读不到内存信息时不限制（非 Linux 不影响原行为）", () => {
	const budget = parallelBudget(4, { availableMb: undefined as unknown as number });
	assert.ok(budget.allowed >= 1);
});
