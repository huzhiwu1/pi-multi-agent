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
		// 契约变更（meta 退役 C1）：planOnly 的证据改由回执承担。
		writeFileSync(
			join(runDirectory, "receipt.json"),
			JSON.stringify({ schemaVersion: 2, status: "done", evidence: { planOnly: true } }),
		);
		const message = mergeRefusal({ declared: "completed", runDir: runDirectory, force: true });
		assert.match(message ?? "", /这是计划/);
		assert.match(message ?? "", /用 resume 继续实现/);
	} finally {
		rmSync(runDirectory, { recursive: true, force: true });
	}
});
