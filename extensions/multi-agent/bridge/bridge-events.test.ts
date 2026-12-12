import { createRunnerSettlement } from "../run/runner-settlement.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeEvents } from "./bridge-events.js";
import { createCostLedger } from "../store/cost.js";
import { createScheduler } from "../run/scheduler.js";
import { createExtensionState } from "../app/state.js";
import { createRunner } from "./runner.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { skipResult } from "../ui/report.js";
import type { BridgeEvent } from "./bridge-events.js";
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("attempt IDs, start/end, usage, atomic receipt and duplicate finish settlement", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-events-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const costs = createCostLedger(),
		events = createBridgeEvents(costs);
	const received: BridgeEvent[] = [];
	const unsubscribe = events.subscribe((event) => {
		received.push(event);
	});
	const first = events.start({ runId: "run", runDir: dir, batchId: "batch", agent: "codex", label: "task" });
	first.progress("one");
	first.progress("two");
	const failed = {
		...skipResult("task", "transport"),
		status: "failed" as const,
		usage: { input: 30, cached: 10, output: 5, reasoning: 2 },
		credits: 1,
	};
	assert.equal(first.end(failed), true);
	assert.equal(first.end(failed), true);
	const second = events.start({ runId: "run", runDir: dir, batchId: "batch", agent: "codex", label: "task" });
	assert.notEqual(first.attemptId, second.attemptId);
	second.end({ ...failed, status: "completed" });
	await turn();
	const stored = readFileSync(join(dir, "bridge-events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as BridgeEvent);
	assert.equal(stored.filter((e) => e.type === "started").length, 2);
	assert.equal(stored.filter((e) => e.type === "attempt-ended").length, 2);
	assert.equal(received.filter((e) => e.type === "progress").length, 1);
	assert.equal(received.find((e) => e.type === "progress")!.payload.text, "two");
	assert.ok(stored.every((e) => e.schemaVersion === 1 && e.traceId === "batch" && e.batchId === "batch" && e.taskId === "run"));
	assert.equal(new Set(stored.map((e) => e.eventId)).size, stored.length);
	assert.deepEqual(
		stored.filter((e) => e.attemptId === first.attemptId).map((e) => e.seq),
		[1, 2, 3, 4],
	);
	// attempts.json 已退役：同一条 attempt-ended 事实只在 bridge-events.jsonl 里出现一次
	assert.ok(!existsSync(join(dir, "attempts.json")), "不该再落副本文件");
	assert.equal(stored.filter((e) => e.type === "attempt-ended").length, 2, "两次 attempt 的终态都在 jsonl 里");
	assert.equal(costs.total("run").tokens.input, 60);
	assert.equal(costs.total("run").credits, 2);
	unsubscribe();
	assert.equal(events.healthy(), true);
});

test("throwing/rejecting subscribers are isolated; unsubscribe cancels pending UI delivery", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-ui-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const events = createBridgeEvents(createCostLedger());
	events.subscribe(() => {
		throw new Error("UI throw");
	});
	events.subscribe(async () => {
		throw new Error("UI reject");
	});
	let delivered = 0;
	const unsubscribe = events.subscribe(() => {
		delivered++;
	});
	const attempt = events.start({ runId: "run", runDir: dir, agent: "qoder", label: "task" });
	attempt.end(skipResult("task", ""));
	unsubscribe();
	await turn();
	assert.equal(delivered, 0);
	assert.equal(events.healthy(), true);
});

test("terminal persistence failure stops admission and does not settle cost", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-fail-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const scheduler = createScheduler(),
		costs = createCostLedger();
	const events = createBridgeEvents(costs, scheduler.stop);
	const attempt = events.start({ runId: "run", runDir: dir, agent: "codex", label: "task" });
	rmSync(dir, { recursive: true });
	writeFileSync(dir, "blocks the directory");
	assert.equal(attempt.end(skipResult("task", "")), false);
	assert.equal(events.healthy(), false);
	assert.equal(costs.total().attempts, 0);
	await assert.rejects(
		scheduler.run({ quotaGroup: "a" }, async () => {}),
		/scheduler-stopped/,
	);
});

test("runner completion settles once despite close/error lifecycle and UI failure", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-runner-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = createExtensionState(),
		costs = createCostLedger(),
		events = createBridgeEvents(costs);
	events.subscribe(() => {
		throw new Error("broken widget");
	});
	const runner = createRunner(state.board, events, undefined, createRunnerSettlement());
	const result = await runner.runCodex({
		argv: [
			"-e",
			`console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'progress'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:4}}))`,
		],
		prompt: "",
		promptViaStdin: false,
		cwd: dir,
		runDir: dir,
		timeoutMs: 1000,
		onProgress: () => {
			throw new Error("broken progress UI");
		},
		label: "fake",
		sandboxLabel: "read",
		agent: "codex",
		binPath: process.execPath,
	});
	assert.equal(result.status, "completed");
	assert.ok(result.attemptId);
	assert.equal(costs.total().attempts, 1);
	const lines = readFileSync(join(dir, "bridge-events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(lines.filter((e) => e.type === "attempt-ended").length, 1);
	await turn();
});

test("transport retry retains first attempt cost in final result and durable receipt", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-retry-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bin = join(dir, "fake"),
		marker = join(dir, "marker");
	writeFileSync(
		bin,
		`#!${process.execPath}\nconst fs = require('node:fs'); const first = !fs.existsSync(${JSON.stringify(marker)}); fs.writeFileSync(${JSON.stringify(marker)},'1');\nconsole.log(JSON.stringify({type:'turn.completed', usage:{input_tokens:10,output_tokens:3}}));\nif(first) console.error('ECONNRESET fetch failed'); process.exit(first ? 1 : 0);\n`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	state.scheduler = createScheduler();
	state.bridgeEvents = createBridgeEvents(state.costs, state.scheduler.stop);
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "test retry", transport: "exec", sandbox: "read", binPath: bin, structured: false },
		baseCwd: dir,
	});
	assert.equal(result.status, "completed");
	assert.equal(result.attempts, 2);
	assert.equal(result.cost?.attempts, 2);
	assert.equal(result.cost?.tokens.input, 20);
	const events = readFileSync(join(result.runDir, "bridge-events.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type: string });
	assert.equal(events.filter((e) => e.type === "attempt-ended").length, 2, "重试的两次终态都落在 jsonl");
	assert.ok(!existsSync(join(result.runDir, "attempts.json")));
});

test("feature switches default off and state factories never share accounting", () => {
	const before = [process.env.PI_CODEX_SCHEDULER, process.env.PI_CODEX_BRIDGE_EVENTS];
	try {
		delete process.env.PI_CODEX_SCHEDULER;
		delete process.env.PI_CODEX_BRIDGE_EVENTS;
		const off = createExtensionState();
		assert.equal(off.scheduler, undefined);
		assert.equal(off.bridgeEvents, undefined);
		process.env.PI_CODEX_SCHEDULER = "1";
		process.env.PI_CODEX_BRIDGE_EVENTS = "1";
		const a = createExtensionState(),
			b = createExtensionState();
		assert.notEqual(a.scheduler, b.scheduler);
		assert.notEqual(a.bridgeEvents, b.bridgeEvents);
		assert.notEqual(a.costs, b.costs);
	} finally {
		for (const [i, key] of ["PI_CODEX_SCHEDULER", "PI_CODEX_BRIDGE_EVENTS"].entries()) {
			if (before[i] === undefined) delete process.env[key];
			else process.env[key] = before[i];
		}
	}
});
