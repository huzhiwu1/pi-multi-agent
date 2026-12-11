import assert from "node:assert/strict";
import { test } from "node:test";

test("blocked 是合法终态：没有 evidence 也不该被判失败（反向：failed 仍必须给 evidence）", async () => {
	const { validateReportRules } = await import("./report.js");
	const blocked = {
		status: "blocked",
		summary: "需要决定",
		report: "卡在选项上",
		changedFiles: [],
		tests: "",
		blocker: "选 A 还是 B？",
		nextStep: "得到答复后继续",
		firstError: null,
		evidence: [],
		commands: [],
	};
	assert.deepEqual(validateReportRules(blocked as never), [], "blocked 有 blocker 就够了，不该再要 evidence");
	const failed = { ...blocked, status: "failed", blocker: "", firstError: "boom" };
	assert.ok(
		validateReportRules(failed as never).some((violation) => /evidence/.test(violation)),
		"failed 没有 evidence 仍必须报违规（反向断言，防止规则被放宽到失效）",
	);
});
