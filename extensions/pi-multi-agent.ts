import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionState } from "./multi-agent/app/state.js";
import { registerTools } from "./multi-agent/ui/tools.js";
import { registerCommands } from "./multi-agent/ui/commands.js";
import { registerEvents } from "./multi-agent/ui/events.js";
import { registerPrompts } from "./multi-agent/ui/prompts.js";
import { shutdownAll } from "./multi-agent/bridge/sdk-qoder.js";
import { reapOrphansOnStartup } from "./multi-agent/core/reap-daemons.js";

/** 只在第一次 session_start 自愈一次：同一进程里反复扫没有意义，登记文件也不会变。 */
let didStartupReap = false;

/** Pi entry: one state container, registration in dependency order. */
export default function (pi: ExtensionAPI) {
	const state = createExtensionState();
	registerTools(pi, state);
	registerCommands(pi, state);
	registerEvents(pi, state);
	registerPrompts(pi, state);
	/**
	 * 上一次 Pi 被 SIGKILL / 终端关闭 / WSL 重启带走时 `session_shutdown` 没跑，daemon 就留下变成孤儿。
	 * setImmediate + 不 await：回收要等 5s 才补 SIGKILL，不能拖住启动。
	 * 只回收登记对得上、owner 确认已死的（判据见 core/reap-daemons.ts）；认不出主人的不动。
	 */
	pi.on("session_start", async (_event, ctx) => {
		if (state.orchestrationEnabled && !state.orchestration && !state.orchestrationUnavailable) {
			try {
				// 惰性 import：port.js 静态依赖 pi-durable。没装依赖时若静态 import，
				// 整个扩展会在加载期崩掉（delegate/qoder 全不可用）。
				const { enableOrchestration } = await import("./multi-agent/orchestration/enable.js");
				const result = await enableOrchestration(state, ctx.cwd);
				if (!result.ok) ctx.ui.notify(result.message, "error");
				else if (state.orchestrationReadOnly) ctx.ui.notify(result.message, "warning");
			} catch (error) {
				// 动态 import 失败（依赖没装）也走这里：不要静默，否则用户只会看到"没反应"
				state.orchestrationUnavailable = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`编排真相层不可用：${state.orchestrationUnavailable}`, "error");
			}
		}
		if (didStartupReap) return;
		didStartupReap = true;
		setImmediate(() => {
			// 历史 result.json 的回填已移除（不做旧版本兼容）：读端只认 meta.json，
			// 旧文件留在原地也无人读。要恢复旧 run 请查备份，不再有第二套读法。
			void reapOrphansOnStartup()
				.then((result) => {
					if (!result.killed) return;
					ctx.ui.setStatus("daemon-reap", `已回收 ${result.killed} 个残留 qoder daemon（约 ${result.freedMb}MB）`);
					// 一次性提示，别让它常驻把真正的运行状态挤下去；unref 免得为这条定时器多留进程
					setTimeout(() => ctx.ui.setStatus("daemon-reap", undefined), 8_000).unref?.();
				})
				.catch(() => {
					/* 自愈失败不影响会话：还有 /agent cleanup 这条人工路 */
				});
		});
	});
	// 正常退出/会话切换时收掉 qoder SDK 的 daemon：以前只在代码路径里关，
	// Pi 被 Ctrl-C / 终端关闭 / 整机内存压力带走时不会执行，daemon 就变成孤儿一直吃内存（实测攒到 15 个 ≈3.7GB）。
	pi.on("session_shutdown", async () => {
		// 先收编排端口：它为同一存储根持有 harness，重载前不关就会与下一实例双开。
		try {
			// 顺序：先等自愈走完 → 再等镜像写落定 → 最后关端口。
			// 反了会丢最后一条终态，或让自愈把端口塞回已关闭的 state（见 mirror.settleLazyOpen 注释）
			const { flushMirror, settleLazyOpen } = await import("./multi-agent/orchestration/mirror.js");
			await settleLazyOpen();
			await flushMirror(state);
			await state.orchestration?.close();
		} catch {
			/* 关闭失败不阻塞退出：下一次 open 会因为 "already open" 之外的原因暴露（只读/损坏） */
		} finally {
			// 会话切换（newSession/fork）也会先发 session_shutdown：无论关闭是否抛错都必须清空会话级状态，
			// 否则下一次 session_start 会以为已经开过，或带着上一会话的显式关标记（提问全失败）。
			state.orchestration = undefined;
			state.orchestrationRecovery = undefined;
			// 这两个也必须清：unavailable 留着会让下次会话永久跳过自愈（一次瞬时失败就锁死）；
			// orchestrationCwd 留着会让下次会话用**上一会话的根**自愈（两套根）
			state.orchestrationUnavailable = undefined;
			state.orchestrationCwd = undefined;
			// 显式关只作用于本会话：切换会话后回到默认口径（env=0 由 orchestrationForcedOff 独立保护）
			state.orchestrationExplicitOff = undefined;
		}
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
