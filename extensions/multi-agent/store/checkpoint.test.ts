import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpointSummary, prependCheckpointSummary, readCheckpoint, updateCheckpoint } from "./checkpoint.js";

test("checkpoint updates tool progress and preserves accumulated touched paths", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-checkpoint-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	updateCheckpoint(runDir, { lastPhase: "tool", lastToolCall: "Read src/a.ts", filesTouched: ["src/a.ts"], attempts: 1 });
	updateCheckpoint(runDir, { lastPhase: "tool", lastToolCall: "Edit src/b.ts", filesTouched: ["src/b.ts"], attempts: 2 });
	assert.deepEqual(readCheckpoint(runDir), {
		lastPhase: "tool",
		lastToolCall: "Edit src/b.ts",
		filesTouched: ["src/a.ts", "src/b.ts"],
		attempts: 2,
	});
	assert.match(checkpointSummary(readCheckpoint(runDir)!), /上次已完成：阶段 tool；涉及文件：src\/a\.ts, src\/b\.ts/);
	assert.match(checkpointSummary(readCheckpoint(runDir)!), /不要重做已完成的工作/);
	assert.match(prependCheckpointSummary("resume task", readCheckpoint(runDir)), /^上次已完成：/);
	assert.equal(prependCheckpointSummary("new task", undefined), "new task");
});
