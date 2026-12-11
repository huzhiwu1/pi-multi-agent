/**
 * Worktree 门禁——禁止 agent 绕过 merge-gate 直接 push。
 *
 * 原则：merge-gate 的三道门禁（状态/验证/漂移）只在 performMerge 内部执行。
 * agent 在 worktree 里可以自己 `git push`，完全绕过门禁。
 * 治法是装一个 fail-closed pre-push hook——只有 performMerge 会设 PI_MERGE_TOKEN，
 * 没有 token 的 push 一律被 git 本身拒绝（比应用层门禁更难绕过）。
 *
 * 移植自 merge-queue hooks/pre-push + land.ts:241-244（MIT）：
 * - token 只注入单次 spawnSync 的 env 参数，不 export 到 process.env
 * - hook 是 fail-closed 一行 `if ! token_check; then exit 1; fi`
 *
 * 威胁模型：挡「习惯性绕过/手滑 push」。不挡有仓内读写的恶意 agent（它能伪造任何 env/文件）。
 *
 * **当前不自动接线**（2026-12-11 评审发现）：本仓的 merge 走 `git apply`，全仓没有 `git push`；
 * 若在 worktree 装 fail-closed hook 却没人注入 token，agent 任何正常 push 都会被拒——
 * 只接一端的反噬比收益大。保留为可选能力：真要防「agent 直接 push 绕过门禁」时，
 * 必须**两端同时接**（安装 hook + performMerge 注入 PI_MERGE_TOKEN），并先补一条
 * 「合法 merge 的 push 不被拒」的用例。
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOOK_CONTENT = `#!/usr/bin/env sh
# pi-multi-agent worktree gate: 无 PI_MERGE_TOKEN 的 push 一律拒绝
# 只有 performMerge 会设这个 token——agent 直接 push 会被 git 自己拦下。
if [ -z "$PI_MERGE_TOKEN" ]; then
  echo "pi-multi-agent: push 被 worktree gate 拒绝。请用 /codex merge 或 codex_merge 工具合并产物。"
  exit 1
fi
`;

/**
 * 在 worktree 里安装 pre-push hook。
 * 使用 `git config --worktree core.hooksPath` 隔离 hook——不影响主仓库的人肉 push。
 */
export function installWorktreePrePush(worktree: string, runDir: string): void {
	const hooksDir = join(runDir, "hooks");
	mkdirSync(hooksDir, { recursive: true });
	writeFileSync(join(hooksDir, "pre-push"), HOOK_CONTENT, { mode: 0o755 });

	// 使用 worktree 级 hooksPath——不污染 common dir 的全局 hooks
	try {
		execSync(`git config --worktree core.hooksPath "${hooksDir}"`, { cwd: worktree, timeout: 5000 });
	} catch {
		// git config 失败不阻塞派发——门禁是锦上添花
	}
}

/** 生成一次性 merge token——performMerge 注入到 git push 的 env 里。 */
export function generateMergeToken(): string {
	return `pi-merge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
