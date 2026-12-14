/**
 * `codex_merge` 工具：把 worktree 里的产物合并回主工作区。
 *
 * 为什么需要：合并原本只有 `/codex merge`（人敲）。写任务的产物在 worktree 里，
 * 模型"干完活却没法收尾"——和 steer / cancel 是同一类缺口（能力存在、模型没有入口）。
 *
 * 单一实现：与斜杠命令共用 `performMerge`，三道门禁（状态 / 验证 / 漂移）与文案不会两边漂。
 * 与命令的差别只有一处：**默认不开 force**。人可以看完报告再决定跳过门禁，模型不该有那个默认。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExtensionState } from "../core/types.js";
import { MERGE_STATUS_KEY, performMerge } from "./merge-action.js";
import { createControlService } from "../run/control-service.js";

export function registerMergeTool(pi: ExtensionAPI, state: ExtensionState): void {
	pi.registerTool({
		name: "codex_merge",
		label: "Merge a worktree run",
		description: "把某次 worktree 运行的补丁合并回主工作区（过状态/验证两道门禁，红了一律不合）。写任务收尾用它，不要手工 git apply。",
		promptSnippet: "Merge a worktree run's patch",
		promptGuidelines: [
			"Use codex_merge after a worktree write task reports completed; never apply patches by hand.",
			"force skips only the status gate — the verify gate still runs; leave it off unless the user asked.",
		],
		parameters: Type.Object({
			run: Type.Optional(Type.String({ description: "run id 前缀；不填用最近的 run" })),
			force: Type.Optional(Type.Boolean({ description: "跳过状态门禁（只在任务自报 partial/blocked 但用户确认要合时用）" })),
			verify: Type.Optional(Type.String({ description: "覆盖验证命令（不填用 run 里声明的 verify）" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const args = [
				params.run?.trim() ?? "",
				params.force ? "--force" : "",
				params.verify ? `--verify ${JSON.stringify(params.verify)}` : "",
			]
				.filter(Boolean)
				.join(" ");
			const outcome = await createControlService({ merge: performMerge }).merge(
				args,
				{
					notify: () => {},
					setStatus: (key, text) => ctx.ui.setStatus(key, text),
					statusKey: MERGE_STATUS_KEY,
					cwd: ctx.cwd,
				},
				state,
			);
			return { content: [{ type: "text" as const, text: outcome.message }], details: { status: outcome.status } };
		},
	});
}
