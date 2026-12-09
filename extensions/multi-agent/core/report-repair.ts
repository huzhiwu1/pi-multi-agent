/**
 * 将最终答复的修复与原任务分开，防止格式错误触发任务重做。
 * 编排负责同线程只读派发、跳过重报的 verify，并保留首次派发的产物。
 * 这里只决定是否续报，以及如何将新报告和审计信息归回原 run。
 */
import type { BridgeEvents } from "../bridge/bridge-events.js";
import type { AgentReport, RunResult } from "./types.js";

export const MAX_REPORT_REPAIRS = 3;

export function shouldRepair(result: RunResult, violations: readonly string[], signal?: AbortSignal): boolean {
	// 取消和超时后不再派发，无线程则无法要求模型只重报原事实。传输失败留给传输策略。
	return (
		!signal?.aborted &&
		result.status === "completed" &&
		!result.bridgeError &&
		!result.feedback?.transport &&
		!result.feedback?.quotaExhausted &&
		Boolean(result.threadId && violations.length)
	);
}

export const REPORT_INDEX_INSTRUCTIONS = [
	"最终答复用一个 JSON 对象。保留 status、summary、report、tests、blocker、nextStep。",
	"changedFiles 项为 {path,summary,lines}。firstError 为 {path,line,text} 或 null。",
	"evidence 项为 {path,lines,note}（最多 5 项）。commands 项为 {cmd,exit}（最多 10 项）。",
	"全部字段必填。lines 用 [起始行,结束行] 或 null。line 与 exit 未知时用 null，空列表用 []。",
	"未完成时填写 firstError，失败时提供 evidence。report 最多 400 行，连续文本最多 200 行。",
].join("\n");

export function repairPrompt(lastError: string): string {
	return [
		"仅重报同一会话中上一份最终报告。禁止调用工具、修改文件、重新执行任务或解释。",
		"保留事实与原 status。仅返回一个 JSON 对象，禁止虚构证据。",
		REPORT_INDEX_INSTRUCTIONS,
		`上一份报告的问题：${lastError}`,
	].join("\n");
}

/** Keep isolated repair output while settling bridge events and costs under the original run ID. */
export function reportRepairBridgeEvents(
	events: BridgeEvents | undefined,
	parent: { runId: string; runDir: string },
): BridgeEvents | undefined {
	return events && { ...events, start: (attempt) => events.start({ ...attempt, runId: parent.runId, runDir: parent.runDir }) };
}

/** Update the report only. The task's execution, artifacts and workspace remain authoritative. */
export async function repairReport(
	initial: RunResult,
	check: (result: RunResult) => string[],
	dispatch: (threadId: string, prompt: string, attempt: number) => Promise<RunResult>,
	parse: (text: string) => AgentReport | undefined,
	signal?: AbortSignal,
	maximumAttempts = MAX_REPORT_REPAIRS,
): Promise<RunResult> {
	// 原任务的改动和验证属于首次执行。重报以只读运行且跳过 verify，避免重复命令产生副作用。
	const originalStatus = parse(initial.lastMessage)?.status;
	let current = initial;
	let violations = check(current);
	let attempts = 0;
	let lastError = "";
	let workspaceRejection: RunResult["validation"];
	let interrupted: "aborted" | "timeout" | "capped" | undefined;
	while (attempts < Math.min(maximumAttempts, MAX_REPORT_REPAIRS) && shouldRepair(current, violations, signal)) {
		lastError = violations.join("\n");
		const repaired = await dispatch(initial.threadId!, repairPrompt(lastError), ++attempts);
		if (repaired.status !== "completed" || repaired.bridgeError || signal?.aborted) {
			if (signal?.aborted || repaired.status === "aborted") interrupted = "aborted";
			else if (repaired.status === "timeout" || repaired.status === "capped") interrupted = repaired.status;
			if (repaired.validation?.errors.some(({ code }) => code === "repair-changed-workspace"))
				workspaceRejection = repaired.validation;
			violations = [repaired.error || repaired.bridgeError || repaired.status];
			break;
		}
		if (repaired.threadId && repaired.threadId !== initial.threadId) {
			violations = ["修复派发返回了不同的 threadId"];
			break;
		}
		current = { ...repaired, threadId: initial.threadId };
		violations = check(current);
		if (originalStatus && parse(current.lastMessage)?.status !== originalStatus) violations.push(`保留原始 status ${originalStatus}`);
	}
	if (!attempts) return initial;
	const structured = parse(current.lastMessage);
	const canUseRepair = current !== initial && (!originalStatus || originalStatus === structured?.status);
	return {
		...initial,
		...(canUseRepair
			? {
					attemptId: current.attemptId,
					lastMessage: current.lastMessage,
					structured,
					validation: current.validation,
					reportRef: current.reportRef,
					integrity: current.integrity,
				}
			: {}),
		...(workspaceRejection ? { validation: workspaceRejection } : {}),
		...(violations.length ? { status: interrupted ?? "failed", error: `report-not-completed: ${violations.join("; ")}` } : {}),
		reportRepairs: { attempts, lastError: violations.length ? violations.join("\n") : lastError },
	};
}
