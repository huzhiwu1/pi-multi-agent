/**
 * retry-phase 的三条分支（评审指出：重构后这三条是裸奔的）。
 *
 * 用真实的 validation.ts 与真实的临时目录，只在"起进程"这一层打桩——
 * 抽出来的这段逻辑全部围绕"这次尝试的结果怎么修、怎么判"，打桩太多就测不到真判据了。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PrepOk, RunResult } from "../../core/types.js";
import { retryAndValidatePhase, type RetryPhaseOptions } from "./retry-phase.js";

function baseResult(runDir: string, patch: Partial<RunResult> = {}): RunResult {
	return {
		id: "run-1",
		name: "demo",
		agent: "codex",
		status: "completed",
		runDir,
		lastMessage: "报告正文",
		attempts: 1,
		commands: [],
		tools: 1,
		...patch,
	} as unknown as RunResult;
}

function options(runDir: string, patch: Partial<RetryPhaseOptions> = {}): RetryPhaseOptions {
	return {
		result: baseResult(runDir),
		p: { runId: "run-1", runDir, cwd: runDir } as unknown as PrepOk,
		phase: { agent: "codex" },
		signal: undefined,
		setPrompt: () => {},
		runOnce: async () => {
			throw new Error("runOnce 不该被调用");
		},
		getAttemptCount: () => 1,
		policy: { validationEnabled: false, schedulerEnabled: false },
		...patch,
	};
}

test("基础路径：没有可修的问题时不触发返工（runOnce 零调用）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "retry-phase-"));
	try {
		const result = await retryAndValidatePhase(options(runDir));
		assert.equal(result.status, "completed");
		assert.equal(result.reportRef, undefined, "没有校验上下文就不该写 report-attempt");
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("base-drift / escape-repo 这类错误不返工：重写报告修不回来（评审点名的分支）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "retry-phase-"));
	try {
		let called = 0;
		const result = await retryAndValidatePhase(
			options(runDir, {
				result: baseResult(runDir, {
					validation: {
						repairable: true,
						errors: [{ code: "base-drift", message: "baseline moved" }],
						passed: false,
					} as never,
				}),
				runOnce: async () => {
					called += 1;
					return baseResult(runDir);
				},
			}),
		);
		assert.equal(called, 0, "基线漂移不可能靠重写报告修好，不许白跑一次");
		assert.equal(result.status, "completed");
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("写校验失败 → 停调度（原来闭包 scheduler?.stop() 的等价路径）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "retry-phase-"));
	let stopped = 0;
	try {
		// runDir 不可写（指向一个不存在的深层路径）→ writeValidation 返回 false
		const badRunDir = join(runDir, "missing-dir");
		const result = await retryAndValidatePhase(
			options(runDir, {
				result: baseResult(badRunDir),
				p: { runId: "run-1", runDir: badRunDir, cwd: badRunDir } as unknown as PrepOk,
				phase: { agent: "codex", validationContext: { commands: [] } as never },
				policy: { validationEnabled: true, schedulerEnabled: true, onSchedulerStop: () => (stopped += 1) },
			}),
		);
		assert.equal(stopped, 1, "校验结论落不了盘必须停调度，否则会继续烧额度");
		assert.equal(result.bridgeError, "validation persistence failed");
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});
