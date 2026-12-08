import assert from "node:assert/strict";
import { test } from "node:test";
import { IDLE_STALL_SEC } from "../core/config.js";
import { shouldStallRun } from "./termination.js";

test("fresh heartbeat prevents a kill after 700 seconds of output silence", () => {
	const now = 1_000_000;
	assert.equal(shouldStallRun(now, now - 700_000, { phase: "thinking", at: now - 1_000 }), false);
});

test("stale heartbeat stalls while finalizing receives twice the idle grace", () => {
	const now = 1_000_000;
	assert.equal(shouldStallRun(now, now, { phase: "tool", at: now - (IDLE_STALL_SEC + 1) * 1000 }), true);
	assert.equal(shouldStallRun(now, now, { phase: "finalizing", at: now - (IDLE_STALL_SEC + 1) * 1000 }), false);
	assert.equal(shouldStallRun(now, now, { phase: "finalizing", at: now - (IDLE_STALL_SEC * 2 + 1) * 1000 }), true);
});

test("legacy runs without heartbeat retain output silence detection", () => {
	const now = 1_000_000;
	assert.equal(shouldStallRun(now, now - (IDLE_STALL_SEC + 1) * 1000, undefined), true);
});
