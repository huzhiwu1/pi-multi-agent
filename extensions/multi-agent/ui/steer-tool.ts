/**
 * `codex_steer` 工具：让**主 agent 自己**给正在跑的派发追一句指示。
 *
 * 为什么必须有它：插话能力（`liveSessions.steer`）原本只挂在 `/codex steer` 斜杠命令上，
 * 而斜杠命令只有人能敲——模型手上没有任何工具能触达它（`delegate({steer})` 只是**派发时**预填，
 * 对已经在跑的会话无效）。于是"常驻进程可插话"这个能力对主 agent 实际不可用（用户实测发现）。
 *
 * 边界：活跃会话实时 steer；已收工的 run 保留 queue-only 消息，下次 resume 注入。
 * 不自动重启——要不要续跑仍是显式决定，走 `codex_answer` / `resumeRun`。投递语义与斜杠命令完全一致。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionState } from "../core/types.js";

export function registerSteerTool(pi: ExtensionAPI, state: ExtensionState): void {
	pi.registerTool({
		name: "codex_steer",
		label: "Steer a running delegation",
		description:
			"给外部 agent 追加一句指示（改方向、加约束、补信息）。仍在运行时实时投递；已收工时写入 messages/ 队列，下次 delegate({resumeRun}) 注入，不会自动重启。可选 requestId 让插话幂等：同一 run 内同一 requestId 只投递一次，重复调用返回 deduped。",
		promptSnippet: "Steer a running external agent mid-flight (no restart)",
		promptGuidelines: [
			"Use codex_steer to correct a running delegation instead of cancelling and re-dispatching.",
			"Both supported transports (app-server and sdk-qoder) accept steering on their live sessions.",
			"An optional requestId makes steering idempotent: the same requestId delivers at most once per run; repeats return deduped.",
		],
		parameters: Type.Object({
			run: Type.String({ description: "run id、job id，或 latest（最近一个仍在跑的）" }),
			message: Type.String({ description: "要追加的指示（会原样投递给外部 agent）" }),
			requestId: Type.Optional(
				Type.String({
					description: "可选幂等键（1~128 位字母/数字/点/下划线/连字符）：同一 run 内同一 requestId 只投递一次；不传则不启用去重",
				}),
			),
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
			// 组合两件事：relay 的 sendMessage（跑着→实时投递；已收工→落队列等下次 resume）
			// 与 steer 生效留痕（只有"真的送进去了"才记基线，dropped/queued/deduped 不记，避免伪造）。
			const result = await sessions.sendMessage(params.run, params.message, params.requestId);
			if (result.status === "applied" || result.status === "deferred") {
				// 行键就是 runId（见 sdk-attempt 里 boardId 的注释）：不再留 `protocol:` 的回落链。
				const tools = state.boardRows.get(result.runId)?.tools;
				state.bridgeEvents?.steer(result.runId, params.message, tools);
			}
			const text =
				result.status === "dropped"
					? `找不到 run 目录（${result.reason}）。请用 codex_job 核对 run id。`
					: result.status === "deduped"
						? `${result.runId}：同一条指示已投递过，本次未重复投递`
						: result.status === "applied"
							? `${result.runId}：已投递（外部 agent 会在下一轮读到）`
							: result.status === "deferred"
								? `${result.runId}：排队，下一轮边界投递`
								: `${result.runId}：已写入消息队列；下次 resume 时注入`;
			return { content: [{ type: "text" as const, text }], details: { status: result.status } };
		},
	});
}
