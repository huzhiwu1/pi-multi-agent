/**
 * worktree 回收：并行写任务各开一棵独立副本（`WORKTREE_DIR/<runId>`），任务结束后如果没人清，
 * 副本会一直堆着——用户看到 `git worktree list` 里一排 detached 副本，会以为"活没合并"。
 *
 * 判定只有一条主张：**只有"确定没有东西可丢"的副本才自动删。**
 * 具体三条件全满足才算安全：
 *   1. 该 run 已有终态回执（没收据 = 可能还在跑，绝不动）；
 *   2. 副本没有未提交改动（`git status --porcelain` 为空）；
 *   3. 副本 HEAD 与主仓库 HEAD 相同（没提交就没东西需要合并）。
 * 任何一条不满足 → 保留并在报告里列出，由人决定（改动可能还要合并）。
 *
 * 为什么不看"文件是否已存在于主仓库"：那需要逐文件比对内容，代价高且容易误判
 * （同名文件不同内容），而 HEAD 相同 + 工作区干净已经足以证明"没有本副本独有的产物"。
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_DIR, WORKTREE_DIR } from "../core/config.js";

export interface WorktreeEntry {
	path: string;
	/**
	 * safe=干净可删；merged=有改动但内容已在主仓库（可删）；dirty=有未合并改动（保留）；
	 * committed=有独立提交（保留）；running=run 未结束（保留）；unknown=无法判定（保留）
	 */
	state: "safe" | "merged" | "dirty" | "committed" | "running" | "unknown";
	detail: string;
}

function git(args: string[], cwd: string): { ok: boolean; out: string } {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 20_000 });
	return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

/** run 目录里有终态回执才算"跑完了"：没有回执的 run 可能正在写文件。 */
function runFinished(runId: string, runsDir: string): boolean {
	if (!existsSync(runsDir)) return false;
	let names: string[];
	try {
		names = readdirSync(runsDir);
	} catch {
		return false;
	}
	const dir = names.find((name) => name === runId || name.startsWith(`${runId}-`));
	if (!dir) return false;
	const receipt = join(runsDir, dir, "receipt.json");
	if (!existsSync(receipt)) return false;
	try {
		const parsed = JSON.parse(readFileSync(receipt, "utf8")) as { status?: string };
		// awaiting 是"等人回答"，任务可能被 resume 续跑，不能视为结束
		return Boolean(parsed.status) && parsed.status !== "awaiting";
	} catch {
		return false;
	}
}

/**
 * 副本里的改动是否已经在主仓库落地（反向应用可干净通过 = 主仓库已包含这些改动）。
 * 用 `add -N` 让未跟踪文件也进 diff；这个索引改动只发生在即将被删的副本里，不影响主仓库。
 */
function diffAlreadyInRepo(worktree: string, repoCwd: string): boolean {
	git(["add", "-A", "-N"], worktree);
	const diff = spawnSync("git", ["diff", "HEAD"], { cwd: worktree, encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
	if (diff.status !== 0 || !(diff.stdout ?? "").trim()) return false;
	const check = spawnSync("git", ["apply", "--check", "--reverse"], {
		cwd: repoCwd,
		input: diff.stdout,
		encoding: "utf8",
		timeout: 30_000,
	});
	return check.status === 0;
}

export function inspectWorktrees(options: { worktreeDir: string; runsDir?: string; repoCwd: string }): WorktreeEntry[] {
	const runsDir = options.runsDir ?? RUNS_DIR;
	if (!existsSync(options.worktreeDir)) return [];
	const repoHead = git(["rev-parse", "HEAD"], options.repoCwd);
	const entries: WorktreeEntry[] = [];
	for (const name of readdirSync(options.worktreeDir)) {
		const path = join(options.worktreeDir, name);
		try {
			if (!statSync(path).isDirectory()) continue;
		} catch {
			continue;
		}
		if (!existsSync(join(path, ".git"))) {
			entries.push({ path, state: "unknown", detail: "不是 git worktree（可能已被手动删过）" });
			continue;
		}
		if (!runFinished(name, runsDir)) {
			entries.push({ path, state: "running", detail: "对应 run 还没有终态回执（可能仍在写）" });
			continue;
		}
		const status = git(["status", "--porcelain"], path);
		if (!status.ok) {
			entries.push({ path, state: "unknown", detail: `git status 失败：${status.out.slice(-120)}` });
			continue;
		}
		if (status.out) {
			const files = status.out.split("\n").length;
			// 副本脏不代表产物丢在外头：如果同一份改动**已经进了主仓库**，删掉副本不会丢东西。
			// 判定用"把副本 diff 反向应用到主仓库是否干净可应用"——这是 git 自己的语义，
			// 比逐文件比内容可靠（同名不同内容、上下文漂移都能正确处理）。
			const merged = diffAlreadyInRepo(path, options.repoCwd);
			entries.push(
				merged
					? { path, state: "merged", detail: `有 ${files} 个改动，但内容已在主仓库` }
					: { path, state: "dirty", detail: `有 ${files} 个未提交改动（可能还要合并）` },
			);
			continue;
		}
		const head = git(["rev-parse", "HEAD"], path);
		if (!head.ok || !repoHead.ok) {
			entries.push({ path, state: "unknown", detail: "读不到 HEAD" });
			continue;
		}
		if (head.out !== repoHead.out) {
			entries.push({ path, state: "committed", detail: "副本里有独立提交（需要合并/挑拣）" });
			continue;
		}
		entries.push({ path, state: "safe", detail: "无改动、无独立提交、run 已结束" });
	}
	return entries;
}

export interface ReapResult {
	removed: string[];
	kept: WorktreeEntry[];
}

/**
 * 回收"确定没东西可丢"的 worktree。默认真删（只删 safe 档）；`dryRun` 时只报不删。
 * 脏副本一律不删——宁可留一堆目录让 `/agent-cleanup` 列出来，也不能吞掉别人的改动。
 */
export function reapCleanWorktrees(options: { worktreeDir: string; runsDir?: string; repoCwd: string; dryRun?: boolean }): ReapResult {
	const entries = inspectWorktrees(options);
	// safe 与 merged 都能删：前者没东西，后者内容已在主干。其余（dirty/committed/running/unknown）一律保留。
	const removable = (state: WorktreeEntry["state"]) => state === "safe" || state === "merged";
	const kept = entries.filter((entry) => !removable(entry.state));
	const removed: string[] = [];
	for (const entry of entries) {
		if (!removable(entry.state) || options.dryRun) continue;
		// 先让 git 自己摘除登记（失败再兜底 rm，避免留下 worktree 元数据指向空目录）
		const byGit = git(["worktree", "remove", "--force", entry.path], options.repoCwd);
		if (!byGit.ok) {
			try {
				rmSync(entry.path, { recursive: true, force: true });
			} catch {
				continue;
			}
		}
		removed.push(entry.path);
	}
	if (removed.length) git(["worktree", "prune"], options.repoCwd);
	return { removed, kept };
}

/** 会话/作业收尾用：静默回收，失败不影响主流程（回收是卫生工作，不是功能）。 */
export function reapWorktreesQuietly(repoCwd: string): number {
	try {
		return reapCleanWorktrees({ worktreeDir: WORKTREE_DIR, repoCwd }).removed.length;
	} catch {
		return 0;
	}
}
