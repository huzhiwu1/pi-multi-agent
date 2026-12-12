import type { ExtensionState, PrepOk, RunResult, TaskSpec } from "../../core/types.js";
import { appendLedger } from "../../store/ledger.js";
import { makePatch } from "../../bridge/git.js";
import { updateMeta } from "../../store/runs.js";
import { buildReceipt, writeReceipt } from "../../store/receipt.js";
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
	const receipt = buildReceipt(prepared.runId, result, spec);
	if (receipt) writeReceipt(prepared.runDir, receipt);
	// 双写（B1b）：回执落盘之后把同一终态抄进编排日志。**fire-and-forget**：
	// 端口不在/只读/抛错都不许影响派发结果（失败由 mirror 计数，/codex orchestration 可见）。
	// 不 await：观测设施不该拖慢派发。但 promise 会被登记到 state.orchestrationPending，
	// 由 session_shutdown 带超时 flush —— 否则一次性 CLI 退出时这条会丢且不可见（评审 F2）。
	if (receipt) {
		void mirrorSettled(services as ExtensionState, {
			runId: prepared.runId,
			status: receipt.status,
			reason: receipt.reason,
			receiptRef: "receipt.json",
			// 展示字段一起记：删掉 meta.json 之后 /codex runs 与看板只能从日志拿这些
			name: prepared.name,
			task: spec.task?.split("\n")[0]?.slice(0, 120),
			agent: spec.agent,
			modelResolved: result.modelResolved,
			effortResolved: result.effortResolved,
			agentVersion: result.agentVersion,
			durationMs: result.durationMs,
		}).catch(() => undefined);
	}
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
