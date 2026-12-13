import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	AGENT_MAX_TURNS,
	budgetFile,
	DEFAULT_MAX_DELEGATIONS,
	getMaxDelegations,
	readAgentMaxTurns,
	resetMaxDelegations,
} from "./config.js";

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

test("派发预算在调用时读盘，缺失或格式错误时回落默认值", (context) => {
	const temporaryAgentDir = mkdtempSync(join(tmpdir(), "pi-multi-agent-budget-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	context.after(() => {
		resetMaxDelegations();
		rmSync(temporaryAgentDir, { recursive: true, force: true });
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
	});
	process.env.PI_AGENT_DIR = temporaryAgentDir;

	assert.equal(getMaxDelegations(), DEFAULT_MAX_DELEGATIONS);

	writeFileSync(budgetFile(), "{not-json", "utf8");
	assert.equal(getMaxDelegations(), DEFAULT_MAX_DELEGATIONS);

	writeFileSync(budgetFile(), JSON.stringify({ maxDelegations: 23 }), "utf8");
	assert.equal(getMaxDelegations(), 23);
});
