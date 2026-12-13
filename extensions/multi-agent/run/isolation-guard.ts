/**
 * 「我要隔离，但没隔离成」必须当场失败，不许静默降级。
 *
 * 为什么要有这一层（I-084 现场）：`tasks[]` 里每项写了 `worktree: true`，但 schema 的那个分支里
 * 没有这个字段 → 参数被静默裁掉 → 三个任务直接在**主工作区**里改文件，宿主随后提交，
 * 两个 run 被判 base-drift。整条链上没有任何一处吭声。
 *
 * 判据只认**结果**：`spec.worktree === true` 而这次 run 没拿到 worktree 路径 → 失败。
 * 这类"声明了安全措施却没生效"的情况，宁可让这一次失败，也不能让它悄悄写进主干。
 * 反过来：没声明 worktree 的普通任务不受影响（它本来就要直接写工作区）。
 */
import type { RunResult, TaskSpec } from "../core/types.js";

export function isolationViolation(spec: TaskSpec | undefined, result: RunResult): string | undefined {
	if (spec?.worktree !== true || result.worktree) return undefined;
	return (
		"声明了 worktree 隔离，但这一轮没有拿到隔离副本（产出可能落在主工作区）。" +
		"常见原因：本机不是 git 仓库、worktree 目录不可写、或派单参数在该形态下不被支持。" +
		"处置：检查 /codex runs 里这一轮的实际 cwd；确认后要么修环境，要么显式去掉 worktree 重派"
	);
}
