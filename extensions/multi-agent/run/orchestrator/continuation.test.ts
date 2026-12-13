/**
 * W2 续跑相位（continuation.ts）的用例：上游上限到了之后"续跑同一 thread"而不是从头重派。
 *
 * 三条任务用例 + 一条反向断言（回执已提交 = 终态，不许续跑）。判定类用例的规矩
 * （AGENTS.md）：输入是原始形态——①走真实的 runSdkAttempt（假 CLI 出事件后挂住，
 * 真 attempt-watch 到点 abort），而不是手搓 `feedback.quotaExhausted` 式的假输入。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

/**
 * Node 22 的坑（CI 就是 22）：继续/收工判据依赖的定时器是 unref'd（生产上不该拦进程退出），
 * 而 await 那个 promise 时事件循环里只剩 unref'd 定时器 → Node 22 判
 * 「Promise resolution is still pending but the event loop has already resolved」，Node 24 会兜住。
 * 所以每个 await 续跑结果的用例都要自己拿一个 ref'd 定时器撑住事件循环。
 */
function holdEventLoop(): () => void {
	const timer = setInterval(() => {}, 100);
	return () => clearInterval(timer);
}
import { shutdownAll, type QoderSdkLike } from "../../bridge/sdk-qoder.js";
import { buildReceipt } from "../../store/receipt.js";
import type { PrepOk, RunResult } from "../../core/types.js";
import { runSdkAttempt } from "./sdk-attempt.js";
import { retryAndValidatePhase } from "./retry-phase.js";
import { CONTINUATION_PROMPT, continueAfterCeiling, type ContinuationContext } from "./continuation.js";

/** 最小可用的 timeout 结果：只填 buildReceipt 与续跑判定真正读的字段。 */
function timeoutResult(runDir: string, patch: Partial<RunResult> = {}): RunResult {
	return {
		id: "run-1",
		name: "demo",
		agent: "qoder",
		status: "timeout",
		runDir,
		lastMessage: "",
		exitCode: null,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		truncated: false,
		...patch,
	};
}

test("假 CLI 出事件后挂住超过上限 → 自动续跑同一 thread，continuations=1", { skip: process.platform === "win32" }, async (context) => {
	context.after(holdEventLoop());
	const cwd = mkdtempSync(join(tmpdir(), "continuation-"));
	context.after(async () => {
		await shutdownAll();
		rmSync(cwd, { recursive: true, force: true });
	});
	const binPath = join(cwd, "qoderclicn");
	symlinkSync(process.execPath, binPath);
	// 先出 session 事件（拿到 threadId）然后挂住：真 attempt-watch 到上限才 abort，
	// interrupt 只负责把挂住的流放掉，不让它变成测试进程的泄漏。
	let release!: () => void;
	const hung = new Promise<void>((resolve) => {
		release = resolve;
	});
	const sdk: QoderSdkLike = {
		accessTokenFromEnv: (name) => name,
		async startDaemon() {
			return {};
		},
		async shutdownDaemon() {},
		query() {
			return {
				async interrupt() {
					release();
				},
				async *[Symbol.asyncIterator]() {
					yield { type: "system", session_id: "fixture-thread" };
					await hung;
				},
			};
		},
	};
	const runDir = join(cwd, "run-1");
	// 判据轮询默认 5s 一次（attempt-watch 的 intervalMs 没有从这里注入的接缝），
	// ceiling 设 150ms：第一次轮询（≈5s）必然触发，用例总时长保持秒级。
	const first = await runSdkAttempt({
		agent: "qoder",
		cwd,
		binPath,
		runDir,
		label: "fixture",
		sandboxLabel: "workspace-write",
		prompt: "report",
		timeoutMs: 150,
		spec: { task: "report" },
		sandbox: "workspace",
		transport: "sdk-qoder",
		loadQoder: async () => sdk,
	});
	assert.equal(first.result.status, "timeout", "上游上限到了必须是 timeout，否则整个判据不成立");
	assert.equal(first.result.threadId, "fixture-thread");

	const calls: { resumeThread: string | undefined; kind: string | undefined }[] = [];
	const prompts: string[] = [];
	const finalResult = await retryAndValidatePhase({
		result: first.result,
		p: { runId: "run-1", runDir, cwd } as unknown as PrepOk,
		phase: { agent: "qoder" },
		signal: undefined,
		setPrompt: (value) => prompts.push(value),
		runOnce: async (resumeThread, _forkSource, kind) => {
			calls.push({ resumeThread, kind });
			return timeoutResult(runDir, { threadId: "fixture-thread", status: "completed", lastMessage: "done", error: undefined });
		},
		getAttemptCount: () => 2,
		policy: { validationEnabled: false, schedulerEnabled: false },
	});
	assert.equal(calls.length, 1, "续跑只允许走 continuation 一次：传输重试与返工都不该碰 timeout");
	assert.equal(calls[0].resumeThread, "fixture-thread", "第二次 attempt 必须复用同一 threadId");
	assert.equal(calls[0].kind, "continuation");
	assert.equal(prompts.length, 1);
	assert.ok(prompts[0].includes("继续"), `第二次 prompt 必须含『继续』，实际：${prompts[0]}`);
	assert.equal(prompts[0], CONTINUATION_PROMPT);
	assert.equal(finalResult.continuations, 1, "continuations 与 automaticRetries 分开计，这里只有 1 次续跑");
	// 留痕对账：发起 1 次续跑 ⇒ progress.log 1 行 + meta 计数 1，缺一即 bug
	const progress = readFileSync(join(runDir, "progress.log"), "utf8");
	assert.match(progress, /\[continuation 1\]/);
	assert.match(progress, /fixture-thread/);
	const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
	assert.equal(meta.continuations, 1);
	const receipt = buildReceipt(finalResult.id, finalResult);
	assert.equal(receipt?.continuations, 1, "回执必须能回答『续跑了几次』");
});

