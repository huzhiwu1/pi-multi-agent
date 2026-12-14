/**
 * 计划审批的工具入口——让主 agent 能给 agent 交上来的计划拍板。
 *
 * 为什么需要（评审抓出来的 P1）：plan-approval 有完整状态机、ControlService 也登记了
 * approve/reject，但**全仓没有任何生产调用方**——命令与工具都没接，等于"审批流实现了但没人能用"。
 * 这正是本项目反复出现的"假接线"，必须补到真实入口。
 *
 * 一条工具带三种动作（而不是三个工具）：审批是一个流程，拆成三个工具会让模型忘记顺序。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createControlService } from "../run/control-service.js";
import { performMerge } from "./merge-action.js";

export function registerPlanTool(pi: ExtensionAPI): void {
	const control = createControlService({ merge: performMerge });
	pi.registerTool({
		name: "codex_plan",
		label: "Approve or reject a delegated plan",
		description:
			"对 plan 阶段派发回来的计划拍板：action=inspect 看当前状态，approve 批准进入实现，reject 退回修订（超过 3 轮自动作废）。",
		promptSnippet: "Approve/reject a delegated plan",
		promptGuidelines: [
			"Use codex_plan after a planOnly dispatch to review and decide; never resume implementation without approve.",
			"reject requires a reason the agent can act on, not 'try again'.",
		],
		parameters: Type.Object({
			run: Type.String({ description: "run id 或 run 目录路径" }),
			action: Type.Union([Type.Literal("inspect"), Type.Literal("approve"), Type.Literal("reject")], { description: "要做什么" }),
			reason: Type.Optional(Type.String({ description: "reject 时的退回理由（必须可执行）" })),
		}),
		async execute(_toolCallId, params) {
			// 接受 run id 或绝对路径：模型手里通常只有 id，人手里是路径。
			const { isAbsolute } = await import("node:path");
			const { join } = await import("node:path");
			const { RUNS_DIR } = await import("../core/config.js");
			const runDir = isAbsolute(params.run) ? params.run : join(RUNS_DIR, params.run);
			if (params.action === "inspect") {
				const plan = control.inspectPlan(runDir);
				return {
					content: [
						{
							type: "text" as const,
							text: plan.state
								? `计划状态：${plan.state}（已批准=${plan.approved}）${plan.rejection ? `；退回理由：${plan.rejection}` : ""}`
								: "这个 run 没有 plan.json（可能不是 plan 阶段）",
						},
					],
					details: { ok: true, ...plan },
				};
			}
			if (params.action === "approve") {
				const result = control.approve(runDir);
				return { content: [{ type: "text" as const, text: result.message }], details: { ok: result.ok, approved: result.ok } };
			}
			if (!params.reason?.trim())
				return {
					content: [{ type: "text" as const, text: "reject 需要 reason：写清哪里不行、要改成什么样。" }],
					details: { ok: false, approved: false },
				};
			const result = control.reject(runDir, params.reason);
			return { content: [{ type: "text" as const, text: result.message }], details: { ok: result.ok, approved: result.ok } };
		},
	});
}
