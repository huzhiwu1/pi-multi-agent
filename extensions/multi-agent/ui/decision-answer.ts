/**
 * 「待裁决」的作答落地：把人的一句话变成决策卡。
 *
 * 为什么单独成文件：`questions.ts` 已经是 450 行上限的临界点，而这段逻辑与"提问存储"是两件事——
 * 一个是持久化通道，一个是讨论裁决。分开之后 questions.ts 只负责"登记/查询/标记已答"，
 * 裁决失败的处理（保持 open、回显可用证据与漏收反对）集中在这里。
 *
 * 契约：**校验不过就抛错并保持问题 open**。否则用户一次手误会把这场讨论永久卡在待裁决。
 */
import { projectDecision } from "../core/discussion.js";
import type { DiscussionProgress } from "../core/types.js";
import { buildUserDecision, decideDiscussion } from "../run/discussion.js";
import type { RunResult } from "../core/types.js";
import type { Questions } from "./questions.js";

export async function answerDecisionQuestion(
	questions: Questions,
	pending: { runId: string; questionId: string; discussionDir?: string },
	answer: string,
): Promise<RunResult> {
	if (!pending.discussionDir) throw new Error("这条待裁决缺少讨论目录，无法落盘裁决。");
	const built = buildUserDecision(pending.discussionDir, answer);
	if (!built.input) throw new Error(`裁决无法落盘：${built.error}`);
	const attempt = decideDiscussion({ dir: pending.discussionDir, input: built.input, decidedBy: "user" });
	if (!attempt.ok) {
		const hints = [
			...(attempt.errors ?? []),
			...(attempt.evidenceIds?.length ? [`可用 evidenceId：${attempt.evidenceIds.join("、")}`] : []),
			...(attempt.missingMinority?.length
				? [`未收录的反对：${attempt.missingMinority.map((entry) => entry.agentId).join("、")}`]
				: []),
		];
		throw new Error(`裁决被拒（问题仍待答，可重新作答）：\n${hints.join("\n")}`);
	}
	if (!attempt.decision) throw new Error("裁决落盘后没有读到决策卡，请检查 discussion/decision.json。");
	await questions.markAnswered(pending.questionId, answer);
	return {
		id: pending.runId,
		name: `讨论 ${pending.runId}`,
		status: "completed",
		lastMessage: projectDecision(attempt.decision),
		commands: [],
		messages: [],
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		runDir: pending.discussionDir,
		durationMs: 0,
		exitCode: 0,
		truncated: false,
	} as RunResult;
}

/** 面板用的进度摘要：decided 后收成一行，供 widget 显示。 */
export function decidedHeadline(progress: DiscussionProgress): string {
	return progress.headline ?? `已裁决 → ${progress.lines[0] ?? ""}`;
}
