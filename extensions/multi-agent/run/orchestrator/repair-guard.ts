/**
 * repair 轮的"工作区不被改动"守卫（B3 第二刀 · 第二小刀）。
 *
 * 为什么单独成模块：这是**安全边界**，不是流程细节——格式返工只该重写报告；
 * 一旦它动了工作区，后续 verify 就发生在一份已经变形的基础上，结论不可信。
 * 把它和"起进程"的代码混在一起，最容易在改动时被无声破坏。
 *
 * 边界：只做"取基线 / 判是否越界"两件事；不做重试、不改判定之外的状态。
 * 口径与 `validateReport` 的 read-only 豁免一致：只读轮物理上写不了盘，此时变化只可能来自并发外部改动。
 */
import type { RunResult } from "../../core/types.js";
import { captureWorkspace, checkRepairWorkspace, type WorkspaceSnapshot } from "../validation.js";

/** repair 的产物放独立目录：保留原始 attempt 的取证材料（覆盖就再也查不清了）。 */
export function attemptDirFor(runDir: string, repair: { attempt: number } | undefined): string {
	return repair ? `${runDir}/report-repair-${repair.attempt}` : runDir;
}

/** 只有 repair 轮才需要基线——其它轮次的判定走各自的校验路径。 */
export function captureRepairBaseline(repairing: boolean, runCwd: string): WorkspaceSnapshot | undefined {
	return repairing ? captureWorkspace(runCwd) : undefined;
}

/**
 * repair 结束后核对：工作区若有改动，这一轮判失败（`repair-changed-workspace`）。
 * `readOnly` 时直接放行，理由见模块头——这条豁免是实测得来，不是宽容。
 */
export function enforceRepairWorkspace(options: {
	readonly baseline: WorkspaceSnapshot | undefined;
	readonly result: RunResult;
	readonly runCwd: string;
	readonly readOnly: boolean;
}): void {
	if (!options.baseline || options.baseline.error) return;
	checkRepairWorkspace(options.result, options.runCwd, options.baseline, { readOnly: options.readOnly });
}
