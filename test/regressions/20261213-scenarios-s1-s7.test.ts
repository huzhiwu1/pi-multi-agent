/**
 * DESIGN-AGENT-FULL-ACCESS §5 的 S1–S7 场景契约。
 *
 * 假 CLI 通过 app-server-fixture 走真实握手、事件解析、attempt-watch 与续跑编排；
 * 不访问真实账户或网络。S3/S4 直接驱动跨 attempt 关卡，因为协议层拿不到 threadId
 * 会在 turn 开始前失败，无法伪造出“已到上限但没有 threadId”的原始事件序列。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAppServerPool, type AppServerPool } from "../../extensions/multi-agent/bridge/app-server-pool.js";
import { selectTransport } from "../../extensions/multi-agent/bridge/transport.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";
import { createOrchestrator } from "../../extensions/multi-agent/run/orchestrator.js";
import { continueAfterCeiling } from "../../extensions/multi-agent/run/orchestrator/continuation.js";
import { runSelectedAttempt } from "../../extensions/multi-agent/run/orchestrator/sdk-attempt.js";
import { threadLeaseHolder } from "../../extensions/multi-agent/run/thread-lease.js";
import { updateMeta } from "../../extensions/multi-agent/store/run-meta.js";
import { buildReceipt, readReceipt } from "../../extensions/multi-agent/store/receipt.js";
import { preflightParameters } from "../../extensions/multi-agent/ui/delegate-schema.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../helpers/app-server-fixture.js";

const completedReport = {
	status: "completed",
	summary: "scenario completed",
	report: "scenario evidence",
	changedFiles: [],
	tests: "fixture verification passed",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
};

function scenarioRoot(context: TestContext, prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	context.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/**
 * 场景根必须是**真 git 仓库**：工作区验证默认开，`captureWorkspace` 在非 git 目录里
 * 会 fail-closed（diff-unavailable = 不可验证即不可信）。用假仓库会让用例测到假结论。
 */
function gitRepo(context: TestContext, prefix: string): string {
	const directory = scenarioRoot(context, prefix);
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	]) {
		const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	}
	return directory;
}

function writeFakeCli(directory: string, execSource: string, threadPerCwd = false): string {
	const binPath = join(directory, "fake-codex");
	writeFileSync(
		binPath,
		`#!${process.execPath}\n${threadPerCwd ? 'process.env.APP_SERVER_FIXTURE_THREAD_PER_CWD = "1";\n' : ""}${APP_SERVER_FIXTURE_PRELUDE}\n${execSource}\n}\n`,
		{ mode: 0o755 },
	);
	chmodSync(binPath, 0o755);
	return binPath;
}

function setMaxTurns(context: TestContext, value: string): void {
	const previous = process.env.PI_AGENT_MAX_TURNS;
	process.env.PI_AGENT_MAX_TURNS = value;
	context.after(() => {
		if (previous === undefined) delete process.env.PI_AGENT_MAX_TURNS;
		else process.env.PI_AGENT_MAX_TURNS = previous;
	});
}

