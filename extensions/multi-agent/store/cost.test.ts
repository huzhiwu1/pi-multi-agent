import assert from "node:assert/strict";
import { test } from "node:test";
import { createCostLedger } from "./cost.js";

test("cost vector preserves failed attempt usage, credits and provider token subsets; settlement is idempotent", () => {
	const costs = createCostLedger();
	const first = { usage: { input: 100, cached: 80, output: 20, reasoning: 5 }, credits: 1.5 };
	assert.equal(costs.settle("attempt-1", "run", first), true);
	first.usage.input = 999;
	assert.equal(costs.settle("attempt-1", "run", first), false);
	costs.settle("attempt-2", "run", { usage: { input: 200, cached: 150, output: 30, reasoning: 7 } });
	costs.settle("attempt-3", "other", { usage: { input: 1, cached: 0, output: 2, reasoning: 0 }, credits: 2 });
	assert.deepEqual(costs.total("run"), { tokens: { input: 300, cached: 230, output: 50, reasoning: 12 }, credits: 1.5, attempts: 2 });
	assert.equal(costs.total().credits, 3.5);
	assert.equal(costs.total().attempts, 3);
	const copy = costs.total();
	copy.tokens.input = 0;
	assert.equal(costs.total().tokens.input, 301);
});
