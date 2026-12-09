import type { ExtensionState, PrepOk, RunResult, TaskSpec } from "../../core/types.js";
import { appendLedger } from "../../store/ledger.js";
import { makePatch } from "../../bridge/git.js";
import { updateMeta } from "../../store/runs.js";
import { buildReceipt, writeReceipt } from "../../store/receipt.js";

/** Attach task accounting, ledger, and worktree patch details after an attempt finishes. */
export async function finalizeSpawnPhase(
	spec: TaskSpec,
	prepared: PrepOk,
	result: RunResult,
	worktree: string | undefined,
	services: Partial<Pick<ExtensionState, "bridgeEvents" | "costs" | "questions" | "memory">>,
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
	const receipt = buildReceipt(prepared.runId, result, spec, {
		transport: result.transport,
		transportFallback: result.transportFallback,
	});
	if (receipt) writeReceipt(prepared.runDir, receipt);
	return result;
}
