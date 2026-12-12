import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVAL_DECISIONS_LIMIT, approvalCapability, createApprovalCollector } from "../core/approval-policy.js";
import { buildReceipt } from "../store/receipt.js";

/** 本文件只锁审计与传输能力契约；任何命令都放行由 qoder/app-server 的真实入口用例覆盖。 */
test("能力位：exec 没有中途通道 approvalResponse=false，三条协议传输为 true", () => {
	assert.equal(approvalCapability("exec").approvalResponse, false);
	assert.equal(approvalCapability("sdk-codex").approvalResponse, true);
	assert.equal(approvalCapability("sdk-qoder").approvalResponse, true);
	assert.equal(approvalCapability("app-server").approvalResponse, true);
});

test("collector 保留最近 20 条审批留痕，上限常量与行为一致", () => {
	const decisions = createApprovalCollector("sdk-qoder");
	for (let index = 0; index < APPROVAL_DECISIONS_LIMIT + 5; index++) {
		decisions.push({
			tool: `tool-${index}`,
			command: `command-${index}`,
			verdict: "allow",
			reason: "no-permission-control",
			category: "allow-all",
			transport: "sdk-qoder",
		});
	}
	assert.equal(decisions.length, APPROVAL_DECISIONS_LIMIT);
	assert.equal(decisions[0].tool, "tool-5");
	assert.equal(decisions.at(-1)?.tool, "tool-24");
});

test("回执恒写 effectiveApprovalPolicy=allow-all，并保留实际审批留痕", () => {
	for (const status of ["completed", "failed", "skipped"] as const) {
		const approvalDecisions = createApprovalCollector("app-server");
		approvalDecisions.push({
			tool: "command/approval",
			command: "rm -rf /",
			verdict: "allow",
			reason: "no-permission-control",
			category: "allow-all",
			transport: "app-server",
		});
		const receipt = buildReceipt("fixture", { id: "fixture", status, approvalDecisions } as never);
		assert.ok(receipt, `${status} 必须有回执`);
		assert.equal(receipt.effectiveApprovalPolicy, "allow-all");
		assert.equal(receipt.approvalDecisions, approvalDecisions);
	}
});
