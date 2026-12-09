import assert from "node:assert/strict";
import { test } from "node:test";
import { reportContractViolations } from "./report.js";

/**
 * Normalizing 的边界：宽容"字段名手误"，但不放过"缺内容/错类型"。
 *
 * 实测：qoder 回 `changedFilesDetail`（内容就是 changedFiles），schema v2 闭集直接判违约，
 * 一份事实正确的报告白跑两轮修复（每次修复都是真实的模型调用）。
 */
const base = {
	status: "completed",
	summary: "结论",
	report: "正文",
	tests: "",
	changedFiles: [],
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
};

test("别名字段 changedFilesDetail 被接住，不判违约", () => {
	const { changedFiles: _drop, ...rest } = base;
	const violations = reportContractViolations(JSON.stringify({ ...rest, changedFilesDetail: [{ path: "a.ts", summary: "改了一行" }] }));
	assert.deepEqual(violations, []);
});

test("未知字段被剔除，不让模型手误作废整份报告", () => {
	assert.deepEqual(reportContractViolations(JSON.stringify({ ...base, extraNote: "手误", meta: { x: 1 } })), []);
});

test("剔除只针对未知字段：缺 required 或类型错仍然失败", () => {
	const { report: _drop, ...missingReport } = base;
	assert.match(reportContractViolations(JSON.stringify(missingReport)).join("\n"), /report/);
	assert.match(reportContractViolations(JSON.stringify({ ...base, changedFiles: "不是数组" })).join("\n"), /changedFiles/);
});
