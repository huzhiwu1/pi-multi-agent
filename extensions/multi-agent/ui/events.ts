import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { pruneWorktrees } from "../bridge/git.js";
import { reapWorktreesQuietly } from "../core/worktree-reap.js";
import { pruneRuns } from "../store/runs.js";
import { refreshAgentRunStatus, registerAgentStatus } from "./agent-status.js";
import { describeUncleanExit, markSessionEnd, markSessionStart } from "../core/session-marker.js";

export function registerEvents(pi: ExtensionAPI, state: ExtensionState) {
	registerAgentStatus(pi, state);
	pi.on("session_start", async (_e, ctx) => {
		// 先判上一次是怎么结束的：被 SIGKILL / 终端消失时关闭钩子不跑，只有脏标记能留下证据
		const { unclean } = markSessionStart();
		if (unclean) ctx.ui.notify(describeUncleanExit(unclean), "warning");
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		state.appServerPool?.closeAll();
		state.reset();
		// 上一次 Pi 可能是被强杀的：回收"主人已退出"的池进程（owner 还活着的一律不动）。
		state.appServerPool?.reapStale?.();
		// 启动时就画一次运行态：恢复出来的作业（另一个 Pi 窗口还在跑的、或本窗口上次留下的）
		// 只有靠这次渲染才会出现在 footer；否则 footer 停在"当前配置"那行，看起来像什么都没在跑。
		refreshAgentRunStatus(state);
		// Retention needs Git cleanup before the run directory is discarded.
		pruneRuns(pruneWorktrees);
		// 被强杀的 Pi 不会走到作业收尾：启动时兜一次（同样只删"没东西可丢"的副本）
		reapWorktreesQuietly(ctx?.cwd ?? process.cwd());
	});
	pi.on("session_shutdown", async () => {
		state.appServerPool?.closeAll();
		markSessionEnd();
	});
	pi.on("session_before_switch", async () => {
		state.reset();
	});
}
