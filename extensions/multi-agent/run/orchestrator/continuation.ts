/**
 * 上游单次会话上限（约 13 分钟）到了之后的「续跑同一 thread」相位。
 *
 * 解决什么：qoder 上游每次会话活不过 ~13 分钟（SIGTERM + exitCode 143），大任务会
 * 被砍成 timeout。之前的处置是走传输重试（重新派发），等于把已完成的工作再跑一遍。
 * 这里把 timeout 从传输重试里拿出来：有 threadId 就续跑同一 thread，没有就明确失败。
 *
 * 边界：本模块只做"要不要续、续几次、怎么收尾"的判定与编排，不碰进程与传输；
 * 续跑复用调用方注入的 `continueAttempt(threadId)`（即 orchestrator 里既有的
 * `runOnce(threadId)` 路径，不新造重试）。与 retry-phase 的契约：它先跑（传输自愈 +
 * 报告返工），本相位接它的结果；与 store 的契约：progress.log（logs.ts）、
 * meta.json（updateMeta）、回执（RunResult.continuations / endReason）各留一行痕。
 */
import { readAgentMaxContinuations } from "../../core/config.js";
import type { RunResult } from "../../core/types.js";
import { appendContinuationDetail } from "../../store/logs.js";

/** 续跑提示词：不许重读 brief/仓库、不许重做已完成的部分——上下文在同一个 thread 里。 */
export const CONTINUATION_PROMPT = "继续上一次未完成的同一任务：你已有完整上下文，不要重读仓库或 brief；已完成的部分不要重做";

export interface ContinuationContext {
	/** 续跑次数上限；省略时读 PI_AGENT_MAX_CONTINUATIONS（默认 6）。 */
	readonly maxContinuations?: number;
	/** 派发时指定的 resume（spec.resume）：result.threadId 拿不到时的续跑兜底。 */
	readonly resumeThread?: string;
	readonly runDir: string;
	readonly submittedReport: () => boolean;
	readonly setPrompt: (prompt: string) => void;
	/** 复用既有 retry(threadId) 路径：同一 runOnce，只是换 threadId 与 prompt。 */
	readonly continueAttempt: (threadId: string) => Promise<RunResult>;
	readonly updateMeta: (patch: Record<string, unknown>) => void;
}

export interface ContinuationOutcome {
	result: RunResult;
	continuations: number;
}

export async function continueAfterCeiling(initial: RunResult, ctx: ContinuationContext): Promise<ContinuationOutcome> {
	const maxContinuations = ctx.maxContinuations ?? readAgentMaxContinuations();
	let current = initial;
	let continuations = 0;
	// 判据三件套（任务口径）：上游上限 + 回执未提交 + 有可续的 thread。已提交报告 = 终态，不再续。
	while (
		current.status === "timeout" &&
		!ctx.submittedReport() &&
		(current.threadId ?? ctx.resumeThread) !== undefined &&
		continuations < maxContinuations
	) {
		// 循环条件刚判过"两者至少有一个"，这里只是把并集收窄成单个值。
		const threadId = (current.threadId ?? ctx.resumeThread)!;
		continuations += 1;
		appendContinuationDetail(ctx.runDir, continuations, threadId);
		ctx.setPrompt(CONTINUATION_PROMPT);
		current = await ctx.continueAttempt(threadId);
		current.continuations = continuations;
		// 每次续跑都留痕：进程死在循环中间时，meta 也能回答"续到第几次了"。
		ctx.updateMeta({ continuations, status: current.status });
	}
	if (current.status !== "timeout" || ctx.submittedReport()) return { result: current, continuations };
	if ((current.threadId ?? ctx.resumeThread) === undefined) {
		// 拿不到 threadId 时不许假装续跑，也不许退回从头重派（重派=把已完成的工作再跑一遍）：
		// 直接失败，回执靠 endReason 与普通失败区分。
		current.status = "failed";
		current.error = "上游上限到了但拿不到 threadId，无法续跑";
		current.endReason = "upstream-ceiling";
		return { result: current, continuations };
	}
	// 次数用尽：以当前状态收尾（不改终态），error 说清"不是没续，是续到上限还没完"。
	if (continuations > 0) current.error = `连续续跑 ${continuations} 次仍未完成`;
	return { result: current, continuations };
}
