/**
 * These fixtures bypass adapters so malformed runtime events and iterator failures
 * reach the same consumer contract as valid SDK events.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { consumeAgentEvents } from "./state-machine.js";
import type { AgentEvent } from "./transport.js";

const started = { kind: "turn.started", turn: 1 } as const;
const finished = { kind: "turn.finished", status: "done" } as const;

async function* stream(...events: AgentEvent[]) {
	yield* events;
}

test("state machine collects a normal turn", async () => {
	const result = await consumeAgentEvents(
		stream(
			{ kind: "session.started", id: "thread" },
			started,
			{ kind: "usage", input: 7 },
			{ kind: "tool.result", id: "command", ok: true },
			finished,
		),
		"app-server",
	);
	assert.equal(result.status, "done");
	assert.equal(result.threadId, "thread");
	assert.deepEqual(result.usage, { input: 7, cached: 0, output: 0, reasoning: 0 });
	assert.deepEqual(result.commands, [{ command: "app-server:command", exitCode: 0 }]);
	assert.deepEqual(result.anomalies, []);
});

test("state machine flags a finish before a start and stalls without a valid finish", async () => {
	const result = await consumeAgentEvents(stream(finished, started), "app-server");
	assert.equal(result.status, "stalled");
	assert.deepEqual(result.anomalies, ["turn.finished before turn.started"]);
});

test("state machine keeps original terminal states for reversed event orders", async () => {
	// A finish with no preceding start must not settle, and a start after settlement
	// must not reopen the turn: both orders land on the same states as before the refactor.
	const withoutStart = await consumeAgentEvents(stream(finished), "app-server");
	assert.equal(withoutStart.status, "stalled");
	assert.deepEqual(withoutStart.anomalies, ["turn.finished before turn.started"]);

	const lateStart = await consumeAgentEvents(stream(started, finished, { kind: "turn.started", turn: 2 }), "app-server");
	assert.equal(lateStart.status, "done");
	assert.deepEqual(lateStart.anomalies, []);
});

test("state machine settles a repeated finish only once", async () => {
	// An adapter replay may carry its own usage snapshot before the duplicate finish.
	const result = await consumeAgentEvents(
		stream(started, { kind: "usage", output: 3 }, finished, { kind: "usage", output: 30 }, { kind: "turn.finished", status: "failed" }),
		"app-server",
	);
	assert.equal(result.status, "done");
	assert.equal(result.usage.output, 3);
	assert.deepEqual(result.anomalies, ["duplicate turn.finished"]);
});

test("state machine records missing required fields and tolerates sparse usage", async () => {
	const result = await consumeAgentEvents(stream(started, { kind: "usage" }, { kind: "turn.finished" } as AgentEvent), "app-server");
	assert.equal(result.status, "stalled");
	assert.equal(result.usage.input, 0);
	assert.deepEqual(result.anomalies, ["turn.finished missing or invalid status"]);
});

test("state machine preserves an iterator failure as a bridge error", async () => {
	async function* broken() {
		yield started;
		throw new Error("fixture stream broke");
	}
	const result = await consumeAgentEvents(broken(), "app-server");
	assert.equal(result.status, "failed");
	assert.equal(result.bridgeError, "app-server: fixture stream broke");
});

test("state machine counts unknown events and keeps only the first sample", async () => {
	const first = { kind: "unknown", rawType: "vendor.first", sample: "first" } as const;
	// Unknown events remain observable after settlement, when payload accounting is frozen.
	const result = await consumeAgentEvents(
		stream(started, first, finished, { kind: "unknown", rawType: "vendor.second", sample: "second" }),
		"sdk-qoder",
	);
	assert.equal(result.status, "done");
	assert.equal(result.unknownCount, 2);
	assert.deepEqual(result.firstUnknown, first);
});
