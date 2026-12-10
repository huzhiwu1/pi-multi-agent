import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptReportPayload, readSubmittedReport } from "./report-tool.js";

/**
 * `report.json` 是 MCP 通道的产物，两处消费：结算（当 structured）与"已提交就别返工"。
 * 两处都必须对"文件不存在/内容不合法"零容忍——它们只能当"没提交"，绝不能伪造报告。
 */
const valid = {
	status: "completed",
	summary: "done",
	report: "evidence",
	changedFiles: [],
	tests: "",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
};

test("合法 report.json 能被读出来；缺失/非法一律 undefined", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "report-tool-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(readSubmittedReport(dir), undefined, "没有文件就当没提交");

	writeFileSync(join(dir, "report.json"), JSON.stringify(valid));
	assert.equal(readSubmittedReport(dir)?.summary, "done");

	writeFileSync(join(dir, "report.json"), JSON.stringify({ ...valid, status: "done" }));
	assert.equal(readSubmittedReport(dir), undefined, "枚举不对等于没提交");

	writeFileSync(join(dir, "report.json"), "{ 不是 json");
	assert.equal(readSubmittedReport(dir), undefined, "坏 JSON 不能让结算崩");
	mkdirSync(join(dir, "nested"), { recursive: true });
});

test("校验失败时的提示要能指导下一步（缺哪些字段 / 枚举收哪些值）", () => {
	const verdict = acceptReportPayload({ status: "done" });
	assert.equal(verdict.ok, false);
	const errors = (verdict as { errors: string[] }).errors.join("\n");
	assert.match(errors, /缺少字段/);
	assert.match(errors, /completed\|partial\|blocked/);
});
