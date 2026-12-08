import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergeRefusal } from "./merge-gate.js";

test("a completed plan-only run is refused even when force is requested", () => {
	const runDirectory = mkdtempSync(join(tmpdir(), "codex-plan-merge-"));
	try {
		mkdirSync(runDirectory, { recursive: true });
		writeFileSync(join(runDirectory, "meta.json"), JSON.stringify({ planOnly: true }));
		const message = mergeRefusal({ declared: "completed", runDir: runDirectory, force: true });
		assert.match(message ?? "", /这是计划/);
		assert.match(message ?? "", /用 resume 继续实现/);
	} finally {
		rmSync(runDirectory, { recursive: true, force: true });
	}
});
