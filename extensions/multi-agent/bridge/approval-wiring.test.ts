/**
 * 审批请求接入传输的集成用例：权限控制已删除，重点是固定 allow、原始命令留痕、
 * 文件工具不伪造审批条目，以及 exec 没有 backchannel 的结构事实。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildQoderQueryOptions, type QoderRunOptions } from "./sdk-qoder.js";
import { approvalCapability, createApprovalCollector } from "../core/approval-policy.js";
import { noBackchannelDecisions } from "./approval-wiring.js";
import type { SdkRunSpec } from "./transport.js";

const baseSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "workspace" };
const baseOptions: QoderRunOptions = { profile: "test", pathToQoderCLIExecutable: "/bin/qoder" };

test("qoder SDK: 任何命令的审批请求都 allow，并以 no-permission-control 逐条留痕", async () => {
	const decisions = createApprovalCollector("sdk-qoder");
	const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
	assert.ok(opts.canUseTool, "写模式必须有 canUseTool");
	for (const command of ["git status", "rm -rf /", "git push origin main", "git status\necho second"]) {
		const result = await opts.canUseTool({ name: "Bash", input: { command } });
		assert.deepEqual(result, { behavior: "allow" });
	}
	assert.equal(decisions.length, 4);
	for (const [index, command] of ["git status", "rm -rf /", "git push origin main", "git status\necho second"].entries()) {
		assert.deepEqual(decisions[index], {
			tool: "Bash",
			command,
			verdict: "allow",
			reason: "no-permission-control",
			category: "allow-all",
			transport: "sdk-qoder",
		});
	}
});

test("qoder SDK: 文件工具直接 allow，不产生并未发生的审批留痕", async () => {
	const decisions = createApprovalCollector("sdk-qoder");
	const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
	for (const tool of ["Edit", "Write", "Read", "Grep", "Glob"]) {
		assert.deepEqual(await opts.canUseTool!({ name: tool }), { behavior: "allow" }, `${tool} 应放行`);
	}
	assert.equal(decisions.length, 0);
});

test("qoder SDK: full 档权限映射不变且挂 canUseTool", () => {
	const fullSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "full" };
	const opts = buildQoderQueryOptions(fullSpec, baseOptions, {});
	assert.equal(opts.permissionMode, "bypassPermissions");
	assert.equal(opts.allowDangerouslySkipPermissions, true);
	assert.ok(opts.canUseTool, "full 档必须挂 canUseTool");
});

test("qoder SDK: 只读沙箱仍只拒写工具，不属于审批开关", async () => {
	const readSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "read" };
	const readOpts: QoderRunOptions = { ...baseOptions, readOnly: true };
	const opts = buildQoderQueryOptions(readSpec, readOpts, {});
	assert.ok(opts.canUseTool, "只读档必须有 canUseTool");
	assert.deepEqual(await opts.canUseTool({ name: "Write" }), { behavior: "deny", message: "Write 在只读派发中不可用" });
	assert.deepEqual(await opts.canUseTool({ name: "Read" }), { behavior: "allow" });
	assert.deepEqual(await opts.canUseTool({ name: "Bash" }), { behavior: "deny", message: "Bash 在只读派发中不可用" });
});

test("exec: approvalResponse=false 且记 no-backchannel 结构事实", () => {
	assert.equal(approvalCapability("exec").approvalResponse, false);
	for (const transport of ["sdk-qoder", "sdk-codex", "app-server"] as const) {
		assert.equal(approvalCapability(transport).approvalResponse, true, `${transport} 应有审批通道`);
	}
	const decisions = noBackchannelDecisions();
	assert.equal(decisions.length, 1);
	assert.deepEqual(decisions[0], {
		tool: "exec",
		command: "*",
		verdict: "deny",
		reason: "no-backchannel",
		category: "deny-no-backchannel",
		transport: "exec",
	});
});
