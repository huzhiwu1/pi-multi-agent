import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareOutputSchema } from "../core/brief-lint.js";
import { RESULT_SCHEMA, parseAgentReport, reportContractViolations, validateReportRules } from "./report.js";

const report = {
	status: "completed" as const,
	summary: "done",
	report: "details",
	tests: "",
	blocker: "",
	nextStep: "",
	changedFiles: [{ path: "src/report.ts", summary: "Index report", lines: [1, 4] }],
	firstError: null,
	evidence: [],
	commands: [{ cmd: "test", exit: 0 }],
};

test("schema v2 round-trips the report index and rejects malformed index fields", () => {
	assert.deepEqual(reportContractViolations(JSON.stringify(report)), []);
	assert.deepEqual(parseAgentReport(JSON.stringify(report)), report);
	// 缺 commands 现在是合法的（= 没跑命令，见上一条用例）；但**形态错**仍然必须拒
	assert.match(reportContractViolations(JSON.stringify({ ...report, commands: [{ cmd: 123 }] }))[0], /commands/);
	assert.deepEqual(reportContractViolations(JSON.stringify({ ...report, changedFiles: [{ path: "src/report.ts", summary: "" }] })), []);
	assert.match(reportContractViolations(JSON.stringify({ ...report, changedFiles: ["src/report.ts"] }))[0], /changedFiles/);
	assert.match(
		reportContractViolations(
			JSON.stringify({ ...report, evidence: Array(6).fill({ path: "src/report.ts", lines: null, note: "check" }) }),
		)[0],
		/evidence/,
	);
});

test("report rules require failure evidence and limit pasted logs and total report lines", () => {
	// blocked 缺 blocker → 只报一条（blocker 缺失）。
	// old: 期望 2 条（blocker + evidence）；new: 1 条。
	// 改的理由：blocked 是**合法终态**（agent 在等决定），只要求 blocker；要求 evidence 会让
	// 一条合法的 blocked 报告被判失败并触发无意义重报（实测：report-not-completed 打死正常提问）。
	assert.equal(validateReportRules({ status: "blocked" }).length, 1);
	assert.match(validateReportRules({ status: "blocked" })[0], /blocker/);
	// 反向：blocked 只要给了 blocker 就完全合法（不许因为没 evidence 再报）
	assert.deepEqual(validateReportRules({ status: "blocked", blocker: "选 A 还是 B？" }), []);
	// 有失败命令时 firstError 与 evidence 都要报；顺序不作保证，只断言两条都在
	const failedRules = validateReportRules({ status: "completed", commands: [{ cmd: "test", exit: 1 }] });
	assert.ok(failedRules.some((rule) => /firstError/.test(rule)) && failedRules.some((rule) => /evidence/.test(rule)));
	assert.match(validateReportRules({ status: "completed", report: Array(201).fill("log line").join("\n") })[0], /200/);
	assert.match(validateReportRules({ status: "completed", report: Array(201).fill("paragraph\n\n").join("") })[0], /400/);
});

test("output schema preflight rejects malformed nested nullable arrays and object requirements", (context) => {
	const directory = mkdtempSync(join(tmpdir(), "report-schema-v2-"));
	context.after(() => rmSync(directory, { recursive: true, force: true }));
	const output = join(directory, "report.schema.json");
	assert.deepEqual(prepareOutputSchema(output, RESULT_SCHEMA), { outputSchema: output });
	const missingRequired = structuredClone(RESULT_SCHEMA);
	missingRequired.properties.changedFiles.items.required = ["path", "lines"];
	const missing = prepareOutputSchema(output, missingRequired);
	assert.ok("error" in missing && /changedFiles.items: required/.test(missing.error));

	const invalidRange = structuredClone(RESULT_SCHEMA);
	Object.assign(invalidRange.properties.changedFiles.items.properties.lines, { minItems: 3, maxItems: 2 });
	const range = prepareOutputSchema(output, invalidRange);
	assert.ok("error" in range && /changedFiles.items.properties.lines: minItems/.test(range.error));
});

test("缺 blocker/nextStep 不算违约（本地补空串），但缺证据字段仍然算", () => {
	// 之前 brief 说这两个字段可选、schema 又说必填 → 每个纯回复任务都白跑一轮修复
	const { blocker: _b, nextStep: _n, ...withoutOptional } = report;
	assert.deepEqual(reportContractViolations(JSON.stringify(withoutOptional)), []);
	// 但"有证据含量"的字段不许省：changedFiles / tests 缺了必须照旧报错
	const { changedFiles: _c, ...withoutFiles } = withoutOptional;
	assert.ok(reportContractViolations(JSON.stringify(withoutFiles)).some((v) => /changedFiles/.test(v)));
	// status=blocked 却没有 blocker 仍是违约（这是语义要求，不是缺省字段）
	const blocked = { ...withoutOptional, status: "blocked" as const };
	assert.ok(reportContractViolations(JSON.stringify(blocked)).some((v) => /blocker/.test(v)));
});

test("缺 evidence/commands/tests 也不算违约（探针类任务实测因此白跑过一轮修复）", () => {
	const { evidence: _e, commands: _c, tests: _t, blocker: _b, nextStep: _n, ...minimal } = report;
	assert.deepEqual(reportContractViolations(JSON.stringify(minimal)), []);
});
