/**
 * ControlService —— 业务操作的**唯一入口**（ARCHITECTURE-V4 §2.1）。
 *
 * 为什么需要（评审反复指出的 A 类根因）：merge 在 ui/merge-action.ts、answer 在 ui/questions.ts、
 * dispatch 在 orchestrator——三条独立实现，命令与工具各自接线。历史 bug「return 只修了一条传输」
 * 「命令改了工具忘了」都是这么来的。
 *
 * 本模块是**门面（facade）**：它不重写逻辑，只把已有实现收敛到一个命名空间里，
 * 让"谁能改状态"变成可列举的一件事。加一个新的控制操作时，必须在这里登记，
 * 否则工具/命令两侧都碰不到它——这条约束比注释可靠。
 *
 * 边界：只做路由与参数检查，不做业务判断（门禁、验证、选路都留在各自模块）。
 */
import type { ExtensionState } from "../core/types.js";
import type { MergeOutcome } from "../ui/merge-action.js";
import { performMerge, type MergeUi } from "../ui/merge-action.js";
import { approvePlan, cancelPlan, isApproved, readPlan, rejectPlan, submitPlan } from "./plan-approval.js";

export interface ControlResult {
	ok: boolean;
	message: string;
}

/** 所有会**改变持久状态**的操作，只有这些。只读查询不进这个清单（它们不该有副作用）。 */
export const CONTROL_OPERATIONS = ["merge", "approve", "reject", "cancelPlan", "submitPlan"] as const;
export type ControlOperation = (typeof CONTROL_OPERATIONS)[number];

export interface ControlService {
	/** 合并某次 worktree 运行（门禁在 performMerge 内部，这里只收口）。 */
	merge(rawArgs: string, ui: MergeUi, state: Partial<ExtensionState>): Promise<MergeOutcome>;
	/** 计划审批三件事：提交 / 批准 / 退回（对方是 agent 交上来的计划）。 */
	submitPlan(runDir: string, plan: string): ControlResult;
	approve(runDir: string): ControlResult;
	reject(runDir: string, reason: string): ControlResult;
	cancelPlan(runDir: string, reason: string): ControlResult;
	/** 只读：这一轮的计划状态（未批准时实现阶段不该开始）。 */
	inspectPlan(runDir: string): { state?: string; approved: boolean; rejection?: string };
}

export function createControlService(): ControlService {
	return {
		merge: (rawArgs, ui, state) => performMerge(rawArgs, ui, state),
		submitPlan(runDir, plan) {
			try {
				const record = submitPlan(runDir, plan);
				return { ok: true, message: `计划已提交，等待批准（第 ${record.revisions + 1} 版）` };
			} catch (error) {
				return { ok: false, message: error instanceof Error ? error.message : String(error) };
			}
		},
		approve(runDir) {
			const result = approvePlan(runDir);
			return { ok: result.ok, message: result.ok ? "计划已批准，可以进入实现" : (result.error ?? "批准失败") };
		},
		reject(runDir, reason) {
			const result = rejectPlan(runDir, reason);
			if (!result.ok) return { ok: false, message: result.error ?? "退回失败" };
			return {
				ok: true,
				message: result.cancelled ? `已退回但超过修订上限，计划作废：${reason}` : `已退回修订：${reason}`,
			};
		},
		cancelPlan(runDir, reason) {
			const result = cancelPlan(runDir, reason);
			return { ok: result.ok, message: result.ok ? `计划已取消：${reason}` : (result.error ?? "取消失败") };
		},
		inspectPlan(runDir) {
			const record = readPlan(runDir);
			return { state: record?.state, approved: isApproved(runDir), rejection: record?.rejection };
		},
	};
}
