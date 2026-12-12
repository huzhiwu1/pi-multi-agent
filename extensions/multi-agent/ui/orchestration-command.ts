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
			// 惰性自愈：不假设 session_start 一定会再发一次（/reload 之后不一定重发），
			// 开关开着却没端口时就地补一次打开。失败会写进 orchestrationUnavailable，
			// 下次进来直接展示原因，不会反复重试。
			if (!state.orchestration && !state.orchestrationUnavailable) {
				const { enableOrchestration } = await import("../orchestration/enable.js");
				const result = await enableOrchestration(state, ctx.cwd);
				if (!result.ok) {
					ctx.ui.notify(result.message, "error");
					return;
				}
			}
			const port = state.orchestration;
			if (!port) {
				ctx.ui.notify(`编排真相层尚未打开：${state.orchestrationUnavailable ?? "未知原因"}`, "warning");
				return;
			}
			try {
				const live = await port.inspectLive();
				const readOnly = port.readOnly();
				const active = live.runs.filter((run) => run.phase !== "settled");
				const settled = live.runs.length - active.length;
				const recovery = state.orchestrationRecovery ?? [];
				const interrupted = recovery.filter((decision) => decision.action === "settle-interrupted").length;
				const { scanReceipts, scanUntracked } = await import("../orchestration/reconcile-scan.js");
				const journal = await port.journalRuns();
				const scan = scanReceipts(state.runsDir, journal);
				const { ensureBaseline: baselineOf, orchestrationRoot } = await import("../orchestration/paths.js");
				const untracked = scanUntracked(state.runsDir, journal, { since: baselineOf(orchestrationRoot(ctx.cwd)) });
				const problems = scan.mismatches.length + untracked.untracked.length + (state.orchestrationMirrorFailures ?? 0);

				// 第一段：一句人话结论。体检全绿时不该让人读五行技术字段。
				const head =
					problems === 0
						? `✅ 正常：已记录 ${live.runs.length} 次派发（运行中 ${active.length}），日志没丢、与回执一致。`
						: `⚠ 有 ${problems} 处异常，逐条见下。`;
				const lines = [
					head,
					`存储：${orchestrationRoot(ctx.cwd)}`,
					readOnly ? `只读（${readOnly}）—— 另一个 Pi 正在用同一份日志，这里只看不写` : undefined,
					interrupted > 0 ? `上次退出时有 ${interrupted} 个任务跑到一半，已标记为「中断」，需要你决定是否重派` : undefined,
					...active.slice(0, 10).map((run) => `  ▶ ${run.runId} · ${run.phase} · ${run.displayStatus}`),
					settled > 0 ? `已终结：${settled}（用 /codex runs 看目录）` : undefined,
					(state.orchestrationMirrorFailures ?? 0) > 0
						? `✖ 有 ${state.orchestrationMirrorFailures} 次终态没写进日志（最后一条：${state.orchestrationMirrorLastError ?? "unknown"}）`
						: undefined,
					scan.mismatches.length > 0 ? `✖ ${scan.mismatches.length} 条「回执与日志结论不一致」` : undefined,
					...scan.mismatches.slice(0, 5).map((item) => `    ${item.runId}：${item.reason}`),
					untracked.untracked.length > 0
						? `✖ ${untracked.untracked.length} 条「磁盘有回执、日志里没有」：多为开关开启之前/关闭期间派发的 run（那份日志本来就没记）；若都发生在开启之后，才说明双写丢了`
						: undefined,
					...untracked.untracked.slice(0, 3).map((name) => `    ${name}`),
				].filter((line): line is string => line !== undefined);
				ctx.ui.notify(lines.join("\n"), problems === 0 && !readOnly ? "info" : "warning");
			} catch (error) {
				ctx.ui.notify(`读取编排状态失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
