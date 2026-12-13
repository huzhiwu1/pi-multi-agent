import { hostname } from "node:os";
import type { ExtensionState, PrepOk, RunResult, TaskSpec } from "../../core/types.js";
import { appendLedger } from "../../store/ledger.js";
import { makePatch } from "../../bridge/git.js";
import { updateMeta } from "../../store/runs.js";
import { buildReceipt, receiptStatusOf, writeReceipt } from "../../store/receipt.js";
import { submitPlan } from "../plan-approval.js";
import { mirrorSettled } from "../../orchestration/mirror.js";

/** Attach task accounting, ledger, and worktree patch details after an attempt finishes. */
export async function finalizeSpawnPhase(
	spec: TaskSpec,
	prepared: PrepOk,
	result: RunResult,
	worktree: string | undefined,
	services: Partial<Pick<ExtensionState, "bridgeEvents" | "costs" | "questions" | "memory" | "lifecycle" | "orchestration">>,
): Promise<RunResult> {
	if (services.questions && spec.id) result.taskId = spec.id;
	if (services.bridgeEvents) result.cost = services.costs?.total(prepared.runId);
	result.name = prepared.name;
	if (!services.memory) appendLedger(prepared.cwd, result);
	if (services.questions && spec.answer && spec.dagManifestRef)
		services.questions.settleDag([{ ...result, dagManifestRef: spec.dagManifestRef }]);
	if (worktree) {
		const patch = makePatch(worktree, prepared.runDir);
		result.worktree = worktree;
		result.patchPath = patch?.patchPath || undefined;
		result.patchStat = patch?.stat;
		// 导出失败是**桥的问题**，不是"没改动"：必须写进回执，否则合并阶段会静默丢产物。
		if (patch && "error" in patch && patch.error) result.bridgeError = patch.error;
		updateMeta(prepared.runDir, { worktree, patch: result.patchPath ?? "", patchStat: result.patchStat ?? "" });
	}
	if (services.memory) await appendLedger(prepared.cwd, result, services.memory);
	// 调用契约（SPEC-001）：终态必写回执——失败/阻塞/取消也是回执，不是抛错。
	// 先写回执再返回，保证上层拿到 result 时磁盘上已经有可裁决的结论。
	// 计划任务的交付物是计划本身 → 结算时登记成待批准（评审 P1：submitPlan 曾无生产入口，
	// 于是 codex_plan approve 永远没有可批的东西，审批链断在第一步）。
	if (spec.planOnly && result.status === "completed" && result.structured?.report) {
		try {
			submitPlan(prepared.runDir, String(result.structured.report));
		} catch {
			// 计划登记失败不影响派发结果：回执里已经有报告，人还能手工批
		}
	}
	// **顺序就是单一源的保证**（评审 2026-12-13）：
	// 先把终态事实提交进编排日志，成功/失败都写进回执，然后才落回执。
	// 以前是先写回执、日志只 fire-and-forget 且吞错——于是"日志是真相"在终态这一环是假的。
	// 端口不可用（编排未启用 / 只读实例）不阻塞：那一档返回 undefined，回执里不写 journal 字段。
	const journalOutcome = await mirrorSettled(
		services as ExtensionState,
		{
			runId: prepared.runId,
			// 用回执口径（completed→done）而不是内部枚举：日志与回执必须是同一套词，
			// 否则"对账"要先翻译一遍（finalize.mirror.test.ts 锁的就是这个）
			status: receiptStatusOf(result.status) ?? "failed",
			reason: result.error ?? result.bridgeError ?? undefined,
			receiptRef: "receipt.json",
			// 展示字段一起记：删掉 meta.json 之后 /codex runs 与看板只能从日志拿这些
			name: prepared.name,
			task: spec.task?.split("\n")[0]?.slice(0, 120),
			agent: spec.agent,
			modelResolved: result.modelResolved,
			effortResolved: result.effortResolved,
			agentVersion: result.agentVersion,
			durationMs: result.durationMs,
			// 视图重建字段（B3 收口）：有就记、没有就留空；startedAt 不在 RunResult 上，
			// 读端用日志自己的 lastAt 兜底，绝不回读 meta.json 编造。
			turns: result.turns,
			steering: result.steering,
			profile: result.profile,
			jobId: spec.jobId,
			cwd: prepared.cwd,
			threadId: result.threadId,
			worktree: result.worktree,
			structured: result.structured ? { status: result.structured.status } : undefined,
			patch: result.patchPath,
			verify: result.validation?.verify?.command,
			planOnly: spec.planOnly ?? prepared.planOnly,
			// 提问修订号原来只活在 meta.json 里，而 `ui/questions.ts` 用它判断"这条提问是否已被新提问取代"。
			// 随终态一起进日志，读端就不必回读 meta。
			// 注：`configDir` 尚未进日志（它由 profile 在运行期解析，不在 spec 上）——
			// `/codex log` 的原生会话路径仍读 meta，已在 PLAN-META-RETIRE §2.2 记为剩余项。
			questionRevision: result.questionRevision,
			// 机器名：判活要用 pid，而 PID 跨机复用（多机共用 ~/.pi/agent 时必须有这道闸）
			hostname: hostname(),
		},
		{ strict: true },
	);
	if (journalOutcome?.ok) result.journalRecorded = true;
	else if (journalOutcome) result.journalFailure = journalOutcome.reason ?? "journal write failed";
	const receipt = buildReceipt(prepared.runId, result, spec);
	if (receipt) writeReceipt(prepared.runDir, receipt);
	// 生命周期事件：**生产唯一发射点**。评审 P1 指出 emit 只出现在测试里，
	// 于是 QualityHook 订阅了却永远收不到事件——门禁静默失效。
	// 放在回执之后：事件消费者（门禁/可见性）读到的是已落盘的终态。
	if (services.lifecycle) {
		if (result.status === "completed")
			services.lifecycle.emit({
				type: "TaskCompleted",
				runId: prepared.runId,
				summary: String(result.structured?.summary ?? ""),
				changedFiles: (result.structured?.changedFiles ?? []).map((file) => file.path).filter(Boolean),
				// 工作区根必须一起给：报告里的 changedFiles 是**相对仓库**的路径，
				// 而 Pi 的 process.cwd() 常常不是那个仓库（评审 P2，修消费端不传等于没修）。
				// worktree 场景改动落在 worktree 里，不是原始 cwd（评审 P2：否则新建文件全被误报缺失）
				workspaceRoot: worktree ?? prepared.cwd,
			});
		else if (result.status === "failed")
			services.lifecycle.emit({ type: "TaskFailed", runId: prepared.runId, error: String(result.error ?? "failed") });
	}
	return result;
}
