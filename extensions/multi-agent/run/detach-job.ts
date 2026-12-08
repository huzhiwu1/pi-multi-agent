import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, Job, RunResult } from "../core/types.js";
import { AGENT_DIR } from "../core/config.js";
import { join } from "node:path";
import { slug } from "../core/shell.js";
import { persistJobSnapshot } from "../store/job-snapshots.js";
import { pruneWorktrees } from "../bridge/git.js";
import { pruneRuns } from "../store/runs.js";
import { renderReports } from "./report.js";

type DetachedOptions = { name?: string; task?: string; tasks?: unknown[]; chain?: unknown[]; wakeOn?: string };
type DetachedDeps = {
	pi: ExtensionAPI;
	state: ExtensionState;
	/** 实际派发的 agent（qoder 的后台任务不能写「codex」） */
	agent: AgentName;
	opts: DetachedOptions;
	startedAt: number;
	hasTask: boolean;
	hasTasks: boolean;
	runBatch: (opts: any) => Promise<RunResult[]>;
	runOptions: any;
	summarize: (results: RunResult[]) => string;
	questionJobStatus: (results: RunResult[]) => Job["status"];
};

export function startDetachedJob({
	pi,
	state,
	agent,
	opts: p,
	startedAt,
	hasTask,
	hasTasks,
	runBatch,
	runOptions: opts,
	summarize,
	questionJobStatus,
}: DetachedDeps) {
	// Keep the injected legacy formatter parameter compatible; rendering now returns receipts too.
	void summarize;
	const jobId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
	const wakeOn = p.wakeOn === "never" ? "never" : p.wakeOn === "done" ? "done" : "fail";
	const label =
		p.name ?? (hasTask ? slug(p.task ?? "", 28) : hasTasks ? `${p.tasks?.length ?? 0} 个并行任务` : `${p.chain?.length ?? 0} 步链`);
	const controller = new AbortController();
	const job: Job = {
		id: jobId,
		label,
		status: "running",
		startedAt,
		results: [],
		cwd: (p as any).cwd ?? process.cwd(),
		abort: () => controller.abort(),
	};
	state.runRecovery?.save(job);
	state.jobs.set(jobId, job);
	persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job);

	void runBatch({ ...opts, signal: controller.signal, jobId })
		.then((results) => {
			job.results = results;
			job.runDirs = results.map((r) => r.id);
			job.status = state.questions ? questionJobStatus(results) : results.every((r) => r.status === "completed") ? "done" : "failed";
			job.finishedAt = Date.now();
			state.runRecovery?.save(job);
			persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job, job.runDirs);
			const ok = results.every((r) => r.status === "completed");
			const questionNotice = state.questions?.claimNotifications(results);
			const rendered = renderReports(results, { maxInlineReportChars: 6000 });
			const text = [
				...(questionNotice ? [questionNotice] : []),
				`${agent} 后台任务${job.status === "awaiting" ? "等待人工回答" : ok ? "完成" : "结束（有失败）"}：job ${jobId}（${label}）· ${((Date.now() - startedAt) / 1000).toFixed(0)}s`,
				"",
				rendered.text,
				"",
				"下一步：用一次批量调用（survey + bash 跑验证）复核，不要凭报告下结论。",
			].join("\n");
			const message = {
				customType: "codex-job",
				content: [{ type: "text" as const, text }],
				display: true,
				details: { jobId, results: results.map((result, index) => ({ id: result.id, integrity: rendered.envelopes[index] })) },
			};
			// 零上下文留档：appendEntry 不进 LLM 上下文，也不触发请求（报告仍在 run 目录里）
			try {
				pi.appendEntry?.("codex-job", {
					jobId,
					label,
					ok,
					ms: Date.now() - startedAt,
					text,
					results: message.details.results,
				});
			} catch {
				/* ignore */
			}
			// 唤醒策略：默认只在失败时唤醒（成功静默留档 = 不额外烧一次 Ark 请求）
			if (job.status === "awaiting" && !questionNotice) return;
			const shouldWake = ok ? wakeOn === "done" : wakeOn !== "never";
			if (!shouldWake) {
				try {
					// 用户下次说话时再进上下文；nextTurn 不触发新请求
					pi.sendMessage(message, { deliverAs: "nextTurn" });
				} catch {
					/* ignore */
				}
				return;
			}
			try {
				const idle = state.lastCtx && typeof (state.lastCtx as any).isIdle === "function" ? (state.lastCtx as any).isIdle() : true;
				if (idle) pi.sendMessage(message, { triggerTurn: true });
				else pi.sendMessage(message, { deliverAs: "followUp" });
			} catch {
				try {
					pi.sendMessage(message, { deliverAs: "followUp" });
				} catch {
					/* 唤醒失败：结果仍在 /codex-jobs 里可查 */
				}
			}
		})
		.catch((e) => {
			const cancelled = controller.signal.aborted;
			job.status = "failed";
			job.finishedAt = Date.now();
			persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job, job.runDirs);
			try {
				state.runRecovery?.save(job);
			} catch {
				state.scheduler?.stop();
			}
			try {
				pi.appendEntry?.("codex-job", {
					jobId,
					label,
					ok: false,
					ms: Date.now() - startedAt,
					text: cancelled ? "已取消（/codex-jobs cancel）" : `失败：${e?.message ?? e}`,
				});
			} catch {
				/* ignore */
			}
			try {
				pi.sendMessage(
					{
						customType: "codex-job",
						content: [
							{
								type: "text" as const,
								text: `${agent} 后台任务 job ${jobId} ${cancelled ? "已取消（/codex-kill）" : `失败：${e?.message ?? e}`}`,
							},
						],
						display: true,
					},
					{ deliverAs: "followUp" },
				);
			} catch {
				/* ignore */
			}
		})
		.finally(() => {
			pruneRuns(pruneWorktrees);
		});

	return {
		content: [
			{
				type: "text" as const,
				text: `${agent} 后台任务已启动：job ${jobId}（${label}）。Pi 不用等它：可以继续别的活。${wakeOn === "done" ? "完成后自动把报告推给你（多 1 次请求）" : "成功后只留档、不唤醒（0 额外请求），失败才唤醒你"}。用 /codex-jobs 或 codex_job({job_id:"${jobId}"}) 查进度。`,
			},
		],
		details: { jobId, detached: true, wakeOn },
	};
}
