import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReportEnvelope } from "../core/types.js";
import { writeReportArtifact } from "../store/runs.js";
import { fmtResult, skipResult } from "./report.js";

test("oversized reports return a summary, section index, and verified artifact path", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "run-report-budget-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const body = `# Summary\n${"summary evidence ".repeat(500)}\n## Verification\n${"test output ".repeat(500)}`;
	const artifact = writeReportArtifact(runDir, "report", "report.md", body, true);
	const integrity: ReportEnvelope = {
		schemaVersion: 1,
		status: "completed",
		summary: "Work completed",
		reportChars: [...body].length,
		artifacts: [artifact],
		truncatedFields: [],
		partial: false,
		complete: true,
	};
	const result = {
		...skipResult("large", ""),
		status: "completed" as const,
		exitCode: 0,
		runDir,
		structured: { status: "completed" as const, summary: "Work completed", report: body },
		integrity,
	};
	const text = fmtResult(result, 200);
	assert.ok(!text.includes("summary evidence ".repeat(10)));
	assert.match(text, /Summary: 0 \/ 1/);
	assert.match(text, /Verification:/);
	assert.ok(text.includes(artifact.path));
	assert.match(text, /需要细节就 read 这一段/);
});