test("拿不到 threadId：不续跑、直接失败，endReason=upstream-ceiling", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	context.after(holdEventLoop());
	const outcome = await continueAfterCeiling(timeoutResult(runDir), {
		runDir,
		submittedReport: () => false,
		setPrompt: () => assert.fail("拿不到 threadId 就不该换续跑 prompt"),
		continueAttempt: async () => assert.fail("拿不到 threadId 不许假装续跑"),
		updateMeta: () => {},
	});
	assert.equal(outcome.continuations, 0);
	assert.equal(outcome.result.status, "failed", "拿不到 threadId = 直接失败，不许退回从头重派");
	assert.match(outcome.result.error ?? "", /拿不到 threadId，无法续跑/);
	assert.equal(outcome.result.endReason, "upstream-ceiling");
	const receipt = buildReceipt(outcome.result.id, outcome.result);
	assert.equal(receipt?.status, "failed");
	assert.equal(receipt?.endReason, "upstream-ceiling", "回执必须写明是哪一种收尾");
});

test("达到 PI_AGENT_MAX_CONTINUATIONS 后停止（env 设成 1），error 写清续跑次数", async (context) => {
	const before = process.env.PI_AGENT_MAX_CONTINUATIONS;
	process.env.PI_AGENT_MAX_CONTINUATIONS = "1";
	context.after(() => {
		if (before === undefined) delete process.env.PI_AGENT_MAX_CONTINUATIONS;
		else process.env.PI_AGENT_MAX_CONTINUATIONS = before;
	});
	const runDir = mkdtempSync(join(tmpdir(), "continuation-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	let calls = 0;
	context.after(holdEventLoop());
	const outcome = await continueAfterCeiling(timeoutResult(runDir, { threadId: "th-1" }), {
		runDir,
		submittedReport: () => false,
		setPrompt: () => {},
		continueAttempt: async () => {
			calls += 1;
			// 本用例验的是次数上限；给这次续跑一个工具增量，避免先命中 no-progress 关卡。
			return timeoutResult(runDir, { threadId: "th-1", commands: [{ command: "make progress", exitCode: 0 }] });
		},
		updateMeta: () => {},
	});
	assert.equal(calls, 1, "上限 1：续跑一次后必须停，不许无限续");
	assert.equal(outcome.continuations, 1);
	assert.equal(outcome.result.status, "timeout", "超上限后以当前状态收尾，不改终态");
	assert.match(outcome.result.error ?? "", /连续续跑 1 次仍未完成/);
});

test("反向断言：报告已提交（终态）就不续跑——timeout 但有 report.json 时收敛成 completed", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const ctx: ContinuationContext = {
		runDir,
		submittedReport: () => true,
		setPrompt: () => assert.fail("已提交报告就不该换 prompt"),
		continueAttempt: async () => assert.fail("已提交报告是终态，不许续跑"),
		updateMeta: () => {},
	};
	context.after(holdEventLoop());
	const outcome = await continueAfterCeiling(timeoutResult(runDir, { threadId: "th-1" }), ctx);
	assert.equal(outcome.continuations, 0);
	// 契约变更（2026-12-13）：以前这里断言 status 仍是 "timeout"——结果是"报告交了却整轮判废"，
	// 现场实测（run mxlfvt60-board-awaiting）：agent 交完报告后 daemon 残留会话撞 780s 上限，
	// 产物齐全却只能人工重派。现在"报告已提交 + 上游上限"直接收敛为 completed。
	assert.equal(outcome.result.status, "completed", "报告交了就是干完了，上游上限打的是残留会话");
	assert.equal(outcome.result.error, undefined);
});
