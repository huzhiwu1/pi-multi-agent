import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { pruneWorktrees } from "../bridge/git.js";
import { reapWorktreesQuietly } from "../core/worktree-reap.js";
import { pruneRuns } from "../store/runs.js";
import { refreshAgentRunStatus, registerAgentStatus } from "./agent-status.js";
import { describeInterrupted, describeUncleanExit, markSessionEnd, markSessionStart } from "../core/session-marker.js";
import { closeInterruptedRuns, reconcileQuietly } from "../store/reconcile-runs.js";
import { markInterrupted } from "../core/active-runs.js";
import { readLastExitMarker } from "../core/session-marker.js";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "../core/config.js";

/**
 * 信号留痕：`shutdown-trace.log` 只证明"我们的关闭流程跑完了"，证明不了是谁让它跑的。
 * 用户反复遇到"终端一起退出"，需要区分三种情况：
 *   1. 用户 /quit          → 无信号，trace 四行齐全；
 *   2. 终端窗口关闭/断开   → 先收 SIGHUP，我们这里会记一行 signal=SIGHUP；
 *   3. 外部 kill / OOM     → signal=SIGTERM/SIGKILL（SIGKILL 记不下来，那就只能看到"没有 markSessionEnd"）。
 * 记完不拦截、不改变行为：Pi 自己仍按原逻辑优雅退出。
 */
function watchTerminationSignals(): void {
	const write = (line: string) => {
		try {
			appendFileSync(join(AGENT_DIR, "shutdown-trace.log"), `${new Date().toISOString()} ${line}\n`);
		} catch {
			/* 取证失败不影响退出 */
		}
	};
	for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const) {
		try {
			process.once(signal, () => write(`signal=${signal}`));
		} catch {
			/* 某些平台不支持 */
		}
	}
}

export function registerEvents(pi: ExtensionAPI, state: ExtensionState) {
	watchTerminationSignals();
	registerAgentStatus(pi, state);
	pi.on("session_start", async (_e, ctx) => {
		// 先判上一次是怎么结束的：被 SIGKILL / 终端消失时关闭钩子不跑，只有脏标记能留下证据
		// 先读旧标记（markSessionStart 会立刻覆盖它），否则拿不到"上次中止过哪些任务"
		const lastExit = readLastExitMarker();
		const { unclean, other } = markSessionStart();
		if (unclean) ctx.ui.notify(describeUncleanExit(unclean), "warning");
		// 另一个 Pi 还活着：不吓人，但值得说一句（多实例同时跑同一目录容易互相干扰）
		if (other)
			ctx.ui.notify(
				`另一个 Pi 也在跑（pid=${other.pid}，本目录）。两个实例会各自看到对方留下的作业/工作区，别在同一批文件上并发改。`,
				"info",
			);
		if (lastExit?.interrupted?.length) ctx.ui.notify(describeInterrupted(lastExit.interrupted), "warning");
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		state.appServerPool?.closeAll();
		state.reset();
		// 上一次 Pi 可能是被强杀的：回收"主人已退出"的池进程（owner 还活着的一律不动）。
		state.appServerPool?.reapStale?.();
		// 先把"有产物、没回执"的 run 补一条未结账回执：否则 /codex runs 看不到结论，
		// 回收器也判不了这些 worktree 能不能删。只补"人已死 + 已陈旧"的，不碰正在写的。
		const reconciled = reconcileQuietly();
		if (reconciled) ctx.ui.notify(`已为 ${reconciled} 个未结账的 run 补写回执（Pi 上次未正常退出）`, "info");
		// 启动时就画一次运行态：恢复出来的作业（另一个 Pi 窗口还在跑的、或本窗口上次留下的）
		// 只有靠这次渲染才会出现在 footer；否则 footer 停在"当前配置"那行，看起来像什么都没在跑。
		refreshAgentRunStatus(state);
		// Retention needs Git cleanup before the run directory is discarded.
		pruneRuns(pruneWorktrees);
		// 被强杀的 Pi 不会走到作业收尾：启动时兜一次（同样只删"没东西可丢"的副本）
		reapWorktreesQuietly(ctx?.cwd ?? process.cwd());
	});
	pi.on("session_shutdown", async () => {
		// 逐步留痕：上一次"关 Pi 时终端一起没了"没有任何现场证据，只能靠猜。
		// 这不是正式日志，只写本地一行一条；写完立刻 flush，进程被打断也能留下前几行。
		// 带耗时的留痕：用户反馈"/quit 时终端很卡"，需要知道时间花在哪一步（同步 git 扫描/收 daemon 都可能拖）
		const t0 = Date.now();
		const trace = (step: string) => {
			try {
				appendFileSync(join(AGENT_DIR, "shutdown-trace.log"), `${new Date().toISOString()} +${Date.now() - t0}ms ${step}\n`);
			} catch {
				/* 没有证据也不能阻止退出 */
			}
		};
		trace("begin");
		// 合批的持窗里可能还压着"作业已结束"的通知：退出前必须发出去，否则消息和 wake.json 一起丢。
		try {
			state.notifyOutbox?.flush();
		} catch {
			/* flush 失败不阻断退出：回执仍在 run 目录里 */
		}
		// 退出即作废：先把活动 run 标成 interrupted 并立刻补回执（调用与结果必须成对），
		// 再关掉常驻进程——顺序不能反，反了就丢账。
		const interrupted = markInterrupted();
		trace(`interrupted=${interrupted.length}`);
		if (interrupted.length) {
			closeInterruptedRuns(interrupted.map((entry) => entry.runDir));
			markSessionEnd(
				Date.now(),
				process.pid,
				undefined,
				interrupted.map((entry) => ({
					runId: entry.runDir.split("/").pop() ?? entry.runDir,
					agent: entry.agent,
					...(entry.resume ? { resume: entry.resume } : {}),
				})),
			);
		}
		// 策略 1：连正在跑的那条也关，不留"活着但没人管"的连接
		trace("closeAllNow");
		state.appServerPool?.closeAllNow?.();
		state.appServerPool?.closeAll();
		trace("markSessionEnd");
		markSessionEnd();
	});
	pi.on("session_before_switch", async () => {
		state.reset();
	});
}
