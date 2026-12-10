/**
 * 结算时兜底采集"这次到底动了哪些文件"。
 *
 * 现场（I-033）：qoder 后台任务因 `max_turns` 失败，半成品已经写进工作区，
 * 而回执里**没有任何改动清单**——用户既不知道要不要回滚，也不知道合并时要看哪些文件。
 * agent 自报（`changedFiles`）在失败/中断路径上往往缺失，所以结算时用 git 兜一层。
 *
 * 边界：只看工作区相对基线的变化（含未跟踪文件），不试图判断"哪些是并发外部改动"——
 * 归因仍然由 `run/validation.ts` 在自报与 diff 之间做；这里只保证"有清单可看"。
 * 非 git 仓库、git 不可用、超时一律返回空数组（不改判状态、不抛错）。
 */
import { spawnSync } from "node:child_process";

export interface WorkspaceChange {
	path: string;
	/** `M` 改动 / `A` 新增 / `D` 删除 / `??` 未跟踪 —— 直接取 porcelain 的首列 */
	state: string;
}

export function readWorkspaceChanges(cwd: string, timeoutMs = 5_000): WorkspaceChange[] {
	try {
		const out = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
			cwd,
			encoding: "utf8",
			timeout: timeoutMs,
		});
		if (out.status !== 0 || !out.stdout) return [];
		return (
			out.stdout
				.split("\n")
				// 未跟踪行是 `?? path`（长度可能刚好 3+1），这里按"必须有路径"判断，不按行宽。
				.filter((line) => line.trim().length > 2)
				.map((line) => ({
					state: line.slice(0, 2).trim() || "M",
					// porcelain 用 "XY path"；重命名是 "R  old -> new"，取箭头后面的新路径
					path: line.slice(3).trim().split(" -> ").pop() ?? "",
				}))
				.filter((entry) => entry.path.length > 0)
		);
	} catch {
		return [];
	}
}
