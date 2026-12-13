/**
 * Owns Git execution and the worktree operations used by dispatch and retention.
 * Memory and merge receipts consume repository facts through caller-supplied contracts.
 * Keep patch export beside the Git index operations so their ordering stays intact.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { WORKTREE_DIR } from "../core/config.js";
import { isGitRepo, sh } from "../core/shell.js";
import { repositoryKey } from "../core/sys.js";

function readGitRevision(cwd: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 3000 });
	return result.status === 0 ? result.stdout.trim() : "";
}
export function readRepositoryFacts(cwd: string): { key: string; root: string; head: string } {
	// Linked worktrees share memory under the common directory while paths resolve against each checkout.
	const key = repositoryKey(cwd);
	const root = realpathSync(readGitRevision(cwd, ["rev-parse", "--show-toplevel"]) || cwd);
	return { key, root, head: readGitRevision(cwd, ["rev-parse", "HEAD"]) };
}

export function readMergePatchFacts(worktree: string, patch: string): { baseCommit: string; files: string[] } {
	const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" });
	const stat = spawnSync("git", ["apply", "--numstat", "-z", patch], { cwd: worktree, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (base.status !== 0 || stat.status !== 0) throw new Error("cannot capture merge base/files");
	// NUL delimiters preserve paths containing whitespace or newlines.
	const parts = stat.stdout.split("\0"),
		files: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) continue;
		const path = parts[i].replace(/^[^\t]*\t[^\t]*\t/, "");
		if (path) files.push(path);
		else files.push(parts[++i], parts[++i]); // rename with separate old/new paths
	}
	if (!files.length || files.some((f) => !f)) throw new Error("merge patch has no files");
	return { baseCommit: base.stdout.trim(), files: [...new Set(files)].sort() };
}

export function pruneWorktrees(cwd: string, worktree: string): void {
	// Retention can still remove the run directory if Git no longer knows about this worktree.
	sh("git", ["worktree", "remove", "--force", worktree], cwd, 20000);
}

/** 并行写隔离：在 HEAD 上开一棵独立 worktree */

/**
 * 把主仓库的 `node_modules` 软链进新 worktree。
 *
 * 为什么必须做（2026-12-13 实测两次）：worktree 是干净的 checkout，`node_modules` 被 gitignore，
 * 于是每个被派到 worktree 的 agent 都跑不了 `tsc`/测试——一次派发为此卡了 100 多秒还只能交 partial，
 * 另一个 agent 先花了 2 分钟 `pnpm install`。依赖是**同一份只读环境**，软链既快又不会污染补丁。
 * 失败不影响隔离本身（只是回到"agent 自己装"的老行为）。
 */
function linkDependencies(repoCwd: string, worktreePath: string): void {
	try {
		const source = join(repoCwd, "node_modules");
		const target = join(worktreePath, "node_modules");
		if (!existsSync(source) || existsSync(target)) return;
		symlinkSync(source, target, "dir");
	} catch {
		/* 软链失败就退回"agent 自己装" */
	}
}

export function createWorktree(repoCwd: string, runId: string): { path?: string; error?: string } {
	if (!isGitRepo(repoCwd)) return { error: "worktree 隔离需要 git 仓库（当前 cwd 不是）" };
	const path = join(WORKTREE_DIR, runId);
	try {
		mkdirSync(WORKTREE_DIR, { recursive: true });
		const out = sh("git", ["worktree", "add", "--detach", path, "HEAD"], repoCwd, 20000);
		if (!existsSync(path)) return { error: `git worktree add 失败：${out.slice(-300)}` };
		linkDependencies(repoCwd, path);
		return { path };
	} catch (e) {
		return { error: `worktree 创建失败：${e instanceof Error ? e.message : String(e)}` };
	}
}

/** 把 worktree 里的改动导出成补丁（不 commit，不 push） */
export function makePatch(
	wt: string,
	runDir: string,
): { patchPath: string; stat: string; error?: undefined } | { patchPath: ""; stat: ""; error: string } | undefined {
	try {
		sh("git", ["add", "-A"], wt, 20000);
		const patchPath = join(runDir, "changes.patch");
		// 让 git **直接写文件**（`--output`）：早先经 stdout 再 `writeFileSync` 的产物在长行处被截断，
		// `git apply` 报 "corrupt patch"（I-086，实测一次）。绕过缓冲区就不可能再发生。
		const r = spawnSync("git", ["diff", "--cached", "--binary", `--output=${patchPath}`], {
			cwd: wt,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		// **退出码必须参与判定**：`git diff` 失败时产物是空文件，
		// 早先直接把空当作"无改动"，于是"导出失败"和"确实没改"在回执里长得一模一样。
		const detail = (r.error?.message ?? r.stderr ?? "").trim().split("\n").slice(-2).join(" ");
		if (r.error || r.status !== 0)
			return { patchPath: "", stat: "", error: `git diff 失败（exit ${r.status}）${detail ? `：${detail}` : ""}` };
		if (!existsSync(patchPath) || readFileSync(patchPath, "utf8").trim() === "") return { patchPath: "", stat: "（无改动）" };
		// 自检：补丁必须能**反向**应用到当前 worktree（改动脉络一致才可能反向成功）。
		// 这一步挡住的是"能应用一半"的坏补丁——它比彻底失败更危险。
		const check = spawnSync("git", ["apply", "--check", "--reverse", patchPath], { cwd: wt, encoding: "utf8" });
		if (check.status !== 0) {
			const why = `${check.stdout ?? ""}${check.stderr ?? ""}`.trim().split("\n").slice(-3).join(" ");
			return { patchPath: "", stat: "", error: `补丁自检失败（应用会破坏工作区）：${why || `exit ${check.status}`}` };
		}
		const stat = sh("git", ["diff", "--cached", "--stat"], wt, 20000).split("\n").slice(0, 20).join("\n");
		return { patchPath, stat };
	} catch (e) {
		return { patchPath: "", stat: "", error: `补丁导出异常：${e instanceof Error ? e.message : String(e)}` };
	}
}