function useFixtureCodexHome(context: TestContext, directory: string): void {
	const previous = process.env.CODEX_HOME;
	const codexHome = join(directory, "codex-home");
	mkdirSync(codexHome, { recursive: true });
	writeFileSync(join(codexHome, "auth.json"), "{}");
	process.env.CODEX_HOME = codexHome;
	context.after(() => {
		if (previous === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = previous;
	});
}

/** Node 22 在只剩 unref'd attempt-watch 时会提前判定事件循环结束。 */
function holdEventLoop(): () => void {
	const timer = setInterval(() => {}, 100);
	return () => clearInterval(timer);
}

function attemptResult(runDir: string, status: "timeout" | "completed", threadId: string | undefined, toolCount = 0): RunResult {
	return {
		id: "scenario-run",
		name: "scenario",
		agent: "codex",
		status,
		runDir,
		threadId,
		lastMessage: status === "completed" ? "done" : "",
		exitCode: status === "completed" ? 0 : null,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: Array.from({ length: toolCount }, (_, index) => ({ command: `tool-${index}`, exitCode: 0 })),
		messages: [],
		truncated: false,
	};
}

async function executeAppServerAttempt(input: {
	cwd: string;
	binPath: string;
	runDir: string;
	pool: AppServerPool;
	prompt: string;
	resume?: string;
	timeoutMs: number;
}): Promise<RunResult> {
	return runSelectedAttempt(
		{
			agent: "codex",
			binPath: input.binPath,
			configDir: input.cwd,
			cwd: input.cwd,
			runDir: input.runDir,
			label: "s2-ceiling",
			prompt: input.prompt,
			timeoutMs: input.timeoutMs,
			sandboxLabel: "read-only",
		},
		{ spec: { task: "scenario", transport: "app-server" }, resume: input.resume, appServerPool: input.pool },
	);
}

test("S1 自验：成功回执包含命令、allow 审批留痕与合法 steerEffect 形状", async (context) => {
	const directory = gitRepo(context, "scenario-s1-");
	setMaxTurns(context, "1");
	useFixtureCodexHome(context, directory);
	const report = JSON.stringify(completedReport);
	const binPath = writeFakeCli(
		directory,
		`const report = ${JSON.stringify(report)};
console.log(JSON.stringify({type:"fixture.approval", command:"node scripts/quick-check.mjs"}));
console.log(JSON.stringify({type:"item.completed", item:{id:"quick-check", type:"command_execution", command:"node scripts/quick-check.mjs"}}));
console.log(JSON.stringify({type:"item.completed", item:{type:"message", role:"assistant", content:[{type:"text", text:report}]}}));
console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:1, output_tokens:1}}));`,
	);
	const state = createExtensionState(undefined, { runsDir: join(directory, "runs"), questions: false });
	context.after(() => state.appServerPool?.closeAll());
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "run self verification", transport: "app-server", sandbox: "read", binPath, structured: false },
		baseCwd: directory,
	});
	state.appServerPool?.closeAll();
	assert.equal(result.status, "completed", result.error);
	const receipt = readReceipt(result.runDir);
	assert.ok(receipt, "成功派发必须同步落 receipt.json");
	assert.ok(
		receipt.commands.some((entry) => entry.command.includes("quick-check")),
		"自验命令必须进入回执",
	);
	assert.equal(receipt.effectiveApprovalPolicy, "allow-all");
	assert.ok(receipt.approvalDecisions?.some((entry) => entry.verdict === "allow" && entry.command.includes("quick-check")));
	// steerEffect 尚未实现时允许缺省；一旦出现，未 steering 的 run 只能显式记零。
	const steerEffect = (receipt as unknown as { steerEffect?: Record<string, unknown> }).steerEffect;
	if (steerEffect !== undefined) {
		assert.deepEqual(Object.keys(steerEffect).sort(), ["applied", "noVisibleEffect", "total", "unknown"]);
		for (const key of ["total", "applied", "noVisibleEffect", "unknown"]) assert.equal(steerEffect[key], 0);
	}
});

test("S2 换气：假 CLI 到压缩的上游上限后 continuations=1 且 threadId 不变", { timeout: 20_000 }, async (context) => {
	context.after(holdEventLoop());
	const directory = scenarioRoot(context, "scenario-s2-");
	writeFileSync(join(directory, "auth.json"), "{}");
	const report = JSON.stringify(completedReport);
	const binPath = writeFakeCli(
		directory,
		`const report = ${JSON.stringify(report)};
console.log(JSON.stringify({type:"item.completed", item:{id:"continued-tool", type:"command_execution", command:"continue same thread"}}));
console.log(JSON.stringify({type:"item.completed", item:{type:"message", role:"assistant", content:[{type:"text", text:report}]}}));
console.log(JSON.stringify({type:"turn.completed"}));`,
	);
	const pool = createAppServerPool();
	context.after(() => pool.closeAll());
	const runDir = join(directory, "run");
	// 150ms 是 780s 上限的时间压缩；真实 watch 默认 5s 轮询，interrupt 宽限仍是 3s。
	const first = await executeAppServerAttempt({
		cwd: directory,
		binPath,
		runDir,
		pool,
		prompt: "fixture:hang-before-completion",
		timeoutMs: 150,
	});
	assert.equal(first.status, "timeout", first.error);
	assert.ok(first.threadId, "首个 attempt 必须先留下可续跑的 threadId");
	const resumedThreads: string[] = [];
	let continuationPrompt = "";
	const outcome = await continueAfterCeiling(first, {
		runDir,
		maxContinuations: 1,
		submittedReport: () => false,
		setPrompt: (value) => {
			continuationPrompt = value;
		},
		continueAttempt: async (threadId) => {
			resumedThreads.push(threadId ?? "<fresh>");
			return executeAppServerAttempt({
				cwd: directory,
				binPath,
				runDir,
				pool,
				prompt: continuationPrompt,
				resume: threadId,
				timeoutMs: 5000,
			});
		},
		updateMeta: (patch) => updateMeta(runDir, patch),
	});
	assert.equal(outcome.continuations, 1);
	assert.equal(outcome.result.status, "completed", outcome.result.error);
	assert.equal(outcome.result.threadId, first.threadId);
	assert.deepEqual(resumedThreads, [first.threadId]);
	assert.match(continuationPrompt, /继续/);
	assert.match(readFileSync(join(runDir, "progress.log"), "utf8"), /\[continuation 1\]/);
});

