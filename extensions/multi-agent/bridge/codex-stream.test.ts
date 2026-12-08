import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCodexStream } from "./codex-stream.js";
import type { StreamState } from "./qoder-events.js";

function emptyState(): StreamState {
	return { usage: { input: 0, cached: 0, output: 0, reasoning: 0 } };
}

test("Codex decodes message and command progress in mutation order", () => {
	const message = parseCodexStream('{"type":"item.completed","item":{"type":"agent_message","text":"working"}}', emptyState());
	assert.deepEqual(message.effects, [
		{ type: "message", text: "working", final: true },
		{ type: "progress", text: "working" },
	]);
	assert.deepEqual(parseCodexStream({ type: "item.started", item: { type: "command_execution" } }, message).effects, [{ type: "tool" }]);
	assert.deepEqual(
		parseCodexStream({ type: "item.completed", item: { type: "command_execution", command: "pwd", exit_code: 7 } }, message).effects,
		[
			{ type: "command", command: { command: "pwd", exitCode: 7 } },
			{ type: "progress", text: "$ pwd" },
		],
	);
});

test("Codex ignores invalid JSON, missing fields, unknown events, and empty messages", () => {
	for (const input of [
		"plain progress",
		"{",
		"null",
		null,
		1,
		[],
		{},
		{ type: "item.started" },
		{ type: "item.completed", item: null },
		{ type: "future.event" },
	]) {
		const parsed = parseCodexStream(input, emptyState());
		assert.deepEqual(parsed.effects, []);
		assert.equal(parsed.turnDone, false);
	}
	assert.deepEqual(parseCodexStream({ type: "item.completed", item: { type: "agent_message", text: " \n" } }, emptyState()).effects, []);
	assert.deepEqual(parseCodexStream({ type: "turn.completed" }, emptyState()).usage, emptyState().usage);
});

test("Codex usage accumulates the existing token subsets without mutating the input", () => {
	const state = Object.freeze({ threadId: "session", usage: Object.freeze({ input: 5, cached: 2, output: 3, reasoning: 1 }) });
	const event = Object.freeze({
		type: "turn.completed",
		usage: Object.freeze({ input_tokens: 10, cached_input_tokens: 4, output_tokens: 6, reasoning_output_tokens: 2 }),
	});
	const first = parseCodexStream(event, state);
	const second = parseCodexStream(event, first);
	assert.deepEqual(first.usage, { input: 15, cached: 6, output: 9, reasoning: 3 });
	assert.deepEqual(second.usage, { input: 25, cached: 10, output: 15, reasoning: 5 });
	assert.equal(first.turnDone, true);
	assert.deepEqual(state.usage, { input: 5, cached: 2, output: 3, reasoning: 1 });
	assert.deepEqual(parseCodexStream(event, state), first);
});

test("Codex retains a thread across ordinary events and preserves HEAD's repeated thread.started replacement", () => {
	const first = parseCodexStream({ type: "thread.started", thread_id: "first-thread" }, emptyState());
	assert.equal(parseCodexStream({ type: "item.started" }, first).threadId, "first-thread");
	assert.equal(parseCodexStream({ type: "thread.started", thread_id: "second-thread" }, first).threadId, "second-thread");
	assert.equal(first.threadId, "first-thread");
});

test("Codex classifies upstream, ignored configuration, item, and turn errors", () => {
	const ignored = { type: "item.completed", item: { type: "error", message: "unrecognized configuration option" } };
	const ignoredUpdate = parseCodexStream(ignored, emptyState());
	assert.equal(ignoredUpdate.errorKind, "ignored");
	assert.equal(ignoredUpdate.upstreamError, ignored);
	assert.deepEqual(ignoredUpdate.effects, []);
	const item = parseCodexStream({ type: "item.completed", item: { type: "error", message: "tool failed" } }, emptyState());
	assert.equal(item.errorKind, "item");
	assert.deepEqual(item.effects, [
		{ type: "message", text: "[codex error] tool failed", final: false },
		{ type: "progress", text: "[error] tool failed" },
	]);
	const failure = { type: "turn.failed", error: { message: "rate limited" } };
	const turn = parseCodexStream(failure, emptyState());
	assert.equal(turn.errorKind, "turn");
	assert.equal(turn.upstreamError, failure);
	assert.deepEqual(turn.effects, [
		{ type: "error", text: "rate limited" },
		{ type: "log", text: "[turn.failed] rate limited" },
	]);
	assert.equal(parseCodexStream({ type: "error" }, emptyState()).errorKind, "upstream");
	assert.equal(parseCodexStream({ type: "turn.failed" }, emptyState()).effects[0].type, "error");
});

test("Codex report-only accounting preserves command double counts and non-message item caps", () => {
	for (const type of ["item.started", "item.completed"]) {
		assert.deepEqual(parseCodexStream({ type, item: { type: "command_execution" } }, emptyState(), true).effects[0], { type: "tool" });
		assert.deepEqual(parseCodexStream({ type, item: { type: "file_change" } }, emptyState(), true).effects, [{ type: "tool" }]);
		assert.deepEqual(parseCodexStream({ type, item: { type: "reasoning" } }, emptyState(), true).effects, []);
	}
});
