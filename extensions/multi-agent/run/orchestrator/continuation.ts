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
import { statSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDLE_TIMEOUT_SEC, readAgentMaxContinuations } from "../../core/config.js";
import type { RunResult } from "../../core/types.js";
import { appendContinuationDetail } from "../../store/logs.js";

/** 续跑提示词：不许重读 brief/仓库、不许重做已完成的部分——上下文在同一个 thread 里。 */
export const CONTINUATION_PROMPT = "继续上一次未完成的同一任务：你已有完整上下文，不要重读仓库或 brief；已完成的部分不要重做";

/**
 * 会话被 daemon 占住（`already open`）时的唯一出路：**换新会话**。
 *
 * 为什么要重读 brief：新会话没有上文，只给一句"继续"它什么也做不了。代价是重读一次 brief，
 * 收益是不把已经干了十几分钟的活整轮扔掉（实测 2026-12-13：780s 上限后续跑撞 `already open`，
 * 10ms 报废，工作区里已经有一半改动）。
 */
export const freshSessionPrompt = (briefPath: string): string =>
	`上一个会话已失效（daemon 拒绝复用），请换新会话继续同一个任务：先读 ${briefPath} 恢复要求，` +
	"再看 run 目录里的 last.md / progress.log 了解已做到哪，不要重做已完成的部分";

export interface ContinuationContext {
	/** 续跑次数上限；省略时读 PI_AGENT_MAX_CONTINUATIONS（默认 6）。 */
	readonly maxContinuations?: number;
	/** 跨 attempt 无活动阈值；省略时读 PI_AGENT_IDLE_TIMEOUT_SEC（默认 1800 秒）。 */
	readonly idleMs?: number;
	/** 测试可注入时钟与持久化活动时间，生产默认读 events.jsonl 的 mtime。 */
	readonly now?: () => number;
	readonly lastActivityAt?: () => number;
	/** 派发时指定的 resume（spec.resume）：result.threadId 拿不到时的续跑兜底。 */
	readonly resumeThread?: string;
	readonly runDir: string;
	readonly submittedReport: () => boolean;
	readonly setPrompt: (prompt: string) => void;
	/** 复用既有 retry(threadId) 路径：同一 runOnce，只是换 threadId 与 prompt。传 undefined = 新会话。 */
	readonly continueAttempt: (threadId?: string) => Promise<RunResult>;
	readonly updateMeta: (patch: Record<string, unknown>) => void;
}

export interface ContinuationOutcome {
	result: RunResult;
	continuations: number;
}

function eventsLastActivityAt(runDir: string, fallback: () => number): number {
	// heartbeat 在 attempt 结束时也会刷新，不能代表最后一次上游事件；events.jsonl 只在收到事件时写入。
	return statSync(join(runDir, "events.jsonl"), { throwIfNoEntry: false })?.mtimeMs ?? fallback();
}

export async function continueAfterCeiling(initial: RunResult, ctx: ContinuationContext): Promise<ContinuationOutcome> {
	const maxContinuations = ctx.maxContinuations ?? readAgentMaxContinuations();
	const idleMs = ctx.idleMs ?? AGENT_IDLE_TIMEOUT_SEC * 1000;
	const now = ctx.now ?? Date.now;
	const lastActivityAt = ctx.lastActivityAt ?? (() => eventsLastActivityAt(ctx.runDir, now));
	let current = initial;
	let continuations = 0;
	let toolCount = initial.commands.length;
	const finish = (endReason: "idle-stalled" | "no-progress", error: string): ContinuationOutcome => {
		current.status = "failed";
		current.error = error;
		current.endReason = endReason;
		ctx.updateMeta({ status: current.status, error, endReason });
		return { result: current, continuations };
	};
	// 判据三件套（任务口径）：上游上限 + 回执未提交 + 有可续的 thread。已提交报告 = 终态，不再续。
	while (
		current.status === "timeout" &&
		!ctx.submittedReport() &&
		(current.threadId ?? ctx.resumeThread) !== undefined &&
		continuations < maxContinuations
	) {
		const detailLastActivityAt = lastActivityAt();
		ctx.updateMeta({ detailLastActivityAt });
		const idleFor = now() - detailLastActivityAt;
		if (idleMs > 0 && idleFor > idleMs) {
			return finish("idle-stalled", `跨 attempt 已连续 ${Math.round(idleFor / 1000)}s 没有任何事件，停止续跑`);
		}
		// 循环条件刚判过"两者至少有一个"，这里只是把并集收窄成单个值。
		const threadId = (current.threadId ?? ctx.resumeThread)!;
		continuations += 1;
		appendContinuationDetail(ctx.runDir, continuations, threadId);
		ctx.setPrompt(CONTINUATION_PROMPT);
		current = await ctx.continueAttempt(threadId);
		current.continuations = continuations;
		// daemon 侧会话没释放（上限到了没关、或上一个 Pi 进程被 kill -9 留下 state=open）时，
		// 带 resume 再试只会 10ms 撞回同一个错误，而这一轮已经是最后一次续跑机会。
		// 换新会话是唯一出路：上下文丢了，但工作区里的产物还在。
		if (current.status !== "timeout" && /already open/i.test(current.error ?? "")) {
			ctx.updateMeta({ sessionRecovered: "already-open", error: current.error });
			if (continuations < maxContinuations) {
				continuations += 1;
				appendContinuationDetail(ctx.runDir, continuations, "fresh-session");
				ctx.setPrompt(freshSessionPrompt(join(ctx.runDir, "briefing.md")));
				current = await ctx.continueAttempt(undefined);
				current.continuations = continuations;
				ctx.updateMeta({ status: current.status, error: current.error, sessionRecovered: "already-open" });
			}
		}
		const toolCountBefore = toolCount;
		// runSdkAttempt 每次都新建 RunResult，commands 只含本 attempt；累计后才能比较续跑前后总量。
		toolCount += current.commands.length;
		// 每次续跑都留痕：进程死在循环中间时，meta 也能回答"续到第几次了"与最后事件时间。
		ctx.updateMeta({ continuations, status: current.status, detailLastActivityAt: lastActivityAt() });
		// 正常完成即使没有新工具也有效；只有仍卡在上游上限时，零工具增量才说明续跑没有进展。
		if (current.status === "timeout" && !ctx.submittedReport() && toolCount <= toolCountBefore) {
			return finish("no-progress", `第 ${continuations} 次续跑没有产生新的工具调用，停止续跑`);
		}
	}
	// **报告已提交 = 这轮其实干完了**：上游的 780s 上限打在 daemon 侧残留会话上，
	// 而 agent 早已把报告交回来（实测 2026-12-13：board-awaiting 任务交完报告后
	// 仍被记成 timeout，产物齐全却整轮判废，只能人工重派）。
	// 判据用"有没有交报告"而不是"传输说什么"：报告是 agent 的交付物，它比退出码更可信。
	// 真正的失败（没交报告、也没 threadId）仍走下面两条路径。
	if (current.status === "timeout" && ctx.submittedReport()) {
		current.status = "completed";
		current.error = undefined;
		ctx.updateMeta({ status: current.status, error: undefined });
		return { result: current, continuations };
	}
	if (current.status !== "timeout") return { result: current, continuations };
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
