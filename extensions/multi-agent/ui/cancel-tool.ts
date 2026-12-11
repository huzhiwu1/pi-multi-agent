/**
 * `codex_cancel` 工具：让主 agent 停掉一个跑飞/跑错方向的后台作业。
 *
 * 为什么必须有：取消逻辑原本只挂在 `/codex jobs cancel` 斜杠命令上——**斜杠命令只有人能敲**。
 * 同样的缺口在插话（`codex_steer`）上已经踩过一次：能力存在，但模型没有入口，等于不可用。
 * 判据：凡是"人能敲、且会改变外部进程状态"的命令，都要有对应的工具，否则主 agent 只能干等。
 *
 * 边界：只取消**本会话登记过**的作业（`state.jobs`），且 `latest` 落在别的目录时要求显式 id
 * （跨目录误杀代价太大——实测过一次把另一个仓库的作业杀了）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionState } from "../core/types.js";

export function registerCancelTool(pi: ExtensionAPI, state: ExtensionState): void {
	pi.registerTool({
		name: "codex_cancel",
		label: "Cancel a background delegation",
		description:
			"取消一个**后台**派发任务（跑飞、方向错了、或不再需要）。前台/已完成的任务会告诉你当前状态。日志与 worktree 会保留在 ~/.pi/agent/codex-runs，可事后查看或 resume。",
		promptSnippet: "Cancel a running background job",
		promptGuidelines: [
			"Use codex_cancel when a background job is going the wrong way; then re-dispatch or resume instead of waiting.",
			"`latest` only targets a job in the current cwd — pass an explicit job id to cancel another directory's job.",
		],
		parameters: Type.Object({
			job: Type.String({ description: "job id，或 latest（最近一个在当前目录仍在跑的）" }),
		}),
		async execute(_toolCallId, params) {
			const want = params.job.trim();
			const running = [...state.jobs.values()].filter((job) => job.status === "running");
			const job = want && want !== "latest" ? state.jobs.get(want) : running.sort((x, y) => y.startedAt - x.startedAt)[0];
			if (!job)
				return {
					content: [{ type: "text" as const, text: `没有匹配的运行中作业（${want || "latest"}）。` }],
					details: { status: "missing" },
				};
			// 跨目录误杀代价太大：latest 落在别的目录时要显式给 id（实测杀错过另一个仓库的作业）。
			if ((want === "latest" || !want) && job.cwd && job.cwd !== process.cwd())
				return {
					content: [
						{
							type: "text" as const,
							text: `最近的后台作业属于别的目录：${job.id}（${job.label} @${job.cwd}）。确认要停它请显式传 job: "${job.id}"。`,
						},
					],
					details: { status: "needs-explicit-id" },
				};
			if (job.status !== "running")
				return {
					content: [{ type: "text" as const, text: `${job.id} 已是 ${job.status}，无需取消。` }],
					details: { status: job.status },
				};
			if (!job.abort)
				return {
					content: [
						{
							type: "text" as const,
							text: `${job.id} 是从磁盘恢复的作业，本会话拿不到它的控制句柄：请在原 Pi 会话取消，或人工核对进程。`,
						},
					],
					details: { status: "unrecoverable" },
				};
			job.abort();
			job.status = "failed";
			job.finishedAt = Date.now();
			return {
				content: [
					{
						type: "text" as const,
						text: `已取消 ${job.id}。日志与 worktree 保留在 ~/.pi/agent/codex-runs（需要继续可 delegate({resumeRun:"${job.id}"})）。`,
					},
				],
				details: { status: "cancelled" },
			};
		},
	});
}
