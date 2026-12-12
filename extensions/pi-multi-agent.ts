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
				// 惰性 import：port.js 静态依赖 pi-durable。用户没装依赖时若静态 import，
				// 整个扩展会在加载期崩掉（delegate/qoder 全不可用）——评审点名的降级要求。
				const { initOrchestration } = await import("./multi-agent/orchestration/init.js");
				const { createOrchestrationPort } = await import("./multi-agent/orchestration/port.js");
				const { orchestrationRoot, orchestrationStorageRoot } = await import("./multi-agent/orchestration/paths.js");
				const { pruneOrchestrationRoots, retentionDays } = await import("./multi-agent/orchestration/retention.js");
				// 保留期（P2：7 天）在开会话时清一次。删的是"按天分的过期根"，失败只影响空间不影响可用性。
				const pruned = pruneOrchestrationRoots(orchestrationRoot(ctx.cwd), { days: retentionDays() });
				if (pruned.removed.length) {
					ctx.ui.setStatus(
						"orchestration-retention",
						`已清理 ${pruned.removed.length} 天的编排日志（${(pruned.bytes / 1024 / 1024).toFixed(1)}MB）`,
					);
					setTimeout(() => ctx.ui.setStatus("orchestration-retention", undefined), 5_000).unref?.();
				}
				// 按天换根：上游 main.jsonl 不压缩，保留期只能靠换目录（不是原地压缩）
				const result = await initOrchestration({
					storageRoot: orchestrationStorageRoot(ctx.cwd),
					runsDir: state.runsDir,
					createPort: createOrchestrationPort,
				});
				if (result.port) state.orchestration = result.port;
				state.orchestrationUnavailable = result.unavailable;
				state.orchestrationReadOnly = result.readOnly;
				state.orchestrationRecovery = result.recovery;
				// 只读 / 不可用 / 需要人工的恢复决策都必须**一次可见**（F4/F5：静默失败是最贵的失败）
				const notice = result.unavailable
					? `编排真相层不可用：${result.unavailable}`
					: result.readOnly
						? `编排真相层只读：${result.readOnly}`
						: undefined;
				if (notice) ctx.ui.notify(notice, result.unavailable ? "error" : "warning");
				const pending = result.recovery?.filter((decision) => decision.action === "settle-interrupted").length ?? 0;
				if (pending > 0) ctx.ui.notify(`编排恢复：${pending} 个中断的 run 需要结算（/codex orchestration 查看）`, "warning");
			} catch (error) {
				// 动态 import 失败（依赖没装）也走这里：不要静默，否则用户只会看到"没反应"
				state.orchestrationUnavailable = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`编排真相层不可用：${state.orchestrationUnavailable}`, "error");
			}
		}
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
					/* 自愈失败不影响会话：还有 /agent cleanup 这条人工路 */
				});
		});
	});
	// 正常退出/会话切换时收掉 qoder SDK 的 daemon：以前只在代码路径里关，
	// Pi 被 Ctrl-C / 终端关闭 / 整机内存压力带走时不会执行，daemon 就变成孤儿一直吃内存（实测攒到 15 个 ≈3.7GB）。
	pi.on("session_shutdown", async () => {
		// 先收编排端口：它为同一存储根持有 harness，重载前不关就会与下一实例双开。
		try {
			// 先等在飞的镜像写落定（有上限），再关端口：顺序反了会丢最后一条终态
			const { flushMirror } = await import("./multi-agent/orchestration/mirror.js");
			await flushMirror(state);
			await state.orchestration?.close();
			// 会话切换（newSession/fork）也会先发 session_shutdown：不清空的话下一次 session_start 会以为已经开过。
			state.orchestration = undefined;
			state.orchestrationRecovery = undefined;
		} catch {
			/* 关闭失败不阻塞退出：下一次 open 会因为 "already open" 之外的原因暴露（只读/损坏） */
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
