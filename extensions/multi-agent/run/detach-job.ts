import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, Job, RunResult } from "../core/types.js";
import { recordWake, type WakeMode } from "../store/wake-receipt.js";
import { AGENT_DIR } from "../core/config.js";
import { join } from "node:path";
import { slug } from "../core/shell.js";
import { persistJobSnapshot } from "../store/job-snapshots.js";
import { syntheticFailure } from "./report.js";
import { reapWorktreesQuietly } from "../core/worktree-reap.js";
import { slowModelHint } from "../core/model-guard.js";
import { pruneWorktrees } from "../bridge/git.js";
import { pruneRuns } from "../store/runs.js";
import { renderReports } from "./report.js";

type DetachedOptions = { name?: string; task?: string; tasks?: unknown[]; chain?: unknown[]; wakeOn?: string; cwd?: string };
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
	/**
	 * 存档卡入口（装配根注入）。run 层不许 import ui（ARCH-MAP：ui → run → {core,bridge,store}），
	 * 所以"把 run 存进对话"这件事由 ui 侧给一个函数进来，这里只决定**何时**调用（作业终态）。
	 */
	archiveCard: (run: { runId: string; runDir: string }) => void;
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
	archiveCard,
}: DetachedDeps) {
	// Keep the injected legacy formatter parameter compatible; rendering now returns receipts too.
	void summarize;
	const jobId = `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
	// 只有 `never`（明确说"别叫我"）例外；其余**一律 done**。
	// 现场（2026-12-10）：模型传了 `wakeOn:"fail"`，成功时不唤醒 → 它以为必须自己等 →
	// 真去 `bash sleep 280`，被超时打断，白烧 3m50s + 49 credits。"fail" 这个语义在这里只会制造等待。
	const wakeOn = p.wakeOn === "never" ? "never" : "done";
	const label =
		p.name ?? (hasTask ? slug(p.task ?? "", 28) : hasTasks ? `${p.tasks?.length ?? 0} 个并行任务` : `${p.chain?.length ?? 0} 步链`);
	const controller = new AbortController();
	const job: Job = {
		id: jobId,
		label,
		status: "running",
		startedAt,
		results: [],
		cwd: p.cwd ?? process.cwd(),
		abort: () => controller.abort(),
	};
	state.runRecovery?.save(job);
	state.jobs.set(jobId, job);
	persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job);

	/**
	 * 终态收口：作业必须**恰好一次**落到 done/failed/awaiting，并且**一定带 results**。
	 *
	 * 为什么要这个函数：以前 then 和 catch 各写一遍收尾，catch 只改 status、不填 results，
	 * 于是"作业失败了但一条结果都没有"——UI 上就成了"没有 agent 在跑、却有个作业在收尾"。
	 * 调用与回复必须成对：哪怕进程抛错、被取消、超时，也要合成一条 failed 结果落盘。
	 */
	const finish = (status: Job["status"], results: RunResult[], reason?: string): void => {
		if (job.status !== "running") return;
		job.results = results.length ? results : [syntheticFailure(label, reason ?? "作业未产出结果")];
		job.runDirs = job.results.map((r) => r.id).filter((id) => id && id !== "n/a");
		job.status = status;
		job.finishedAt = Date.now();
		if (reason) job.reason = reason;
		try {
			state.runRecovery?.save(job);
		} catch {
			/* 恢复记录写失败不该影响终态 */
		}
		persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job, job.runDirs);
		// 作业终态 = 外部 agent 进程已收工、结果已落盘：此刻才是回收 worktree 的安全时机。
		// 只清"无改动、无独立提交"的副本，有产物的保留并由 /agent cleanup 列出。
		reapWorktreesQuietly(process.cwd());
		// 终态必须主动重画 footer：否则最后一句会停在"正在收尾"（用户看到的就是幽灵作业）。
		// 走装配根注入的回调，而不是 import ui/agent-status：run 层依赖 ui 会破坏分层（见 ARCH-MAP）。
		const uiCtx = state.uiCtx ?? state.lastCtx;
		if (uiCtx && state.refreshAgentStatus) state.refreshAgentStatus(uiCtx);
		// 存档卡：作业结束时把每个 run 存进对话（运行中不插——那时人看的是底部面板）。
		// 放在这里而不是入口处：detach 的入口拿不到结果，只有 finish 知道谁跑完了。
		for (const result of job.results) archiveCard({ runId: result.id, runDir: result.runDir });
	};

	// 每结算一个任务就落盘：owner Pi 被强杀时，已完成的部分仍然可查（I-024/I-028 三次复现的根因）。
	// 只写摘要（id/name/status/runDir），不写报告正文——快照是索引，正文本就在 run 目录里。
	const onResult = (result: RunResult): void => {
		if (job.status !== "running") return;
		if (job.results.some((entry) => entry.id === result.id)) return;
		job.results = [...job.results, result];
		job.runDirs = job.results.map((r) => r.id).filter((id) => id && id !== "n/a");
		persistJobSnapshot(join(AGENT_DIR, "codex-jobs"), job, job.runDirs);
	};
	void runBatch({ ...opts, signal: controller.signal, jobId, onResult, detached: true })
		.then((results) => {
			finish(
				state.questions ? questionJobStatus(results) : results.every((r) => r.status === "completed") ? "done" : "failed",
				results,
			);
			const ok = results.every((r) => r.status === "completed");
			const questionNotice = state.questions?.claimNotifications(results);
			const rendered = renderReports(results, { maxInlineReportChars: 6000 });
			// 只做**一句提示**，不自动改配置：慢得不正常的只读任务，多半是模型/强度选重了。
			// 判据刻意简单（只读任务 + 超过 3 分钟），不做历史对比——那会把复杂度扩散到派发链。
			const slowHint = slowModelHint(results);
			const text = [
				...(questionNotice ? [questionNotice] : []),
				`${agent} 后台任务${job.status === "awaiting" ? "等待人工回答" : ok ? "完成" : "结束（有失败）"}：job ${jobId}（${label}）· ${((Date.now() - startedAt) / 1000).toFixed(0)}s`,
				"",
				rendered.text,
				...(slowHint ? ["", slowHint] : []),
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
			// 唤醒策略：默认只在失败时唤醒（成功静默留档 = 不额外烧一次外部 agent 额度）
			if (job.status === "awaiting" && !questionNotice) return;
			const shouldWake = ok ? wakeOn === "done" : wakeOn !== "never";
			const idle = state.lastCtx ? state.lastCtx.isIdle() : true;
			// 三种投递模式都要留痕（I-091）：忙时 followUp 会延迟到下一轮边界，事后只有 wake.json 能证明"发过"。
			const runDirs = results.map((result) => result.runDir).filter((dir): dir is string => Boolean(dir));
			const record = (mode: WakeMode, delivered: boolean, error?: unknown) =>
				recordWake(runDirs, {
					at: Date.now(),
					jobId,
					mode,
					idle,
					delivered,
					...(error === undefined ? {} : { error: String((error as Error)?.message ?? error).slice(0, 300) }),
				});
			if (!shouldWake) {
				try {
					// 用户下次说话时再进上下文；nextTurn 不触发新请求
					pi.sendMessage(message, { deliverAs: "nextTurn" });
					record("nextTurn", true);
				} catch (error) {
					record("nextTurn", false, error);
				}
				return;
			}
			try {
				if (idle) pi.sendMessage(message, { triggerTurn: true });
				else pi.sendMessage(message, { deliverAs: "followUp" });
				record(idle ? "triggerTurn" : "followUp", true);
			} catch (error) {
				try {
					pi.sendMessage(message, { deliverAs: "followUp" });
					record("followUp", true);
				} catch (fallbackError) {
					// 唤醒失败：结果仍在 /codex jobs 里可查；这里只负责把失败记下来
					record("followUp", false, fallbackError ?? error);
				}
			}
		})
		.catch((e) => {
			const cancelled = controller.signal.aborted;
			finish("failed", job.results, cancelled ? "已取消（/codex jobs cancel）" : `失败：${e?.message ?? e}`);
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
					text: cancelled ? "已取消（/codex jobs cancel）" : `失败：${e?.message ?? e}`,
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
				text: `${agent} 后台任务已启动：job ${jobId}（${label}）。Pi 不用等它：可以继续别的活。${wakeOn === "done" ? "完成后自动把报告推给你（多 1 次请求）" : "成功后只留档、不唤醒（0 额外请求），失败才唤醒你"}。用 /codex jobs 或 codex_job({job_id:"${jobId}"}) 查进度。`,
			},
		],
		details: { jobId, detached: true, wakeOn },
	};
}
