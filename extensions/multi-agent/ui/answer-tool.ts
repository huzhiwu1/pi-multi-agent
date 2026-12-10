/**
 * `codex_answer` 工具：给主 agent 一条自己能走的回答通道。
 *
 * 为什么单独成文件：`questions.ts` 已经顶到 450 行上限（lint 硬约束），而这段是"工具注册"，
 * 与"提问的持久化/消费"职责不同——后者是状态机，前者只是入口适配。
 *
 * 契约：入参 `question_id`（问题 id 或 run id）+ `answer`（逐字转达给等待方，写结论不写理由）；
 * 答复可能复跑几分钟，所以真正的发射器在 `answer-launcher.ts`（默认后台作业）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionState, RunResult, TaskSpec } from "../core/types.js";
import { answerQuestion } from "./questions.js";

/**
 * codex_answer 工具：给主 agent 一条自己能走的回答通道。
 *
 * 为什么要有它：awaiting 原本只暴露为 `/codex answer` 斜杠命令，而那只有人能敲。
 * 主 agent 看到 blocker 也只能建议用户去答——与「先自己答，答不了再问用户」相反。
 */
export function registerAnswerTool(
	pi: ExtensionAPI,
	state: ExtensionState,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>,
) {
	const questions = state.questions;
	if (!questions) return;
	pi.registerTool({
		name: "codex_answer",
		label: "Answer a waiting external agent",
		description:
			"Answer a question from an external agent that stopped in `awaiting`, then resume its session with your answer (works for codex and qoder). Get the question id from codex_job or a receipt. Answer it yourself when the repo or the user's instructions already determine it; ask the user only for decisions that are theirs.",
		promptSnippet: "Answer an awaiting external agent and resume its session",
		promptGuidelines: [
			"Use codex_answer for questions you can settle from the repo or the current request; ask the user when the decision is a product tradeoff, destructive change, or external constraint.",
			"Use codex_answer with the question id from codex_job; the answer is delivered verbatim to the waiting agent, so state the decision, not the reasoning.",
		],
		parameters: Type.Object({
			question_id: Type.String({ description: "Question id or run id (from codex_job / receipt)" }),
			answer: Type.String({ description: "The decision, delivered verbatim to the waiting agent" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const answered = await answerQuestion(questions, state, params.question_id, params.answer, ctx.cwd ?? process.cwd(), launch);
			// 后台答复：立刻返回 job id，不占住主 agent（答复一次可能要跑几分钟）。
			if ("kind" in answered && answered.kind === "detached")
				return {
					content: [{ type: "text" as const, text: `已答复，后台继续：job ${answered.jobId}。完成会自动唤醒我，不用等。` }],
					details: { status: "detached", jobId: answered.jobId },
				};
			const result = answered as RunResult;
			const notice = questions.claimNotifications([result]);
			return {
				content: [
					{
						type: "text" as const,
						text: notice || `${result.id}: ${result.status}\n${result.error ?? result.structured?.summary ?? ""}`,
					},
				],
				details: { status: result.status },
			};
		},
	});
}