test("S3 卡死：跨 attempt 空闲判 idle-stalled，续跑零工具增量判 no-progress", async (context) => {
	const directory = scenarioRoot(context, "scenario-s3-");
	const idleRunDir = join(directory, "idle");
	mkdirSync(idleRunDir, { recursive: true });
	writeFileSync(join(idleRunDir, "events.jsonl"), "{}\n");
	utimesSync(join(idleRunDir, "events.jsonl"), 7, 7);
	const idle = await continueAfterCeiling(attemptResult(idleRunDir, "timeout", "thread-idle"), {
		runDir: idleRunDir,
		now: () => 10_000,
		idleMs: 2_000,
		submittedReport: () => false,
		setPrompt: () => assert.fail("idle-stalled 不应再设置续跑提示词"),
		continueAttempt: async () => assert.fail("idle-stalled 不应再发起续跑"),
		updateMeta: (patch) => updateMeta(idleRunDir, patch),
	});
	assert.equal(idle.result.status, "failed");
	assert.equal(idle.result.endReason, "idle-stalled");
	assert.equal(idle.continuations, 0);
	assert.equal(JSON.parse(readFileSync(join(idleRunDir, "meta.json"), "utf8")).detailLastActivityAt, 7_000);

	const noProgressRunDir = join(directory, "no-progress");
	let continuations = 0;
	const noProgress = await continueAfterCeiling(attemptResult(noProgressRunDir, "timeout", "thread-no-progress"), {
		runDir: noProgressRunDir,
		now: () => 5_000,
		lastActivityAt: () => 4_500,
		idleMs: 10_000,
		submittedReport: () => false,
		setPrompt: () => {},
		continueAttempt: async () => {
			continuations += 1;
			return attemptResult(noProgressRunDir, "timeout", "thread-no-progress");
		},
		updateMeta: (patch) => updateMeta(noProgressRunDir, patch),
	});
	assert.equal(continuations, 1, "零工具增量后不许继续烧续跑预算");
	assert.equal(noProgress.result.status, "failed");
	assert.equal(noProgress.result.endReason, "no-progress");
});

test("S4 无 threadId：直接失败 upstream-ceiling，error 写明无法续跑且不发起续跑", async (context) => {
	const runDir = scenarioRoot(context, "scenario-s4-");
	let continuations = 0;
	const outcome = await continueAfterCeiling(attemptResult(runDir, "timeout", undefined), {
		runDir,
		submittedReport: () => false,
		setPrompt: () => assert.fail("无 threadId 不应生成续跑提示词"),
		continueAttempt: async () => {
			continuations += 1;
			return attemptResult(runDir, "completed", "unexpected-thread");
		},
		updateMeta: (patch) => updateMeta(runDir, patch),
	});
	assert.equal(continuations, 0);
	assert.equal(outcome.continuations, 0);
	assert.equal(outcome.result.status, "failed");
	assert.equal(outcome.result.endReason, "upstream-ceiling");
	assert.match(outcome.result.error ?? "", /无法续跑/);
	assert.equal(buildReceipt(outcome.result.id, outcome.result)?.endReason, "upstream-ceiling");
});

