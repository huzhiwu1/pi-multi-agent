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
		handler: async (args, ctx) => {
			const action = (args ?? "").trim().toLowerCase();
			// 运行期开关：环境变量改不了已启动的进程，所以开/关必须能就地做
			if (action === "on" || action === "off") {
				const { enableOrchestration, disableOrchestration } = await import("../orchestration/enable.js");
				const result = action === "on" ? await enableOrchestration(state, ctx.cwd) : await disableOrchestration(state);
				ctx.ui.notify(result.message, result.ok ? "info" : "error");
				return;
			}
			if (!state.orchestrationEnabled) {
				ctx.ui.notify(
					"编排真相层未启用。用 `/codex orchestration on` 就地开启（或启动 Pi 前设 PI_MULTI_AGENT_ORCHESTRATION=1）。",
					"info",
				);
				return;
			}
			if (state.orchestrationUnavailable) {
				ctx.ui.notify(`编排真相层不可用：${state.orchestrationUnavailable}`, "error");
				return;
			}
			if (state.orchestrationReadOnly) {
				ctx.ui.notify(`编排真相层只读：${state.orchestrationReadOnly}\n（正在被另一个活进程占用，或日志损坏）`, "warning");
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
				// settled 不算"运行中"（评审 F6：已终结的 run 混进来会让人以为还在跑）
				const active = live.runs.filter((run) => run.phase !== "settled");
				const settled = live.runs.length - active.length;
				const recovery = state.orchestrationRecovery ?? [];
				// 对账门接在生产里（评审：只在单测里调用等于死代码）
				const { scanReceipts, scanUntracked } = await import("../orchestration/reconcile-scan.js");
				const journal = await port.journalRuns();
				const scan = scanReceipts(state.runsDir, journal);
				// 丢写的唯一可查证据：磁盘有回执、日志里没有
				// ensureBaseline 在这里是**一次性回填**：早期版本没有基线文件，读不到就会把
				// 历史 run 全算成丢写（实测 180 条误报）。补写一次之后不再变化。
				const { ensureBaseline: baselineOf, orchestrationRoot } = await import("../orchestration/paths.js");
				const untracked = scanUntracked(state.runsDir, journal, { since: baselineOf(orchestrationRoot(ctx.cwd)) });
				const interrupted = recovery.filter((decision) => decision.action === "settle-interrupted").length;
				const lines = [
					`调度：${live.scheduling}`,
					readOnly ? `只读：${readOnly}` : "可写",
					active.length === 0 ? "运行中：无" : `运行中：${active.length}`,
					settled > 0 ? `已终结：${settled}` : undefined,
					interrupted > 0 ? `待结算（启动时判定中断）：${interrupted}` : undefined,
					...active.slice(0, 10).map((run) => `  ${run.runId} · ${run.phase} · ${run.displayStatus}`),
					(state.orchestrationMirrorFailures ?? 0) > 0
						? `⚠ 双写失败 ${state.orchestrationMirrorFailures} 次（最后：${state.orchestrationMirrorLastError ?? "unknown"}）`
						: undefined,
					scan.mismatches.length > 0
						? `⚠ 对账不一致 ${scan.mismatches.length} 条（已比对 ${scan.checked}，跳过 ${scan.skipped}）`
						: undefined,
					...scan.mismatches.slice(0, 5).map((item) => `  ✖ ${item.runId}：${item.reason}`),
					untracked.untracked.length > 0
						? `⚠ 有回执但不在日志里 ${untracked.untracked.length} 条（双写可能丢，已扫 ${untracked.scanned}）`
						: undefined,
				].filter((line): line is string => line !== undefined);
				ctx.ui.notify(lines.join("\n"), readOnly || interrupted > 0 ? "warning" : "info");
			} catch (error) {
				ctx.ui.notify(`读取编排状态失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
