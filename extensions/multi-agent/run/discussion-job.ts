/**
 * 后台讨论作业：把讨论编排接入通用 jobs 列表、磁盘快照与 Pi 唤醒，不阻塞工具调用。
 *
 * 与普通 delegate 作业分开实现，是因为讨论的结果是一场带裁决状态的 DiscussionRun，
 * 不是若干外部进程回执；这里只负责生命周期，解析、收敛与裁决仍归 run/discussion.ts。
 * 调用方注入 execute 与 render，run 层因此不依赖 UI 的提示文案。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { AGENT_DIR } from "../core/config.js";
import { skipResult, syntheticFailure } from "../core/report-result.js";
import type { ExtensionState, Job, RunResult } from "../core/types.js";
import { persistJobSnapshot } from "../store/job-snapshots.js";
import type { DiscussionRun } from "./discussion.js";

export interface DetachedDiscussionOptions {
	pi: ExtensionAPI;
	state: ExtensionState;
	runId: string;
	label: string;
	cwd: string;
	execute: (signal: AbortSignal) => Promise<DiscussionRun>;
	render: (run: DiscussionRun, state: ExtensionState) => string;
	onSettled?: (run: DiscussionRun) => void | Promise<void>;
	/** 用例显式指向临时目录，避免作业索引写进真实 ~/.pi/agent。 */
	snapshotsDir?: string;
}

function discussionResult(run: DiscussionRun, startedAt: number): RunResult {
	// Status 联合里没有 blocked：讨论被阻断映射为 skipped（回执仍是 blocked，见 receiptStatusOf）。
	const status: RunResult["status"] = run.aborted ? "aborted" : run.manifest.state === "blocked" ? "skipped" : "completed";
	return {
		...skipResult(`讨论 ${run.runId}`, run.manifest.blockedReason ?? ""),
		id: run.runId,
		status,
		runDir: run.dir,
		lastMessage: run.digest ?? `讨论状态：${run.manifest.state}`,
		durationMs: Date.now() - startedAt,
	};
}

/** 同步登记作业后立刻返回；Promise 只负责后续落盘与唤醒，不向工具调用方传播完成等待。 */
export function startDetachedDiscussion(options: DetachedDiscussionOptions): { jobId: string; runId: string } {
	const { pi, state, runId } = options;
	const jobId = `discuss-${runId}`;
	const startedAt = Date.now();
	const snapshotsDir = options.snapshotsDir ?? join(AGENT_DIR, "codex-jobs");
	const controller = new AbortController();
	const job: Job = {
		id: jobId,
		label: options.label,
		status: "running",
		startedAt,
		results: [],
		cwd: options.cwd,
		abort: () => controller.abort(),
	};
	state.runRecovery?.save(job);
	state.jobs.set(jobId, job);
	persistJobSnapshot(snapshotsDir, job);

	const finish = (status: Job["status"], result: RunResult, reason?: string): void => {
		if (job.status !== "running") return;
		job.status = status;
		job.results = [result];
		job.runDirs = [runId];
		job.finishedAt = Date.now();
		if (reason) job.reason = reason;
		try {
			state.runRecovery?.save(job);
		} catch {
			/* 恢复索引失败不能抹掉已经完成的讨论 */
		}
		persistJobSnapshot(snapshotsDir, job, job.runDirs);
		const ctx = state.uiCtx ?? state.lastCtx;
		if (ctx) state.refreshAgentStatus?.(ctx);
	};

	const notify = (text: string, discussionState?: string): void => {
		const message = {
			customType: "codex-discussion",
			content: [{ type: "text" as const, text }],
			display: true,
			details: { jobId, runId, state: discussionState },
		};
		try {
			pi.appendEntry?.("codex-discussion", { jobId, runId, state: discussionState, text });
		} catch {
			/* 零上下文留档是附加通道，失败不影响主动唤醒 */
		}
		try {
			pi.sendMessage(message, { triggerTurn: true });
		} catch {
			/* 唤醒失败时仍可从 /codex jobs 与 /codex discuss 读取结果 */
		}
	};

	void options
		.execute(controller.signal)
		.then(async (run) => {
			await options.onSettled?.(run);
			const failed = run.aborted || run.manifest.state === "blocked";
			finish(failed ? "failed" : "done", discussionResult(run, startedAt), run.manifest.blockedReason);
			notify(options.render(run, state), run.manifest.state);
		})
		.catch((error: unknown) => {
			const reason = controller.signal.aborted ? "讨论已取消" : `讨论失败：${error instanceof Error ? error.message : String(error)}`;
			finish("failed", syntheticFailure(options.label, reason), reason);
			notify(`${reason}\n查看：/codex discuss ${runId}`, "failed");
		});
	return { jobId, runId };
}
