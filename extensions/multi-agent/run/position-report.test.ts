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

test("认得报告信封：立场在 report 对象里也算数（外部 agent 的结构化输出）", () => {
	const envelope = JSON.stringify({
		status: "completed",
		summary: "建议采纳 A",
		report: { claim: "A 现状收口", evidence: ["e1"], risks: ["幂等未验证"], verdict: "agree", confidence: 0.8, answered: [] },
	});
	const position = parsePositionReport(envelope);
	assert.equal(position.status, undefined, "信封里的立场是合法的，不该判 unparsed");
	assert.equal(position.claim, "A 现状收口");
	assert.equal(position.verdict, "agree");
});

test("认得报告信封：report 是散文、里面夹一段立场 JSON 也算数", () => {
	const envelope = JSON.stringify({
		status: "completed",
		summary: "看正文",
		report: 'q1：采纳 A。q2：0 条。\n{"claim":"B 低层六态账本","evidence":["e2"],"risks":[],"verdict":"disagree","confidence":0.5,"answered":[]}',
	});
	const position = parsePositionReport(envelope);
	assert.equal(position.status, undefined);
	assert.equal(position.claim, "B 低层六态账本");
	assert.equal(position.verdict, "disagree");
});
