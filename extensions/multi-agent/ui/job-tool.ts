/**
 * codex_job — 只读查询 detach 出去的后台派发：状态、进度、最终报告。
 *
 * 为什么单独成工具：detach 之后主会话不在 run 的调用栈里，真相分散在两处——
 * 内存里的 state.jobs（本进程刚起的）与磁盘上的 job 快照（上次进程、其他会话起的）。
 * 合并这两处再排序，比让模型自己 tail progress.log 既快又不会读到半行。
 */
import { engineFreshness } from "../core/engine-version.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { Type } from "typebox";
import { AGENT_DIR, RUNS_DIR } from "../core/config.js";
import { basename, join } from "node:path";
import { jobSnapshotWriteFailures, loadJobSnapshots } from "../store/job-snapshots.js";
import { orderAndLimitJobSnapshots, resolveJobQuery } from "../store/job-query.js";
import { summarize } from "./report.js";
import { describeRunHealth, inspectRunHealth } from "../store/job-health.js";

export function registerJobTool(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerTool({
		name: "codex_job",
		label: "Codex background job",
		description: "Check a detached codex job: status, progress, and the final reports. Omit job_id to list all jobs.",
		parameters: Type.Object({ job_id: Type.Optional(Type.String({ description: "Job id (omit to list)" })) }),
		// 不写 promptSnippet 就不会出现在 <tools> 摘要段：后台任务的进度查询渠道就少了一个入口。
		promptSnippet: "Check a detached codex job: status, progress, final reports",
		promptGuidelines: ["Use codex_job to read a detached delegate run's status and reports instead of tailing its log files."],
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const want = params.job_id;
			state.runRecovery?.refresh(state.jobs);
			if (!want) {
				const loaded = loadJobSnapshots(join(AGENT_DIR, "codex-jobs"), { liveIds: new Set(state.jobs.keys()) });
				const disk = loaded.jobs;
				const merged = new Map(disk.map((j) => [j.id, j]));
				for (const j of state.jobs.values()) merged.set(j.id, j);
				const ordered = orderAndLimitJobSnapshots([...merged.values()]);
				// 全部列出（多仓库开发是常态），但**每个作业标明它属于哪个目录**：
				// 之前不带来源，用户在这里看到别的仓库的作业会以为是自己派的。
				// 当前目录不加前缀（默认视角），其他目录标 `@仓库名`。
				const here = ctx.cwd ?? process.cwd();
				const tag = (cwd?: string) => {
					if (!cwd || cwd === here) return "";
					return `  @${basename(cwd)}`;
				};
				const rows = ordered.jobs
					.map(
						(j) => `${j.id}  ${j.status.padEnd(8)} ${((Date.now() - j.startedAt) / 1000).toFixed(0)}s  ${j.label}${tag(j.cwd)}`,
					)
					.join("\n");
				const notices = [
					ordered.remaining ? `还有 ${ordered.remaining} 条更早的记录，见 ~/.pi/agent/codex-jobs` : "",
					loaded.skipped ? `跳过 ${loaded.skipped} 条损坏快照。` : "",
					jobSnapshotWriteFailures ? `快照写入/清理失败 ${jobSnapshotWriteFailures} 次。` : "",
				]
					.filter(Boolean)
					.join("\n");
				return {
					content: [
						{
							type: "text",
							text: [
								rows ? `后台任务：\n${rows}` : "（没有后台任务）",
								// 代码落后提示放最后：它解释"为什么这次跑出来不对"，比任何一行状态都关键
								engineFreshness().hint,
								notices,
							]
								.filter(Boolean)
								.join("\n"),
						},
					],
					details: { jobId: "", status: "list" } as { jobId: string; status: string },
				};
			}
			const loaded = loadJobSnapshots(join(AGENT_DIR, "codex-jobs"), { liveIds: new Set(state.jobs.keys()) });
			const disk = loaded.jobs;
			const found = resolveJobQuery(state.jobs, disk, want, RUNS_DIR);
			if (found?.matchedBy === "ambiguous")
				return {
					content: [{ type: "text", text: `匹配到 ${found.matches?.length ?? 0} 个，请用完整 id：${found.matches?.join("、")}` }],
					details: { jobId: want, status: "ambiguous" } as { jobId: string; status: string },
				};
			const job = found?.job;
			if (!job)
				return {
					content: [{ type: "text", text: `没有 job ${want}` }],
					details: { jobId: want, status: "unknown" } as { jobId: string; status: string },
				};
			const done = job.status !== "running";
			// 跑着的作业要回答"它到底还活着吗"：brief 0 字节 = 确定死；events 无增长 = 只提示。
			const runDir = job.runDirs?.[0] ?? (join(RUNS_DIR, job.id), undefined);
			const health = !done && runDir ? inspectRunHealth(runDir, Date.now(), job.startedAt) : undefined;
			const text = [
				`${found?.matchedBy === "run" ? "（按 run 目录匹配）" : ""}job ${job.id} · ${job.status} · ${((Date.now() - job.startedAt) / 1000).toFixed(0)}s · ${job.label}`,
				job.runDirs?.length ? `runs: ${job.runDirs.join(" ")}` : "",
				done ? "" : health ? describeRunHealth(health) : "（还在跑；完成后会自动唤醒 Pi）",
				done ? summarize(job.results) : "",
			]
				.filter(Boolean)
				.join("\n");
			return {
				content: [{ type: "text", text }],
				details: { jobId: job.id, status: job.status } as { jobId: string; status: string },
			};
		},
	});
}
