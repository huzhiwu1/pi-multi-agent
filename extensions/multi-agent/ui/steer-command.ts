/**
 * Exposes live steering without issuing a second delegation.
 * The registry owns target selection and delivery. This command translates
 * those outcomes into immediate feedback and guidance for ended runs.
 */
import type { CommandRegistrar } from "./command-router.js";
import type { LiveSessions } from "../bridge/live-sessions.js";
import type { ExtensionState } from "../core/types.js";

export function registerSteerCommand(
	router: CommandRegistrar,
	liveSessions?: LiveSessions,
	state?: Pick<ExtensionState, "boardRows" | "bridgeEvents">,
) {
	router.addCommand("steer", {
		description: "给进行中的派发追加指示：/codex steer <run-id|latest> <text>",
		handler: async (args, ctx) => {
			// Preserve the instruction's internal whitespace because it can contain code or a prompt.
			const match = args.trim().match(/^(\S+)\s+([\s\S]+)$/);
			if (!match) return ctx.ui.notify("用法：/codex steer <run-id|latest> <text>", "warning");
			const [, runRef, instruction] = match;
			try {
				const result = await liveSessions?.steer(runRef, instruction);
				if (result && result.status !== "dropped") {
					// 与 codex_steer 共用 protocol 行的工具计数；dropped/异常不落事实，避免伪造投递。
					const tools = state?.boardRows.get(`protocol:${result.runId}`)?.tools ?? state?.boardRows.get(result.runId)?.tools;
					state?.bridgeEvents?.steer(result.runId, instruction, tools);
				}
				if (result?.status === "applied") return ctx.ui.notify(`${result.runId} applied：已投递`, "info");
				if (result?.status === "deferred") return ctx.ui.notify(`${result.runId} deferred：待投递到下一轮`, "info");
				// Never restart a settled run from the command. An explicit resume keeps that decision with the user.
				ctx.ui.notify(
					`${result?.runId ?? runRef} dropped：${result?.status === "dropped" ? result.reason : "当前 Pi 会话没有可投递的 run"}。请用 /codex log 查看，再决定是否 resume。`,
					"warning",
				);
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
}
