/**
 * Test the queue, serialized receipt and renderer together because a compacted
 * receipt must still support accurate steering totals after it is read back.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { RunResult } from "../core/types.js";
import { createSteeringQueue, summarizeSteeringReceipt } from "../run/session.js";
import { renderDelegateReceipts } from "../ui/receipt-view.js";
import { buildReceipt } from "./receipt.js";

const legacyResult: RunResult = {
	id: "fixture",
	name: "fixture",
	status: "completed",
	exitCode: 0,
	durationMs: 5,
	usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
	commands: [],
	messages: [],
	lastMessage: "",
	runDir: "",
	truncated: false,
};

test("receipts without steering retain the legacy JSON bytes and short text", () => {
	const emptyQueue = createSteeringQueue();
	const result = { ...legacyResult, steering: emptyQueue.receiptEntries() };
	const receipt = buildReceipt(result.id, result)!;
	// Compare byte order as well as field presence, fixing only the clock-dependent value.
	assert.equal(
		JSON.stringify({ ...receipt, endedAt: "clock" }),
		'{"schemaVersion":2,"callId":"c-fixture","runId":"fixture","status":"done","endedAt":"clock","durationMs":5,"artifacts":[],"artifactsEmptyReason":"该任务按设计不需要产出文件","noArtifactByDesign":true,"checks":[],"commands":[],"reason":"完成","next":null,"sourceStatus":"completed","effectiveApprovalPolicy":"allow-all","evidence":{"name":"fixture","usage":{"input":0,"cached":0,"output":0,"reasoning":0},"truncated":false}}',
	);
	assert.equal(renderDelegateReceipts([result]).text, renderDelegateReceipts([legacyResult]).text);
	assert.doesNotMatch(renderDelegateReceipts([result]).text, /插话/);
});

test("receipt shows applied and dropped queue outcomes and retains counts after folding", () => {
	const queue = createSteeringQueue();
	const first = queue.push("first");
	const second = queue.push("second");
	const late = queue.push("late");
	queue.markDelivered([first, second], 2);
	queue.markDelivered([late], 3, true);
	const result = { ...legacyResult, steering: queue.receiptEntries() };
	assert.deepEqual(buildReceipt(result.id, result)?.steering, [
		{ turn: 2, status: "applied" },
		{ turn: 2, status: "applied" },
		{ turn: 3, status: "dropped", reason: "session finished before delivery" },
	]);
	assert.match(renderDelegateReceipts([result]).text, /插话：2 次生效 \/ 1 次丢弃（session finished before delivery）/);

	// The overflow contains a mix of outcomes, so counting summary rows as one would fail.
	const overflowApplied = Array.from({ length: 50 }, () => queue.push("extra"));
	queue.markDelivered(overflowApplied, 4);
	queue.markDelivered([queue.push("final late")], 4, true);
	const compactResult = { ...legacyResult, steering: queue.receiptEntries() };
	const compact = JSON.parse(JSON.stringify(buildReceipt(result.id, compactResult))).steering;
	assert.equal(compact.length, 50);
	const summary = summarizeSteeringReceipt(compact);
	assert.equal(summary.applied, 52);
	assert.equal(summary.dropped, 2);
});
