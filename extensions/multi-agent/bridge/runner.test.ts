import { createRunnerSettlement } from "../run/runner-settlement.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { skipResult } from "../ui/report.js";
import { isTransportFailure } from "./runner.js";
import type { Board, SpawnArgs, Status } from "../core/types.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner } from "./runner.js";
import { runStatus } from "./termination.js";

for (const status of ["stalled", "timeout", "failed", "completed", "aborted", "capped", "skipped"] as Status[]) {
	test(`isTransportFailure classifies ${status} without a final answer`, () => {
		assert.equal(isTransportFailure({ ...skipResult("run", ""), status }), ["stalled", "failed"].includes(status));
	});
}
test("timeout 不再判传输失败：到上游上限走「续跑同一 thread」，重新派发等于重做一遍工作", () => {
	assert.equal(isTransportFailure({ ...skipResult("run", ""), status: "timeout" }), false);
});
test("isTransportFailure retries transport errors even when a partial message exists", () => {
	for (const error of ["spawn ENOENT", "EPIPE", "fetch failed", "ECONNRESET", "超时", "中止"]) {
		assert.equal(isTransportFailure({ ...skipResult("run", error), status: "failed", lastMessage: "partial" }), true);
	}
	assert.equal(isTransportFailure({ ...skipResult("run", "test failed"), status: "failed", lastMessage: "explicit result" }), false);
});

function runnerFixture(t: { after: (cleanup: () => void) => void }, script: string, overrides: Partial<SpawnArgs> = {}) {
	const runDir = mkdtempSync(join(tmpdir(), "runner-contract-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const actions: { text: string; tools?: number }[] = [];
	const board: Board = {
		boardDraw() {},
		boardFlush() {},
		boardAdd() {},
		boardDone() {},
		boardAction(_id, text, tools) {
			actions.push({ text, tools });
		},
	};
	const args: SpawnArgs = {
		argv: ["-e", script],
		prompt: "",
		promptViaStdin: false,
		cwd: runDir,
		runDir,
		timeoutMs: 5000,
		label: "contract",
		sandboxLabel: "read",
		agent: "codex",
		binPath: process.execPath,
		...overrides,
	};
	return { args, actions, run: () => createRunner(board, undefined, undefined, createRunnerSettlement()).runCodex(args) };
}

test("runner preserves stdin, split JSONL, final unterminated line, usage and receipt field order", async (t) => {
	const fixture = runnerFixture(
		t,
		`
		let prompt = ''; process.stdin.on('data', chunk => prompt += chunk);
		process.stdin.on('end', () => {
			process.stdout.write('plain CLI progress\\n{\\"type\\":\\"item.completed\\",');
			setTimeout(() => {
				process.stdout.write('\\"item\\":' + JSON.stringify({type:'agent_message', text:prompt}) + '}\\n');
				process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,cached_input_tokens:4,output_tokens:3,reasoning_output_tokens:1}}));
			}, 20);
		});`,
		{ promptViaStdin: true, prompt: "stdin prompt\nwith two lines" },
	);
	const result = await fixture.run();
	assert.equal(result.status, "completed");
	assert.equal(result.lastMessage, fixture.args.prompt);
	assert.deepEqual(result.usage, { input: 12, cached: 4, output: 3, reasoning: 1 });
	assert.deepEqual(fixture.actions[0], { text: "stdin prompt with two lines", tools: 0 });
	let lines: string[] = [];
	// runCodex resolves after ending the append stream, before its filesystem writes finish.
	for (let poll = 0; poll < 100; poll++) {
		lines = readFileSync(join(result.runDir, "events.jsonl"), "utf8").trimEnd().split("\n");
		if (lines.length === 3) break;
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(lines[0], "plain CLI progress");
	assert.equal(lines.length, 3);
	assert.equal(JSON.parse(lines[2]).type, "turn.completed");
	const meta = JSON.parse(readFileSync(join(result.runDir, "meta.json"), "utf8"));
	for (const key of ["id", "name", "agent", "status", "durationMs", "usage", "tools"]) assert.ok(Object.hasOwn(meta, key));
	for (const key of [
		"id",
		"name",
		"status",
		"argv",
		"cwd",
		"durationMs",
		"usage",
		"commands",
		"agent",
		"tools",
		"exitCode",
		"truncated",
		"finishedAt",
	])
		assert.ok(Object.hasOwn(meta, key));
	assert.match(readFileSync(join(result.runDir, "progress.log"), "utf8"), /^\[\d\d:\d\d:\d\d\] stdin prompt with two lines\n/);
});

test("runner keeps Qoder progress before tool recount, first session, credits and error overwrite rules", async (t) => {
	const fixture = runnerFixture(
		t,
		`
		for (const event of [
			{type:'system',subtype:'init',session_id:'first-session'},
			{type:'assistant',session_id:'later-session',message:{content:[{type:'tool_use',name:'Read'},{type:'text',text:'working'}]}},
			{type:'user',message:{content:[{type:'tool_result',content:'done'}]}},
			{type:'result',is_error:true,result:'final error',total_credits:1.5,usage:{input_tokens:5,cache_read_input_tokens:2,output_tokens:3}}
		]) console.log(JSON.stringify(event));`,
		{ agent: "qoder" },
	);
	const result = await fixture.run();
	assert.equal(result.status, "completed");
	assert.equal(result.threadId, "first-session");
	assert.equal(result.error, "final error");
	assert.equal(result.lastMessage, "final error");
	assert.deepEqual(result.messages, ["working"]);
	assert.equal(result.credits, 1.5);
	assert.deepEqual(fixture.actions.slice(0, 3), [
		{ text: "working", tools: 0 },
		{ text: "$ Read", tools: 0 },
		{ text: "[tool 返回] done", tools: 1 },
	]);
});

for (const scenario of ["missing-turn", "failed", "timeout", "aborted", "capped"] as const) {
	test(`runner preserves ${scenario} termination and exit mapping`, async (t) => {
		const controller = new AbortController();
		const script =
			scenario === "missing-turn"
				? "process.exit(0)"
				: scenario === "failed"
					? "process.stderr.write('upstream detail'); process.exit(7)"
					: scenario === "capped"
						? "console.log(JSON.stringify({type:'item.started',item:{type:'command_execution'}})); setInterval(()=>{},1000)"
						: "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ready'}})); setInterval(()=>{},1000)";
		const fixture = runnerFixture(t, script, {
			timeoutMs: scenario === "timeout" ? 1000 : 5000,
			reportOnly: scenario === "capped",
			signal: controller.signal,
			onProgress: () => {
				if (scenario === "aborted") controller.abort();
			},
		});
		const result = await fixture.run();
		assert.equal(result.status, scenario === "missing-turn" ? "stalled" : scenario);
		assert.equal(result.exitCode, scenario === "missing-turn" ? 0 : scenario === "failed" ? 7 : null);
		if (scenario === "failed") assert.match(result.error!, /codex 退出码 7：upstream detail/);
		if (scenario === "timeout") assert.match(result.error!, /超时（>1s）后中止/);
	});
}

test("termination precedence stays aborted > capped > stalled > timeout > exit code", () => {
	for (let mask = 0; mask < 16; mask++) {
		const [aborted, capped, stalled, timedOut] = [1, 2, 4, 8].map((bit) => !!(mask & bit));
		const expected = aborted ? "aborted" : capped ? "capped" : stalled ? "stalled" : timedOut ? "timeout" : "completed";
		assert.equal(runStatus({ aborted, capped, stalled, timedOut, code: 0, turnDone: true, agent: "codex", stderrTail: "" }), expected);
	}
});
