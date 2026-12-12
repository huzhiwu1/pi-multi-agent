import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	approvalCapability,
	approvalPolicyFromEnv,
	createApprovalCollector,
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

test("① 默认 allow-all：不设开关时一律放行（用户裁决：不设审批闸门）", () => {
	withPolicy(undefined, () => {
		assert.equal(approvalPolicyFromEnv(), "allow-all");
		for (const command of ["git status", "rm -rf /", "pnpm test", "curl https://x", "ls"]) {
			const decision = decideApproval({ command });
			assert.equal(decision.verdict, "allow", `默认档必须放行：${command}`);
			assert.equal(decision.category, "allow-all");
		}
	});
});

test("① 反向：显式 off 才全拒（收回去的那条路）", () => {
	withPolicy("off", () => {
		assert.equal(approvalPolicyFromEnv(), "off");
		for (const command of ["git status", "rm -rf /"]) {
			const decision = decideApproval({ command });
			assert.equal(decision.verdict, "deny");
			assert.equal(decision.reason, "approval-off");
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

test("⑥ allow-all：任何命令都恒 allow，reason/category 固定 allow-all（连黑名单也不看）", () => {
	withPolicy("allow-all", () => {
		assert.equal(approvalPolicyFromEnv(), "allow-all");
		for (const command of ["git status", "rm -rf /", "git push origin main", "curl https://x", "ls -1 | head -3"]) {
			const decision = decideApproval({ command });
			assert.equal(decision.verdict, "allow", `allow-all 必须恒 allow：${command}`);
			assert.equal(decision.reason, "allow-all");
			assert.equal(decision.category, "allow-all");
		}
	});
});

test("⑥ allow-all：放行也逐条进 collector 留痕（放行不许静默）", () => {
	withPolicy("allow-all", () => {
		const decisions = createApprovalCollector("sdk-qoder");
		const decision = decideApproval({ command: "pnpm test" });
		decisions.push({
			tool: "Bash",
			command: "pnpm test",
			verdict: decision.verdict,
			reason: decision.reason,
			category: decision.category,
			transport: "sdk-qoder",
		});
		assert.equal(decisions.length, 1, "allow-all 也要留痕");
		assert.equal(decisions[0].verdict, "allow");
		assert.equal(decisions[0].category, "allow-all");
	});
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

test("回执归属：off 档不写字段，非 off 档必须写（默认 allow-all 也写）", () => {
	// 有字节级用例（steering-receipt）锁着回执形状：默认档位写进回执等于改了默认输出。
	const before = process.env.PI_MULTI_AGENT_APPROVAL;
	try {
		process.env.PI_MULTI_AGENT_APPROVAL = "off";
		assert.equal(approvalPolicyFromEnv(), "off");
		const off = buildReceipt("c-fixture", { id: "fixture", status: "completed" } as never);
		assert.ok(off, "completed 必须有回执");
		assert.equal("effectiveApprovalPolicy" in off, false, "off 档不许往回执里加字段");
		delete process.env.PI_MULTI_AGENT_APPROVAL;
		const byDefault = buildReceipt("c-fixture", { id: "fixture", status: "completed" } as never);
		assert.equal(byDefault?.effectiveApprovalPolicy, "allow-all", "默认档要能回答『这次是谁批的』");
		process.env.PI_MULTI_AGENT_APPROVAL = "allowlist";
		const on = buildReceipt("c-fixture", { id: "fixture", status: "completed" } as never);
		assert.equal(on?.effectiveApprovalPolicy, "allowlist", "开了审批就要能回答『这次是谁批的』");
	} finally {
		if (before === undefined) delete process.env.PI_MULTI_AGENT_APPROVAL;
		else process.env.PI_MULTI_AGENT_APPROVAL = before;
	}
});

test("反例：换行是命令分隔符，含换行的命令不得自动放行", () => {
	// 实测漏洞：`git status\necho pwned` 曾因只切首个 token 被判 allow——第二条命令完全不受审。
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "git status\necho pwned" }).verdict, "ask-human");
		// 含 rm -rf 的那条会被黑名单先命中（deny），比 ask-human 更安全，只要不是 allow
		assert.notEqual(decideApproval({ command: "ls\rrm -rf /" }).verdict, "allow");
	});
});

test("反例：只读 git 带写文件选项时不得自动放行", () => {
	// `git log --output=<任意路径> --format=<自选内容>` 是文档化写盘行为，不是只读。
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "git log --output=/home/u/.bashrc --format=x" }).verdict, "ask-human");
		assert.equal(decideApproval({ command: "git status" }).verdict, "allow", "无选项的只读 git 仍要放行");
		assert.equal(decideApproval({ command: "git diff --stat" }).verdict, "ask-human", "带任何选项一律人确认");
	});
});

test("反例：裸 npm install 不得借『已登记脚本』放行（会跑依赖的 postinstall）", (context) => {
	const cwd = tempProject(context, { install: "echo hi", build: "tsc" });
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "npm install", cwd }).verdict, "ask-human", "生命周期动作不受本地 scripts 约束");
		assert.equal(decideApproval({ command: "npm run install", cwd }).verdict, "allow", "显式 run 才算已登记脚本");
		assert.equal(decideApproval({ command: "pnpm test", cwd }).verdict, "ask-human", "scripts 里没有 test 就不放行");
	});
});

test("反例：普通 rm 是 ask-human 不是 deny；大写 -R 漏判也只能落到 ask-human", () => {
	// 方向必须安全：判定不足 → 问人；绝不能把普通命令直接 deny，也不能把递归强删放行。
	withPolicy("allowlist", () => {
		assert.equal(decideApproval({ command: "rm -f x" }).verdict, "ask-human");
		assert.notEqual(decideApproval({ command: "rm -R -f build" }).verdict, "allow");
		assert.equal(decideApproval({ command: "rm -rf build" }).verdict, "deny");
	});
});
