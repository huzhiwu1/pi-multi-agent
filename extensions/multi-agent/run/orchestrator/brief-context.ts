/**
 * 把 context-pack 采集 + brief 构造合并为一次调用——给 orchestrator 节省行数。
 *
 * @module
 */
import { buildBriefing } from "../brief.js";
import { gatherContextPack } from "../../core/context-pack.js";
import type { TaskSpec } from "../../core/types.js";

export function buildBriefingWithContext(
	spec: TaskSpec,
	cwd: string,
	resumeThread?: string,
	worktree?: string,
	memoryContext?: string,
): string {
	const pack = gatherContextPack({ task: spec.task, files: spec.files, cwd }).text;
	return buildBriefing(spec, cwd, resumeThread, worktree, memoryContext, pack);
}
