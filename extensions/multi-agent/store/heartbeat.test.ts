import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beat, readHeartbeat } from "./heartbeat.js";

test("heartbeat atomically records each run phase and optional detail", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-heartbeat-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const phases = ["spawn", "thinking", "tool", "finalizing", "ended"] as const;
	for (const phase of phases) {
		beat(runDir, phase, `phase ${phase}`);
		assert.deepEqual(readHeartbeat(runDir)?.phase, phase);
	}
	assert.equal(readHeartbeat(runDir)?.pid, process.pid);
	assert.equal(readHeartbeat(runDir)?.detail, "phase ended");
});

test("malformed heartbeat reads as absent for legacy runs", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-heartbeat-legacy-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	assert.equal(readHeartbeat(runDir), undefined);
});
