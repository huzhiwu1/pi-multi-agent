/**
 * 续跑进**已有 worktree** 时，把上一次留下的未提交改动显性化（I-031）。
 *
 * 现场：同一个 run 被 kill 后重派（resume 复用 runId → 复用 worktree），上一轮的半成品文件还在里面。
 * 新一轮 agent 看到的"干净起点"其实带着别人的残留：它可能把残留当成自己的成果提交、也可能因为
 * `changedFiles` 对不上被判定漂移——两种都很难查。
 *
 * 为什么**不自动清理**：残留可能是人手工救过的半成品，删掉是不可逆损失。所以：
 * ① 把残留导出成 `worktree-leftover.patch`（可复查、可回滚）；② 在 brief 里明说"这里有上次的残留"。
 * 边界：只读、不改写 worktree；git 不可用或目录不存在时静默返回 undefined。
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export interface LeftoverReport {
	/** `git status --porcelain` 命中的条目数 */
	count: number;
	/** 导出到 run 目录的补丁路径（没改动时不存在） */
	patchPath?: string;
}

export function captureWorktreeLeftover(worktree: string, runDir: string): LeftoverReport | undefined {
	if (!worktree || !existsSync(worktree)) return undefined;
	const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: worktree, encoding: "utf8", timeout: 5000 });
	if (status.status !== 0 || !status.stdout) return undefined;
	const lines = status.stdout.split("\n").filter((line) => line.trim());
	if (!lines.length) return undefined;
	// 已跟踪文件的改动进 patch；未跟踪文件只记名单（`git diff` 不含它们）。
	const diff = spawnSync("git", ["diff", "HEAD"], { cwd: worktree, encoding: "utf8", timeout: 5000 });
	const patchPath = join(runDir, "worktree-leftover.patch");
	try {
		writeFileSync(patchPath, `${diff.stdout ?? ""}\n# 未跟踪/未提交条目：\n${lines.join("\n")}\n`);
	} catch {
		return { count: lines.length };
	}
	return { count: lines.length, patchPath };
}

/** brief 用的一段话：说清"有残留、在哪、怎么办"。 */
export function leftoverNotice(report: LeftoverReport): string[] {
	if (!report.count) return [];
	return [
		`- ⚠ 这个工作区里有**上一次运行留下的未提交改动**（${report.count} 项${report.patchPath ? `，补丁导出在 ${report.patchPath}` : ""}）：`,
		"  先用 `git status` / 读补丁分辨哪些是你要接着做的；**不要把无关残留算进你的 `changedFiles`**，也不要替它们编造结论。",
	];
}

/** 一行调用：给 brief 的注意事项（没有残留时 undefined，不污染空派发）。 */
export function leftoverNotesFor(worktree: string | undefined, runDir: string): string[] | undefined {
	if (!worktree) return undefined;
	const report = captureWorktreeLeftover(worktree, runDir);
	return report ? leftoverNotice(report) : undefined;
}
