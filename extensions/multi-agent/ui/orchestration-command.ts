/**
 * `/codex orchestration`：B0.5 的观测面。
 *
 * 为什么先做只读命令：端口接通后如果没有任何地方能看它，reload 之后用户无法判断
 * "到底开没开、有没有在跑"。这条命令只读三样东西——开关状态、调度状态、各 run 的相位——
 * 不派发、不起进程、不写任何文件。
 */
import type { ExtensionState } from "../core/types.js";
import type { CommandRegistrar } from "./command-router.js";

export function registerOrchestrationCommand(codex: CommandRegistrar, state: ExtensionState) {
	codex.addCommand("orchestration", {
		description: "查看编排真相层状态（只读；需 PI_MULTI_AGENT_ORCHESTRATION=1）",
		handler: async (_args, ctx) => {
			if (!state.orchestrationEnabled) {
				ctx.ui.notify("编排真相层未启用：设置 PI_MULTI_AGENT_ORCHESTRATION=1 后 /reload。", "info");
				return;
			}
			if (state.orchestrationUnavailable) {
				ctx.ui.notify(`编排真相层不可用：${state.orchestrationUnavailable}`, "error");
				return;
			}
			const port = state.orchestration;
			if (!port) {
				ctx.ui.notify("编排真相层尚未打开（session_start 未完成或已关闭）。", "warning");
				return;
			}
			try {
				const live = await port.inspectLive();
				const readOnly = port.readOnly();
				const lines = [
					`调度：${live.scheduling}`,
					readOnly ? `只读：${readOnly}` : "可写",
					live.runs.length === 0 ? "运行中：无" : `运行中：${live.runs.length}`,
					...live.runs.slice(0, 10).map((run) => `  ${run.runId} · ${run.phase} · ${run.displayStatus}`),
				];
				ctx.ui.notify(lines.join("\n"), readOnly ? "warning" : "info");
			} catch (error) {
				ctx.ui.notify(`读取编排状态失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
