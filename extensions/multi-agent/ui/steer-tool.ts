/**
 * `codex_steer` 工具：让**主 agent 自己**给正在跑的派发追一句指示。
 *
 * 为什么必须有它：插话能力（`liveSessions.steer`）原本只挂在 `/codex steer` 斜杠命令上，
 * 而斜杠命令只有人能敲——模型手上没有任何工具能触达它（`delegate({steer})` 只是**派发时**预填，
 * 对已经在跑的会话无效）。于是"常驻进程可插话"这个能力对主 agent 实际不可用（用户实测发现）。
 *
 * 边界：只能对**本进程登记的、还在跑的**会话投递；已收工的 run 一律 `dropped`（不自动重启——
 * 要不要续跑是显式决定，走 `codex_answer` / `resumeRun`）。投递语义与斜杠命令完全一致（单一实现）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionState } from "../core/types.js";

export function registerSteerTool(pi: ExtensionAPI, state: ExtensionState): void {
	pi.registerTool({
		name: "codex_steer",
		label: "Steer a running delegation",
		description:
			"给**正在运行**的外部 agent 追加一句指示（改方向、加约束、补信息），会话不中断。只对本次 Pi 进程里还在跑的 run 有效；已结束的会被丢弃（要续跑用 codex_answer 或 delegate({resumeRun})）。",
		promptSnippet: "Steer a running external agent mid-flight (no restart)",
		promptGuidelines: [
			"Use codex_steer to correct a running delegation instead of cancelling and re-dispatching.",
			"Both supported transports (app-server and sdk-qoder) accept steering on their live sessions.",
		],
		parameters: Type.Object({
			run: Type.String({ description: "run id、job id，或 latest（最近一个仍在跑的）" }),
			message: Type.String({ description: "要追加的指示（会原样投递给外部 agent）" }),
		}),
		async execute(_toolCallId, params) {
			const sessions = state.liveSessions;
			if (!sessions)
				return {
					content: [
						{
							type: "text" as const,
							text: "没有可投递的会话：插话只对仍在运行的 app-server / sdk-qoder 会话有效。要改方向请在收工后用 resumeRun 续跑。",
						},
					],
					details: { status: "unsupported" },
				};
			const result = await sessions.steer(params.run, params.message);
			if (result.status !== "dropped") {
				// 工具事件写在 protocol:<runId> 行；事件总线另有一行只负责 started/ended。
				const tools = state.boardRows.get(`protocol:${result.runId}`)?.tools ?? state.boardRows.get(result.runId)?.tools;
				state.bridgeEvents?.steer(result.runId, params.message, tools);
			}
			// 用"正向判断 dropped"而不是 else 分支：`status` 是"字面量联合"，TS 无法从 ==="applied" 的否定里收窄。
			const text =
				result.status === "dropped"
					? `投递失败（${result.reason}）。它可能已经收工——用 codex_job 看状态，需要续跑就用 delegate({resumeRun})。`
					: result.status === "applied"
						? `${result.runId}：已投递（外部 agent 会在下一轮读到）`
						: `${result.runId}：排队，下一轮边界投递`;
			return { content: [{ type: "text" as const, text }], details: { status: result.status } };
		},
	});
}
