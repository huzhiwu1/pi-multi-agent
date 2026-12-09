import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { pruneWorktrees } from "../bridge/git.js";
import { reapWorktreesQuietly } from "../core/worktree-reap.js";
import { pruneRuns } from "../store/runs.js";
import { registerAgentStatus } from "./agent-status.js";

export function registerEvents(pi: ExtensionAPI, state: ExtensionState) {
	registerAgentStatus(pi, state);
	pi.on("session_start", async (_e, ctx) => {
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		state.appServerPool?.closeAll();
		state.reset();
		// 上一次 Pi 可能是被强杀的：回收"主人已退出"的池进程（owner 还活着的一律不动）。
		state.appServerPool?.reapStale?.();
		// Retention needs Git cleanup before the run directory is discarded.
		pruneRuns(pruneWorktrees);
		// 被强杀的 Pi 不会走到作业收尾：启动时兜一次（同样只删"没东西可丢"的副本）
		reapWorktreesQuietly(ctx?.cwd ?? process.cwd());
	});
	pi.on("session_shutdown", async () => {
		state.appServerPool?.closeAll();
	});
	pi.on("session_before_switch", async () => {
		state.reset();
	});
}
