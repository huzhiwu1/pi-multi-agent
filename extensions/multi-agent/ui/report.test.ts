import assert from "node:assert/strict";
import { test } from "node:test";
import { fmtResult, parseAgentReport, pool, renderReports, RESULT_SCHEMA, skipResult } from "./report.js";

const report = {
	status: "completed" as const,
	summary: "已完成",
	report: "结论/变更/验证/风险",
	changedFiles: [{ path: "src/a.ts", summary: "改动", lines: null }],
	tests: "pnpm test: 0",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
};

test("parseAgentReport accepts the strict report contract", () => {
	assert.deepEqual(parseAgentReport(JSON.stringify(report)), report);
	assert.deepEqual(RESULT_SCHEMA.required, Object.keys(report));
});
test("parseAgentReport accepts fences and surrounding prose", () => {
	assert.deepEqual(parseAgentReport(`答案：\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\``), report);
});
// qoder 实测会回 `"tests": []`（空数组是 truthy），旧实现原样透传后下游 `.replace()` 抛
// TypeError：派发明明成功，Pi 侧却只看到异常、报告与台账全丢。
test("parseAgentReport coerces off-contract field types", () => {
	const parsed = parseAgentReport('{"summary":"s","tests":[],"blocker":["要 Pi 定"],"changedFiles":"src/a.ts"}');
	assert.deepEqual(parsed, { summary: "s", tests: "", blocker: "要 Pi 定", changedFiles: [{ path: "src/a.ts", summary: "" }] });
	assert.equal(typeof parsed?.tests, "string");
	assert.deepEqual(parseAgentReport('{"summary":"s","changedFiles":{"a":1}}'), { summary: "s" });
});
test("parseAgentReport retains report-only fallback", () => {
	assert.deepEqual(parseAgentReport('{"report":"details"}'), { report: "details" });
});
const proseFallbackInputs = ["plain text with enough characters to pass the length threshold"];
for (const input of proseFallbackInputs) {
	test(`parseAgentReport returns prose fallback for: ${input.slice(0, 20)}...`, () => {
		const parsed = parseAgentReport(input);
		assert.ok(parsed, `expected fallback object for: "${input}"`);
		assert.equal(typeof parsed.summary, "string");
	});
}
for (const invalid of ["", "null", "[]", "{bad json}", '{"status":"completed"}', "ab", '[{"summary":"nested"}]']) {
	test(`parseAgentReport falls back for ${invalid || "empty text"}`, () => {
		assert.equal(parseAgentReport(invalid), undefined);
	});
}
test("fmtResult falls back to the original text for malformed JSON", () => {
	const result = { ...skipResult("plain", ""), lastMessage: "{invalid report}", structured: parseAgentReport("{invalid report}") };
	assert.match(fmtResult(result), /---\n\{invalid report\}$/);
});
test("fmtResult exposes structured evidence and blockers", () => {
	const result = { ...skipResult("structured", ""), structured: { ...report, blocker: "需 Pi 决定" } };
	assert.match(fmtResult(result), /验证：pnpm test: 0/);
	assert.match(fmtResult(result), /改动：src\/a.ts/);
	assert.match(fmtResult(result), /阻断：需 Pi 决定/);
});
test("pool preserves ordering and its concurrency bound", async () => {
	let active = 0,
		peak = 0;
	const result = await pool([3, 2, 1, 0], 2, async (n) => {
		active++;
		peak = Math.max(peak, active);
		await new Promise((resolve) => setTimeout(resolve, n * 2));
		active--;
		return n * 10;
	});
	assert.deepEqual(result, [30, 20, 10, 0]);
	assert.equal(peak, 2);
	assert.deepEqual(await pool([], 3, async () => 0), []);
});
test("fmtResult preserves the whole report and rejects an unverified recovery pointer", () => {
	const longReport = "结论".repeat(400);
	const result = { ...skipResult("long", ""), structured: { ...report, report: longReport }, runDir: "/tmp/run-x" };
	const text = fmtResult(result, 200);
	assert.ok(text.includes(longReport));
	assert.ok(!text.includes("truncated"));
	assert.ok(!text.includes("/tmp/run-x/last.md"));
	assert.match(text, /报告产物缺失或核验失败/);
});
test("默认预算容得下真实长度的中文报告", () => {
	// 2026-12-06 真实案例：结构化中文报告 4692 字符，旧默认 2500 直接腰斩 2216 字符
	const result = { ...skipResult("real", ""), structured: { ...report, report: "结论".repeat(2346) } };
	const text = fmtResult(result);
	assert.ok(!text.includes("truncated"), "默认 8000 预算下约 5k 字符的报告不应被截断");
	assert.ok(text.includes(result.structured.report), "正文必须逐字保留");
});

test("被预检跳过的结果只报那一句原因，不许再刷完整性/产物告警", () => {
	const rendered = renderReports([skipResult("run", "上一个 run 的计划还没批准（plan.json = awaitingApproval）")]);
	assert.match(rendered.text, /还没批准/, "原因必须保留");
	assert.doesNotMatch(rendered.text, /已保存收到的部分/, "没跑过就别谈「收到的部分」");
	assert.doesNotMatch(rendered.text, /完整性回执/, "没跑过就没有完整性回执这回事");
	assert.doesNotMatch(rendered.text, /报告产物缺失/, "没跑过就没有产物");
});

test("上游因模型不支持而拒绝：只报原文 + 一条可执行的修法，不刷完整性噪音", () => {
	const result = {
		...skipResult("design", "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."),
		status: "failed" as const,
	};
	const rendered = renderReports([result]);
	assert.match(rendered.text, /gpt-6\.3-astra/, "原文必须保留（用户要拿它去搜）");
	assert.match(rendered.text, /\/agent model/, "要给一步能动手的修法");
	assert.match(rendered.text, /config\.toml/, "第二选项也要给");
	assert.doesNotMatch(rendered.text, /已保存收到的部分/, "一个 token 都没花，别谈'收到的部分'");
	assert.doesNotMatch(rendered.text, /报告产物缺失/, "没跑过就没有产物");
});
