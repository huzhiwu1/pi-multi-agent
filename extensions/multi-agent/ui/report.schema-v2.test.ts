import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareOutputSchema } from "../core/brief-lint.js";
import { RESULT_SCHEMA, parseAgentReport, reportContractViolations, validateReportRules } from "./report.js";

const report = {
	status: "completed" as const, summary: "done", report: "details", tests: "", blocker: "", nextStep: "",
	changedFiles: [{ path: "src/report.ts", summary: "Index report", lines: [1, 4] }],
	firstError: null, evidence: [], commands: [{ cmd: "test", exit: 0 }],
};

test("schema v2 round-trips the report index and rejects malformed index fields", () => {
	assert.deepEqual(reportContractViolations(JSON.stringify(report)), []);
	assert.deepEqual(parseAgentReport(JSON.stringify(report)), report);
	assert.match(reportContractViolations(JSON.stringify({ ...report, commands: undefined }))[0], /commands/);
	assert.match(reportContractViolations(JSON.stringify({ ...report, changedFiles: ["src/report.ts"] }))[0], /changedFiles/);
	assert.match(reportContractViolations(JSON.stringify({ ...report, evidence: Array(6).fill({ path: "src/report.ts", lines: null, note: "check" }) }))[0], /evidence/);
});

test("legacy changedFiles string arrays normalize to report index objects", () => {
	assert.deepEqual(parseAgentReport('{"summary":"old run","changedFiles":["a.ts"]}')?.changedFiles, [{ path: "a.ts", summary: "" }]);
});

test("live legacy compatibility accepts the complete v1 report and still flags missing fields", () => {
	const legacy = { status: "completed", summary: "done", report: "details", tests: "", blocker: "", nextStep: "", changedFiles: ["source.ts"] };
	assert.deepEqual(reportContractViolations(JSON.stringify(legacy), true), []);
	assert.match(reportContractViolations(JSON.stringify({ ...legacy, tests: undefined }), true)[0], /changedFiles|tests/);
	assert.match(reportContractViolations(JSON.stringify(legacy))[0], /changedFiles/);
});

test("report rules require failure evidence and limit pasted logs and total report lines", () => {
	assert.equal(validateReportRules({ status: "blocked" }).length, 2);
	assert.match(validateReportRules({ status: "completed", commands: [{ cmd: "test", exit: 1 }] })[0], /evidence/);
	assert.match(validateReportRules({ status: "completed", report: Array(201).fill("log line").join("\n") })[0], /200/);
	assert.match(validateReportRules({ status: "completed", report: Array(201).fill("paragraph\n\n").join("") })[0], /400/);
});

test("output schema preflight rejects malformed nested nullable arrays and object requirements", (context) => {
	const directory = mkdtempSync(join(tmpdir(), "report-schema-v2-"));
	context.after(() => rmSync(directory, { recursive: true, force: true }));
	const output = join(directory, "report.schema.json");
	const missingRequired = structuredClone(RESULT_SCHEMA);
	missingRequired.properties.changedFiles.items.required.pop();
	const missing = prepareOutputSchema(output, missingRequired);
	assert.ok("error" in missing && /changedFiles.items: required/.test(missing.error));

	const invalidRange = structuredClone(RESULT_SCHEMA);
	Object.assign(invalidRange.properties.changedFiles.items.properties.lines, { minItems: 3, maxItems: 2 });
	const range = prepareOutputSchema(output, invalidRange);
	assert.ok("error" in range && /changedFiles.items.properties.lines: minItems/.test(range.error));
});
