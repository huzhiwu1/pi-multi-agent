import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionState } from "./multi-agent/app/state.js";
import { registerTools } from "./multi-agent/ui/tools.js";
import { registerCommands } from "./multi-agent/ui/commands.js";
import { registerEvents } from "./multi-agent/ui/events.js";
import { registerPrompts } from "./multi-agent/ui/prompts.js";
import { registerResumeCommand } from "./multi-agent/ui/resume-command.js";
import { shutdownAll } from "./multi-agent/bridge/sdk-qoder.js";
import { reapOrphansOnStartup } from "./multi-agent/core/reap-daemons.js";

/** 只在第一次 session_start 自愈一次：同一进程里反复扫没有意义，登记文件也不会变。 */
let didStartupReap = false;

/** Pi entry: one state container, registration in dependency order. */
export default function (pi: ExtensionAPI) {
	const state = createExtensionState();
	registerTools(pi, state);
	registerCommands(pi, state);
	registerResumeCommand(pi, state);
	registerEvents(pi, state);
	registerPrompts(pi, state);
	/**
	 * 上一次 Pi 被 SIGKILL / 终端关闭 / WSL 重启带走时 `session_shutdown` 没跑，daemon 就留下变成孤儿。
	 * setImmediate + 不 await：回收要等 5s 才补 SIGKILL，不能拖住启动。
	 * 只回收登记对得上、owner 确认已死的（判据见 core/reap-daemons.ts）；认不出主人的不动。
	 */
	pi.on("session_start", async (_event, ctx) => {
		if (didStartupReap) return;
		didStartupReap = true;
		setImmediate(() => {
			void reapOrphansOnStartup()
				.then((result) => {
					if (!result.killed) return;
					ctx.ui.setStatus("daemon-reap", `已回收 ${result.killed} 个残留 qoder daemon（约 ${result.freedMb}MB）`);
					// 一次性提示，别让它常驻把真正的运行状态挤下去；unref 免得为这条定时器多留进程
					setTimeout(() => ctx.ui.setStatus("daemon-reap", undefined), 8_000).unref?.();
				})
				.catch(() => {
					/* 自愈失败不影响会话：还有 /agent-cleanup 这条人工路 */
				});
		});
	});
	// 正常退出/会话切换时收掉 qoder SDK 的 daemon：以前只在代码路径里关，
	// Pi 被 Ctrl-C / 终端关闭 / 整机内存压力带走时不会执行，daemon 就变成孤儿一直吃内存（实测攒到 15 个 ≈3.7GB）。
	pi.on("session_shutdown", async () => {
		// **给退出设上限**：SDK 的 stop 是 SIGTERM 后等进程退出（实测可能等到数秒），
		// 而 Pi 要等所有 shutdown 处理器返回才收尾 TUI——等太久的表现就是"退出时终端很卡/像死机"。
		// 超时后不再等：daemon 会被登记表在下次启动时回收，用户体感优先。
		const SHUTDOWN_BUDGET_MS = Number(process.env.PI_SHUTDOWN_BUDGET_MS ?? 1200);
		await Promise.race([
			shutdownAll().catch(() => {}),
			new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_BUDGET_MS).unref?.()),
		]).catch(() => {});
	});
}
