import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	approvalCapability,
	approvalPolicyFromEnv,
	decideApproval,
	type ApprovalDecision,
	type ApprovalPolicy,
} from "./approval-policy.js";
import { buildReceipt } from "../store/receipt.js";

/**
 * 审批策略的判定必须从**原始命令文本**走一遍（AGENTS.md「分类/判定类用例」），
 * 并且每类都要有反向断言：白名单内的普通命令不能被误判成 deny，否则等于没放开。
 * 测试在调用时设 env、用完恢复——策略读的是调用时的 PI_MULTI_AGENT_APPROVAL。
 */
function withPolicy(policy: ApprovalPolicy | undefined, run: () => void): void {
	const previous = process.env.PI_MULTI_AGENT_APPROVAL;
	if (policy === undefined) delete process.env.PI_MULTI_AGENT_APPROVAL;
	else process.env.PI_MULTI_AGENT_APPROVAL = policy;
	try {
		run();
	} finally {
		if (previous === undefined) delete process.env.PI_MULTI_AGENT_APPROVAL;
		else process.env.PI_MULTI_AGENT_APPROVAL = previous;
	}
}

/** 建一个带已知 scripts 的临时 package.json，让「已登记脚本放行」的判定不依赖运行时目录。 */
function tempProject(context: { after(cleanup: () => void): void }, scripts: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "approval-policy-"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("① 默认 off：未设开关时任何命令都 deny，reason 固定 approval-off", () => {
	withPolicy(undefined, () => {
		assert.equal(approvalPolicyFromEnv(), "off");
		for (const command of ["git status", "rm -rf /", "pnpm test", "curl https://x", "ls"]) {
			const decision = decideApproval({ command });
			assert.equal(decision.verdict, "deny", `off 档必须 deny：${command}`);
			assert.equal(decision.reason, "approval-off");
			assert.equal(decision.category, "approval-off");
		}
	});
});

test("① 反向：非法开关值回落 off，不因配错就放开", () => {
	withPolicy("allow-everything" as ApprovalPolicy, () => {
		assert.equal(approvalPolicyFromEnv(), "off");
		assert.equal(decideApproval({ command: "git status" }).reason, "approval-off");
	});
});

test("② allowlist：只读 allow、危险 deny、已登记脚本 allow、其余 ask-human", (context) => {
	const cwd = tempProject(context, { test: "node --test", build: "tsc -p tsconfig.json" });
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "git status" }).verdict, "allow");
		const dangerous = decideApproval({ command: "rm -rf /" });
		assert.equal(dangerous.verdict, "deny");
		assert.equal(dangerous.reason, "rm -rf");
		// package.json 登记了 "test" 脚本，故放行；判定走显式 cwd，不依赖运行时目录。
		assert.equal(decideApproval({ command: "pnpm test", cwd }).verdict, "allow");
		// 未登记的脚本不放行：落到 ask-human（deny-by-default 的反面——没登记就不自动准）。
		assert.equal(decideApproval({ command: "pnpm deploy", cwd }).verdict, "ask-human");
		const network = decideApproval({ command: "curl https://x" });
		assert.equal(network.verdict, "ask-human");
		assert.equal(network.reason, "not-allowlisted");
	});
});

test("② allowlist：git push 与写保护区命中黑名单 deny", () => {
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "git push origin main" }).reason, "git push");
		const protectedWrite = decideApproval({ command: "touch x", paths: [".git/config"] });
		assert.equal(protectedWrite.verdict, "deny");
		assert.match(protectedWrite.reason, /^protected-path:/);
	});
});

test("③ ask-human 与 allowlist 对同一输入分类完全一致（不造两套策略）", () => {
	const inputs = [
		{ command: "git status" },
		{ command: "rm -rf /" },
		{ command: "pnpm test" },
		{ command: "curl https://x" },
		{ command: "codex --version" },
		{ command: "git push" },
		{ command: "echo hi" },
		{ command: "cat a | grep b" },
	];
	for (const input of inputs) {
		let allowlistDecision: ApprovalDecision | undefined;
		let askHumanDecision: ApprovalDecision | undefined;
		withPolicy("allowlist", () => {
			allowlistDecision = decideApproval(input);
		});
		withPolicy("ask-human", () => {
			askHumanDecision = decideApproval(input);
		});
		assert.deepEqual(askHumanDecision, allowlistDecision, `两档分类必须一致：${input.command}`);
	}
});

test("④ 能力位：exec 没有中途通道 approvalResponse=false，三条协议传输为 true", () => {
	assert.equal(approvalCapability("exec").approvalResponse, false);
	assert.equal(approvalCapability("sdk-codex").approvalResponse, true);
	assert.equal(approvalCapability("sdk-qoder").approvalResponse, true);
	assert.equal(approvalCapability("app-server").approvalResponse, true);
});

test("⑤ 反向：白名单内的普通命令不能被误判成 deny（否则等于没放开）", (context) => {
	const cwd = tempProject(context, { build: "tsc -p tsconfig.json" });
	withPolicy("allowlist", () => {
		const allowlisted = ["ls", "cat README.md", "git diff", "git log", "git show", "grep foo bar.ts", "codex --version"];
		for (const command of allowlisted) {
			assert.notEqual(decideApproval({ command }).verdict, "deny", `只读/探测不该 deny：${command}`);
		}
		// 已登记脚本同样不能被误判成 deny。
		assert.notEqual(decideApproval({ command: "npm run build", cwd }).verdict, "deny");
		// 出沙箱即使命令只读也降级 ask-human，但仍不是 deny。
		assert.equal(decideApproval({ command: "git status", sandboxEscalation: true }).verdict, "ask-human");
	});
});

test("off 档不改默认回执的字节（开关关着就必须与今天逐字节一致）", () => {
	// 有字节级用例（steering-receipt）锁着回执形状：默认档位写进回执等于改了默认输出。
	const before = process.env.PI_MULTI_AGENT_APPROVAL;
	try {
		delete process.env.PI_MULTI_AGENT_APPROVAL;
		assert.equal(approvalPolicyFromEnv(), "off");
		const off = buildReceipt("c-fixture", { id: "fixture", status: "completed" } as never);
		assert.ok(off, "completed 必须有回执");
		assert.equal("effectiveApprovalPolicy" in off, false, "off 档不许往回执里加字段");
		process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
		const on = buildReceipt("c-fixture", { id: "fixture", status: "completed" } as never);
		assert.equal(on?.effectiveApprovalPolicy, "allowlist", "开了审批就要能回答『这次是谁批的』");
	} finally {
		if (before === undefined) delete process.env.PI_MULTI_AGENT_APPROVAL;
		else process.env.PI_MULTI_AGENT_APPROVAL = before;
	}
});
