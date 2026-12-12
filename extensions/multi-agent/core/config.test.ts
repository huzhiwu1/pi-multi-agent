import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_MAX_TURNS, readAgentMaxTurns } from "./config.js";

test("PI_AGENT_MAX_TURNS 默认 1，运行期读取并拒绝零次或非法预算", (context) => {
	const previous = process.env.PI_AGENT_MAX_TURNS;
	context.after(() => {
		if (previous === undefined) delete process.env.PI_AGENT_MAX_TURNS;
		else process.env.PI_AGENT_MAX_TURNS = previous;
	});
	assert.equal(AGENT_MAX_TURNS, readAgentMaxTurns());
	for (const [configured, expected] of [
		[undefined, 1],
		["0", 1],
		["-2", 1],
		["invalid", 1],
		["2.9", 2],
		["4", 4],
	] as const) {
		if (configured === undefined) delete process.env.PI_AGENT_MAX_TURNS;
		else process.env.PI_AGENT_MAX_TURNS = configured;
		assert.equal(readAgentMaxTurns(), expected);
	}
});
