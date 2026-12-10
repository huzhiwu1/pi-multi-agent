import type { RunResult } from "../../core/types.js";
import type { AgentName } from "../../core/types.js";
import { applyTransportRetryNotice, reportRepairPrompt, retryTransportFailures, waitForTransportRetry } from "../../bridge/termination.js";
import { appendRetryDetail } from "../../store/logs.js";
import { readSubmittedReport } from "../../core/report-tool.js";
import { shouldRepairReport, shouldRetryTransport } from "./policies.js";

export interface RecoveryContext {
	signal?: AbortSignal;
	policy: { validationEnabled: boolean; retryTransport: boolean; schedulerEnabled: boolean };
	agent: AgentName;
	hasBudget: boolean;
	runDir: string;
	attemptCount: () => number;
	setPrompt: (prompt: string) => void;
	resumeThread?: string;
	retry: (threadId: string | undefined) => Promise<RunResult>;
	/** 报告修复是独立的 attempt 类型（只读 + 无工具），不能复用传输重试 */
	repair: () => Promise<RunResult>;
	updateMeta: (patch: Record<string, unknown>) => void;
}

/**
 * 传输层重试 + 报告修复。
 *
 * 自愈类失败（429 / 超时 / 连接抖动）在这里消化，主会话只看到「已自动重试 N 次」的一行，
 * 不把错误原文灌进上下文（规格 R10）。**不可自愈**的失败（brief 与仓库冲突、白名单越界、
 * 需人决策的 blocked）不在此列，原样上报。
 */
export async function recoverTransportAndReport(initial: RunResult, ctx: RecoveryContext): Promise<RunResult> {
	const recovery = await retryTransportFailures({
		initial,
		maximumRetries: ctx.hasBudget ? 1 : 3,
		shouldRetry: (candidate: RunResult) => shouldRetryTransport(candidate, ctx.signal, ctx.policy),
		beforeRetry: async (candidate: RunResult, attempt: number) => {
			const detail = candidate.error || candidate.lastMessage || `transport failure: ${candidate.status}`;
			appendRetryDetail(ctx.runDir, attempt, detail);
			if (candidate.threadId) ctx.setPrompt("继续上一次未完成的同一任务，不要重读 brief。");
			await waitForTransportRetry(attempt, detail, ctx.signal);
		},
		retry: (candidate: RunResult) => ctx.retry(candidate.threadId ?? ctx.resumeThread),
		afterRetry: (candidate: RunResult, attempt: number) => {
			candidate.attempts = ctx.attemptCount();
			ctx.updateMeta({ attempts: candidate.attempts, automaticRetries: attempt });
		},
	});
	let current = recovery.result;
	if (recovery.retries) {
		current = applyTransportRetryNotice(current, recovery.retries);
		ctx.updateMeta({ error: current.error, automaticRetries: recovery.retries });
	}
	// 已经通过 MCP 提交过合法报告 = 终态：正文里再啰嗦几句不值得再烧一轮返工
	// （实测每条 qoder 任务都多走一次 repair，约 3~5 credits）。
	if (!readSubmittedReport(ctx.runDir) && shouldRepairReport(current, ctx.agent, ctx.signal, ctx.policy)) {
		ctx.setPrompt(reportRepairPrompt(current.lastMessage, current.validation!.errors));
		current = await ctx.repair();
	}
	return current;
}
