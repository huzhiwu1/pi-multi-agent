import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeEvents } from "./bridge-events.js";
import { createCostLedger } from "../store/cost.js";
import { createScheduler } from "../run/scheduler.js";
import { createExtensionState } from "../app/state.js";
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

test("steer persists text and tool baseline only while its attempt is active", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-steer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const events = createBridgeEvents(createCostLedger());
	const attempt = events.start({ runId: "run-steer", runDir: dir, agent: "codex", label: "task" });
	assert.equal(events.steer("run-steer", "补一条用例", 3), true);
	attempt.end(skipResult("task", ""));
	assert.equal(events.steer("run-steer", "终态后不应记录", 3), false);
	const stored = readFileSync(join(dir, "bridge-events.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as BridgeEvent);
	const steers = stored.filter((event) => event.type === "steer");
	assert.equal(steers.length, 1);
	assert.deepEqual(steers[0].payload, { steerText: "补一条用例", tools: 3 });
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
