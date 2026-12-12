/**
 * 跨 attempt 续跑关卡的契约用例。
 *
 * 输入使用真实的 RunResult.commands 与持久化 meta.json，而不是预设关卡结论：
 * idle-stalled 由原始时间戳算出，no-progress 由续跑前后的工具数差值算出。
 * 与 attempt-watch.test.ts 的边界：那里只守单次上游上限，这里守整个续跑生命周期。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RunResult } from "../../core/types.js";
import { updateMeta } from "../../store/run-meta.js";
import { continueAfterCeiling, type ContinuationContext } from "./continuation.js";

function makeAttemptResult(runDir: string, status: "timeout" | "completed", toolCount = 0): RunResult {
	return {
		id: "run-gates",
		name: "continuation-gates",
		agent: "qoder",
		status,
		runDir,
		threadId: "thread-gates",
		lastMessage: status === "completed" ? "done" : "",
		exitCode: null,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: Array.from({ length: toolCount }, (_, index) => ({ command: `tool-${index}`, exitCode: 0 })),
		messages: [],
		truncated: false,
	};
}

function createGateContext(
	runDir: string,
	continueAttempt: ContinuationContext["continueAttempt"],
	overrides: Partial<ContinuationContext> = {},
): ContinuationContext {
	return {
		runDir,
		maxContinuations: 6,
		idleMs: 1_000,
		now: () => 5_000,
		lastActivityAt: () => 4_500,
		submittedReport: () => false,
		setPrompt: () => {},
		continueAttempt,
		updateMeta: (patch) => updateMeta(runDir, patch),
		...overrides,
	};
}

test("第一次续跑没有新增工具调用：立即停止且 endReason=no-progress", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-no-progress-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	let attempts = 0;
	const outcome = await continueAfterCeiling(
		makeAttemptResult(runDir, "timeout"),
		createGateContext(runDir, async () => {
			attempts += 1;
			return makeAttemptResult(runDir, "timeout");
		}),
	);
	assert.equal(attempts, 1, "零增量后不许继续烧后续次数");
	assert.equal(outcome.continuations, 1);
	assert.equal(outcome.result.status, "failed");
	assert.equal(outcome.result.endReason, "no-progress");
});

test("第二次续跑没有新增工具调用：第二次后立即停且 endReason=no-progress", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-second-no-progress-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	let attempts = 0;
	const outcome = await continueAfterCeiling(
		makeAttemptResult(runDir, "timeout", 2),
		createGateContext(runDir, async () => {
			attempts += 1;
			// 第一次只有 1 条本 attempt 命令，但相对累计 2 条仍是新进度；第二次为 0 才是无进度。
			return makeAttemptResult(runDir, "timeout", attempts === 1 ? 1 : 0);
		}),
	);
	assert.equal(attempts, 2);
	assert.equal(outcome.continuations, 2);
	assert.equal(outcome.result.status, "failed");
	assert.equal(outcome.result.endReason, "no-progress");
	assert.match(outcome.result.error ?? "", /第 2 次续跑/);
});

test("跨 attempt 无活动超过阈值：续跑前以 idle-stalled 收尾并持久化活动时间", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-idle-stalled-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const eventsPath = join(runDir, "events.jsonl");
	writeFileSync(eventsPath, "{}\n");
	utimesSync(eventsPath, 7, 7);
	const outcome = await continueAfterCeiling(
		makeAttemptResult(runDir, "timeout"),
		createGateContext(runDir, async () => assert.fail("跨 attempt 已空闲，不许再发起续跑"), {
			now: () => 10_000,
			idleMs: 2_000,
			// 必须清掉 helper 的假活动时间：这条用例要验的正是"从真实 events.jsonl mtime 算出空闲"
			lastActivityAt: undefined,
			setPrompt: () => assert.fail("idle-stalled 不应设置续跑提示词"),
		}),
	);
	assert.equal(outcome.continuations, 0);
	assert.equal(outcome.result.status, "failed");
	assert.equal(outcome.result.endReason, "idle-stalled");
	const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
	assert.equal(meta.detailLastActivityAt, 7_000);
	assert.equal(meta.endReason, "idle-stalled");
});

test("反向断言：续跑有工具进度后正常完成，不误判 no-progress", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "continuation-progress-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	let attempts = 0;
	const outcome = await continueAfterCeiling(
		makeAttemptResult(runDir, "timeout"),
		createGateContext(runDir, async () => {
			attempts += 1;
			return attempts === 1 ? makeAttemptResult(runDir, "timeout", 1) : makeAttemptResult(runDir, "completed");
		}),
	);
	assert.equal(attempts, 2);
	assert.equal(outcome.continuations, 2);
	assert.equal(outcome.result.status, "completed");
	assert.equal(outcome.result.endReason, undefined);
});
