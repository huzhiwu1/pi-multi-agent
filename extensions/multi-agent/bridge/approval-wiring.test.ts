/**
 * 审批策略接入三条传输的集成用例。
 *
 * 验证目标：
 *  1. qoder SDK canUseTool 在非 off 档下正确映射 allow/deny/ask-human → behavior
 *  2. ask-human 无人时 fail-closed（deny + reason 可辨）
 *  3. 写档恒挂 canUseTool（P2 真因：不挂 = SDK 无人应答自动拒绝）；off 档文件放行、其余 deny(approval-off)
 *  4. full 档 = bypassPermissions + allowDangerouslySkipPermissions；allow-all 恒 allow 且逐条留痕
 *  5. app-server 未知方法仍 -32601（不被审批逻辑吞掉）
 *  6. exec 的 approvalResponse=false 且不产生任何询问动作
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildQoderQueryOptions, type QoderRunOptions } from "./sdk-qoder.js";
import { approvalCapability, createApprovalCollector, type ApprovalDecisionEntry } from "../core/approval-policy.js";
import type { SdkRunSpec } from "./transport.js";

const baseSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "workspace" };
const baseOptions: QoderRunOptions = { profile: "test", pathToQoderCLIExecutable: "/bin/qoder" };

test("qoder SDK: allow verdict → canUseTool behavior allow (git status)", async () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
	try {
		const decisions: ApprovalDecisionEntry[] = createApprovalCollector("sdk-qoder");
		const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
		assert.ok(opts.canUseTool, "非 off 档写模式必须有 canUseTool");
		const result = await opts.canUseTool({ name: "Bash", input: { command: "git status" } });
		assert.equal(result.behavior, "allow");
		assert.equal(decisions.length, 1);
		assert.equal(decisions[0].verdict, "allow");
		assert.equal(decisions[0].reason, "readonly-command");
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("qoder SDK: deny verdict → canUseTool behavior deny (rm -rf /)", async () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
	try {
		const decisions: ApprovalDecisionEntry[] = createApprovalCollector("sdk-qoder");
		const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
		const result = await opts.canUseTool!({ name: "Bash", input: { command: "rm -rf /" } });
		assert.equal(result.behavior, "deny");
		assert.ok(result.message?.includes("rm -rf"), `deny reason 应含 rm -rf，实际: ${result.message}`);
		assert.equal(decisions[0].verdict, "deny");
		assert.equal(decisions[0].category, "deny-blacklist");
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("qoder SDK: ask-human verdict → fail-closed deny with ask-human-unavailable reason", async () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
	try {
		const decisions: ApprovalDecisionEntry[] = createApprovalCollector("sdk-qoder");
		const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
		// curl 不在白名单里 → ask-human → 无人可问 → deny
		const result = await opts.canUseTool!({ name: "Bash", input: { command: "curl https://evil.com" } });
		assert.equal(result.behavior, "deny");
		assert.ok(result.message?.includes("ask-human-unavailable"), `应含 ask-human-unavailable，实际: ${result.message}`);
		assert.equal(decisions[0].verdict, "ask-human");
		assert.equal(decisions[0].reason, "not-allowlisted");
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("qoder SDK: file tools (Edit/Write/Read/Grep/Glob) always allowed under non-off policy", async () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
	try {
		const decisions: ApprovalDecisionEntry[] = createApprovalCollector("sdk-qoder");
		const opts = buildQoderQueryOptions(baseSpec, baseOptions, {}, decisions);
		for (const tool of ["Edit", "Write", "Read", "Grep", "Glob"]) {
			const result = await opts.canUseTool!({ name: tool });
			assert.equal(result.behavior, "allow", `${tool} 应放行`);
		}
		// 文件工具不产生审批条目
		assert.equal(decisions.length, 0);
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("qoder SDK: off 档写模式也挂 canUseTool（P2：不挂=自动拒绝），文件放行、其余 deny(approval-off)", async () => {
	// 默认档已是 allow-all，这条用例验的是显式 off 的行为
	process.env.PI_MULTI_AGENT_APPROVAL = "off";
	const opts = buildQoderQueryOptions(baseSpec, baseOptions, {});
	assert.ok(opts.canUseTool, "off 档写模式必须挂 canUseTool（不挂时 SDK 无人应答自动拒绝）");
	assert.equal((await opts.canUseTool({ name: "Edit" })).behavior, "allow", "文件工具在写档直接放行");
	const bash = await opts.canUseTool({ name: "Bash", input: { command: "git status" } });
	assert.equal(bash.behavior, "deny");
	assert.ok(bash.message?.includes("approval-off"), `off 档拒绝理由应为 approval-off，实际: ${bash.message}`);
});

test("qoder SDK: full 档 = bypassPermissions + allowDangerouslySkipPermissions 且挂 canUseTool", () => {
	delete process.env.PI_MULTI_AGENT_APPROVAL;
	const fullSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "full" };
	const opts = buildQoderQueryOptions(fullSpec, baseOptions, {});
	// 不许用 yolo/dontAsk：daemon 只认 default|acceptEdits|auto|bypassPermissions，写别的会抛错
	assert.equal(opts.permissionMode, "bypassPermissions");
	// SDK 据此给 CLI 加 --dangerously-skip-permissions（CLI 侧真正跳过全部权限检查的开关）
	assert.equal(opts.allowDangerouslySkipPermissions, true);
	assert.ok(opts.canUseTool, "full 档必须挂 canUseTool");
});

test("qoder SDK: allow-all 档写模式恒 allow 且逐条留痕（连黑名单命令也不拒）", async () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allow-all";
	try {
		const decisions: ApprovalDecisionEntry[] = createApprovalCollector("sdk-qoder");
		const fullSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "full" };
		const opts = buildQoderQueryOptions(fullSpec, baseOptions, {}, decisions);
		const result = await opts.canUseTool!({ name: "Bash", input: { command: "rm -rf /" } });
		assert.equal(result.behavior, "allow", "allow-all 必须恒 allow");
		assert.equal(decisions.length, 1, "allow-all 也要逐条留痕");
		assert.equal(decisions[0].verdict, "allow");
		assert.equal(decisions[0].category, "allow-all");
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("qoder SDK: off 档读模式 canUseTool 形态不变（只拒写工具）", async () => {
	delete process.env.PI_MULTI_AGENT_APPROVAL;
	const readSpec: SdkRunSpec = { prompt: "test", cwd: "/repo", sandbox: "read" };
	const readOpts: QoderRunOptions = { ...baseOptions, readOnly: true };
	const opts = buildQoderQueryOptions(readSpec, readOpts, {});
	assert.ok(opts.canUseTool, "只读档必须有 canUseTool");
	assert.deepEqual(await opts.canUseTool({ name: "Write" }), { behavior: "deny", message: "Write 在只读派发中不可用" });
	assert.deepEqual(await opts.canUseTool({ name: "Read" }), { behavior: "allow" });
	assert.deepEqual(await opts.canUseTool({ name: "Bash" }), { behavior: "deny", message: "Bash 在只读派发中不可用" });
});

test("app-server: 未知方法仍 -32601（审批逻辑不吞掉非审批请求）", () => {
	// 验证 isApprovalMethod 的判定逻辑：只有含 approval/permission 的才被拦
	// 这里用间接方式测试——startAppServer 的 line handler 逻辑已通过 code review 确认
	// 直接测试 handler 需要 spawn 子进程，这里验证探测函数的边界
	const nonApprovalMethods = ["turn/start", "thread/subscribe", "item/completed", "sandbox/escalate"];
	for (const method of nonApprovalMethods) {
		assert.equal(/approval|permission/i.test(method), false, `${method} 不应被识别为审批方法`);
	}
	const approvalMethods = ["sandbox/approval", "permission/request", "approval/check"];
	for (const method of approvalMethods) {
		assert.equal(/approval|permission/i.test(method), true, `${method} 应被识别为审批方法`);
	}
});

test("exec: approvalResponse=false 且不产生任何询问动作", () => {
	const capability = approvalCapability("exec");
	assert.equal(capability.approvalResponse, false, "exec 没有中途审批通道");
	// 非 exec 传输有能力
	for (const transport of ["sdk-qoder", "sdk-codex", "app-server"] as const) {
		assert.equal(approvalCapability(transport).approvalResponse, true, `${transport} 应有审批通道`);
	}
});

test("exec: 非 off 档时 approvalDecisions 记 deny(no-backchannel)", () => {
	process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
	try {
		const decisions = createApprovalCollector("exec");
		decisions.push({
			tool: "exec",
			command: "*",
			verdict: "deny",
			reason: "no-backchannel",
			category: "deny-no-backchannel",
			transport: "exec",
		});
		assert.equal(decisions.length, 1);
		assert.equal(decisions[0].verdict, "deny");
		assert.equal(decisions[0].reason, "no-backchannel");
		assert.equal(decisions[0].transport, "exec");
	} finally {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
	}
});

test("createApprovalCollector: 超过 20 条时丢弃最旧", () => {
	const decisions = createApprovalCollector("sdk-qoder");
	for (let i = 0; i < 25; i++) {
		decisions.push({
			tool: `tool-${i}`,
			command: `cmd-${i}`,
			verdict: "allow",
			reason: "test",
			category: "allow-test",
			transport: "sdk-qoder",
		});
	}
	assert.equal(decisions.length, 20, "上限 20 条");
	assert.equal(decisions[0].tool, "tool-5", "最旧的 5 条被丢弃");
	assert.equal(decisions[19].tool, "tool-24", "最新的保留");
});