test("S5 并行：两个 run 的 thread lease、worktree、补丁与回执各自完整", { timeout: 20_000 }, async (context) => {
	const directory = gitRepo(context, "scenario-s5-");
	const worktrees: string[] = [];
	context.after(() => {
		for (const worktree of worktrees)
			spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: directory, timeout: 10_000 });
		rmSync(directory, { recursive: true, force: true });
	});
	setMaxTurns(context, "2");
	useFixtureCodexHome(context, directory);
	for (const args of [
		["init", "-q"],
		["-c", "user.email=fixture@example.com", "-c", "user.name=fixture", "commit", "--allow-empty", "-qm", "base"],
	]) {
		const executed = spawnSync("git", args, { cwd: directory, encoding: "utf8", timeout: 10_000 });
		assert.equal(executed.status, 0, executed.stderr);
	}
	const binPath = writeFakeCli(
		directory,
		`const taskName = process.cwd().includes("parallel-alpha") ? "alpha" : process.cwd().includes("parallel-beta") ? "beta" : "unknown";
if (taskName === "unknown") throw new Error("parallel fixture cwd does not identify the task");
// 修复轮（reportOnly）只许输出 JSON 文本：argv 带 -s read-only 即修复 attempt，
// 这时再吐工具事件会被正确判成"报告修复派发调用了工具"（sdk-attempt 的 tool.result 分支）。
const repairing = process.argv.indexOf("-s") >= 0 && process.argv[process.argv.indexOf("-s") + 1] === "read-only";
if (!repairing) {
	require("node:fs").writeFileSync(require("node:path").join(process.cwd(), taskName + ".txt"), taskName + "\\n");
	console.log(JSON.stringify({type:"item.completed", item:{id:taskName + "-write", type:"command_execution", command:"write " + taskName + ".txt"}}));
}
const report = JSON.stringify({...${JSON.stringify(completedReport)}, summary:taskName + " completed", changedFiles:[{path: taskName + ".txt", summary: "wrote " + taskName}]});
console.log(JSON.stringify({type:"item.completed", item:{type:"message", role:"assistant", content:[{type:"text", text:report}]}}));
console.log(JSON.stringify({type:"turn.completed"}));`,
		true,
	);
	const state = createExtensionState(undefined, { runsDir: join(directory, "runs"), questions: false });
	context.after(() => state.appServerPool?.closeAll());
	const results = await createOrchestrator(state.board, state).runBatch({
		tasks: (["alpha", "beta"] as const).map((taskName) => ({
			name: `parallel-${taskName}`,
			task: `write ${taskName}.txt`,
			transport: "app-server" as const,
			sandbox: "workspace",
			worktree: true,
			binPath,
			structured: false,
		})),
		baseCwd: directory,
	});
	state.appServerPool?.closeAll();
	assert.equal(results.length, 2);
	for (const result of results) {
		assert.equal(result.status, "completed", result.error);
		assert.ok(result.worktree, "写任务必须有独立 worktree");
		worktrees.push(result.worktree);
		assert.ok(result.threadId);
		assert.equal(threadLeaseHolder(result.threadId), undefined, "终态必须释放自己的 thread lease");
		const receipt = readReceipt(result.runDir);
		assert.ok(receipt);
		assert.ok(receipt.commands.length > 0);
		assert.ok(existsSync(join(result.runDir, "changes.patch")));
	}
	const [alpha, beta] = results;
	assert.notEqual(alpha.runDir, beta.runDir);
	assert.notEqual(alpha.threadId, beta.threadId, "不同 worktree 必须映射到不同 lease key");
	assert.notEqual(alpha.worktree, beta.worktree);
	assert.equal(existsSync(join(alpha.worktree!, "beta.txt")), false);
	assert.equal(existsSync(join(beta.worktree!, "alpha.txt")), false);
	const alphaPatch = readFileSync(join(alpha.runDir, "changes.patch"), "utf8");
	const betaPatch = readFileSync(join(beta.runDir, "changes.patch"), "utf8");
	assert.match(alphaPatch, /alpha\.txt/);
	assert.doesNotMatch(alphaPatch, /beta\.txt/);
	assert.match(betaPatch, /beta\.txt/);
	assert.doesNotMatch(betaPatch, /alpha\.txt/);
});

test("S6 无 CLI：派发前预检失败，错误同时给出安装与显式配置路径", async (context) => {
	const directory = scenarioRoot(context, "scenario-s6-");
	writeFileSync(join(directory, "auth.json"), "{}");
	const missingBin = join(directory, "missing-codex");
	await assert.rejects(
		selectTransport({
			agent: "codex",
			transport: "app-server",
			appServer: { bin: missingBin, cwd: directory, env: { CODEX_HOME: directory } },
		}),
		(error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			assert.match(message, /请安装 Codex CLI/);
			assert.match(message, /\/agent bin codex <可执行文件路径>/);
			return true;
		},
	);
});

test("S7 降级已删：delegate 入参 schema 硬拒绝 exec 与 sdk-codex", () => {
	// 以 JSON wire schema 为输入，和 Pi 在校验工具参数时看到的是同一份契约。
	const transportSchema = JSON.parse(JSON.stringify(preflightParameters.transport)) as { enum?: string[] };
	assert.deepEqual(transportSchema.enum, ["app-server", "sdk-qoder"]);
	for (const removedTransport of ["exec", "sdk-codex"]) {
		assert.equal(transportSchema.enum.includes(removedTransport), false, `${removedTransport} 不应再被接受或静默换通道`);
	}
});
