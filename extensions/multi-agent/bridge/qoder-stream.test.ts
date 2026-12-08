import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQoderStream } from "./qoder-stream.js";
import type { StreamState } from "./qoder-events.js";

function emptyState(): StreamState {
	return { usage: { input: 0, cached: 0, output: 0, reasoning: 0 } };
}

test("Qoder assistant text and tool progress preserve block order and fallback names", () => {
	const update = parseQoderStream(
		JSON.stringify({
			type: "assistant",
			message: {
				content: [
					{ type: "text", text: "working" },
					{ type: "tool_use", name: "Read" },
					{ type: "text", text: "next" },
					{ type: "tool_use" },
				],
			},
		}),
		emptyState(),
	);
	assert.deepEqual(update.effects, [
		{ type: "message", text: "working", final: true },
		{ type: "progress", text: "working" },
		{ type: "command", command: { command: "Read", exitCode: null } },
		{ type: "message", text: "next", final: true },
		{ type: "progress", text: "next" },
		{ type: "command", command: { command: "tool", exitCode: null } },
		{ type: "progress", text: "$ Read, ?" },
	]);
});

test("Qoder handles invalid JSON, missing fields, null blocks, and future events without throwing", () => {
	for (const input of [
		"progress",
		"{",
		"null",
		null,
		2,
		[],
		{},
		{ type: "assistant" },
		{ type: "user" },
		{ type: "assistant", message: { content: [null, {}, { type: "text" }] } },
		{ type: "model", model: "next-model" },
	]) {
		assert.deepEqual(parseQoderStream(input, emptyState()).effects, []);
	}
	assert.deepEqual(parseQoderStream({ type: "result" }, emptyState()).usage, emptyState().usage);
});

test("Qoder result accumulates usage and credits, preserving reasoning and message semantics", () => {
	const state = Object.freeze({ usage: Object.freeze({ input: 5, cached: 2, output: 3, reasoning: 1 }) });
	const event = Object.freeze({
		type: "result",
		result: "final answer",
		total_credits: 1.25,
		usage: Object.freeze({ input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 6, reasoning_output_tokens: 8 }),
	});
	const first = parseQoderStream(event, state);
	assert.deepEqual(first.usage, { input: 15, cached: 6, output: 9, reasoning: 1 });
	assert.deepEqual(parseQoderStream(event, first).usage, { input: 25, cached: 10, output: 15, reasoning: 1 });
	assert.deepEqual(first.effects, [
		{ type: "lastMessage", text: "final answer" },
		{ type: "credits", value: 1.25 },
	]);
	assert.equal(first.turnDone, true);
	assert.deepEqual(state.usage, { input: 5, cached: 2, output: 3, reasoning: 1 });
	assert.deepEqual(parseQoderStream(event, state), first);
});

test("Qoder takes only the first session_id, including system/init and model events", () => {
	for (const type of ["system", "model"]) {
		const first = parseQoderStream({ type, subtype: "init", model: "model-name", session_id: "first-session" }, emptyState());
		assert.equal(first.threadId, "first-session");
		assert.deepEqual(first.effects, []);
		assert.equal(parseQoderStream({ type: "assistant", session_id: "second-session" }, first).threadId, "first-session");
		assert.equal(parseQoderStream({ type: "result", session_id: "third-session" }, first).threadId, "first-session");
		assert.equal(first.threadId, "first-session");
	}
});

test("Qoder classifies result, subtype, tool, and upstream errors independently of admission", () => {
	const event = { type: "result", is_error: true, result: "failure" };
	const failed = parseQoderStream(event, emptyState());
	assert.equal(failed.errorKind, "result");
	assert.equal(failed.upstreamError, event);
	assert.deepEqual(failed.effects, [
		{ type: "lastMessage", text: "failure" },
		{ type: "error", text: "failure" },
	]);
	const subtype = parseQoderStream({ type: "result", subtype: "error" }, emptyState());
	assert.equal(subtype.errorKind, "result");
	assert.equal(subtype.upstreamError, undefined);
	assert.deepEqual(subtype.effects, [{ type: "error", text: "qoder 返回 error" }]);
	assert.equal(parseQoderStream({ type: "error" }, emptyState()).errorKind, "upstream");
	const tool = parseQoderStream(
		{ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "bad\n output" }] } },
		emptyState(),
	);
	assert.equal(tool.errorKind, "tool");
	assert.equal(tool.upstreamError, undefined);
	assert.deepEqual(tool.effects, [{ type: "progress", text: "[tool 失败] bad output" }]);
});

test("Qoder tool results normalize arrays, ignore empty output, and clip progress to 140 characters", () => {
	const update = parseQoderStream(
		{
			type: "user",
			message: {
				content: [
					{ type: "tool_result", content: [{ text: "one\n" }, null, { text: "two" }] },
					{ type: "tool_result" },
					{ type: "tool_result", content: "x".repeat(200) },
				],
			},
		},
		emptyState(),
	);
	assert.deepEqual(update.effects, [
		{ type: "progress", text: "[tool 返回] one two" },
		{ type: "progress", text: `[tool 返回] ${"x".repeat(140)}` },
	]);
});
