import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePositionReport } from "./position-report.js";

test("报告解析优先取最后的结构化立场，代码块不降级", () => {
	const report = [
		'示例 {"claim":"旧立场"}',
		'```json\n{"claim":"最终立场","evidence":["e1"],"risks":[],"verdict":"agree","confidence":0.8,"answered":[]}\n```',
	].join("\n");
	const parsed = parsePositionReport(report);
	assert.equal(parsed.claim, "最终立场");
	assert.equal(parsed.status, undefined, "正常立场不能被误判为未解析");
});

test("报告解析失败保留 800 字符原文", () => {
	const prose = `没有 JSON 的立场。${"细".repeat(900)}`;
	const parsed = parsePositionReport(prose);
	assert.equal(parsed.status, "unparsed");
	assert.equal(parsed.rawText?.length, 800);
	assert.match(parsed.rawText ?? "", /^没有 JSON 的立场/);
	assert.equal(parsed.claim, "");
});
