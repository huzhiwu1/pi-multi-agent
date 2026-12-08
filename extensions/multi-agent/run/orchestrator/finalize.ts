import type { ExtensionState, PrepOk, RunResult, TaskSpec } from "../../core/types.js";
import { appendLedger } from "../../store/ledger.js";
import { makePatch, updateMeta } from "../../store/runs.js";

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
		updateMeta(prepared.runDir, { worktree, patch: result.patchPath ?? "", patchStat: result.patchStat ?? "" });
	}
	if (services.memory) await appendLedger(prepared.cwd, result, services.memory);
	return result;
}
