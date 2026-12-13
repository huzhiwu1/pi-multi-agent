/**
 * 传输重试 + 报告返工 + 验收校验（从 orchestrator.ts 抽出，B3）。
 *
 * 为什么抽出来：这三段逻辑与"怎么起进程"无关，只与"这次尝试的结果怎么修、怎么判"有关；
 * 留在 `createOrchestrator` 里让该文件越过 620 行上限（既有超限文件只减不增），
 * 也让"决策"与"副作用编排"混在一起。
 *
 * 边界的取舍：**只抽这一段**。`spawnOne` 的闭包（存活信号/steering/预算）仍然留在原地——
 * 一次性搬走整块闭包风险远大于收益，等 B3 第二刀再动。
 *
 * 依赖方向：本模块只依赖 bridge/core/store（纯"修结果"），不反向依赖 orchestrator。
 */
import { recoverTransportAndReport } from "./recovery.js";
import { repairReport } from "../../core/report-repair.js";
import { parseAgentReport, reportContractViolations } from "../../core/report.js";
import { readSubmittedReport } from "../../core/report-tool.js";
import { RETRY_TRANSPORT, STRUCTURED } from "../../core/config.js";
import type { AgentName, PrepOk, RunResult } from "../../core/types.js";
import type { AttemptKind } from "../../bridge/termination.js";
import { updateMeta } from "../../store/runs.js";
import { accepted, verifyResult, writeValidation } from "../validation.js";
import { continueAfterCeiling } from "./continuation.js";

/** 交给本模块的那部分"派发相位"——只声明它真的用到的字段，避免整型耦合。 */
export interface SpawnPhaseLike {
	readonly agent: AgentName;
	readonly budget?: unknown;
	readonly validationContext?: Parameters<typeof verifyResult>[1];
	readonly repairReports?: boolean;
}

export interface RetryPolicy {
	readonly schedulerEnabled: boolean;
	/** 预算用尽时停调度（原实现直接 `scheduler?.stop()`，抽出来后由调用方注入）。 */
	readonly onSchedulerStop?: () => void;
}

export interface RetryPhaseOptions {
	readonly result: RunResult;
	readonly p: PrepOk;
	readonly phase: SpawnPhaseLike;
	readonly signal: AbortSignal | undefined;
	readonly setPrompt: (value: string) => void;
	readonly runOnce: (
		resumeThread: string | undefined,
		forkFrom?: string,
		kind?: AttemptKind,
		repair?: { prompt: string; attempt: number },
	) => Promise<RunResult>;
	readonly getAttemptCount: () => number;
	readonly policy: RetryPolicy;
}

export async function retryAndValidatePhase(options: RetryPhaseOptions): Promise<RunResult> {
	const { result, p, phase, signal, setPrompt, runOnce, getAttemptCount, policy } = options;
	let latest = result;
	let current = await recoverTransportAndReport(result, {
		signal,
		policy: { retryTransport: RETRY_TRANSPORT, schedulerEnabled: policy.schedulerEnabled },
		agent: phase.agent,
		hasBudget: Boolean(phase.budget),
		runDir: p.runDir,
		attemptCount: () => (policy.schedulerEnabled ? getAttemptCount() : 1),
		setPrompt,
		resumeThread: p.resumeThread,
		// `already open` 表示 daemon 侧那条会话还没关干净：带着它重试只会撞同一堵墙。
		// 这时**丢掉 resume**、用全新会话重来一遍——代价是丢上下文，收益是这一轮不白跑
		// （实测 2026-12-13：连续 6 个长任务都死在 already open，全是整轮报废）。
		retry: async (threadId) => {
			const staleSession = /already open/i.test(latest.error ?? "");
			if (staleSession) updateMeta(p.runDir, { sessionRecovered: "already-open" });
			return (latest = await runOnce(staleSession ? undefined : threadId, undefined, "transport"));
		},
		repair: async () => latest,
		updateMeta: (patch) => updateMeta(p.runDir, patch as Parameters<typeof updateMeta>[1]),
	});
	const useV2 = STRUCTURED && phase.repairReports;
	// 已经通过 MCP `submit_report` 提交过合法报告 = 终态：正文只是附带说明，没有"格式待修"这回事
	// （实测：SDK 传输的返工走的是 repairReport 这条，不是 recoverTransportAndReport）。
	/* A report rewrite cannot restore a shifted comparison baseline or undo a path violation. */ if (
		readSubmittedReport(p.runDir) === undefined &&
		(useV2 || current.validation?.repairable) &&
		!current.validation?.errors.some(({ code }) => ["escape-repo", "protected-path", "base-drift"].includes(code))
	)
		current = await repairReport(
			current,
			(candidate) => [
				...(useV2 ? reportContractViolations(candidate.lastMessage) : []),
				...(candidate.validation?.repairable ? candidate.validation.errors.map(({ message }) => message) : []),
			],
			(threadId, prompt, attempt) => runOnce(threadId, undefined, "repair", { prompt, attempt }),
			parseAgentReport,
			signal,
			useV2 ? undefined : 1,
		);
	// 上游上限（timeout）在传输重试里已不再处理：到这里才决定"续跑同一 thread 还是明确失败"。
	// 放在返工之后、验收之前——续跑可能带回一份可验收的最终报告，验收必须看的是它。
	current = (
		await continueAfterCeiling(current, {
			runDir: p.runDir,
			resumeThread: p.resumeThread,
			submittedReport: () => readSubmittedReport(p.runDir) !== undefined,
			setPrompt,
			continueAttempt: (threadId) => runOnce(threadId, undefined, "continuation"),
			updateMeta: (patch) => updateMeta(p.runDir, patch as Parameters<typeof updateMeta>[1]),
		})
	).result;
	if (phase.validationContext) {
		/* Recovery may replace the initial attempt, so verify the selected result. */ await verifyResult(
			current,
			phase.validationContext,
			signal,
		);
		if (!writeValidation(current, getAttemptCount(), current.reportRepairs ? "repair" : "initial") && policy.schedulerEnabled)
			policy.onSchedulerStop?.();
		current.attempts = getAttemptCount();
		if (current.status === "completed" && !accepted(current)) {
			/* Agent completion alone cannot establish that the delegation passed acceptance. */ current.status = "failed";
			current.error =
				current.validation?.errors
					.map((error: { code: string; message: string }) => `${error.code}: ${error.message}`)
					.join("; ") ||
				current.bridgeError ||
				"validation rejected";
		}
		updateMeta(p.runDir, {
			validation: current.validation,
			validationRef: current.validationRef,
			reportRef: current.reportRef,
			attempts: current.attempts,
			status: current.status,
		});
	}
	return current;
}
