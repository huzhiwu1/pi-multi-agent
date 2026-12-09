/**
 * `/codex resume <run-id|latest>`：接着上次被中止的派发继续，不从头开始。
 *
 * 为什么单独一条命令（而不是只靠 `delegate({resumeRun})`）：
 * 用户自然语言说"继续上面的任务"时主 agent 会调工具；但用户也可能直接敲命令，
 * 或者想在还没有对话上下文时（刚重启）先看一眼能续什么。两者共用 core/resume-run 的判定。
 *
 * 边界：只续"有会话标识"的 run；`latest` 只挑被打断/未结账的，续一个已完成的任务比不续更糟。
 */
import type { CommandRegistrar } from "./command-router.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState } from "../core/types.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { continuationPrompt, findResumableRun } from "../core/resume-run.js";
import { AGENT_RUN_STATUS_KEY } from "./agent-status.js";
import { summarize } from "./report.js";

export function registerResumeCommand(router: CommandRegistrar, state: ExtensionState): void {
	router.addCommand("resume", {
		description: "续跑上次被中止的派发（不从头开始）：/codex resume <run-id|latest>",
		handler: async (args: string | undefined, ctx: ExtensionContext) => {
			const selector = (args ?? "").trim() || "latest";
			const found = findResumableRun(selector);
			if (found.error || !found.run) return ctx.ui.notify(`续跑失败：${found.error ?? "找不到可续的 run"}`, "error");
			const run = found.run;
			const { runBatch } = createOrchestrator(state.board, state);
			const started = Date.now();
			ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, `▶ 续跑 ${run.agent} · ${run.runId.slice(0, 24)}`);
			try {
				const results = await runBatch({
					task: {
						task: continuationPrompt(run),
						name: `resume-${run.runId.split("-")[0]}`,
						agent: run.agent as AgentName,
						resume: run.resume,
						sandbox: "workspace",
						...(run.profile ? { profile: run.profile } : {}),
					},
					baseCwd: ctx.cwd,
					onProgress: (text: string) => ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, `▶ 续跑 · ${text.slice(0, 40)}`),
				});
				ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, undefined);
				ctx.ui.notify(
					`${summarize(results)}\n(${((Date.now() - started) / 1000).toFixed(0)}s · 续跑自 ${run.runId})`,
					results.every((result) => result.status === "completed" || result.status === "awaiting") ? "info" : "error",
				);
			} catch (error) {
				ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, undefined);
				ctx.ui.notify(`续跑失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
