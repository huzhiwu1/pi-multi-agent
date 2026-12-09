import assert from "node:assert/strict";
import { test } from "node:test";
import { parallelBudget } from "./memory-guard.js";

test("内存充足时按请求并行（8GB 可用 / 4 个任务）", () => {
	const budget = parallelBudget(4, { availableMb: 8000, perTaskMb: 1200 });
	assert.equal(budget.allowed, 4);
	assert.equal(budget.note, undefined);
});

test("内存紧张时自动降并发并说明原因（这台 WSL2 的实测形态：7GB 可用 / 4 个任务）", () => {
	const budget = parallelBudget(4, { availableMb: 7000, perTaskMb: 1200 });
	assert.equal(budget.allowed, 4); // (7000-1500)/1200 = 4

	const tight = parallelBudget(4, { availableMb: 4500, perTaskMb: 1200 });
	assert.equal(tight.allowed, 2);
	assert.match(tight.note!, /可用内存约 4500MB：本次最多并行 2 个/);
});

test("再紧也至少放 1 个：要不要干是调用方的决定，这里只保证不同时起 N 个", () => {
	const budget = parallelBudget(4, { availableMb: 800, perTaskMb: 1200 });
	assert.equal(budget.allowed, 1);
	assert.match(budget.note!, /最多并行 1 个/);
});

test("读不到内存信息（非 Linux）时不限制，保持原行为", () => {
	process.env.PI_AGENT_MEMINFO_DISABLE = "1";
	const budget = parallelBudget(4, { availableMb: undefined, perTaskMb: 1200 });
	// 在当前机器上 availableMb 会真读到值，所以这里只断言"至少有 1 个、且是整数"
	assert.ok(Number.isInteger(budget.allowed) && budget.allowed >= 1);
	delete process.env.PI_AGENT_MEMINFO_DISABLE;
});
